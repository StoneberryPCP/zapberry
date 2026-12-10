// NF do bloco: alguém manda o número do bloco no chat (ex.: "YHYSPF/ 0626 LPD 202 Lapidus") e o bot responde
// se o bloco tem nota fiscal — lido do campo "🧾Tem NF?" do card do bloco no Trello (quadro da produção). Só LÊ o Trello.
const { norm } = require('./texto');

const BOARD = '5dfa6b2016b7374605866841'; // "Fluxo de produção - SBY": só vale card ABERTO neste quadro
                                           // (depois de serrar o card vai pros quadros de Histórico: esses não contam)
const MARCA = '🧾';                        // toda resposta começa com isso (a escuta ignora, pra não responder a si mesmo)
const MAX_BLOCOS = 5;

/**
 * Pedaços da mensagem que podem ser número de bloco.
 * "YHYSPF/ 0626 LPD 202 Lapidus" → YHYSPF, 0626, LPD202 (letras + número separados viram um só).
 */
function candidatos(texto) {
  const orig = String(texto ?? '')
    // número que não é de bloco: hora (08:00, 8h30), data (12/05, 12/05/26) e dinheiro (R$ 150,00)
    .replace(/\b\d{1,2}\s*[:h]\s*\d{2}\b/gi, ' ')
    .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ')
    .replace(/R\$\s*[\d.,]+/gi, ' ');
  const ws = orig.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const out = new Set();
  ws.forEach((w, i) => {
    const W = w.toUpperCase();
    const prox = ws[i + 1] || '';
    if (/^\d+$/.test(W) || (/\d/.test(W) && W.length >= 3)) out.add(W);                   // 1, 01, 951, 0626, S14450, LPD202
    if (/^[A-Z]{2,5}$/i.test(w) && /^\d{2,6}$/.test(prox)) out.add(W + prox);           // LPD 202 → LPD202
    if (/^[A-Z]{3,10}$/.test(w)) out.add(W);                                              // YHYSPF, PPRM (só se veio em MAIÚSCULA)
  });
  return [...out].slice(0, 8);
}

const soAlfa = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// palavras comuns em nome de empresa: não servem pra dizer qual é o cliente ("AMAGRAN BRASIL" × "AG BRASIL")
const GENERICAS = new Set(['brasil', 'stone', 'stones', 'granito', 'granitos', 'granite', 'marmore', 'marmores', 'marble',
  'quartzito', 'pedras', 'rochas', 'mineracao', 'industria', 'comercio', 'ltda', 'group', 'grupo', 'export', 'exportacao']);
/** Palavras que identificam o cliente (4+ letras, sem as genéricas). */
const palavrasCliente = (nome) => norm(nome || '').split(' ').filter((w) => w.length >= 4 && !GENERICAS.has(w));

/** Quanto o bloco combina com a mensagem: cada pedaço achado no número/ID + cliente citado. */
function pontuar(bloco, cands, textoNorm) {
  const num = soAlfa(bloco.numero_bloco);
  const idi = soAlfa(bloco.id_interno);
  // partes do número: "951(130)" → 951 e 130 · "LPD202(0626)" → LPD202 e 0626
  // "1" e "01" são o mesmo número
  const z = (x) => (/^\d+$/.test(x) ? x.replace(/^0+(?=\d)/, '') : x);
  const partes = String(bloco.numero_bloco ?? '').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean).map(z);
  cands = cands.map(z);
  let pts = 0;
  let exato = false;
  const hits = [];
  for (const c of cands) {
    if (idi && c === idi) { pts += 3; exato = true; hits.push(c); }
    // número curto (1–2 caracteres: "12", "01") vale menos que um específico ("PPRM", "951"): em "PPRM 12 Premier"
    // ganha o bloco PPRM, não o bloco 12 do mesmo cliente
    else if ((num && num === c) || partes.includes(c)) { pts += c.length <= 2 ? 1 : 2; exato = true; hits.push(c); } // 951 → 951(130)
    // pedaço do número: só com 4+ caracteres e DENTRO de uma parte ("2604" não casa com "3260(47)")
    else if (c.length >= 4 && partes.some((p) => p.length > c.length && p.includes(c))) { pts += 1; hits.push(c); }
  }
  const cli = palavrasCliente(bloco.clientes?.nome);
  const comCliente = cli.length > 0 && cli.some((w) => new RegExp(`\\b${w}\\b`).test(textoNorm));
  // número de 1–2 dígitos ("1", "01", "12") é comum demais ("chegou 12 chapas"): só vale com o cliente junto ("12 Premier")
  if (!comCliente && hits.length && hits.every((h) => /^\d{1,2}$/.test(h))) return { pts: 0, exato: false, hits: [], comCliente };
  if (comCliente && hits.length) pts += 2; // cliente só conta junto com algum número (senão "Elegant" sozinho responderia)
  return { pts, exato, hits, comCliente };
}

