// Frases ensinadas pelo dono na aba 🤖: "quanto saiu ontem" → Resumo da produção.
// Sem IA: compara a pergunta com os exemplos palavra por palavra (aceita erro de digitação, abreviação e ordem trocada).
// Período ("ontem", "semana passada"…) e máquina continuam sendo lidos da pergunta; nos tipos de cliente,
// o que sobra da frase depois de tirar as palavras do exemplo é o nome do cliente.
const { norm, distancia } = require('./texto');

/** O que cada frase pode significar (chave gravada no config → rótulo na tela). */
const TIPOS = {
  resumo: 'Resumo da produção',
  relatorio: 'Relatório completo',
  paradas: 'Paradas',
  status: 'Status das máquinas',
  serrado: 'Chapas serradas do cliente',
  semserrar: 'Blocos sem serrar do cliente',
  saude: 'Saúde do sistema',
  ajuda: 'Menu de ajuda',
};
const COM_CLIENTE = new Set(['serrado', 'semserrar']);

// palavras que não dizem nada sobre a intenção
const VAZIAS = new Set(['em', 'o', 'a', 'os', 'as', 'de', 'do', 'da', 'dos', 'das', 'no', 'na', 'nos', 'nas', 'pro', 'pra', 'para',
  'e', 'um', 'uma', 'me', 'por', 'favor', 'ai', 'ja', 'ainda', 'que', 'ta', 'tah', 'eh', 'é', 'ne', 'ok', 'oi', 'ola', 'bom', 'dia', 'boa', 'tarde', 'noite']);
// palavras de período: quem decide o período é a pergunta, não o exemplo
const PERIODO = new Set(['hoje', 'hj', 'ontem', 'anteontem', 'semana', 'semanal', 'mes', 'mensal', 'ano', 'passada', 'passado', 'essa', 'esse',
  'esta', 'este', 'nessa', 'nesse', 'nesta', 'neste', 'ultima', 'ultimo', 'ultimas', 'ultimos', 'dias', 'dia', 'atual', 'agora',
  'janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
  'jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez']);

const LIMIAR = 0.75;

/** Duas palavras "são a mesma"? Igual, abreviação (começo da palavra, 3+ letras) ou erro de digitação pequeno. */
function mesmaPalavra(a, b) {
  if (a === b) return true;
  const [c, l] = a.length <= b.length ? [a, b] : [b, a];
  if (c.length >= 3 && l.startsWith(c)) return true;
  const max = l.length >= 6 ? 2 : l.length >= 4 ? 1 : 0;
  return max > 0 && Math.abs(a.length - b.length) <= max && distancia(a, b) <= max;
}

/** Palavras que importam: sem acento, sem as vazias, sem período, sem número/data e sem nome de máquina. */
function palavras(texto, maquinas = []) {
  // "01SKYSTONE" conta também como "skystone"
  const nomesMaq = maquinas.flatMap((m) => [...norm(m).split(' '), ...norm(m).replace(/^\d+\s*/, '').split(' ')]).filter((w) => w.length >= 3);
  return norm(texto).split(' ').filter((w) => w
    && !VAZIAS.has(w) && !PERIODO.has(w)
    && !/^[\d/.-]+$/.test(w)
    && !nomesMaq.some((m) => w.length >= 3 && m.startsWith(w)));
}

/** Nota de 0 a 1 de quanto a pergunta parece o exemplo. */
function nota(exemplo, pergunta, comCliente) {
  if (!exemplo.length || !pergunta.length) return 0;
  const achadasEx = exemplo.filter((e) => pergunta.some((p) => mesmaPalavra(e, p))).length;
  const cobreEx = achadasEx / exemplo.length;
  if (comCliente) return cobreEx; // o que sobra na pergunta é o nome do cliente: não conta contra
  const achadasPerg = pergunta.filter((p) => exemplo.some((e) => mesmaPalavra(e, p))).length;
  return 0.7 * cobreEx + 0.3 * (achadasPerg / pergunta.length);
}

/**
 * Procura a frase ensinada mais parecida com a pergunta (já sem a palavra-chamada).
 * Devolve { item, nota, cliente } ou null.
 */
function casar(pergunta, aprendidas = [], maquinas = []) {
  const p = palavras(pergunta, maquinas);
  let melhor = null;
  for (const item of aprendidas) {
    if (!TIPOS[item.tipo]) continue;
    const ex = palavras(item.frase, maquinas);
    const comCliente = COM_CLIENTE.has(item.tipo);
    const n = nota(ex, p, comCliente);
    if (n >= LIMIAR && (!melhor || n >= melhor.nota)) melhor = { item, nota: n, ex, comCliente };
  }
  if (!melhor) return null;
  let cliente = '';
  if (melhor.comCliente) {
    // nome do cliente = palavras da pergunta que não estão no exemplo (mantém período/máquina fora)
    cliente = norm(pergunta).split(' ')
      .filter((w) => w && !VAZIAS.has(w) && !melhor.ex.some((e) => mesmaPalavra(e, w)))
      .join(' ').trim();
  }
  return { item: melhor.item, nota: melhor.nota, cliente };
}

/** Limpa a lista vinda do config (arquivo editável à mão). */
function normalizarAprendidas(lista) {
  const vistas = new Set();
  return (Array.isArray(lista) ? lista : [])
    .map((x) => ({ frase: String((x && x.frase) || '').trim().slice(0, 120), tipo: String((x && x.tipo) || ''), criadaEm: (x && x.criadaEm) || null }))
    .filter((x) => x.frase && TIPOS[x.tipo] && !vistas.has(norm(x.frase)) && vistas.add(norm(x.frase)))
    .slice(0, 500);
}

function normalizarNaoEntendidas(lista) {
  return (Array.isArray(lista) ? lista : [])
    .map((x) => ({
      texto: String((x && x.texto) || '').trim().slice(0, 200),
      de: String((x && x.de) || '').slice(0, 60),
      quando: (x && x.quando) || null,
      vezes: Math.max(1, Number(x && x.vezes) || 1),
    }))
    .filter((x) => x.texto)
    .slice(0, 50);
}

module.exports = { TIPOS, COM_CLIENTE, casar, palavras, mesmaPalavra, normalizarAprendidas, normalizarNaoEntendidas };
