// NF do bloco: alguém manda o número do bloco no chat (ex.: "YHYSPF/ 0626 LPD 202 Lapidus") e o bot responde
// se o bloco tem nota fiscal — lido do campo "🧾Tem NF?" do card do bloco no Trello. Só LÊ (sistema e Trello).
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
  const orig = String(texto ?? '');
  const ws = orig.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const out = new Set();
  ws.forEach((w, i) => {
    const W = w.toUpperCase();
    const prox = ws[i + 1] || '';
    if (/\d/.test(W) && W.length >= 3 && !/^\d{1,3}$/.test(W)) out.add(W);               // 0626, S14450, LPD202
    if (/^[A-Z]{2,5}$/i.test(w) && /^\d{2,6}$/.test(prox)) out.add(W + prox);           // LPD 202 → LPD202
    if (/^[A-Z]{5,10}$/.test(w)) out.add(W);                                              // YHYSPF (só se veio em MAIÚSCULA)
  });
  return [...out].slice(0, 8);
}

const soAlfa = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Quanto o bloco combina com a mensagem: cada pedaço achado no número/ID + cliente citado. */
function pontuar(bloco, cands, textoNorm) {
  const num = soAlfa(bloco.numero_bloco);
  const idi = soAlfa(bloco.id_interno);
  let pts = 0;
  let exato = false;
  for (const c of cands) {
    if (idi && c === idi) { pts += 3; exato = true; }
    else if (num && num === c) { pts += 2; exato = true; }
    else if (num && num.includes(c)) pts += 1;
  }
  const cli = norm(bloco.clientes?.nome || '').split(' ').filter((w) => w.length >= 4);
  if (cli.length && cli.some((w) => new RegExp(`\\b${w}\\b`).test(textoNorm))) pts += 2;
  return { pts, exato };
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

  /** Card do bloco no quadro da produção (o vinculado no sistema, se ainda estiver lá; senão pelo ID interno no título). */
  function cardDo(bloco, abertos) {
    if (bloco.trello_card_id && abertos.some((c) => c.id === bloco.trello_card_id)) return bloco.trello_card_id;
    if (!bloco.id_interno) return null;
    const re = new RegExp(`(^|[^A-Za-z0-9])${bloco.id_interno.replace(/[^A-Za-z0-9]/g, '')}([^0-9]|$)`, 'i');
    return abertos.find((c) => re.test(c.name))?.id ?? null;
  }

  /** 'sim' | 'nao' | 'vazio' (campo sem marcar) */
  async function nfDoBloco(bloco) {
    const card = bloco._card;
    const f = await campoNf();
    const itens = await trello(`cards/${card}/customFieldItems`);
    const it = itens.find((x) => x.idCustomField === f.id);
    if (!it) return 'vazio';
    if (f.tipo === 'checkbox') return it.value?.checked === 'true' ? 'sim' : 'nao';
    const txt = f.opcoes.get(it.idValue) || '';
    if (/✅|✔|sim|tem/i.test(txt)) return 'sim';
    return txt ? 'nao' : 'vazio'; // ❌ ou qualquer outra opção marcada
  }

  /** Blocos citados na mensagem (os de maior pontuação). Vazio = a mensagem não fala de bloco: o bot fica quieto. */
  async function acharBlocos(texto) {
    const cands = candidatos(texto);
    if (!cands.length) return [];
    const ors = [];
    for (const c of cands) { ors.push(`numero_bloco.ilike.*${c}*`); ors.push(`id_interno.ilike.${c}`); }
    const rows = await sb('blocos_patio?select=id_interno,numero_bloco,trello_card_id,finalizado,created_at,clientes(nome),materiais(nome)'
      + `&or=(${encodeURIComponent(ors.join(','))})&order=created_at.desc&limit=40`);
    // só blocos com card aberto no quadro da produção (o histórico não conta)
    const abertos = await cardsProducao();
    const naProducao = rows.map((b) => ({ ...b, _card: cardDo(b, abertos) })).filter((b) => b._card);
    const tn = norm(texto);
    const todos = naProducao.map((b) => ({ b, ...pontuar(b, cands, tn) })).filter((x) => x.pts > 0);
    // pedaço solto achado no meio do número (ex.: "0626") só vale se for de UM bloco só; senão precisa do cliente,
    // de 2 pedaços ou do número exato
    const fortes = todos.filter((x) => x.exato || x.pts >= 2);
    const pont = fortes.length ? fortes : (todos.length === 1 && cands.some((c) => c.length >= 4) ? todos : []);
    if (!pont.length) return [];
    const max = Math.max(...pont.map((x) => x.pts));
    return pont.filter((x) => x.pts === max).slice(0, MAX_BLOCOS).map((x) => x.b);
  }

  const LINHA_NF = { sim: '✅ *Tem NF*', nao: '❌ *Sem NF*', vazio: '⚪ NF não marcada no Trello' };

  /** Mensagem → resposta pronta, ou null quando não achou bloco da produção (não responde). */
  async function responder(texto) {
    const blocos = await acharBlocos(texto);
    if (!blocos.length) return null;
    const partes = [];
    for (const b of blocos) {
      let nf;
      try { nf = await nfDoBloco(b); } catch (e) { partes.push(`${cabecalho(b)}\n⚠️ Não consegui ler o Trello agora (${String(e.message || e).slice(0, 60)})`); continue; }
      partes.push(`${cabecalho(b)}\n${LINHA_NF[nf]}`);
    }
    return { blocos, mensagem: `${MARCA} ${partes.join('\n\n')}` };
  }

  return { responder, candidatos, acharBlocos, nfDoBloco };
}

function cabecalho(b) {
  return [`*${b.id_interno || '—'}*`, b.numero_bloco, b.clientes?.nome].filter(Boolean).join(' · ');
}

module.exports = { criarNf, candidatos, pontuar, MARCA, BOARD };
