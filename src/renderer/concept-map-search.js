// Ricerca nel testo delle note della concept map.
// Lavora su una versione leggibile di ogni riga (senza sintassi markdown), così le citazioni
// mostrano quello che si vede nella nota.

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Markdown che può stare fra due parole di una frase senza interromperla: **, _, [testo](url), [[nota|alias]]
const MARKUP_GAP = '(?:\\]\\([^)\\n]*\\)|\\[\\[[^\\]|\\n]*\\||<[^<>\\n]*>|[*_~`=\\\\\\[\\]])*';

// Regex usata sia qui sia nella barra di ricerca del documento: devono trovare le stesse cose
function buildSearchRegex(query) {
  const source = query
    .split(/([^\S\n]+)/)
    .map(part => {
      if (!part) return '';
      if (/^\s+$/.test(part)) return `${MARKUP_GAP}[^\\S\\n]+${MARKUP_GAP}`;
      return escapeRegExp(part).replace(/['’]/g, "['’]");
    })
    .join('');
  return new RegExp(source, 'gi');
}

function toPlainText(rawLine) {
  let line = rawLine
    .replace(/^\s*(?:>\s?)+/, '')
    .replace(/^\s*\[![^\]]*\]/, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/!\[(?:[^[\]]|\[[^[\]]*\])*\]\((?:[^()]|\([^()]*\))+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target)
    .replace(/<\/?[a-z!][^>]*>/gi, '')
    .replace(/\$\$[^$]+\$\$|\$(?=\S)[^$]*\S\$(?!\d)/g, ' ')
    .replace(/(?<!\\)(?:\*+|`+|~~|==)/g, '')
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '')
    .replace(/\\([^\p{L}\p{N}\s])/gu, '$1');
  if (/^\s*\|.*\|\s*$/.test(line)) line = line.trim().slice(1, -1).split('|').map(c => c.trim()).filter(Boolean).join(' · ');
  return line.replace(/\s+/g, ' ').trim();
}

// Righe con testo leggibile: { plain, raw, offset, isHeading, isTagLine }
function parseNoteLines(content) {
  const lines = [];
  let offset = 0;
  let fence = null;
  let inMath = false;
  for (const raw of (content || '').split('\n')) {
    const start = offset;
    offset += raw.length + 1;
    const trimmed = raw.trim();
    const fenceMatch = trimmed.match(/^(```|~~~)\s*(\w*)/);
    if (fence) {
      if (trimmed.startsWith(fence.mark)) fence = null;
      else if (!fence.hidden && trimmed) lines.push({ plain: trimmed.replace(/\s+/g, ' '), raw, offset: start });
      continue;
    }
    if (fenceMatch) {
      fence = { mark: fenceMatch[1], hidden: fenceMatch[2].toLowerCase() === 'mermaid' };
      continue;
    }
    if (trimmed.startsWith('$$')) {
      if (inMath || !trimmed.slice(2).includes('$$')) inMath = !inMath;
      continue;
    }
    if (inMath) {
      if (trimmed.endsWith('$$')) inMath = false;
      continue;
    }
    if (!trimmed || /^\|?(?:\s*:?-{2,}:?\s*\|?)+$/.test(trimmed) || /^(?::::\w*|\|\|\|)$/.test(trimmed)) continue;
    const plain = toPlainText(raw);
    if (!plain) continue;
    lines.push({
      plain,
      raw,
      offset: start,
      isHeading: /^\s{0,3}#{1,6}\s/.test(raw),
      isTagLine: raw.includes('[[') && !/[\p{L}\p{N}]/u.test(raw.replace(/\[\[[^\]]*\]\]/g, ''))
    });
  }
  return lines;
}

const QUOTE_BEFORE = 40;
const QUOTE_AFTER = 80;

// Ritaglia la riga attorno alla corrispondenza, senza spezzare le parole
function buildQuote(plain, index, length) {
  let start = Math.max(0, index - QUOTE_BEFORE);
  let end = Math.min(plain.length, index + length + QUOTE_AFTER);
  if (start > 0) {
    const space = plain.indexOf(' ', start);
    start = space !== -1 && space < index ? space + 1 : index;
  }
  if (end < plain.length) {
    const space = plain.lastIndexOf(' ', end);
    end = space > index + length ? space : index + length;
  }
  return {
    before: (start > 0 ? '…' : '') + plain.slice(start, index),
    match: plain.slice(index, index + length),
    after: plain.slice(index + length, end) + (end < plain.length ? '…' : '')
  };
}

// Prima i tag, poi i titoli (e il nome della nota), infine il testo
function searchNotes(nodes, getLines, query) {
  const q = (query || '').trim().toLowerCase();
  if (!q) return [];
  const regex = buildSearchRegex(q);
  const results = [];

  for (const node of nodes) {
    const name = node.name.toLowerCase();
    const tags = (node.tags || []).filter(t => t.toLowerCase().includes(q));
    let count = 0;
    let heading = null;
    let body = null;
    let tagLine = null;

    // Una sola lettera nel testo si troverebbe ovunque
    for (const line of (q.length > 1 ? getLines(node) : [])) {
      const found = Array.from(line.plain.matchAll(regex));
      if (found.length === 0) continue;
      const hit = { line, index: found[0].index, length: found[0][0].length, ordinal: count };
      count += found.length;
      if (line.isHeading) heading = heading || hit;
      else if (line.isTagLine) tagLine = tagLine || hit;
      else body = body || hit;
    }

    let score = 0;
    if (tags.some(t => t.toLowerCase() === q)) score = 6;
    else if (tags.length) score = 5;
    else if (name === q) score = 4;
    else if (heading) score = 3;
    else if (name.includes(q)) score = 2;
    else if (body || tagLine) score = 1;
    if (!score) continue;

    const hit = heading || body || tagLine;
    let target = null;
    if (hit) {
      const inRaw = hit.line.raw.search(buildSearchRegex(q));
      target = { offset: hit.line.offset + Math.max(0, inRaw), ordinal: hit.ordinal, text: hit.line.plain };
    }
    results.push({
      node,
      tags,
      score,
      count,
      isHeading: !!heading,
      quote: hit && hit !== tagLine ? buildQuote(hit.line.plain, hit.index, hit.length) : null,
      target
    });
  }

  return results.sort((a, b) => b.score - a.score || b.count - a.count || a.node.name.localeCompare(b.node.name));
}

module.exports = { buildSearchRegex, toPlainText, parseNoteLines, searchNotes };
