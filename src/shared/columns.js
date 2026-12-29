// Costrutto a due colonne:
//
//   :::columns
//   contenuto a sinistra
//   |||
//   contenuto a destra
//   :::
//
// Ogni lato accetta qualunque markdown (testo, immagini, tabelle, codice, ...).

const COLUMNS_OPEN_RE = /^ {0,3}:::[ \t]*columns[ \t]*$/i;
const COLUMNS_SPLIT_RE = /^ {0,3}\|\|\|[ \t]*$/;
const COLUMNS_CLOSE_RE = /^ {0,3}:::[ \t]*$/;

const trimBlankLines = (lines) => lines.join('\n').replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '').replace(/^[ \t]+$/, '');

// Legge il costrutto che inizia a lines[start]. Ritorna null se non c'è o non è chiuso.
function scanColumns(lines, start = 0) {
  if (!COLUMNS_OPEN_RE.test(lines[start] || '')) return null;
  const sides = [[], []];
  let side = 0;
  let fence = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    // Dentro un blocco di codice i delimitatori sono testo
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1];
      else if (fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null;
    } else if (!fence) {
      if (COLUMNS_CLOSE_RE.test(line)) {
        return {
          left: trimBlankLines(sides[0]),
          right: trimBlankLines(sides[1]),
          raw: lines.slice(start, i + 1).join('\n'),
          next: i + 1
        };
      }
      if (side === 0 && COLUMNS_SPLIT_RE.test(line)) {
        side = 1;
        continue;
      }
    }
    sides[side].push(line);
  }
  return null;
}

// Le righe vuote tengono separati i contenuti anche negli editor che non conoscono il costrutto
function buildColumns(left, right) {
  return `:::columns\n\n${left ? left + '\n\n' : ''}|||\n\n${right ? right + '\n\n' : ''}:::`;
}

const columnsMarkedExtension = {
  name: 'columns',
  level: 'block',
  start(src) {
    const m = src.match(/(^|\n) {0,3}:::[ \t]*columns[ \t]*(?=\n)/i);
    return m ? m.index + m[1].length : undefined;
  },
  tokenizer(src) {
    if (!/^ {0,3}:::/.test(src)) return undefined;
    const found = scanColumns(src.split('\n'), 0);
    if (!found) return undefined;
    const raw = src.length > found.raw.length ? found.raw + '\n' : found.raw;
    return {
      type: 'columns',
      raw,
      columns: [found.left, found.right].map(text => this.lexer.blockTokens(text, []))
    };
  },
  renderer(token) {
    const line = token.sourceLine
      ? ` data-source-line="${token.sourceLine}" data-source-line-end="${token.sourceLine + token.raw.trimEnd().split('\n').length - 1}" data-checkpoint="html"`
      : '';
    const cols = token.columns.map(tokens => `<div class="md-column">${this.parser.parse(tokens)}</div>`).join('');
    return `<div class="md-columns"${line}>${cols}</div>\n`;
  }
};

module.exports = { COLUMNS_OPEN_RE, COLUMNS_CLOSE_RE, scanColumns, buildColumns, columnsMarkedExtension };
