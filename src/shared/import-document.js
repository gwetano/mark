// Conversione in Markdown dei documenti importati.
// Excel è escluso di proposito: la libreria xlsx usata da markitdown-js ha vulnerabilità note non corrette su npm.
const path = require('path');

const IMPORT_EXTENSIONS = ['pdf', 'docx', 'pptx', 'html'];

async function convertDocumentToMarkdown(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if (!IMPORT_EXTENSIONS.includes(ext)) {
    throw new Error(`.${ext}: formato non supportato / unsupported format`);
  }
  // Caricamento al momento dell'uso per non rallentare l'avvio
  const Markitdown = require('markitdown-js').default;
  const output = await new Markitdown().convert(filePath);
  return output.textContent || output;
}

module.exports = { IMPORT_EXTENSIONS, convertDocumentToMarkdown };
