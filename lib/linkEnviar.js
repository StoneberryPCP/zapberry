// Link zapberry://enviar?text=... (botão "ZapBerry" do sistema Stoneberry).
// O link pode vir de QUALQUER site: aqui só se lê o texto. Nada é enviado sem a pessoa escolher a conversa e clicar em Enviar.
const ESQUEMA = 'zapberry';
const MAX_TEXTO = 8000;

// tira caracteres de controle (menos quebra de linha e tab) e limita o tamanho
const limparTexto = (t) => String(t ?? '')
  .replace(/\r\n?/g, '\n')
  .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
  .slice(0, MAX_TEXTO);

/** Procura o link nos argumentos do programa. Devolve { texto, clip } ou null.
 *  clip = mensagem grande demais para o Windows passar no link: o texto está na área de transferência. */
function lerLink(argv) {
  const bruto = (argv || []).find((a) => typeof a === 'string' && a.toLowerCase().startsWith(`${ESQUEMA}://`));
  if (!bruto) return null;
  let url;
  try { url = new URL(bruto); } catch { return null; }
  if (url.hostname.toLowerCase() !== 'enviar') return null;
  return { texto: limparTexto(url.searchParams.get('text')), clip: url.searchParams.get('clip') === '1' };
}

module.exports = { ESQUEMA, lerLink, limparTexto };
