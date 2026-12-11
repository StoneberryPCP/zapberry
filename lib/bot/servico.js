// Serviço do bot Berry no ZapBerry: escuta as mensagens da conta escolhida, confere quem pode perguntar, responde
// e dispara o relatório semanal. Só LÊ o sistema; nada é gravado no banco.
const fs = require('fs');
const path = require('path');
const { extrairComando } = require('./roteador');
const { criarExecutor } = require('./executor');
const { autorizado, normalizarTelefone, soDigitos } = require('./autorizacao');
const os = require('os');
const { deveRodar, deveRodarDiario } = require('./agenda');
const { interpretarPeriodo } = require('./periodo');
const { TIPOS, casar, normalizarAprendidas, normalizarNaoEntendidas } = require('./aprendizado');
const { norm } = require('./texto');
const { criarNf, MARCA: MARCA_NF } = require('./nf');

const PREFIXO = '__BERRYBOT__';
const IDADE_MAX_S = 120;          // mensagem mais velha que isso (sincronização do WhatsApp ao abrir) é ignorada
const LIMITE_POR_MIN = 8;         // respostas por minuto, por conversa
const PASTA_BACKUP_PADRAO = path.join(os.homedir(), 'Desktop', 'Estudo', 'SISTEMA UNIFICADO', 'BACKUP-BANCO');
const dorme = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizarConfig(raw, contas, ativaId) {
  const b = raw || {};
  const ag = b.agenda || {};
  const sa = b.saude || {};
  const contaId = contas.some((c) => c.id === b.contaId) ? b.contaId : (contas.find((c) => c.id === ativaId) || contas[0] || {}).id ?? null;
  const gatilho = String(b.gatilho || 'berry').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20) || 'berry';
  return {
    ativo: !!b.ativo,
    contaId,
    gatilho,
    aceitarMinhas: b.aceitarMinhas !== false, // padrão ligado: o bot roda no número de alguém da equipe
    grupos: (Array.isArray(b.grupos) ? b.grupos : []).filter((g) => g && /@g\.us$/.test(g.jid || '')).map((g) => ({ jid: g.jid, nome: String(g.nome || g.jid).slice(0, 80) })),
    numeros: (Array.isArray(b.numeros) ? b.numeros : []).map((n) => ({
      nome: String(n.nome || '').slice(0, 60),
      tel: soDigitos(n.tel),
      ids: Array.isArray(n.ids) ? n.ids.filter((x) => typeof x === 'string').slice(0, 5) : [],
    })).filter((n) => n.tel || n.ids.length),
    agenda: {
      ativa: !!ag.ativa,
      dia: Number.isInteger(Number(ag.dia)) && Number(ag.dia) >= 0 && Number(ag.dia) <= 6 ? Number(ag.dia) : 1,
      hora: /^([01]\d|2[0-3]):[0-5]\d$/.test(ag.hora || '') ? ag.hora : '07:00',
      destino: ag.destino && /@g\.us$|@c\.us$|@lid$/.test(ag.destino.jid || '') ?{ jid: ag.destino.jid, nome: String(ag.destino.nome || ag.destino.jid).slice(0, 80) } : null,
      ultimoEnvio: ag.ultimoEnvio || null,
    },
    saude: {
      ativa: !!sa.ativa,
      hora: /^([01]\d|2[0-3]):[0-5]\d$/.test(sa.hora || '') ? sa.hora : '08:00',
      destino: sa.destino && /@g\.us$|@c\.us$|@lid$/.test(sa.destino.jid || '') ? { jid: sa.destino.jid, nome: String(sa.destino.nome || sa.destino.jid).slice(0, 80) } : null,
      soComProblema: sa.soComProblema !== false, // padrão: só manda mensagem quando há algo a olhar
      pastaBackup: typeof sa.pastaBackup === 'string' ? sa.pastaBackup.trim().slice(0, 300) : PASTA_BACKUP_PADRAO,
      ultimoEnvio: sa.ultimoEnvio || null,
    },
    // NF do bloco: nos chats escolhidos, mensagem com número de bloco recebe "tem NF / sem NF" (sem palavra-chamada)
    nf: (() => {
      const n = b.nf || {};
      return {
        ativo: !!n.ativo,
        // privado: guarda o telefone e os IDs do WhatsApp (@lid) — a conversa chega pelo ID, não pelo telefone
        chats: (Array.isArray(n.chats) ? n.chats : []).filter((c) => c && /@g\.us$|@c\.us$|@lid$/.test(c.jid || ''))
          .map((c) => {
            const grupo = c.jid.endsWith('@g.us');
            return {
              jid: c.jid, nome: String(c.nome || c.jid).slice(0, 80),
              tel: grupo ? '' : soDigitos(c.tel || (c.jid.endsWith('@c.us') ? c.jid.split('@')[0] : '')),
              ids: grupo ? [] : (Array.isArray(c.ids) ? c.ids.filter((x) => typeof x === 'string').slice(0, 5) : []),
            };
          }).slice(0, 20),
        trelloKey: String(n.trelloKey || '').trim().slice(0, 100),
        trelloToken: String(n.trelloToken || '').trim().slice(0, 200),
        // mesmo bloco no mesmo chat: só responde de novo depois de X minutos (0 = sempre responde)
        intervaloMin: Math.min(1440, Math.max(0, Math.round(Number(n.intervaloMin ?? 20)) || 0)),
        // fiscal da empresa: marcado (@) no grupo quando a resposta tem bloco sem NF ou sem marcação no Trello.
        // ids = ID do WhatsApp (@lid / @c.us) achado pelo telefone (resolverIds), pra marcar mesmo em grupo com @lid
        fiscal: (() => {
          const f = n.fiscal || {};
          const d = soDigitos(f.tel || '');
          const tel = d.length === 10 || d.length === 11 ? '55' + d : d;
          return { tel, ids: Array.isArray(f.ids) ? f.ids.filter((x) => typeof x === 'string').slice(0, 5) : [] };
        })(),
      };
    })(),
    aprendidas: normalizarAprendidas(b.aprendidas),       // frases ensinadas na aba 🤖
    naoEntendidas: normalizarNaoEntendidas(b.naoEntendidas), // perguntas que caíram em "não entendi", pra ensinar
  };
}