function criarNf({ sb, trello }) {
  let campo = { t: 0, v: null };

  /** Campo "Tem NF?" do quadro (achado pelo nome, guardado 30 min). */
  async function campoNf() {
    if (campo.v && Date.now() - campo.t < 30 * 60_000) return campo.v;
    const lista = await trello(`boards/${BOARD}/customFields`);
    const f = lista.find((x) => /\bnf\b/i.test(norm(x.name)));
    if (!f) throw new Error('campo "Tem NF?" não encontrado no quadro do Trello');
    const opcoes = new Map((f.options || []).map((o) => [o.id, String(o.value?.text || '')]));
    campo = { t: Date.now(), v: { id: f.id, tipo: f.type, opcoes } };
    return campo.v;
  }

  /** Cards abertos no quadro da produção (1 consulta, guardada 2 min). */
  let cards = { t: 0, v: null };
  async function cardsProducao() {
    if (cards.v && Date.now() - cards.t < 2 * 60_000) return cards.v;
    const lista = await trello(`boards/${BOARD}/cards?fields=name,closed&filter=open`);
    cards = { t: Date.now(), v: lista.filter((c) => !c.closed) };
    return cards.v;
  }

  /** 'sim' | 'nao' | 'vazio' (campo sem marcar) */
  async function nfDoBloco(bloco) {
    const f = await campoNf();
    const itens = await trello(`cards/${bloco._card}/customFieldItems`);
    const it = itens.find((x) => x.idCustomField === f.id);
    if (!it) return 'vazio';
    if (f.tipo === 'checkbox') return it.value?.checked === 'true' ? 'sim' : 'nao';
    const txt = f.opcoes.get(it.idValue) || '';
    if (/✅|✔|sim|tem/i.test(txt)) return 'sim';
    return txt ? 'nao' : 'vazio'; // ❌ ou qualquer outra opção marcada
  }

  /**
   * Blocos citados na mensagem (os de maior pontuação), procurados nos títulos dos cards ABERTOS do quadro da produção
   * — é lá que fica o número novo que o cliente passa ("951(130)"), mesmo quando o cadastro do sistema não tem.
   * Vazio = a mensagem não fala de bloco da produção: o bot fica quieto.
   */
  async function acharBlocos(texto) {
    const cands = candidatos(texto);
    if (!cands.length) return [];
    const blocos = (await cardsProducao()).map(blocoDoCard).filter(Boolean);
    const tn = norm(texto);
    const avaliados = blocos.map((b) => ({ b, ...pontuar(b, cands, tn) }));
    // a mensagem cita um cliente (ex.: "2604 Amagran"): só valem blocos desse cliente — bloco de outro cliente com
    // número parecido nunca entra. Se o bloco do cliente não está na produção (já foi pro histórico), fica quieto.
    const citouCliente = avaliados.some((x) => x.comCliente);
    const todos = avaliados.filter((x) => x.pts > 0 && (!citouCliente || x.comCliente));
    // pedaço solto achado no meio do número (ex.: "0626") só vale se for de UM bloco só; senão precisa do cliente,
    // de 2 pedaços ou do número exato
    const fortes = todos.filter((x) => x.exato || x.pts >= 2);
    const pont = fortes.length ? fortes : (todos.length === 1 && cands.some((c) => c.length >= 4) ? todos : []);
    if (!pont.length) return [];
    const max = Math.max(...pont.map((x) => x.pts));
    const topo = pont.filter((x) => x.pts === max);
    // Empate: só responde se cada bloco foi citado por um número diferente ("S14450 e S14459").
    // O mesmo número servindo a vários blocos ("01" de dois clientes) é ambíguo → quieto.
    // Exceção: o cliente veio na mensagem e todos são dele (ex.: dois blocos "01" da STONEBERRY) → responde todos.
    if (topo.length > 1 && !topo.every((x) => x.comCliente)) {
      const usados = new Set();
      for (const x of topo) {
        if (x.hits.some((h) => usados.has(h))) return [];
        x.hits.forEach((h) => usados.add(h));
      }
    }
    return topo.slice(0, MAX_BLOCOS).map((x) => x.b);
  }

  const LINHA_NF = { sim: '✅ *Tem NF*', nao: '❌ *Sem NF*', vazio: '⚪ NF não marcada no Trello' };

  /**
   * Mensagem → resposta pronta, ou null quando não achou bloco da produção (não responde).
   * pular(bloco) = true tira o bloco da resposta (já respondido há pouco nesse chat). Se todos saem: { blocos: [], repetidos }.
   */
  async function responder(texto, { pular } = {}) {
    const achados = await acharBlocos(texto);
    if (!achados.length) return null;
    const blocos = pular ? achados.filter((b) => !pular(b)) : achados;
    if (!blocos.length) return { blocos: [], repetidos: achados, mensagem: null };
    const partes = [];
    let alerta = false; // algum bloco sem NF ou sem marcação → avisar o fiscal
    for (const b of blocos) {
      let nf;
      try { nf = await nfDoBloco(b); } catch (e) { partes.push(`${cabecalho(b)}\n⚠️ Não consegui ler o Trello agora (${String(e.message || e).slice(0, 60)})`); continue; }
      partes.push(`${cabecalho(b)}\n${LINHA_NF[nf]}`);
      if (nf !== 'sim') alerta = true;
    }
    return { blocos, alerta, mensagem: `${MARCA} ${partes.join('\n\n')}` };
  }

  return { responder, candidatos, acharBlocos, nfDoBloco };
}

/** "BL S14459 - 951(130) - QUARTZITO SEPHORA - ELEGANT STONES" → bloco. Card fora desse formato não é de bloco. */
function blocoDoCard(c) {
  const m = String(c.name || '').match(/^\s*BL\s+([A-Za-z0-9]+)\s*-\s*(.+?)\s*-\s*(.+?)\s*-\s*(.+?)\s*$/i);
  if (!m) return null;
  return { id_interno: m[1].toUpperCase(), numero_bloco: m[2], materiais: { nome: m[3] }, clientes: { nome: m[4] }, _card: c.id };
}

function cabecalho(b) {
  return [`*${b.id_interno || '—'}*`, b.numero_bloco, b.materiais?.nome, b.clientes?.nome].filter(Boolean).join(' · ');
}

module.exports = { criarNf, candidatos, pontuar, MARCA, BOARD };
