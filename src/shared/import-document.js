// Conversione in Markdown dei documenti importati.
// Ogni formato usa solo la libreria che gli serve: un convertitore unico come markitdown-js
// porta con sé OCR, audio, Excel e servizi cloud, che Mark non usa e che hanno vulnerabilità note.
const fs = require('fs');
const path = require('path');

const IMPORT_EXTENSIONS = ['pdf', 'docx', 'pptx', 'html'];

// Le librerie vengono caricate al momento dell'uso per non rallentare l'avvio

function htmlToMarkdown(html) {
  const TurndownService = require('turndown');
  const service = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '*',
    codeBlockStyle: 'fenced',
    emDelimiter: '_'
  });
  service.remove(['title', 'script', 'style', 'noscript']);

  // Tiene solo i link verso pagine e file: scarta javascript:, ancore e percorsi relativi
  service.addRule('link', {
    filter: 'a',
    replacement: (content, node) => {
      const text = content.trim();
      if (!text) return '';
      let url;
      try {
        url = new URL(node.getAttribute('href'));
      } catch (_) {
        return text;
      }
      if (!['http:', 'https:', 'file:'].includes(url.protocol)) return text;
      const title = node.getAttribute('title');
      return `[${text}](${url.href}${title ? ` "${title.replace(/"/g, '\\"')}"` : ''})`;
    }
  });

  // Le immagini incorporate non vengono importate: resta il testo alternativo
  service.addRule('image', {
    filter: 'img',
    replacement: (_content, node) => node.getAttribute('alt') || ''
  });

  return service.turndown(html).trim();
}

async function convertDocx(buffer) {
  const mammoth = require('mammoth');
  const { value } = await mammoth.convertToHtml({ buffer });
  return htmlToMarkdown(value);
}

async function convertPdf(buffer) {
  const pdfjs = require('../../vendor/pdfjs/pdf.js');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false });
  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const { items } = await page.getTextContent();
      let text = '';
      let lastY = null;
      for (const item of items) {
        // Un'altezza diversa nella pagina indica una nuova riga
        if (lastY !== null && lastY !== item.transform[5]) text += '\n';
        text += item.str;
        lastY = item.transform[5];
      }
      pages.push(text);
    }
    return pages.join('\n\n').trim();
  } finally {
    doc.destroy();
  }
}

async function convertPptx(buffer) {
  const JSZip = require('jszip');
  const { DOMParser } = require('@xmldom/xmldom');
  const zip = await JSZip.loadAsync(buffer);
  const readXml = async (name) => {
    const entry = zip.file(name);
    if (!entry) throw new Error(`${name} non trovato / not found`);
    return new DOMParser().parseFromString(await entry.async('string'), 'text/xml');
  };

  const targets = new Map(
    Array.from((await readXml('ppt/_rels/presentation.xml.rels')).getElementsByTagName('Relationship'))
      .map((rel) => [rel.getAttribute('Id'), rel.getAttribute('Target')])
  );
  // L'ordine delle diapositive è quello della presentazione, non quello dei nomi dei file
  const slideIds = Array.from((await readXml('ppt/presentation.xml')).getElementsByTagName('p:sldId'))
    .map((slide) => slide.getAttribute('r:id'));

  const slides = [];
  for (const [index, id] of slideIds.entries()) {
    const xml = await readXml(path.posix.resolve('/ppt', targets.get(id) || '').slice(1));
    const paragraphs = Array.from(xml.getElementsByTagName('a:p'))
      .map((p) => Array.from(p.getElementsByTagName('a:t')).map((t) => t.textContent).join('').trim())
      .filter(Boolean);
    slides.push([`## Slide ${index + 1}`, ...paragraphs].join('\n\n'));
  }
  return slides.join('\n\n');
}

const CONVERTERS = {
  pdf: convertPdf,
  docx: convertDocx,
  pptx: convertPptx,
  html: async (buffer) => htmlToMarkdown(buffer.toString('utf8'))
};

async function convertDocumentToMarkdown(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if (!IMPORT_EXTENSIONS.includes(ext)) {
    throw new Error(`.${ext}: formato non supportato / unsupported format`);
  }
  return CONVERTERS[ext](await fs.promises.readFile(filePath));
}

module.exports = { IMPORT_EXTENSIONS, convertDocumentToMarkdown };
