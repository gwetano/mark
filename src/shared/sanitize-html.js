// Ripulisce l'HTML proveniente dalle note prima di inserirlo nella pagina.
// Le finestre hanno accesso a Node: qualunque script eseguito qui avrebbe accesso ai file dell'utente.
const DOMPurify = require('dompurify');

const purifier = DOMPurify(window);

const CONFIG = {
  // Gli iframe remoti (es. video incorporati) restano, ma isolati: vedi l'hook sotto
  ADD_TAGS: ['iframe'],
  ADD_ATTR: ['target', 'allow', 'allowfullscreen', 'frameborder', 'scrolling'],
  FORBID_TAGS: ['form'],
  // Ammette file:, percorsi Windows e schemi di altre app; javascript: resta sempre escluso
  ALLOW_UNKNOWN_PROTOCOLS: true,
  FORCE_BODY: true
};

purifier.addHook('afterSanitizeAttributes', (node) => {
  if (node.nodeName !== 'IFRAME') return;
  if (!/^(https?:)?\/\//i.test((node.getAttribute('src') || '').trim())) {
    node.remove();
    return;
  }
  // Niente allow-popups né allow-top-navigation: una finestra aperta da qui erediterebbe l'accesso a Node
  node.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
});

function sanitizeHtml(html) {
  return purifier.sanitize(html || '', CONFIG);
}

// KaTeX: consente \href e \includegraphics solo verso indirizzi innocui
function isTrustedKatexCommand(context) {
  return !context.protocol || ['http', 'https', 'mailto', 'file', '_relative'].includes(context.protocol);
}

module.exports = { sanitizeHtml, isTrustedKatexCommand };