/** Lê a pasta de backup deste computador: arquivo ULTIMO_STATUS.txt e o arquivo mais novo dentro de dumps/. */
function lerBackup(pasta) {
  const info = { existe: false, statusTxt: '', ultimoEm: null };
  try {
    if (!pasta || !fs.statSync(pasta).isDirectory()) return info;
  } catch { return info; }
  info.existe = true;
  try { info.statusTxt = fs.readFileSync(path.join(pasta, 'ULTIMO_STATUS.txt'), 'utf8').split(/\r?\n/)[0]; } catch { /* sem status */ }
  const varrer = (dir, nivel) => {
    let mais = null;
    let itens = [];
    try { itens = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const it of itens) {
      const p = path.join(dir, it.name);
      let t = null;
      if (it.isDirectory()) { if (nivel < 3) t = varrer(p, nivel + 1); }
      else { try { t = fs.statSync(p).mtime; } catch { /* some */ } }
      if (t && (!mais || t > mais)) mais = t;
    }
    return mais;
  };
  info.ultimoEm = varrer(path.join(pasta, 'dumps'), 0);
  return info;
}

function criarServico({ getCfg, salvar, getView, sbGet, getToken, relatorio, dirDados, injetarWaJs }) {
  const vistos = new Set();
  const remetentes = [];
  const logs = [];
  const respostas = new Map();
  const escutando = new Set();
  let fila = Promise.resolve();
  let exec = null;
  let timers = [];

  const cfgBot = () => {
    const c = getCfg();
    c.bot = normalizarConfig(c.bot, c.contas || [], c.ativa);
    return c.bot;
  };
  const executor = () => {
    if (!exec) {
      const b = getCfg().berry;
      relatorio.configurarSupabase(b.url, b.key, getToken); // o relatório usa o token do login (renovado a cada consulta)
      exec = criarExecutor({ sb: sbGet, R: relatorio, gatilho: () => cfgBot().gatilho, verificarBackup: async () => lerBackup(cfgBot().saude.pastaBackup), aprendidas: () => cfgBot().aprendidas });
    }
    return exec;
  };

  /* ─── NF do bloco (Trello) ─── */
  let nfMod = null;
  async function trelloGet(caminho) {
    const { trelloKey, trelloToken } = cfgBot().nf;
    if (!trelloKey || !trelloToken) throw new Error('chave/token do Trello não configurados (aba 🤖 → NF do bloco)');
    const sep = caminho.includes('?') ? '&' : '?';
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 15_000);
    try {
      const r = await fetch(`https://api.trello.com/1/${caminho}${sep}key=${encodeURIComponent(trelloKey)}&token=${encodeURIComponent(trelloToken)}`, { signal: ctl.signal });
      if (!r.ok) throw new Error(`Trello ${r.status}`);
      return await r.json();
    } finally { clearTimeout(to); }
  }
  const nf = () => (nfMod || (nfMod = criarNf({ sb: sbGet, trello: trelloGet })));
  const soDig8 = (s) => String(s || '').replace(/\D/g, '').slice(-8);
  /** Chats onde a NF responde: os jids + os últimos 8 dígitos (privado pode chegar como @lid ou @c.us). */
  const nfAlvos = (b) => (b.nf.ativo ? {
    jids: [...new Set(b.nf.chats.flatMap((c) => [c.jid, ...(c.ids || [])]))],
    tels: b.nf.chats.map((c) => soDig8(c.tel)).filter((t) => t.length === 8),
  } : { jids: [], tels: [] });
  const ehChatNf = (b, p) => {
    if (!b.nf.ativo) return false;
    const a = nfAlvos(b);
    return a.jids.includes(p.chatId) || (!p.isGroup && !!p.tel && a.tels.includes(soDig8(p.tel)));
  };

  function registrar(e) {
    const linha = { quando: new Date().toISOString(), ...e };
    logs.unshift(linha);
    if (logs.length > 100) logs.pop();
    try { fs.appendFileSync(path.join(dirDados, 'bot-log.jsonl'), JSON.stringify(linha) + '\n'); } catch { /* ignora */ }
  }

  /* ─── escuta ─── */
  function scriptEscuta(gatilho, alvosNf) {
    return `(async () => {
      window.__berryGatilho = ${JSON.stringify(gatilho)};
      window.__berryNf = ${JSON.stringify(alvosNf)};
      if (window.__berryBot) return 'ja';
      if (typeof WPP === 'undefined' || !WPP.isReady) return 'sem-wpp';
      window.__berryBot = true;
      const sid = (w) => (w && (w._serialized || (typeof w === 'string' ? w : null))) || null;
      const d8 = (s) => String(s || '').replace(/\\D/g, '').slice(-8);
      WPP.on('chat.new_message', async (msg) => {
        try {
          const texto = typeof msg.body === 'string' ? msg.body : (typeof msg.caption === 'string' ? msg.caption : '');
          if (!texto || texto.trim().startsWith(${JSON.stringify(MARCA_NF)})) return; // resposta de NF do próprio bot
          const fromMe = !!(msg.id && msg.id.fromMe);
          const from = sid(msg.from), to = sid(msg.to);
          const chatId = fromMe ? to : from;
          const isGroup = !!chatId && chatId.endsWith('@g.us');
          // só sai da página: mensagem que COMEÇA com o gatilho, ou de um chat ligado na NF do bloco.
          // O resto das conversas nunca é lido pelo bot.
          const g = String(window.__berryGatilho || 'berry').toLowerCase();
          const comando = texto.trim().toLowerCase().replace(/^[\\/@]/, '').startsWith(g);
          const nf = window.__berryNf || { jids: [], tels: [] };
          let chatNf = !!chatId && nf.jids.includes(chatId);
          if (!comando && !chatNf && (isGroup || !nf.tels.length)) return;
          const autor = fromMe ? 'eu' : (isGroup ? (sid(msg.author) || sid(msg.senderObj && msg.senderObj.id)) : from);
          let tel = null;
          try {
            if (autor && autor !== 'eu') {
              if (autor.endsWith('@lid')) {
                const w = WPP.contact && WPP.contact.getPhoneNumber ? await WPP.contact.getPhoneNumber(autor) : null;
                tel = w ? String(sid(w) || w).split('@')[0] : null;
              } else tel = autor.split('@')[0];
            } else if (fromMe && chatId && !isGroup) {
              // eu escrevendo no privado de alguém: o "telefone" que importa é o do chat
              if (chatId.endsWith('@lid')) {
                const w = WPP.contact && WPP.contact.getPhoneNumber ? await WPP.contact.getPhoneNumber(chatId) : null;
                tel = w ? String(sid(w) || w).split('@')[0] : null;
              } else tel = chatId.split('@')[0];
            }
          } catch (e) { /* sem telefone: autoriza pelo id */ }
          if (!chatNf && !isGroup && tel && nf.tels.includes(d8(tel))) chatNf = true;
          if (!comando && !chatNf) return;
          console.log('${PREFIXO}' + JSON.stringify({
            id: sid(msg.id) || String((msg.id && msg.id.id) || ''), chatId, isGroup, fromMe, autor, tel, nf: chatNf,
            nome: msg.notifyName || (msg.senderObj && (msg.senderObj.pushname || msg.senderObj.name)) || '',
            texto: texto.slice(0, 500), t: msg.t || 0,
          }));
        } catch (e) { /* mensagem estranha: ignora */ }
      });
      return 'ok';
    })()`;
  }

  async function garantirEscuta() {
    const bot = cfgBot();
    if (!bot.ativo || bot.contaId == null) return;
    const view = getView(bot.contaId);
    if (!view) return;
    try {
      await injetarWaJs(view.webContents);
      const r = await view.webContents.executeJavaScript(scriptEscuta(bot.gatilho, nfAlvos(bot)), true);
      if (r === 'ok') { escutando.add(bot.contaId); registrar({ tipo: 'sistema', msg: `Escuta instalada na conta ${bot.contaId}` }); }
      else if (r === 'sem-wpp') escutando.delete(bot.contaId);
      if (r === 'ok' || r === 'ja') resolverIds().catch(() => {});
    } catch { escutando.delete(bot.contaId); }
  }

  /** Liga o serviço a uma conta (BrowserView): chamado quando a view é criada. */
  function anexar(contaId, wc) {
    wc.on('console-message', (...args) => {
      const msg = typeof args[2] === 'string' ? args[2] : (args[0] && args[0].message) || '';
      if (!msg.startsWith(PREFIXO)) return;
      let p;
      try { p = JSON.parse(msg.slice(PREFIXO.length)); } catch { return; }
      const bot = cfgBot();
      if (!bot.ativo || contaId !== bot.contaId) return;
      fila = fila.then(() => processar(contaId, p)).catch((e) => registrar({ tipo: 'erro', msg: String(e && e.message || e) }));
    });
    wc.on('did-start-navigation', () => escutando.delete(contaId)); // página recarregou: a escuta some, o ciclo reinstala
  }

  /* ─── envio ─── */
  /**
   * mencionar = { ids, tel }: marca (@) essa pessoa no grupo. No texto, "{{MENCAO}}" vira o @ dela; se ela não está
   * no grupo (ou não é grupo), a linha com "{{MENCAO}}" sai da mensagem.
   */
  async function enviarTexto(contaId, chatId, texto, citar, mencionar) {
    const view = getView(contaId);
    if (!view) return { ok: false, motivo: 'conta não encontrada' };
    await injetarWaJs(view.webContents);
    const script = `(async () => {
      const CHAT = ${JSON.stringify(chatId)}, CITA = ${JSON.stringify(citar || null)}, MENC = ${JSON.stringify(mencionar || null)};
      let TEXTO = ${JSON.stringify(texto)};
      if (typeof WPP === 'undefined' || !WPP.isReady) return { ok: false, motivo: 'WhatsApp ainda não carregou' };
      const opc = {};
      if (TEXTO.includes('{{MENCAO}}')) {
        let alvo = null;
        if (MENC && CHAT.endsWith('@g.us')) {
          try {
            const ps = (await WPP.group.getParticipants(CHAT)).map((p) => p.id);
            const ids = MENC.ids || [];
            const d8 = String(MENC.tel || '').slice(-8);
            alvo = ps.find((w) => ids.includes(w.toString()))
              || (d8 ? ps.find((w) => w.toString().endsWith('@c.us') && w.user.slice(-8) === d8) : null) || null;
          } catch (e) { alvo = null; }
        }
        if (alvo) { TEXTO = TEXTO.split('{{MENCAO}}').join('@' + alvo.user); opc.mentionedList = [alvo.toString()]; }
        else TEXTO = TEXTO.split('\\n').filter((l) => !l.includes('{{MENCAO}}')).join('\\n').trim();
      }
      try { await WPP.chat.markIsComposing(CHAT, 1500); } catch (e) { /* só visual */ }
      // conversa privada que ainda não existe (relatório semanal pro privado): cria; grupo nunca é criado
      const CRIAR = !CHAT.endsWith('@g.us');
      let r;
      try {
        r = CITA ? await WPP.chat.sendTextMessage(CHAT, TEXTO, { ...opc, createChat: CRIAR, quotedMsg: CITA })
                 : await WPP.chat.sendTextMessage(CHAT, TEXTO, { ...opc, createChat: CRIAR });
      } catch (e) {
        try { r = await WPP.chat.sendTextMessage(CHAT, TEXTO, { ...opc, createChat: CRIAR }); }
        catch (e2) { return { ok: false, motivo: String((e2 && e2.message) || e2) }; }
      }
      return { ok: true, id: r && r.id ? String(r.id) : null };
    })()`;
    try {
      return await Promise.race([
        view.webContents.executeJavaScript(script, true),
        new Promise((res) => setTimeout(() => res({ ok: false, motivo: 'tempo esgotado' }), 30_000)),
      ]);
    } catch (e) { return { ok: false, motivo: String((e && e.message) || e) }; }
  }

  async function enviarMensagens(contaId, chatId, mensagens, citar, mencionar) {
    let ok = 0;
    for (let i = 0; i < mensagens.length; i++) {
      const r = await enviarTexto(contaId, chatId, mensagens[i], i === 0 ? citar : null, mencionar);
      if (r.ok) ok++; else registrar({ tipo: 'erro', msg: `Falha ao enviar: ${r.motivo}` });
      if (i < mensagens.length - 1) await dorme(1100);
    }
    return ok;
  }

  /* ─── pergunta recebida ─── */
  function lembrarRemetente(p) {
    if (p.fromMe || !p.autor) return;
    const i = remetentes.findIndex((r) => r.autor === p.autor);
    const item = { autor: p.autor, tel: p.tel || null, nome: p.nome || '', chatId: p.chatId, grupo: !!p.isGroup, quando: new Date().toISOString() };
    if (i >= 0) remetentes.splice(i, 1);
    remetentes.unshift(item);
    if (remetentes.length > 30) remetentes.pop();
  }
  function dentroDoLimite(chatId) {
    const t = Date.now();
    const lista = (respostas.get(chatId) || []).filter((x) => t - x < 60_000);
    if (lista.length >= LIMITE_POR_MIN) { respostas.set(chatId, lista); return false; }
    lista.push(t); respostas.set(chatId, lista);
    return true;
  }

  async function processar(contaId, p) {
    const bot = cfgBot();
    if (!p || !p.id || vistos.has(p.id)) return;
    vistos.add(p.id);
    if (vistos.size > 1000) vistos.delete(vistos.values().next().value);
    const cmd = extrairComando(p.texto, bot.gatilho);
    if (p.t && Date.now() / 1000 - p.t > IDADE_MAX_S) return;
    if (cmd === null) {
      if (p.nf && ehChatNf(bot, p)) await processarNf(contaId, p);
      return;
    }
    lembrarRemetente(p);
    const quem = p.nome || p.tel || p.autor;
    // sem telefone na mensagem e há número digitado ainda sem ID: tenta vincular agora e confere de novo
    if (!autorizado(bot, p) && !p.tel && !p.fromMe && bot.numeros.some((n) => n.tel && !(n.ids || []).length)) await resolverIds({ forcar: true });
    if (!autorizado(bot, p)) { registrar({ tipo: 'negado', de: quem, texto: p.texto.slice(0, 120) }); return; }
    if (!dentroDoLimite(p.chatId)) { registrar({ tipo: 'limite', de: quem }); return; }
    const t0 = Date.now();
    const r = await executor().responder(cmd);
    const enviadas = await enviarMensagens(contaId, p.chatId, r.mensagens, p.id);
    if (r.intent.tipo === 'desconhecido') anotarNaoEntendida(cmd, quem);
    registrar({ tipo: 'pergunta', de: quem, grupo: p.isGroup, texto: p.texto.slice(0, 200), intencao: r.intent.tipo + (r.intent.aprendida ? ' 🧠' : ''), mensagens: r.mensagens.length, enviadas, ms: Date.now() - t0, erro: r.erro || null });
  }

  /** Chat ligado na NF do bloco: mensagem com número de bloco → tem NF / sem NF. Sem bloco na mensagem, fica quieto. */
  // "chat|bloco" → quando respondeu. Pergunta repetida do mesmo bloco no mesmo chat dentro do intervalo fica sem resposta
  // (a turma discute "tem nota?" e repete o número várias vezes). Só em memória: reiniciar o app zera.
  const nfRespondidos = new Map();
  async function processarNf(contaId, p) {
    const quem = p.nome || p.tel || p.autor;
    const t0 = Date.now();
    const janela = cfgBot().nf.intervaloMin * 60_000;
    const chave = (b) => `${p.chatId}|${b.id_interno}`;
    const agora = Date.now();
    for (const [k, t] of nfRespondidos) if (agora - t >= janela) nfRespondidos.delete(k);
    let r;
    try { r = await nf().responder(p.texto, { pular: janela > 0 ? (b) => nfRespondidos.has(chave(b)) : undefined }); }
    catch (e) { registrar({ tipo: 'erro', msg: `NF do bloco: ${String(e.message || e).slice(0, 120)}` }); return; }
    if (!r) return; // não falou de bloco
    if (!r.blocos.length) {
      registrar({ tipo: 'nf', de: quem, grupo: p.isGroup, texto: p.texto.slice(0, 120), blocos: r.repetidos.map((b) => b.id_interno).join(', '), repetido: true });
      return;
    }
    if (!dentroDoLimite(p.chatId)) { registrar({ tipo: 'limite', de: quem }); return; }
    // bloco sem NF ou sem marcação → marca o fiscal no grupo (se configurado e estiver no grupo)
    const fiscal = cfgBot().nf.fiscal;
    const avisarFiscal = r.alerta && p.isGroup && (fiscal.tel || fiscal.ids.length > 0);
    const texto = avisarFiscal ? `${r.mensagem}\n\n👀 {{MENCAO}} confere a nota, por favor` : r.mensagem;
    const enviadas = await enviarMensagens(contaId, p.chatId, [texto], p.id, avisarFiscal ? fiscal : null);
    if (enviadas) r.blocos.forEach((b) => nfRespondidos.set(chave(b), Date.now()));
    registrar({ tipo: 'nf', de: quem, grupo: p.isGroup, texto: p.texto.slice(0, 120), blocos: r.blocos.map((b) => b.id_interno).join(', '), enviadas, ms: Date.now() - t0 });
  }

  /** Aba 🤖: testa a NF com uma mensagem colada (não envia nada). */
  async function testarNf(texto) {
    const cands = nf().candidatos(texto);
    const r = await nf().responder(texto);
    return { candidatos: cands, resposta: r ? r.mensagem : null };
  }

  /* ─── aprender frases (aba 🤖) ─── */
  /** Guarda a pergunta que o bot não entendeu (mesma frase de novo só soma "vezes"). */
  function anotarNaoEntendida(texto, de) {
    const t = String(texto || '').trim();
    if (!t) return;
    const bot = cfgBot();
    const lista = bot.naoEntendidas;
    const i = lista.findIndex((x) => norm(x.texto) === norm(t));
    const item = i >= 0 ? lista.splice(i, 1)[0] : { texto: t.slice(0, 200), vezes: 0 };
    item.vezes += 1; item.de = String(de || '').slice(0, 60); item.quando = new Date().toISOString();
    lista.unshift(item);
    if (lista.length > 50) lista.length = 50;
    salvar();
  }

  /** Ensina: "esta frase" significa "este tipo". Some da lista de não entendidas tudo que essa frase já resolve. */
  function ensinar({ frase, tipo }) {
    const f = String(frase || '').trim().slice(0, 120);
    if (!TIPOS[tipo]) throw new Error('Escolha o que a frase quer dizer.');
    if (f.length < 2) throw new Error('Frase vazia.');
    const bot = cfgBot();
    const i = bot.aprendidas.findIndex((x) => norm(x.frase) === norm(f));
    if (i >= 0) bot.aprendidas[i].tipo = tipo;
    else bot.aprendidas.unshift({ frase: f, tipo, criadaEm: new Date().toISOString() });
    bot.naoEntendidas = bot.naoEntendidas.filter((x) => norm(x.texto) !== norm(f) && !casar(x.texto, [{ frase: f, tipo }]));
    salvar();
    registrar({ tipo: 'sistema', msg: `Aprendeu: “${f}” → ${TIPOS[tipo]}` });
    return bot;
  }
  function ignorarNaoEntendida(texto) {
    const bot = cfgBot();
    bot.naoEntendidas = bot.naoEntendidas.filter((x) => norm(x.texto) !== norm(texto));
    salvar();
    return bot;
  }
  function esquecer(frase) {
    const bot = cfgBot();
    bot.aprendidas = bot.aprendidas.filter((x) => norm(x.frase) !== norm(frase));
    salvar();
    return bot;
  }

  /* ─── relatório semanal automático ─── */
  async function rodarSemanal(agora = new Date()) {
    const bot = cfgBot();
    if (!bot.agenda.destino) throw new Error('Escolha o grupo de destino do relatório semanal.');
    const periodo = interpretarPeriodo('semana passada', agora);
    const mensagens = await executor().relatorio({ tipo: 'relatorio', modo: 'completo', periodo });
    const enviadas = await enviarMensagens(bot.contaId, bot.agenda.destino.jid, mensagens, null);
    registrar({ tipo: 'semanal', destino: bot.agenda.destino.nome, mensagens: mensagens.length, enviadas });
    return { mensagens: mensagens.length, enviadas };
  }

  /* ─── checagem diária de saúde ─── */
  /** `enviar`: manda pro destino configurado. `forcar`: manda mesmo sem problemas (botão "enviar agora"). */
  async function rodarSaude({ enviar = true, forcar = false } = {}) {
    const bot = cfgBot();
    const r = await executor().saude();
    if (!enviar) return { temProblema: r.temProblema, mensagens: r.mensagens, enviadas: 0 };
    if (!bot.saude.destino) throw new Error('Escolha o destino da checagem diária.');
    if (!r.temProblema && bot.saude.soComProblema && !forcar) {
      registrar({ tipo: 'saude', destino: bot.saude.destino.nome, msg: 'tudo certo, nada enviado' });
      return { temProblema: false, mensagens: r.mensagens, enviadas: 0 };
    }
    const enviadas = await enviarMensagens(bot.contaId, bot.saude.destino.jid, r.mensagens, null);
    registrar({ tipo: 'saude', destino: bot.saude.destino.nome, msg: r.temProblema ? 'pontos de atenção enviados' : 'tudo certo, enviado', mensagens: r.mensagens.length, enviadas });
    return { temProblema: r.temProblema, mensagens: r.mensagens, enviadas };
  }

  async function tick() {
    const bot = cfgBot();
    if (!bot.ativo) return;
    const agora = new Date();
    if (deveRodar(bot.agenda, agora)) {
      bot.agenda.ultimoEnvio = agora.toISOString(); // marca antes: se falhar, não fica tentando de minuto em minuto
      salvar();
      try { await rodarSemanal(); } catch (e) { registrar({ tipo: 'erro', msg: `Relatório semanal: ${e.message}` }); }
    }
    if (deveRodarDiario(bot.saude, agora)) {
      bot.saude.ultimoEnvio = agora.toISOString();
      salvar();
      try { await rodarSaude(); } catch (e) { registrar({ tipo: 'erro', msg: `Checagem diária: ${e.message}` }); }
    }
  }

  /* ─── API para a tela ─── */
  /** Lista conversas da conta direto da página do WhatsApp: 'grupos' ou 'contatos' (conversas privadas, com o ID e o telefone). */
  async function listarConversas(contaId, tipo) {
    const view = getView(contaId);
    if (!view) return { erro: 'Conta não encontrada.' };
    await injetarWaJs(view.webContents);
    try {
      return await view.webContents.executeJavaScript(`(async () => {
        const dorme = (ms) => new Promise((r) => setTimeout(r, ms));
        for (let i = 0; i < 25; i++) { if (typeof WPP !== 'undefined' && WPP.isReady) break; await dorme(400); }
        if (typeof WPP === 'undefined' || !WPP.isReady) return { erro: 'O WhatsApp ainda não carregou nesta conta. Abra a conta, espere as conversas aparecerem e tente de novo.' };
        const sid = (w) => (w && (w._serialized || (typeof w === 'string' ? w : null))) || null;
        const grupo = ${tipo === 'grupos'};
        let chats = [];
        for (let i = 0; i < 15; i++) {
          chats = await (grupo ? WPP.chat.list({ onlyGroups: true }) : WPP.chat.list({ onlyUsers: true }));
          if (chats.length) break;
          await dorme(600);
        }
        const nomeDe = (c) => String(c.name || c.formattedTitle || (c.groupMetadata && c.groupMetadata.subject) || (c.contact && (c.contact.name || c.contact.pushname)) || '').trim();
        const saida = [];
        for (const c of chats) {
          const jid = sid(c.id);
          if (!jid) continue;
          if (grupo) { if (!jid.endsWith('@g.us')) continue; saida.push({ jid, nome: nomeDe(c) }); continue; }
          if (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.includes('status@')) continue;
          let tel = jid.endsWith('@c.us') ? jid.split('@')[0] : null;
          if (!tel && jid.endsWith('@lid')) {
            try { const w = WPP.contact.getPhoneNumber ? await WPP.contact.getPhoneNumber(jid) : null; tel = w ? String(sid(w) || w).split('@')[0] : null; } catch (e) { /* sem telefone */ }
          }
          saida.push({ jid, nome: nomeDe(c), tel });
        }
        const lista = saida.filter((x) => x.nome || x.tel).map((x) => ({ ...x, nome: x.nome || (x.tel ? '+' + x.tel : x.jid) }));
        lista.sort((a, b) => a.nome.localeCompare(b.nome));
        return grupo ? { grupos: lista } : { contatos: lista.slice(0, 600) };
      })()`, true);
    } catch (e) { return { erro: String((e && e.message) || e) }; }
  }
  const listarGrupos = (contaId) => listarConversas(contaId, 'grupos');
  const listarContatos = (contaId) => listarConversas(contaId, 'contatos');

  /* ─── número digitado → ID (@lid) do WhatsApp ───
     Quem escreve nos grupos chega só com o ID (@lid); o telefone nem sempre vem. Então, ao liberar um número
     digitado, pergunto ao WhatsApp qual é o ID dele e guardo junto: a pessoa já fica liberada antes de escrever. */
  const tentouEm = new Map();   // tel -> instante da última tentativa (não insistir a cada ciclo)
  let resolvendo = null;

  function variantesTel(tel) {
    const v = [tel];
    // celular BR: o WhatsApp antigo guarda sem o 9 depois do DDD (55 + DDD + 9 + 8 dígitos)
    if (/^55\d{2}9\d{8}$/.test(tel)) v.push(tel.slice(0, 4) + tel.slice(5));
    return v;
  }

  async function resolverIds({ forcar = false } = {}) {
    if (resolvendo) return resolvendo;
    const bot = cfgBot();
    const agora = Date.now();
    // números liberados + privados da NF do bloco digitados pelo telefone
    const alvos = [...bot.numeros, ...bot.nf.chats.filter((c) => c.tel), ...(bot.nf.fiscal.tel ? [bot.nf.fiscal] : [])];
    const pendentes = alvos.filter((n) => n.tel && !(n.ids || []).length && (forcar || agora - (tentouEm.get(n.tel) || 0) > 5 * 60_000));
    if (!pendentes.length || bot.contaId == null) return 0;
    const view = getView(bot.contaId);
    if (!view) return 0;
    resolvendo = (async () => {
      try {
        await injetarWaJs(view.webContents);
        pendentes.forEach((n) => tentouEm.set(n.tel, Date.now()));
        const entrada = [...new Map(pendentes.map((n) => [n.tel, { tel: n.tel, v: variantesTel(n.tel) }])).values()];
        const r = await view.webContents.executeJavaScript(`(async () => {
          if (typeof WPP === 'undefined' || !WPP.isReady) return null;
          const sid = (w) => (w && (w._serialized || (typeof w === 'string' ? w : null))) || null;
          const saida = {};
          for (const it of ${JSON.stringify(entrada)}) {
            const ids = [];
            for (const t of it.v) {
              const wid = t + '@c.us';
              try { if (WPP.contact.getCurrentLid) { const l = sid(await WPP.contact.getCurrentLid(wid)); if (l) ids.push(l); } } catch (e) { /* tenta o servidor */ }
              if (!ids.length) {
                try { const q = await WPP.contact.queryExists(wid); if (q) { if (q.lid) ids.push(sid(q.lid)); if (q.wid) ids.push(sid(q.wid)); } } catch (e) { /* número sem WhatsApp */ }
              }
              if (ids.length) break;
            }
            saida[it.tel] = [...new Set(ids.filter(Boolean))];
          }
          return saida;
        })()`, true);
        if (!r) return 0;
        let n = 0;
        for (const num of alvos) {
          const achados = r[num.tel];
          if (achados && achados.length) { num.ids = [...new Set([...(num.ids || []), ...achados])]; n++; }
        }
        if (n) {
          salvar();
          registrar({ tipo: 'sistema', msg: `ID do WhatsApp vinculado a ${n} número(s)` });
          garantirEscuta(); // a escuta passa a reconhecer o ID novo da NF do bloco
        }
        return n;
      } catch { return 0; } finally { resolvendo = null; }
    })();
    return resolvendo;
  }

  async function testar(texto) {
    const bot = cfgBot();
    const cmd = extrairComando(texto, bot.gatilho);
    return executor().responder(cmd === null ? texto : cmd);
  }

  function definirConfig(novo) {
    const c = getCfg();
    const atual = cfgBot();
    const proximo = normalizarConfig({
      ...novo,
      agenda: { ...(novo && novo.agenda), ultimoEnvio: atual.agenda.ultimoEnvio },
      saude: { ...(novo && novo.saude), ultimoEnvio: atual.saude.ultimoEnvio },
      // frases ensinadas mudam por botão próprio (ensinar/esquecer): o "Salvar" da tela nunca as sobrescreve
      aprendidas: atual.aprendidas,
      naoEntendidas: atual.naoEntendidas,
      // token do Trello em branco na tela = mantém o salvo (a tela não mostra o token de volta)
      nf: { ...(novo && novo.nf), trelloToken: (novo && novo.nf && novo.nf.trelloToken) || atual.nf.trelloToken },
    }, c.contas || [], c.ativa);
    // mexeu na agenda (ligou, trocou dia/hora/destino): não dispara um envio atrasado da ocorrência que já passou
    const a = atual.agenda, n = proximo.agenda;
    if (a.ativa !== n.ativa || a.dia !== n.dia || a.hora !== n.hora || (a.destino && a.destino.jid) !== (n.destino && n.destino.jid)) n.ultimoEnvio = new Date().toISOString();
    const sa = atual.saude, sn = proximo.saude;
    if (sa.ativa !== sn.ativa || sa.hora !== sn.hora || (sa.destino && sa.destino.jid) !== (sn.destino && sn.destino.jid)) sn.ultimoEnvio = new Date().toISOString();
    c.bot = proximo;
    salvar();
    escutando.delete(proximo.contaId);
    garantirEscuta();
    resolverIds({ forcar: true }).catch(() => {}); // vincula o ID dos números recém-liberados
    return proximo;
  }

  function adicionarNumero({ nome, tel, ids }) {
    const bot = cfgBot();
    const t = normalizarTelefone(tel);
    const existente = bot.numeros.find((n) => (t && n.tel === t) || (ids || []).some((i) => n.ids.includes(i)));
    if (existente) {
      existente.ids = [...new Set([...(existente.ids || []), ...(ids || [])])];
      if (t && !existente.tel) existente.tel = t;
      if (nome && !existente.nome) existente.nome = nome;
    } else bot.numeros.push({ nome: nome || '', tel: t, ids: ids || [] });
    salvar();
    return bot;
  }

  function iniciar() {
    pararTimers();
    timers = [setInterval(() => garantirEscuta(), 20_000), setInterval(() => tick(), 60_000)];
    setTimeout(() => garantirEscuta(), 6_000);
  }
  function pararTimers() { timers.forEach(clearInterval); timers = []; }

  return {
    iniciar, parar: pararTimers, anexar, testar, listarGrupos, listarContatos, definirConfig, adicionarNumero,
    ensinar, ignorarNaoEntendida, esquecer, testarNf,
    vincularIds: () => resolverIds({ forcar: true }),
    getConfig: () => cfgBot(),
    remetentes: () => remetentes.slice(),
    log: () => logs.slice(),
    status: () => ({ ativo: cfgBot().ativo, escutando: escutando.has(cfgBot().contaId) }),
    semanalAgora: () => rodarSemanal(),
    saudeAgora: (opcoes) => rodarSaude(opcoes),
  };
}

module.exports = { criarServico, normalizarConfig, lerBackup };
