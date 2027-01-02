// --- CARICAMENTO INIZIALE DEL TEMA E DELLA LINGUA ---
const i18n = require("../shared/i18n.js");
const savedTheme = localStorage.getItem('mark-theme') || 'light'; 
if (savedTheme === 'dark') {
  document.body.classList.add('dark');
} else {
  document.body.classList.remove('dark');
}

// Lingua predefinita: inglese come richiesto
const savedLang = localStorage.getItem('mark.lang') || 'en';
i18n.setLanguage(savedLang);

// ====== IMPORTS ==============================================================
const { ipcRenderer, remote, shell } = require("electron");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { dialog, clipboard } = require("@electron/remote");
let katexLib = null;
try {
  katexLib = require("../../vendor/katex/katex.min.js");
} catch (e) {
  if (typeof window !== "undefined") katexLib = window.katex;
}

const {
  startCollaboration,
  leaveCollaboration,
  generateRoomId,
  getCollabState
} = require("./collaboration.js");
const { buildExportHtml } = require("./html-export.js");
const { COLUMNS_OPEN_RE, COLUMNS_CLOSE_RE, scanColumns, buildColumns, columnsMarkedExtension } = require("../shared/columns.js");
const { IMPORT_EXTENSIONS, convertDocumentToMarkdown } = require("../shared/import-document.js");
const { sanitizeHtml, isTrustedKatexCommand } = require("../shared/sanitize-html.js");
let hiddenMermaidCount = 0;
let mermaidReady = Promise.resolve(); // si risolve quando i diagrammi dell'anteprima sono disegnati
const conceptMapModule = require("./concept-map.js");
const { buildSearchRegex, parseNoteLines, searchNotes } = require("./concept-map-search.js");

let pdfjsLib = null;
try {
  pdfjsLib = require("../../vendor/pdfjs/pdf.js");
  if (pdfjsLib && pdfjsLib.GlobalWorkerOptions) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = path.join(__dirname, "..", "..", "vendor", "pdfjs", "pdf.worker.js");
  }
} catch (e) {
  console.warn("PDF.js loading error:", e);
}

// ====== UTILS PRECOCI ======
function escapeHtml(s) { 
  if (typeof s !== 'string') return String(s);
  return s.replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])); 
}

// ====== NOTIFICHE POP-UP COERENTI & DISSOLVENZA A NUVOLA AL CLICK ======
function getOrCreateNotificationContainer() {
  let container = document.getElementById('notification-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'notification-container';
    document.body.appendChild(container);
  }
  return container;
}

function showNotification(message, type = 'info') {
  const container = getOrCreateNotificationContainer();
  const notification = document.createElement('div');
  notification.className = `cloud-notification ${type}`;

  notification.innerHTML = `<span class="cloud-notification-text">${escapeHtml(message)}</span>`;

  container.appendChild(notification);

  let dismissTimer = null;
  let isDismissed = false;

  function dismiss() {
    if (isDismissed) return;
    isDismissed = true;
    clearTimeout(dismissTimer);
    notification.classList.add('cloud-dismiss');
    setTimeout(() => {
      try { notification.remove(); } catch (_) {}
    }, 320);
  }

  function startAutoDismiss() {
    clearTimeout(dismissTimer);
    dismissTimer = setTimeout(() => {
      dismiss();
    }, 4000);
  }

  startAutoDismiss();

  // Sparisce a nuvola semplicemente cliccandoci sopra (senza trascinare)
  notification.addEventListener('click', (e) => {
    e.stopPropagation();
    dismiss();
  });

  notification.addEventListener('mouseenter', () => {
    clearTimeout(dismissTimer);
  });

  notification.addEventListener('mouseleave', () => {
    if (!isDismissed) startAutoDismiss();
  });
}

// ====== STATO ================================================================
let currentFilePath = null;
let isDirty = false;
let currentFolderPath = null;
let isSyncingScroll = false;
let isRenderingPreview = false;
let activeScrollPane = null;
let activeScrollTimer = null;
let userIsScrollingEditor = false;
let userIsScrollingPreview = false;
let scrollTimeoutEditor = null;
let scrollTimeoutPreview = null;
let currentTabSize = 4;

// ====== AUTO-UPDATE =========================================================
let updateProgressNotification = null;

function showOrUpdateDownloadNotification(message) {
  if (updateProgressNotification && document.body.contains(updateProgressNotification)) {
    const textEl = updateProgressNotification.querySelector('.cloud-notification-text');
    if (textEl) {
      textEl.textContent = message;
      return;
    }
  }
  const container = getOrCreateNotificationContainer();
  const notification = document.createElement('div');
  notification.className = 'cloud-notification info';
  const iconSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>`;
  notification.innerHTML = `
    <div class="cloud-notification-icon">${iconSvg}</div>
    <div class="cloud-notification-text">${escapeHtml(message)}</div>
  `;
  container.appendChild(notification);
  updateProgressNotification = notification;
}

ipcRenderer.on('update-available', (event, info) => {
  const versionStr = info?.version ? ` (v${info.version})` : '';
  const choice = dialog.showMessageBoxSync({
    type: 'question',
    title: i18n.t('dialog_update_available_title'),
    message: i18n.t('dialog_update_available_message', { version: versionStr }),
    detail: i18n.t('dialog_update_available_detail'),
    buttons: [
      i18n.t('dialog_update_download_restart'),
      i18n.t('dialog_update_discard')
    ],
    defaultId: 0,
    cancelId: 1
  });

  if (choice === 0) {
    showOrUpdateDownloadNotification(i18n.t('notif_update_downloading'));
    ipcRenderer.send('start-download-update');
  }
});

ipcRenderer.on('update-download-progress', (event, percent) => {
  showOrUpdateDownloadNotification(i18n.t('notif_update_progress', { percent }));
});

ipcRenderer.on('update-downloaded', () => {
  if (updateProgressNotification) {
    try { updateProgressNotification.remove(); } catch (_) {}
    updateProgressNotification = null;
  }
  showNotification(i18n.t('notif_update_downloaded_restarting'), 'success');
  setTimeout(() => {
    ipcRenderer.send('quit-and-install-update');
  }, 1000);
});

ipcRenderer.on('update-error', (event, errorMsg) => {
  if (updateProgressNotification) {
    try { updateProgressNotification.remove(); } catch (_) {}
    updateProgressNotification = null;
  }
  const choice = dialog.showMessageBoxSync({
    type: 'warning',
    title: i18n.t('dialog_update_error_title'),
    message: i18n.t('dialog_update_error_message', { msg: errorMsg }),
    buttons: [
      i18n.t('dialog_update_open_github'),
      i18n.t('dialog_cancel')
    ],
    defaultId: 0,
    cancelId: 1
  });

  if (choice === 0) {
    shell.openExternal('https://github.com/gwetano/mark/releases/latest');
  }
});

// ====== PLATFORM DETECTION & WINDOW CONTROLS ================================
const platform = ipcRenderer.sendSync('get-platform');
const isMac = platform === 'darwin' || (typeof process !== 'undefined' && process.platform === 'darwin');
document.body.classList.add(`platform-${platform}`);

if (platform !== 'darwin') {
  const minBtn = document.getElementById('win-minimize');
  const maxBtn = document.getElementById('win-maximize');
  const closeBtn = document.getElementById('win-close');

  minBtn?.addEventListener('click', () => ipcRenderer.send('window-minimize'));
  maxBtn?.addEventListener('click', () => ipcRenderer.send('window-maximize'));
  closeBtn?.addEventListener('click', () => ipcRenderer.send('window-close'));

  const setMaximizeState = (isMax) => {
    document.body.classList.toggle('window-maximized', isMax);
    if (maxBtn) {
      const key = isMax ? 'win_restore' : 'win_maximize';
      maxBtn.setAttribute('data-i18n-title', key);
      maxBtn.title = i18n.t(key) || (isMax ? 'Restore' : 'Maximize');
    }
  };

  ipcRenderer.on('window-maximize-changed', (_event, isMax) => {
    setMaximizeState(isMax);
  });

  try {
    const isInitiallyMaximized = ipcRenderer.sendSync('is-window-maximized');
    if (isInitiallyMaximized) {
      setMaximizeState(true);
    }
  } catch (err) { /* noop */ }
}

// ====== GROQ AI (facoltativo) ===============================================
let GROQ_API_KEY = '';
try {
  const envPath = path.join(__dirname, '..', '..', '.env.local');
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    const match = content.match(/^GROQ_API_KEY=(.+)$/m);
    if (match) GROQ_API_KEY = match[1].trim();
  }
} catch (err) { /* noop */ }
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

async function queryGroqAI(selectedText, query) {
  if (!GROQ_API_KEY) { showNotification(i18n.t('notif_groq_key_missing'), 'error'); return null; }
  const prompt = `Selected Text: "${selectedText}"

Query utente: ${query}

Fornisci una risposta utile e precisa basata sul testo selezionato. Se la query non è correlata al testo, fornisci comunque una risposta informativa evitando introduzioni e conclusioni.`;

  try {
    const response = await fetch(GROQ_API_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${GROQ_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 1000,
        temperature: 0.7
      })
    });
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(`API Error: ${errorData.error?.message || response.statusText}`);
    }
    const data = await response.json();
    return data.choices[0]?.message?.content || 'Nessuna risposta ricevuta.';
  } catch (error) {
    console.error('Errore API Groq:', error);
    showNotification(i18n.t('notif_error', { msg: error.message }), 'error');
    return null;
  }
}

// ====== UTILS ================================================================
const SCROLL_DEBOUNCE_DELAY = 200;
function debounce(func, delay) { let timeout; return (...args) => { clearTimeout(timeout); timeout = setTimeout(() => func.apply(this, args), delay); }; }
let searchMatches = []; let currentMatchIndex = -1;
function extToLang(ext) {
  const map = {
    js: 'javascript', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
    py: 'python', ts: 'typescript', tsx: 'tsx', jsx: 'jsx', java: 'java', rs: 'rust',
    go: 'go', rb: 'ruby', php: 'php', cs: 'csharp', swift: 'swift', kt: 'kotlin',
    r: 'r', m: 'objectivec', mm: 'objectivec', sh: 'bash', bash: 'bash', zsh: 'bash',
    ps1: 'powershell', sql: 'sql', html: 'html', css: 'css', scss: 'scss', json: 'json',
    yml: 'yaml', yaml: 'yaml', md: 'markdown', tex: 'latex'
  };
  return map[(ext || '').toLowerCase()] || (ext || '').toLowerCase();
}
function looksLikeImage(p) { return /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(p || ''); }

// ====== TASK LIST UTILS & MARKED RENDERER ====================================
function toggleTaskInMarkdown(markdown, targetIndex, isChecked) {
  const lines = markdown.split('\n');
  let inCodeBlock = false;
  let currentIdx = 0;
  let codeBlockFence = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^(\s*)(`{3,}|~{3,})/);
    if (fenceMatch) {
      const fence = fenceMatch[2];
      if (!inCodeBlock) {
        inCodeBlock = true;
        codeBlockFence = fence[0];
      } else if (line.trim().startsWith(codeBlockFence.repeat(3))) {
        inCodeBlock = false;
      }
      continue;
    }

    if (!inCodeBlock) {
      const taskMatch = line.match(/^((?:[ \t]*>[ \t]*)*[ \t]*(?:[*+-]|\d+[.)])\s+)\[([ xX\-])\](.*)$/);
      if (taskMatch) {
        if (currentIdx === targetIndex) {
          lines[i] = `${taskMatch[1]}[${isChecked ? 'x' : ' '}]${taskMatch[3]}`;
          return lines.join('\n');
        }
        currentIdx++;
      }
    }
  }
  return markdown;
}

let checkboxCount = 0;
const hljsCache = new Map();
function getCachedHighlightedCode(code, lang) {
  const key = (lang || '') + ':::' + code;
  if (hljsCache.has(key)) return hljsCache.get(key);
  let res = '';
  try {
    if (typeof hljs !== 'undefined' && lang && hljs.getLanguage(lang)) {
      res = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    } else if (typeof hljs !== 'undefined') {
      res = hljs.highlightAuto(code).value;
    } else {
      res = escapeHtml(code);
    }
  } catch (_) {
    res = escapeHtml(code);
  }
  if (hljsCache.size > 500) hljsCache.clear();
  hljsCache.set(key, res);
  return res;
}

// Helper per identificare se un'immagine o URL è un badge (stile shields.io, github workflows, ecc.)
function isBadgeImage(url, alt) {
  const u = String(url || '');
  const a = String(alt || '');
  if (/shields\.io/i.test(u)) return true;
  if (/badgen\.net/i.test(u)) return true;
  if (/(?:^|\/)badge(?:\.svg|\.png)?(?:$|\?)/i.test(u)) return true;
  if (/\/badge\//i.test(u)) return true;
  if (/github\.com\/.*\/workflows\/.*badge/i.test(u)) return true;
  if (/github\.com\/.*\/actions\/workflows\/.*badge/i.test(u)) return true;
  if (/codecov\.io|coveralls\.io|travis-ci\.(org|com)|circleci\.com|sonarcloud\.io/i.test(u)) return true;
  if (/badge\.fury\.io/i.test(u)) return true;
  if (/img\.shields/i.test(u)) return true;
  if (/style=(?:flat|flat-square|for-the-badge|plastic|social)/i.test(u)) return true;
  if (/\b(?:badge|badges)\b/i.test(a)) return true;
  return false;
}

function isBadgeToken(t) {
  if (!t) return false;
  if (t.type === 'image') return isBadgeImage(t.href, t.text);
  if (t.type === 'link' && t.tokens) return t.tokens.some(sub => isBadgeToken(sub));
  return false;
}

if (typeof marked !== 'undefined' && marked.use) {
  const defaultRenderer = new marked.Renderer();

  function wrapWithSourceLine(fn, checkpointType = '') {
    return function(token) {
      const html = fn.call(this, token);
      if (token && token.sourceLine) {
        const lineCount = (token.raw && typeof token.raw === 'string')
          ? (token.raw.match(/\n/g) || []).length
          : 0;
        const endLine = token.sourceLine + Math.max(0, lineCount);
        const cp = checkpointType ? ` data-checkpoint="${checkpointType}"` : '';
        return html.replace(/^<([a-zA-Z0-9]+)/, `<$1 data-source-line="${token.sourceLine}" data-source-line-end="${endLine}"${cp}`);
      }
      return html;
    };
  }

  marked.use({
    extensions: [columnsMarkedExtension],
    breaks: true,
    gfm: true,
    tokenizer: {
      lheading() {
        return undefined;
      }
    },
    walkTokens(token) {
      if (token.type === 'paragraph' && token.tokens) {
        for (let i = 0; i < token.tokens.length; i++) {
          if (token.tokens[i].type === 'br') {
            let prev = null;
            for (let p = i - 1; p >= 0; p--) {
              if (token.tokens[p].type !== 'space' && token.tokens[p].text !== ' ') {
                prev = token.tokens[p];
                break;
              }
            }
            let next = null;
            for (let n = i + 1; n < token.tokens.length; n++) {
              if (token.tokens[n].type !== 'space' && token.tokens[n].text !== ' ') {
                next = token.tokens[n];
                break;
              }
            }
            if (isBadgeToken(prev) && isBadgeToken(next)) {
              token.tokens[i] = { type: 'text', raw: ' ', text: ' ' };
            }
          }
        }
      }
    },
    renderer: {
      heading: wrapWithSourceLine(defaultRenderer.heading, 'heading'),
      paragraph: wrapWithSourceLine(defaultRenderer.paragraph, 'paragraph'),
      code(token) {
        const codeText = token.text !== undefined ? token.text : (token.raw || '');
        const lang = (token.lang || '').match(/^\S*/)?.[0] || '';
        const lineCount = (token.raw && typeof token.raw === 'string')
          ? (token.raw.match(/\n/g) || []).length
          : 0;
        const endLine = (token.sourceLine || 1) + Math.max(0, lineCount);
        const line = token && token.sourceLine ? ` data-source-line="${token.sourceLine}" data-source-line-end="${endLine}" data-checkpoint="code"` : '';
        if (lang === 'mermaid') {
          return `<div class="mermaid"${line}>${escapeHtml(codeText)}</div>`;
        }
        const highlighted = getCachedHighlightedCode(codeText, lang);
        return `<pre${line}><code class="hljs language-${escapeHtml(lang)}">${highlighted}</code></pre>`;
      },
      blockquote: wrapWithSourceLine(defaultRenderer.blockquote, 'blockquote'),
      list: wrapWithSourceLine(defaultRenderer.list, 'list'),
      listitem: wrapWithSourceLine(defaultRenderer.listitem, 'listitem'),
      table: wrapWithSourceLine(defaultRenderer.table, 'table'),
      hr: wrapWithSourceLine(defaultRenderer.hr, 'hr'),
      html(token) {
        const raw = defaultRenderer.html.call(this, token);
        if (!token || !token.sourceLine) return raw;
        const trimmed = (raw || '').trim();
        // Non marcare tag inline, KaTeX, MathML o tag di chiusura
        if (/^<\/?(span|math|semantics|mrow|annotation|mo|mi|mn|mtext|msub|msubsup|svg|path|code|a|strong|em|b|i|br|font)\b/i.test(trimmed)) {
          return raw;
        }
        // Solo per veri blocchi HTML di livello superiore (es. <div>, <section>, <table>, ecc.)
        const lineCount = (token.raw && typeof token.raw === 'string')
          ? (token.raw.match(/\n/g) || []).length
          : 0;
        const endLine = token.sourceLine + Math.max(0, lineCount);
        return raw.replace(/^<([a-zA-Z0-9]+)/, `<$1 data-source-line="${token.sourceLine}" data-source-line-end="${endLine}" data-checkpoint="html"`);
      },
      image(token) {
        const html = defaultRenderer.image.call(this, token);
        const isBadge = isBadgeImage(token.href, token.text);
        const badgeClass = isBadge ? ' class="badge-img"' : '';
        const line = token && token.sourceLine ? ` data-source-line="${token.sourceLine}" data-checkpoint="image"` : '';
        return html.replace(/^<img/, `<img${badgeClass}${line}`);
      },
      space(token) {
        const newlines = (token.raw && typeof token.raw === 'string')
          ? (token.raw.match(/\n/g) || []).length
          : 0;
        const threshold = (token.sourceLine === 1) ? 1 : 2;
        const extraLines = Math.max(0, newlines - threshold);
        if (extraLines > 0) {
          return '<p class="preview-empty-line"><br></p>'.repeat(extraLines);
        }
        return '';
      },
      checkbox({ checked }) {
        const index = checkboxCount++;
        return `<input type="checkbox" class="task-list-item-checkbox" data-index="${index}" ${checked ? 'checked' : ''}>`;
      }
    }
  });
}

// ====== INCLUDE DI CODICE ====================================================
// Supporta: !(Alt)[path[#Lx-Ly]]  e  ![Alt](path[#Lx-Ly])
// Inoltre accetta :x-y come alternativa (es. file.c:10-40)
function preprocessCodeIncludes(raw) {
  if (!raw) return raw;
  if (!raw.includes('!(') && !raw.includes('![')) return raw;

  const baseDir = currentFilePath ? path.dirname(currentFilePath)
    : (currentFolderPath || process.cwd());

  const handleDirective = (alt, fileSpec) => {
    // Evita di trasformare vere immagini
    if (looksLikeImage(fileSpec)) return null;

    let range = null;
    let filePath = fileSpec;
    const hashMatch = fileSpec.match(/^(.*)#L(\d+)-L(\d+)$/i);
    const colonMatch = fileSpec.match(/^(.*):(\d+)-(\d+)$/);
    if (hashMatch) { filePath = hashMatch[1]; range = [parseInt(hashMatch[2], 10), parseInt(hashMatch[3], 10)]; }
    else if (colonMatch) { filePath = colonMatch[1]; range = [parseInt(colonMatch[2], 10), parseInt(colonMatch[3], 10)]; }

    // Risolvi path assoluto
    const abs = path.resolve(baseDir, filePath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      const nice = escapeHtml(filePath);
      const caption = alt ? `<figcaption class="code-figcaption">${escapeHtml(alt)}</figcaption>` : '';
      return `<figure class="code-include error"><div class="include-error">File not found: <code>${nice}</code></div>${caption}</figure>`;
    }
    let content = fs.readFileSync(abs, 'utf8');
    let from = 1, to = content.split(/\r?\n/).length;
    if (range && Number.isFinite(range[0]) && Number.isFinite(range[1]) && range[0] <= range[1]) {
      const lines = content.split(/\r?\n/);
      from = Math.max(1, range[0]); to = Math.min(lines.length, range[1]);
      content = lines.slice(from - 1, to).join('\n');
    }
    const ext = path.extname(abs).slice(1);
    const lang = extToLang(ext);
    const caption = alt ? `\n<figcaption class="code-figcaption">${escapeHtml(alt)} — <code>${escapeHtml(filePath)}${range ? ` [L${from}-L${to}]` : ''}</code></figcaption>` : '';
    // Wrap il contenuto in triple backtick markdown per evitare che marked interpreti il codice come markdown
    return `\`\`\`${lang}\n${content}\n\`\`\`${caption}`;
  };



  raw = raw.replace(/!\(([^)]+)\)\[([^\]]+)\]/g, (_, alt, fileSpec) => {
    const rep = handleDirective(alt.trim(), fileSpec.trim());
    return rep ?? `!(${alt})[${fileSpec}]`;
  });

  return raw;
}

// ====== MATH PREPROCESSOR (KaTeX LaTeX formulas) =============================
function getKatex() {
  if (katexLib) return katexLib;
  if (typeof window !== "undefined" && window.katex) return window.katex;
  try {
    katexLib = require("../../vendor/katex/katex.min.js");
    return katexLib;
  } catch (e) {
    return null;
  }
}

function processMath(markdown) {
  if (!markdown) return markdown;
  if (!markdown.includes('$')) return markdown;
  const k = getKatex();
  if (!k) return markdown;

  // 1. Proteggi i blocchi di codice (fenced ``` e ~~~ e inline `...`)
  const codeBlocks = [];
  let protectedMd = markdown.replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n\r]+`)/g, (match) => {
    const placeholder = `%%MATH_CODE_BLOCK_${codeBlocks.length}%%`;
    codeBlocks.push(match);
    return placeholder;
  });

  const renderDisplay = (match, math) => {
    const trimmed = math.trim();
    const origNewlines = (match.match(/\n/g) || []).length;
    let html = '';
    try {
      const rendered = k.renderToString(trimmed, {
        displayMode: true,
        throwOnError: false,
        trust: isTrustedKatexCommand,
        output: 'html',
        macros: { "\\eqref": "\\href{#1}{}" }
      });
      html = `<div class="katex-display-container">${rendered}</div>`;
    } catch (err) {
      html = `<div class="katex-display-container katex-error">${escapeHtml(trimmed)}</div>`;
    }
    const htmlNewlines = (html.match(/\n/g) || []).length;
    const diff = origNewlines - htmlNewlines;
    return diff > 0 ? html + '\n'.repeat(diff) : html;
  };

  const renderInline = (match, math) => {
    const trimmed = math.trim();
    const origNewlines = (match.match(/\n/g) || []).length;
    let html = '';
    try {
      const rendered = k.renderToString(trimmed, {
        displayMode: false,
        throwOnError: false,
        trust: isTrustedKatexCommand,
        output: 'html',
        macros: { "\\eqref": "\\href{#1}{}" }
      });
      html = `<span class="katex-inline-container">${rendered}</span>`;
    } catch (err) {
      html = `<span class="katex-inline-container katex-error">${escapeHtml(trimmed)}</span>`;
    }
    const htmlNewlines = (html.match(/\n/g) || []).length;
    const diff = origNewlines - htmlNewlines;
    return diff > 0 ? html + '\n'.repeat(diff) : html;
  };

  // 2. Display math: $$...$$ e \[...\]
  protectedMd = protectedMd.replace(/\$\$([\s\S]+?)\$\$/g, (match, math) => renderDisplay(match, math));
  protectedMd = protectedMd.replace(/\\\[([\s\S]+?)\\\]/g, (match, math) => renderDisplay(match, math));

  // 3. Inline math: \(...\) e $...$
  protectedMd = protectedMd.replace(/\\\(([\s\S]+?)\\\)/g, (match, math) => renderInline(match, math));
  protectedMd = protectedMd.replace(/(^|[^\\])\$([^\s\$](?:[^\$\n\r]*?[^\s\$\\ ])?)\$/g, (match, prefix, math) => {
    return prefix + renderInline(match, math);
  });

  // 4. Ripristina i blocchi di codice
  protectedMd = protectedMd.replace(/%%MATH_CODE_BLOCK_(\d+)%%/g, (_, index) => {
    return codeBlocks[parseInt(index, 10)];
  });

  return protectedMd;
}

// ====== CONCEPT MAP WIKILINKS / TAGS PREPROCESSOR ======
function processConceptWikilinks(markdown) {
  if (!markdown || typeof markdown !== 'string' || !markdown.includes('[[')) return markdown;

  // 1. Protect code blocks (fenced ``` and ~~~ and inline `...`)
  const codeBlocks = [];
  let protectedMd = markdown.replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n\r]+`)/g, (match) => {
    const placeholder = `%%TAG_CODE_BLOCK_${codeBlocks.length}%%`;
    codeBlocks.push(match);
    return placeholder;
  });

  // 2. Replace [[target|alias]] or [[target]]
  protectedMd = protectedMd.replace(/\[\[\s*([^\]\|\n\r]+?)(?:\|([^\]\n\r]+?))?\s*\]\]/g, (match, target, alias) => {
    const cleanTarget = target.trim();
    if (!cleanTarget) return match;
    const cleanDisplay = (alias ? alias.trim() : cleanTarget);
    const safeTag = escapeHtml(cleanTarget);
    const safeDisplay = escapeHtml(cleanDisplay);
    return `<a class="concept-tag-link" data-tag="${safeTag}" href="#concept-map:${encodeURIComponent(cleanTarget)}" title="${safeTag}">${safeDisplay}</a>`;
  });

  // 3. Restore code blocks
  protectedMd = protectedMd.replace(/%%TAG_CODE_BLOCK_(\d+)%%/g, (_, index) => {
    return codeBlocks[parseInt(index, 10)];
  });

  return protectedMd;
}

// ====== SEARCH UI, LINKS, ecc. (come prima) =================================
function toggleSearchPanel(show = true, refocus = true) {
  const container = document.getElementById("search-container");
  const input = document.getElementById("search-input");
  if (!container) return;
  if (show) {
    container.classList.remove("hidden");
    if (input) { input.focus(); input.select(); }
    if (input && input.value) performSearch();
  } else {
    container.classList.add("hidden");
    clearSearchHighlights();
    pendingSearchTarget = null;
    if (!refocus) return;
    // Return focus to the active editor
    if (isVisualSearchMode()) {
      const ve = document.getElementById("visual-editor");
      ve && ve.focus({ preventScroll: true });
    } else {
      const editor = document.getElementById("editor");
      editor && editor.focus();
    }
  }
}


// Apre la barra già compilata, sulla corrispondenza indicata (dai risultati della concept map)
let pendingSearchTarget = null;
function openSearchAt(query, target) {
  const input = document.getElementById("search-input");
  if (!input) return;
  input.value = query;
  pendingSearchTarget = target;
  toggleSearchPanel(true);
  // Dopo l'apertura l'anteprima si assesta e ripristina il proprio scroll: ci si riposiziona a quel punto
  setTimeout(() => {
    const isOpen = !document.getElementById("search-container")?.classList.contains("hidden");
    if (!isOpen || input.value !== query) return;
    pendingSearchTarget = target;
    performSearch(true);
  }, 150);
}

let isPreviewSearchMode = false;
let visualSearchMatches = [];
let isVisualSearchActive = false;

function isVisualSearchMode() {
  const container = document.getElementById("container");
  return !!(container && container.classList.contains("visual-mode"));
}

function getSearchTotal() {
  return isVisualSearchActive || isPreviewSearchMode ? visualSearchMatches.length : searchMatches.length;
}

// Evidenziazione in visual mode e in anteprima tramite CSS Custom Highlight API: non tocca il DOM
// contenteditable, quindi non sporca il markdown sincronizzato.
function clearVisualSearchHighlights() {
  visualSearchMatches = [];
  if (typeof CSS !== 'undefined' && CSS.highlights) {
    CSS.highlights.delete('mark-search');
    CSS.highlights.delete('mark-search-active');
  }
}

const SEARCH_BLOCK_SELECTOR = '.ve-line, td, th, li, p, h1, h2, h3, h4, h5, h6, pre, summary, div';

// Cerca riga per riga, unendo i pezzi di testo: una frase può attraversare grassetti e link
function collectVisualSearchMatches(root, regex) {
  const matches = [];
  const visibilityCache = new Map();
  const isVisible = (el) => {
    if (visibilityCache.has(el)) return visibilityCache.get(el);
    let v = true;
    if (el.closest('.katex-mathml, script, style')) v = false;
    else if (typeof el.checkVisibility === 'function') v = el.checkVisibility();
    visibilityCache.set(el, v);
    return v;
  };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.data) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent || !isVisible(parent)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });

  let block = null;
  let parts = [];
  let text = '';
  const flush = () => {
    const locate = (offset, isEnd) => {
      const part = parts.find(p => isEnd ? offset <= p.start + p.node.data.length : offset < p.start + p.node.data.length);
      return [part.node, offset - part.start];
    };
    for (const m of text.matchAll(regex)) {
      if (!m[0]) continue;
      const range = document.createRange();
      range.setStart(...locate(m.index, false));
      range.setEnd(...locate(m.index + m[0].length, true));
      range.searchContext = text;
      matches.push(range);
    }
    parts = [];
    text = '';
  };
  let node;
  while ((node = walker.nextNode())) {
    const nodeBlock = node.parentElement.closest(SEARCH_BLOCK_SELECTOR);
    if (nodeBlock !== block) { flush(); block = nodeBlock; }
    parts.push({ node, start: text.length });
    text += node.data;
  }
  flush();
  return matches;
}

// Corrispondenza su cui posizionarsi: quella richiesta, altrimenti la prima
function takeSearchTargetIndex(matches) {
  const target = pendingSearchTarget;
  pendingSearchTarget = null;
  if (!target) return 0;
  const clean = (s) => s.replace(/\s+/g, ' ').trim();
  let best = Math.min(target.ordinal, matches.length - 1);
  let bestDistance = Infinity;
  matches.forEach((m, i) => {
    const context = clean(m.searchContext);
    const distance = Math.abs(i - target.ordinal);
    if (distance < bestDistance && (context.includes(target.text) || target.text.includes(context))) {
      best = i;
      bestDistance = distance;
    }
  });
  return best;
}

function paintVisualSearchHighlights() {
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight === 'undefined') return;
  const active = visualSearchMatches[currentMatchIndex];
  const others = visualSearchMatches.filter((_, i) => i !== currentMatchIndex);
  CSS.highlights.set('mark-search', new Highlight(...others));
  if (active) CSS.highlights.set('mark-search-active', new Highlight(active));
  else CSS.highlights.delete('mark-search-active');
}

function updateEditorOverlay() {
  const editor = document.getElementById('editor');
  const overlay = document.getElementById('editor-overlay');
  if (!editor || !overlay) return;
  if (isPreviewSearchMode) {
    if (overlay.innerHTML !== '') overlay.innerHTML = '';
    return;
  }
  const sc = document.getElementById("search-container");
  const isSearchOpen = sc && !sc.classList.contains("hidden");
  if (!isSearchOpen || searchMatches.length === 0) {
    if (overlay.innerHTML !== '') overlay.innerHTML = '';
    return;
  }
  const text = editor.value;
  let html = '';
  let lastIndex = 0;
  searchMatches.forEach((match, i) => {
    html += escapeHtml(text.substring(lastIndex, match.start));
    const matchText = text.substring(match.start, match.end);
    const activeClass = (i === currentMatchIndex) ? ' active' : '';
    html += `<span class="search-highlight${activeClass}" id="search-match-${i}">${escapeHtml(matchText)}</span>`;
    lastIndex = match.end;
  });
  html += escapeHtml(text.substring(lastIndex));
  if (text.endsWith('\n')) html += '<br>';
  overlay.innerHTML = html;
}

function clearSearchHighlights() {
  searchMatches = [];
  clearVisualSearchHighlights();
  currentMatchIndex = -1;
  updateSearchResultsCounter();
  
  const overlay = document.getElementById('editor-overlay');
  if (overlay) overlay.innerHTML = '';
}

function performSearch(jumpToFirst = true) {
  const input = document.getElementById("search-input");
  const editor = document.getElementById("editor");
  const container = document.getElementById("container");
  
  if (!input) return;
  const query = input.value;
  const savedMatchIndex = currentMatchIndex;
  clearSearchHighlights();
  currentMatchIndex = savedMatchIndex;
  
  if (!query) { currentMatchIndex = -1; updateSearchResultsCounter(); return; }

  isVisualSearchActive = isVisualSearchMode();
  isPreviewSearchMode = !isVisualSearchActive && ((container && container.className === "solo-preview") || (typeof isReadingMode !== 'undefined' && isReadingMode));

  const regex = buildSearchRegex(query);

  if (isVisualSearchActive || isPreviewSearchMode) {
    const root = document.getElementById(isVisualSearchActive ? 'visual-editor' : 'preview');
    const prevIndex = currentMatchIndex;
    if (root) visualSearchMatches = collectVisualSearchMatches(root, regex);
    if (visualSearchMatches.length > 0) {
      if (jumpToFirst || pendingSearchTarget) {
        currentMatchIndex = takeSearchTargetIndex(visualSearchMatches);
        scrollToMatch(currentMatchIndex);
      } else {
        currentMatchIndex = Math.min(Math.max(prevIndex, 0), visualSearchMatches.length - 1);
        paintVisualSearchHighlights();
      }
    } else {
      currentMatchIndex = -1;
    }
  } else {
    const text = editor.value;
    searchMatches = [];
    let match;
    while ((match = regex.exec(text)) !== null) {
      searchMatches.push({ start: match.index, end: match.index + match[0].length });
    }
    if (searchMatches.length > 0) {
      if (jumpToFirst) {
        const currentPos = pendingSearchTarget ? pendingSearchTarget.offset : editor.selectionStart;
        pendingSearchTarget = null;
        let bestIndex = searchMatches.findIndex(m => m.start >= currentPos);
        if (bestIndex === -1) bestIndex = 0;
        currentMatchIndex = bestIndex;
        scrollToMatch(currentMatchIndex);
      } else {
        if (currentMatchIndex >= searchMatches.length) currentMatchIndex = 0;
        updateEditorOverlay();
      }
    } else {
      currentMatchIndex = -1;
      updateEditorOverlay();
    }
  }
  updateSearchResultsCounter();
}

function scrollToMatch(index) {
  const input = document.getElementById("search-input");
  const wasFocused = document.activeElement === input;
  
  if (isVisualSearchActive || isPreviewSearchMode) {
    if (index < 0 || index >= visualSearchMatches.length) return;
    currentMatchIndex = index;
    paintVisualSearchHighlights();
    const range = visualSearchMatches[index];
    const target = range.startContainer.parentElement;
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } else {
    if (index < 0 || index >= searchMatches.length) return;
    currentMatchIndex = index;
    updateEditorOverlay();
    
    const editor = document.getElementById("editor");
    const match = searchMatches[index];
    editor.setSelectionRange(match.start, match.start);
    
    setTimeout(() => {
      const activeSpan = document.getElementById(`search-match-${index}`);
      if (activeSpan) {
         const top = activeSpan.offsetTop;
         const height = activeSpan.offsetHeight;
         editor.scrollTo({ top: top - (editor.clientHeight / 2) + (height / 2), behavior: 'smooth' });
      }
    }, 10);
  }
  
  if (wasFocused) input.focus();
}

function goToPreviousMatch() {
  const total = getSearchTotal();
  if (total === 0) return;
  currentMatchIndex--;
  if (currentMatchIndex < 0) currentMatchIndex = total - 1;
  scrollToMatch(currentMatchIndex);
  updateSearchResultsCounter();
}

function goToNextMatch() {
  const total = getSearchTotal();
  if (total === 0) return;
  currentMatchIndex++;
  if (currentMatchIndex >= total) currentMatchIndex = 0;
  scrollToMatch(currentMatchIndex);
  updateSearchResultsCounter();
}

function updateSearchResultsCounter() {
  const el = document.getElementById("search-results");
  if (!el) return;
  const total = getSearchTotal();
  if (total === 0) {
    el.textContent = "0/0";
  } else {
    el.textContent = `${currentMatchIndex + 1}/${total}`;
  }
  const sc = document.getElementById("search-container");
  const input = document.getElementById("search-input");
  if (sc) sc.classList.toggle("no-results", total === 0 && !!(input && input.value));
}

// Auto-chiusura di parentesi/virgolette solo se il cursore non è attaccato a una parola
// (es. "ciao |" o "| ciao" chiude, "ciao|" o "|ciao" no).
function shouldAutoClosePair(prevChar, nextChar) {
  const isWordChar = (c) => !!c && /[\p{L}\p{N}_]/u.test(c);
  return !isWordChar(prevChar) && !isWordChar(nextChar);
}

function setupExternalLinks() {
  const preview = document.getElementById("preview");
  if (!preview) return;
  preview.addEventListener("click", (event) => {
    let target = event.target;
    while (target && target !== preview) {
      if (target.tagName === "A") {
        if (target.classList.contains("concept-tag-link") || target.dataset.tag) {
          event.preventDefault();
          event.stopPropagation();
          const tag = target.dataset.tag || target.textContent.trim();
          if (typeof openConceptMap === 'function') {
            openConceptMap(tag);
          }
          return;
        }
        if (target.href) {
          event.preventDefault();
          shell.openExternal(target.href);
          return;
        }
      }
      target = target.parentNode;
    }
  });
}

// ====== FIREFOX-STYLE LINK PREVIEW TOOLTIP ======
let linkPreviewTooltipEl = null;

function showLinkPreview(url) {
  if (!linkPreviewTooltipEl) {
    linkPreviewTooltipEl = document.getElementById("link-preview-tooltip");
  }
  if (!linkPreviewTooltipEl || !url) return;
  linkPreviewTooltipEl.textContent = url;
  linkPreviewTooltipEl.classList.add("visible");
}

function hideLinkPreview() {
  if (!linkPreviewTooltipEl) {
    linkPreviewTooltipEl = document.getElementById("link-preview-tooltip");
  }
  if (!linkPreviewTooltipEl) return;
  linkPreviewTooltipEl.classList.remove("visible");
  linkPreviewTooltipEl.textContent = "";
}

function setupLinkPreviewTooltip() {
  linkPreviewTooltipEl = document.getElementById("link-preview-tooltip");
  const preview = document.getElementById("preview");
  const visualEditor = document.getElementById("visual-editor");
  const visualEditorContainer = document.getElementById("visual-editor-container");

  function getLinkUrlFromTarget(target, containerType) {
    if (!target) return null;
    if (containerType === 'preview') {
      const a = target.closest("a");
      if (a) {
        if (a.classList.contains("concept-tag-link") || a.dataset.tag) {
          return null;
        }
        return a.getAttribute("href") || a.href || null;
      }
    } else if (containerType === 'visual') {
      const tagEl = target.closest(".concept-tag-link");
      if (tagEl) {
        return null;
      }
      const token = target.closest(".ve-token-link");
      if (token) {
        const urlEl = token.querySelector(".ve-link-url");
        const url = urlEl ? urlEl.textContent.trim() : "";
        if (url) return url;
      }
      const a = target.closest("a");
      if (a) {
        if (a.classList.contains("concept-tag-link") || a.dataset.tag) {
          return null;
        }
        return a.getAttribute("href") || a.href || null;
      }
    }
    return null;
  }

  // Preview listeners
  if (preview) {
    preview.addEventListener("mouseover", (e) => {
      const url = getLinkUrlFromTarget(e.target, 'preview');
      if (url) {
        showLinkPreview(url);
      } else {
        hideLinkPreview();
      }
    });

    preview.addEventListener("mouseleave", () => {
      hideLinkPreview();
    });

    preview.addEventListener("scroll", () => {
      hideLinkPreview();
    }, { passive: true });
  }

  // Visual Editor listeners
  if (visualEditor) {
    visualEditor.addEventListener("mouseover", (e) => {
      const url = getLinkUrlFromTarget(e.target, 'visual');
      if (url) {
        showLinkPreview(url);
      } else {
        hideLinkPreview();
      }
    });

    visualEditor.addEventListener("mouseleave", () => {
      hideLinkPreview();
    });

    visualEditor.addEventListener("keydown", () => {
      hideLinkPreview();
    });
  }

  if (visualEditorContainer) {
    visualEditorContainer.addEventListener("scroll", () => {
      hideLinkPreview();
    }, { passive: true });
  }

  window.addEventListener("blur", hideLinkPreview);
  document.addEventListener("mouseleave", hideLinkPreview);
}

function insertMarkdownLink() {
  const dropdownExtra = document.getElementById("dropdown-extra");
  if (dropdownExtra) {
    dropdownExtra.classList.remove('open');
    const btnExtra = document.getElementById("btn-extra");
    if (btnExtra) btnExtra.classList.remove("active");
  }

  if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
    if (typeof applyFormattingToActiveVisualBlock === 'function') {
      applyFormattingToActiveVisualBlock('[', '](url)', 'link text');
    }
    return;
  }

  const editor = document.getElementById("editor");
  if (!editor) return;

  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  const text = editor.value;
  const selectedText = text.substring(start, end);

  const linkText = selectedText || "testo";
  const insertedString = `[${linkText}](url)`;

  editor.value = text.substring(0, start) + insertedString + text.substring(end);

  if (!selectedText) {
    editor.selectionStart = start + 1;
    editor.selectionEnd = start + 1 + linkText.length;
  } else {
    editor.selectionStart = start + linkText.length + 3; // Salta il blocco '[', ']' e '('
    editor.selectionEnd = start + linkText.length + 6;   // Lunghezza esatta della stringa 'url'
  }

  editor.focus();
  if (typeof stopTypewriterEffect === 'function') {
    stopTypewriterEffect();
  }

  if (typeof updateEditorOverlay === 'function') {
    updateEditorOverlay();
  }
  editor.dispatchEvent(new Event('input', { bubbles: true }));

  if (dropdownExtra) {
    dropdownExtra.classList.remove('open');
    const btnExtra = document.getElementById("btn-extra");
    if (btnExtra) btnExtra.classList.remove("active");
  }
}

// ====== ONLINE/OFFLINE ======================================================
window.addEventListener('online', updateOnlineStatus);
window.addEventListener('offline', updateOnlineStatus);
function updateOnlineStatus() {
  const statusIndicator = document.querySelector('.status-indicator');
  const statusText = document.getElementById('connection-text');
  if (!statusIndicator || !statusText) return;
  const online = navigator.onLine;
  statusIndicator.classList.toggle('offline', !online);
  statusText.textContent = i18n.t(online ? 'status_online' : 'status_offline');
  renderConnectionPopover();
}

// Funzionalità che dipendono dalla rete: alcune librerie (Mermaid, highlight.js)
// vengono caricate da CDN all'avvio, quindi se l'app è partita offline restano
// non disponibili finché non viene riavviata, anche se la connessione torna.
function getNetworkFeatures() {
  const online = navigator.onLine;
  const libState = (loaded) => (loaded ? (online ? 'on' : 'cached') : (online ? 'restart' : 'off'));
  const features = [
    { key: 'conn_feature_mermaid', state: libState(typeof window.mermaid !== 'undefined') },
    { key: 'conn_feature_highlight', state: libState(typeof hljs !== 'undefined') },
    { key: 'conn_feature_collab', state: online ? 'on' : 'off' },
    { key: 'conn_feature_images', state: online ? 'on' : 'off' },
    { key: 'conn_feature_updates', state: online ? 'on' : 'off' }
  ];
  if (typeof GROQ_API_KEY !== 'undefined' && GROQ_API_KEY) {
    features.splice(3, 0, { key: 'conn_feature_ai', state: online ? 'on' : 'off' });
  }
  return features;
}

function renderConnectionPopover() {
  const popover = document.getElementById('connection-popover');
  if (!popover) return;
  const online = navigator.onLine;
  const features = getNetworkFeatures();
  const allOn = features.every(f => f.state === 'on' || f.state === 'cached');
  const stateLabel = {
    on: i18n.t('conn_state_available'),
    cached: i18n.t('conn_state_available'),
    off: i18n.t('conn_state_unavailable'),
    restart: i18n.t('conn_state_restart')
  };
  const subtitle = online
    ? (allOn ? i18n.t('conn_popover_online_all') : i18n.t('conn_popover_online_partial'))
    : i18n.t('conn_popover_offline');

  popover.innerHTML = `
    <div class="connection-popover-header">
      <span class="connection-popover-title">${escapeHtml(i18n.t(online ? 'status_online' : 'status_offline'))}</span>
    </div>
    <div class="connection-popover-subtitle">${escapeHtml(subtitle)}</div>
    <div class="connection-popover-list">
      ${features.map(f => {
        const ok = f.state === 'on' || f.state === 'cached';
        return `
        <div class="connection-popover-row ${ok ? 'is-on' : 'is-off'}">
          <span class="connection-popover-icon">${ok
            ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'
            : '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'}</span>
          <span class="connection-popover-name">${escapeHtml(i18n.t(f.key))}</span>
          <span class="connection-popover-state">${escapeHtml(stateLabel[f.state])}</span>
        </div>`;
      }).join('')}
    </div>
    ${online ? '' : `<div class="connection-popover-footer">${escapeHtml(i18n.t('conn_popover_offline_ok'))}</div>`}
  `;
}

// Global application state (declared early to prevent any Temporal Dead Zone errors)
let isReadingMode = false;

// ====== DOM READY ===========================================================
window.addEventListener("DOMContentLoaded", () => {

  // ===== MULTI-TAB & VISUAL MODE STATE (Early initialized to prevent TDZ) =====
  let tabs = [];
  let activeTabId = null;
  let collabTabId = null;
  let untitledCounter = 0;
  let isDraggingTab = false;

  let isVisualModeActive = false;
  let previousViewMode = "split-view";
  let lastActiveLineEl = null;
  let currentActiveBlockEl = null;
  // Preferenza modalità di visualizzazione: 'visual' (default) o 'split' (doppia vista)
  const VIEW_MODE_PREF_KEY = 'mark.viewMode';
  function getPreferredViewMode() {
    return localStorage.getItem(VIEW_MODE_PREF_KEY) === 'split' ? 'split' : 'visual';
  }
  function setPreferredViewMode(mode) {
    const finalMode = mode === 'split' ? 'split' : 'visual';
    localStorage.setItem(VIEW_MODE_PREF_KEY, finalMode);
    document.querySelectorAll('#view-mode-segmented .collab-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.viewMode === finalMode);
    });
  }
  // Applica la preferenza alla prima tab markdown (avvio / dopo aver chiuso tutte le tab)
  let viewModeAutoApplyPending = true;
  const visualEditorContainer = document.getElementById("visual-editor-container");
  const visualEditor = document.getElementById("visual-editor");

  // ===== TREE SVG ICONS (FILLED) =====
  const FOLDER_CHEVRON_SVG = `<svg class="tree-chevron-icon" width="8" height="8" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
  const FOLDER_SVG = `<svg class="tree-item-icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>`;
  const FILE_SVG = `<svg class="tree-item-icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm2 14H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z"/></svg>`;
  const PDF_FILE_SVG = `<svg class="tree-item-icon pdf-icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-7 14H8v-2h4v2zm4-4H8v-2h8v2zm0-4H8V7h8v2z"/></svg>`;
  const GRAPH_FILE_SVG = `<svg class="tree-item-icon graph-icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="6" r="3"/><circle cx="19" cy="6" r="3"/><circle cx="12" cy="19" r="3"/><path d="M7.5 7.5l7 0M6.5 8.5l4 8M17.5 8.5l-4 8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
  const NEW_FOLDER_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M20 6h-8l-2-2H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-1 8h-3v3h-2v-3h-3v-2h3v-3h2v3h3v2z"/></svg>`;
  const OPEN_FOLDER_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>`;

  let lastKnownEditorValue = "";
  let isProgrammaticEdit = false;

  // true se la scheda attiva non è un documento di testo (concept map o PDF)
  function isNonTextTabActive() {
    const t = typeof getActiveTab === 'function' ? getActiveTab() : null;
    return !!(t && (t.isGraph || t.isPdf));
  }

  function executeAction(actionName, fn) {
    if (typeof tabs !== 'undefined' && tabs.length === 0) return;
    if (isNonTextTabActive()) return;
    const oldVal = editor ? editor.value : '';
    isProgrammaticEdit = true;
    fn();
    isProgrammaticEdit = false;
    if (editor && editor.value.length > 0 && typeof stopTypewriterEffect === 'function') {
      stopTypewriterEffect();
    }
    if (editor && editor.value !== oldVal) {
      if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
        if (typeof syncVisualModeFromEditor === 'function') syncVisualModeFromEditor();
      }
    } else if (editor) {
      lastKnownEditorValue = editor.value;
    }
  }

  document.addEventListener('keydown', (e) => {
    
    const isCmdOrCtrl = e.metaKey || e.ctrlKey;
    const isRedoShortcut = (isCmdOrCtrl && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z') ||
                           (isCmdOrCtrl && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') ||
                           (!isMac && e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'y');
    const isUndoShortcut = isCmdOrCtrl && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z';

    if (isRedoShortcut) {
      e.preventDefault();
      if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
        if (typeof visualModeRedo === 'function') visualModeRedo();
      } else if (editor) {
        editor.focus();
        document.execCommand('redo');
      }
      return;
    }

    if (isUndoShortcut) {
      if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
        e.preventDefault();
        if (typeof visualModeUndo === 'function') visualModeUndo();
        return;
      }
    }
  });

  updateOnlineStatus();
  const connectionStatusEl = document.getElementById('connection-status');
  if (connectionStatusEl) {
    // Ricalcola al passaggio del mouse: le librerie da CDN possono caricarsi dopo l'avvio
    connectionStatusEl.addEventListener('mouseenter', renderConnectionPopover);
    connectionStatusEl.addEventListener('focus', renderConnectionPopover);
  }

  // --- Query DOM principali
  const editor = document.getElementById("editor");

  // Caret / selection tracking for drag & drop file insertion
  let editorHasUserCursor = false;
  let editorUserCaret = null;

  function updateEditorCaretTracking() {
    if (!editor) return;
    editorHasUserCursor = true;
    editorUserCaret = {
      start: editor.selectionStart,
      end: editor.selectionEnd
    };
  }

  if (editor) {
    editor.addEventListener('click', updateEditorCaretTracking);
    editor.addEventListener('keyup', updateEditorCaretTracking);
    editor.addEventListener('select', updateEditorCaretTracking);
    editor.addEventListener('pointerdown', updateEditorCaretTracking);
    editor.addEventListener('input', updateEditorCaretTracking);
  }
  const preview = document.getElementById("preview");
  const wordCountEl = document.getElementById("word-count");
  const title = document.getElementById("title");
  const explorerPanel = document.getElementById("explorer-panel");
  const fileTree = document.getElementById("file-tree");
  const folderPathEl = document.getElementById("folder-path");
  const openFolderBtn = document.getElementById("open-folder");
  const collapseAllBtn = document.getElementById("collapse-all");
  const refreshExplorerBtn = document.getElementById("refresh-explorer");
  const newFileBtn = document.getElementById("new-file");
  const searchInput = document.getElementById("search-input");
  const searchPrevBtn = document.getElementById("search-prev");
  const searchNextBtn = document.getElementById("search-next");
  const searchCloseBtn = document.getElementById("search-close");
  const autosaveSwitch = document.getElementById("toggle-autosave");
  const autoscrollSwitch = document.getElementById("toggle-autoscroll");
  const themeBtnLight = document.getElementById("theme-btn-light");
  const themeBtnDark = document.getElementById("theme-btn-dark");
  const langBtnEn = document.getElementById("lang-btn-en");
  const langBtnIt = document.getElementById("lang-btn-it");
  const btnToggleExplorer = document.getElementById('btn-toggle-explorer');
  const explorerResizer = document.getElementById('explorer-resizer');
  
  // TABS & EMPTY STATE DOM
  const tabsBar = document.getElementById("tabs-bar");
  const tabsScrollArea = document.getElementById("tabs-scroll-area");
  const btnNewTab = document.getElementById("btn-new-tab");
  const emptyState = document.getElementById("empty-state");
  const emptyBtnNewFile = document.getElementById("empty-btn-new-file");
  const emptyBtnOpenFile = document.getElementById("empty-btn-open-file");
  const emptyBtnOpenFolder = document.getElementById("empty-btn-open-folder");

  // READING MODE
  const readingModePopup = document.getElementById("reading-mode-popup");
  const navbar = document.getElementById("navbar");
  const footer = document.getElementById("footer");
  const appContainer = document.getElementById("app-container");
  const viewContainer = document.getElementById("container"); // To toggle split/solo views
  
  let previousViewClass = "split-view";
  // true se entrando in lettura abbiamo forzato l'anteprima (va ripristinata all'uscita)
  let readingModeSwitchedView = false;
  // Scheda su cui è stata applicata la modalità lettura
  let readingModeTabId = null;
  isReadingMode = false;

  function setReadingMode(active, opts = {}) {
    active = !!active;
    if (active === isReadingMode) return;
    isReadingMode = active;
    readingModeTabId = active ? activeTabId : null;
    document.body.classList.toggle('reading-mode-active', active);
    ipcRenderer.send('reading-mode-changed', active);

    const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
    const isPdfActive = !!(activeTab && activeTab.isPdf);
    // Concept map e visual mode restano interattive: si nasconde solo l'interfaccia intorno
    const isGraphActive = !!(activeTab && activeTab.isGraph);
    const isVisualActive = !isGraphActive && !isPdfActive && typeof isVisualModeActive !== 'undefined' && isVisualModeActive;
    const keepCurrentView = isGraphActive || isVisualActive;
    document.body.classList.toggle('reading-mode-graph', active && isGraphActive);
    document.body.classList.toggle('reading-mode-visual', active && isVisualActive);
    const pdfViewerEl = document.getElementById("pdf-viewer-container");

    if (active) {
      if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      if (navbar) navbar.classList.add('reading-mode-active');
      if (explorerPanel) explorerPanel.classList.add('hidden');
      if (explorerResizer) explorerResizer.classList.add('hidden');
      updateExplorerToggleBtn();
      if (tabsBar) tabsBar.classList.add('hidden');
      if (emptyState) emptyState.classList.add('hidden');

      readingModeSwitchedView = false;
      if (isPdfActive) {
        if (viewContainer) viewContainer.classList.add('hidden');
        if (pdfViewerEl) pdfViewerEl.classList.remove('hidden');
      } else if (!keepCurrentView) {
        if (viewContainer) {
          previousViewClass = viewContainer.className || "split-view";
          viewContainer.className = "solo-preview";
          viewContainer.classList.remove('hidden');
          readingModeSwitchedView = true;
        }
        if (pdfViewerEl) pdfViewerEl.classList.add('hidden');
      }

      if (appContainer) {
        appContainer.style.marginTop = '0';
        appContainer.style.marginBottom = '0';
        appContainer.style.height = '100vh';
      }
      const settingsModal = document.getElementById('settings-modal');
      if (settingsModal) settingsModal.classList.add('hidden');
      if (readingModePopup && !opts.silent) {
        readingModePopup.classList.add('visible');
        setTimeout(() => {
          readingModePopup.classList.remove('visible');
        }, 3000);
      }
      refreshSearchIfOpen();
    } else {
      if (navbar) navbar.classList.remove('reading-mode-active');
      setReadingReveal('top', false);
      setReadingReveal('bottom', false);
      if (tabsBar && tabs.length > 0) tabsBar.classList.remove('hidden');
      if (emptyState && tabs.length === 0) emptyState.classList.remove('hidden');
      updateExplorerToggleBtn();

      if (isPdfActive) {
        if (viewContainer) viewContainer.classList.add('hidden');
        if (pdfViewerEl) pdfViewerEl.classList.remove('hidden');
      } else if (readingModeSwitchedView) {
        if (viewContainer) {
          viewContainer.className = previousViewClass;
          viewContainer.classList.remove('hidden');
        }
        if (pdfViewerEl) pdfViewerEl.classList.add('hidden');
      }
      readingModeSwitchedView = false;

      if (appContainer && !opts.silent) {
        // Torna ai valori del CSS (che tengono conto anche dell'altezza della titlebar)
        appContainer.style.marginTop = '';
        appContainer.style.marginBottom = '';
        appContainer.style.height = '';
      }
      refreshSearchIfOpen();
      if (!isPdfActive && !isGraphActive && !isVisualActive && editor && editor.value.length === 0 && typeof startTypewriterEffect === 'function') {
        startTypewriterEffect();
      }
    }

    if (isPdfActive && typeof updatePdfToolbarUI === 'function') {
      updatePdfToolbarUI(activeTab);
    }
    // Il canvas della mappa cambia dimensione: ricalcola
    if (isGraphActive && typeof conceptMapSim !== 'undefined' && conceptMapSim) {
      requestAnimationFrame(() => conceptMapSim.resize());
    }
  }

  // Esce e rientra senza effetti visibili, applicando la vista preferita alla nuova scheda
  function reapplyReadingModeForActiveTab() {
    if (!isReadingMode) return;
    const revealTop = document.body.classList.contains('reading-reveal-top');
    const revealBottom = document.body.classList.contains('reading-reveal-bottom');
    setReadingMode(false, { silent: true });
    const tab = typeof getActiveTab === 'function' ? getActiveTab() : null;
    if (tab && !tab.isGraph && !tab.isPdf) {
      viewModeAutoApplyPending = false;
      if (getPreferredViewMode() === 'visual' && !isVisualModeActive && canUseVisualMode()) {
        setVisualMode(true);
      }
    }
    setReadingMode(true, { silent: true });
    if (revealTop) document.body.classList.add('reading-reveal-top');
    if (revealBottom) document.body.classList.add('reading-reveal-bottom');
  }

  ipcRenderer.on('toggle-reading-mode', () => setReadingMode(!isReadingMode));

  // In modalità lettura navbar e footbar ricompaiono avvicinando il puntatore al bordo
  // in alto o in basso, e spariscono di nuovo quando ci si allontana.
  // Nota: la fascia trascinabile in alto non riceve eventi del mouse, quindi la zona
  // di attivazione superiore parte appena sotto di essa.
  const READING_REVEAL_TOP_ZONE = 40;
  const READING_REVEAL_BOTTOM_ZONE = 12;
  const READING_REVEAL_MARGIN = 24;
  const readingRevealTimers = { top: null, bottom: null };

  function setReadingReveal(edge, visible) {
    clearTimeout(readingRevealTimers[edge]);
    readingRevealTimers[edge] = null;
    document.body.classList.toggle(edge === 'top' ? 'reading-reveal-top' : 'reading-reveal-bottom', !!visible);
  }

  function scheduleReadingHide(edge) {
    if (readingRevealTimers[edge]) return;
    readingRevealTimers[edge] = setTimeout(() => {
      readingRevealTimers[edge] = null;
      document.body.classList.remove(edge === 'top' ? 'reading-reveal-top' : 'reading-reveal-bottom');
    }, 220);
  }

  document.addEventListener('mousemove', (e) => {
    if (!isReadingMode) return;
    const y = e.clientY;
    const h = window.innerHeight;
    const body = document.body;

    // --- Navbar (alto)
    const navRect = navbar ? navbar.getBoundingClientRect() : null;
    const navDropdownOpen = !!(navbar && navbar.querySelector('.dropdown.open'));
    if (y <= READING_REVEAL_TOP_ZONE) {
      setReadingReveal('top', true);
    } else if (body.classList.contains('reading-reveal-top')) {
      const navBottom = navRect ? navRect.bottom : 55;
      const overNav = navbar && navbar.contains(e.target);
      if (!overNav && !navDropdownOpen && y > navBottom + READING_REVEAL_MARGIN) scheduleReadingHide('top');
      else setReadingReveal('top', true);
    }

    // --- Footbar (basso)
    const footerTop = footer ? footer.getBoundingClientRect().top : h - 35;
    if (y >= h - READING_REVEAL_BOTTOM_ZONE) {
      setReadingReveal('bottom', true);
    } else if (body.classList.contains('reading-reveal-bottom')) {
      const overFooter = footer && footer.contains(e.target);
      if (!overFooter && y < footerTop - READING_REVEAL_MARGIN) scheduleReadingHide('bottom');
      else setReadingReveal('bottom', true);
    }
  });

  document.addEventListener("keydown", (e) => {
    // Esc esce dalla lettura solo se non è già stato usato (autocomplete, blocchi, ricerca...)
    if (e.key === "Escape" && isReadingMode && !e.defaultPrevented) {
      setReadingMode(false);
    }
  });

  if (preview) {
    preview.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const { Menu, MenuItem, getCurrentWindow } = require('@electron/remote');
      const menu = new Menu();
      
      if (!isReadingMode) {
        menu.append(new MenuItem({
          label: 'Enable Reading Mode',
          click: () => { setReadingMode(true); }
        }));
      } else {
        menu.append(new MenuItem({
          label: 'Disable Reading Mode',
          click: () => { setReadingMode(false); }
        }));
      }
      
      menu.popup({ window: getCurrentWindow() });
    });
  }

  function updateExplorerToggleBtn() {
    if (!btnToggleExplorer) return;
    const isClosed = !explorerPanel || explorerPanel.classList.contains('hidden');
    btnToggleExplorer.textContent = isClosed ? '>' : '<';
  }

  function updateExplorerFolderBtn() {
    if (!openFolderBtn) return;
    if (currentFolderPath) {
      openFolderBtn.setAttribute('data-i18n-title', 'new_folder');
      openFolderBtn.title = i18n.t('new_folder') || 'New folder';
      openFolderBtn.innerHTML = NEW_FOLDER_SVG;
    } else {
      openFolderBtn.setAttribute('data-i18n-title', 'open_folder');
      openFolderBtn.title = i18n.t('open_folder') || 'Open folder';
      openFolderBtn.innerHTML = OPEN_FOLDER_SVG;
    }
  }

  if (btnToggleExplorer) {
    btnToggleExplorer.addEventListener('click', () => {
      if (explorerPanel) {
        explorerPanel.classList.toggle('hidden');
        if (explorerResizer) explorerResizer.classList.toggle('hidden', explorerPanel.classList.contains('hidden'));
        updateExplorerToggleBtn();
      }
    });
  }
  updateExplorerToggleBtn();
  updateExplorerFolderBtn();

  // --- LOGICA RIDIMENSIONAMENTO (RESIZER) ---
  let isExplorerResizing = false;
  if (explorerPanel) {
    explorerPanel.addEventListener('transitionend', (e) => {
      if (e.target === explorerPanel && e.propertyName === 'margin-left') {
        if (typeof scheduleScrollMapRebuildOnResize === 'function') {
          scheduleScrollMapRebuildOnResize();
        }
      }
    });
  }

  if (explorerResizer && explorerPanel) {
    let isResizing = false;

    explorerResizer.addEventListener('mousedown', (e) => {
      isResizing = true;
      isExplorerResizing = true;
      document.body.style.cursor = 'ew-resize';
      explorerResizer.classList.add('is-resizing');
      e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
      if (!isResizing) return;
      let newWidth = e.clientX;
      // Limiti minimi e massimi per l'explorer
      if (newWidth < 150) newWidth = 150;
      if (newWidth > window.innerWidth * 0.7) newWidth = window.innerWidth * 0.7; 

      explorerPanel.style.width = newWidth + 'px';
      document.documentElement.style.setProperty('--explorer-width', newWidth + 'px');
    });

    document.addEventListener('mouseup', () => {
      if (isResizing) {
        isResizing = false;
        isExplorerResizing = false;
        document.body.style.cursor = 'default';
        explorerResizer.classList.remove('is-resizing');
        if (typeof scheduleScrollMapRebuildOnResize === 'function') {
          scheduleScrollMapRebuildOnResize();
        }
      }
    });
  }

  newFileBtn && newFileBtn.addEventListener("click", () => {
    if (!confirmLeaveCollabIfActive('action_create_new')) {
      return;
    }

    if (!currentFolderPath) {
      if (typeof createNewFile === 'function') createNewFile();
      return;
    }

    // Creazione del campo input inline
    const inputContainer = document.createElement('div');
    inputContainer.className = 'tree-item tree-file';
    inputContainer.innerHTML = `<span class="tree-file-icon">${FILE_SVG}</span>`;

    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'nuovo-file.md';
    input.className = 'tree-inline-input';

    inputContainer.appendChild(input);

    // Posiziona l'input in cima alla lista
    if (fileTree.firstChild) {
      fileTree.insertBefore(inputContainer, fileTree.firstChild);
    } else {
      fileTree.appendChild(inputContainer);
    }

    input.focus();

    let isHandled = false;

    const handleInputSubmit = () => {
      if (isHandled) return;
      isHandled = true;

      const filename = input.value.trim();
      if (filename) {
        const finalName = filename.endsWith('.md') ? filename : filename + '.md';
        const fullPath = path.join(currentFolderPath, finalName);

        if (!fs.existsSync(fullPath)) {
          fs.writeFileSync(fullPath, '', 'utf8');
          if (typeof openFileInTab === 'function') {
            openFileInTab(fullPath, '');
          }
        } else {
          dialog.showErrorBox('Errore', 'Un file con questo nome esiste già.');
        }
      }

      // Ricarica la vista della cartella
      openFolder(currentFolderPath);
    };

    // Conferma col tasto Invio, annulla con Esc
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') handleInputSubmit();
      if (e.key === 'Escape') {
        isHandled = true;
        openFolder(currentFolderPath);
      }
    });

    // Se l'utente clicca fuori dall'input, il file viene creato
    input.addEventListener('blur', handleInputSubmit);
  });

  function createNewFolderInline() {
    if (!currentFolderPath || !fileTree) return;
    if (fileTree.querySelector('.tree-inline-input')) return;

    const inputContainer = document.createElement('div');
    inputContainer.className = 'tree-item tree-folder-header';
    inputContainer.innerHTML = `
      <span class="tree-folder-chevron" style="visibility:hidden;">${FOLDER_CHEVRON_SVG}</span>
      <span class="tree-folder-icon">${FOLDER_SVG}</span>
    `;

    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = i18n.t('new_folder') || 'nuova-cartella';
    input.className = 'tree-inline-input';

    inputContainer.appendChild(input);

    if (fileTree.firstChild) {
      fileTree.insertBefore(inputContainer, fileTree.firstChild);
    } else {
      fileTree.appendChild(inputContainer);
    }

    input.focus();

    let isHandled = false;
    const handleFolderSubmit = () => {
      if (isHandled) return;
      isHandled = true;

      const folderName = input.value.trim();
      if (folderName) {
        const fullPath = path.join(currentFolderPath, folderName);
        if (!fs.existsSync(fullPath)) {
          try {
            fs.mkdirSync(fullPath, { recursive: true });
          } catch (err) {
            dialog.showErrorBox(i18n.t('dialog_error_title') || 'Error', err.message);
          }
        } else {
          dialog.showErrorBox('Errore', i18n.t('dialog_file_exists') || 'Una cartella con questo nome esiste già.');
        }
      }
      openFolder(currentFolderPath);
    };

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') handleFolderSubmit();
      if (e.key === 'Escape') {
        isHandled = true;
        openFolder(currentFolderPath);
      }
    });

    input.addEventListener('blur', handleFolderSubmit);
  }

  let autosaveInterval = null;

  const container = document.getElementById('container');
  if (container && editor && preview) {
    container.className = "split-view";
    
    container.removeAttribute("style");
    if(editor.parentElement) editor.parentElement.removeAttribute("style");
    preview.removeAttribute("style");
  }

  // Theme & language initialized via settings segmented buttons

  // ===== AUTOSAVE =====
  const AUTOSAVE_KEY = 'mark.autosaveEnabled';
  const AUTOSAVE_MS = 2000;
  const AUTOSAVE_DEBOUNCE_MS = 1000;
  let autosaveDebounceTimer = null;

  function triggerAutosaveDebounced() {
    if (!autosaveSwitch || !autosaveSwitch.checked) return;
    if (autosaveDebounceTimer) clearTimeout(autosaveDebounceTimer);
    autosaveDebounceTimer = setTimeout(() => {
      try {
        const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
        if (activeTab && activeTab.filePath && activeTab.isDirty && !activeTab.isPdf && typeof saveSpecificTab === 'function') {
          document.dispatchEvent(new Event('autosave'));
          saveSpecificTab(activeTab);
        }
      } catch (err) { console.error('[autosave debounced] error:', err); }
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  if (autosaveSwitch) {
    const savedAutosave = localStorage.getItem(AUTOSAVE_KEY);
    if (savedAutosave !== null) autosaveSwitch.checked = savedAutosave === 'true';
  }
  function startAutosave() {
    if (autosaveInterval) return;
    autosaveInterval = setInterval(() => {
      try {
        if (autosaveSwitch && autosaveSwitch.checked) {
          const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
          if (activeTab && activeTab.filePath && activeTab.isDirty && !activeTab.isPdf && typeof saveSpecificTab === 'function') {
            document.dispatchEvent(new Event('autosave'));
            saveSpecificTab(activeTab);
          }
          if (collabTabId && typeof getCollabTab === 'function') {
            const cTab = getCollabTab();
            if (cTab && cTab.id !== activeTabId && cTab.filePath && cTab.isDirty && typeof saveSpecificTab === 'function') {
              saveSpecificTab(cTab);
            }
          }
        }
      } catch (err) { console.error('[autosave] error:', err); }
    }, AUTOSAVE_MS);
  }
  function stopAutosave() {
    if (autosaveInterval) { clearInterval(autosaveInterval); autosaveInterval = null; }
    if (autosaveDebounceTimer) { clearTimeout(autosaveDebounceTimer); autosaveDebounceTimer = null; }
  }
  if (autosaveSwitch) {
    autosaveSwitch.addEventListener("change", function () {
      const enabled = this.checked;
      localStorage.setItem(AUTOSAVE_KEY, String(enabled));
      if (enabled) {
        startAutosave();
        showNotification && showNotification(i18n.t('notif_autosave_on'), 'success');
        const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
        if (activeTab && activeTab.filePath && activeTab.isDirty) {
          triggerAutosaveDebounced();
        }
      } else {
        stopAutosave();
        showNotification && showNotification(i18n.t('notif_autosave_off'), 'info');
      }
    });
    if (autosaveSwitch.checked) startAutosave();
  }
  window.addEventListener('blur', () => {
    if (autosaveSwitch && autosaveSwitch.checked) {
      const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
      if (activeTab && activeTab.filePath && activeTab.isDirty && !activeTab.isPdf && typeof saveSpecificTab === 'function') {
        saveSpecificTab(activeTab);
      }
    }
  });

  // ===== EXPLORER / FILE TREE (come prima) =====
  if (explorerPanel) explorerPanel.classList.add("hidden");
  openFolderBtn && openFolderBtn.addEventListener("click", async () => {
    if (!currentFolderPath) {
      const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
      if (!result.canceled && result.filePaths.length > 0) openFolder(result.filePaths[0]);
    } else {
      createNewFolderInline();
    }
  });
  collapseAllBtn && collapseAllBtn.addEventListener("click", () => collapseAllFolders());
  refreshExplorerBtn && refreshExplorerBtn.addEventListener("click", () => { if (currentFolderPath) openFolder(currentFolderPath); });

  folderPathEl && folderPathEl.addEventListener("click", async (e) => {
    if (e.button !== 0) return;
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory"],
      defaultPath: currentFolderPath || undefined
    });
    if (!result.canceled && result.filePaths.length > 0) {
      openFolder(result.filePaths[0]);
    }
  });

  folderPathEl && folderPathEl.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (currentFolderPath) {
      showOpenFolderPathContextMenu(currentFolderPath);
    }
  });

  // ===== WORD COUNT =====
  const updateWordCount = () => {
    if (!wordCountEl) return;
    const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
    if (activeTab && activeTab.isGraph) {
      if (typeof updateConceptMapFooter === 'function') {
        updateConceptMapFooter();
      }
      return;
    }
    if (activeTab && activeTab.isPdf) {
      wordCountEl.textContent = i18n.t('pdf_document') || 'PDF Document';
      return;
    }
    if (!editor) return;
    const text = editor.value;
    if (!text) {
      wordCountEl.textContent = i18n.t('word_count', { count: 0 });
      return;
    }
    const words = text.match(/\b[\p{L}\p{N}_]{2,}\b/gu);
    wordCountEl.textContent = i18n.t('word_count', { count: words ? words.length : 0 });
  };

  // ===== DIRTY FLAG =====
  const setDirty = (dirty) => {
    // Concept map e PDF non si modificano dall'editor: non diventano mai "da salvare"
    if (dirty && isNonTextTabActive()) return;
    isDirty = dirty;
    if (title) title.textContent = "";
    const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
    if (activeTab) {
      activeTab.isDirty = dirty;
      if (typeof updateTabDirtyIndicator === 'function') {
        updateTabDirtyIndicator(activeTab.id, dirty);
      }
    }
    if (typeof updateTitlebarTitle === 'function') {
      updateTitlebarTitle();
    }
    if (dirty && typeof triggerAutosaveDebounced === 'function') {
      triggerAutosaveDebounced();
    }
  };

  // ====== CALLOUT / ALERT BLOCKQUOTES & COLOR PICKER ======
  const CALLOUT_REGEX = /^\s*\[!\s*([A-Za-z0-9_\-]+(?:\s+[A-Za-z0-9_\-]+)*)\s*(?::)?\s*(?:#([0-9a-fA-F]{3,8}))?\s*\](?:\s*<br\s*\/?>)?/i;

  function getCalloutColor(tagName, hex) {
    if (hex) {
      return hex.startsWith('#') ? hex : '#' + hex;
    }
    const norm = (tagName || '').trim().toUpperCase();
    if (['IMPORTANT', 'CAUTION', 'ERROR', 'DANGER'].includes(norm)) {
      return '#ef4444'; // Rosso (Default Important)
    }
    if (['WARNING', 'ATTENTION'].includes(norm)) {
      return '#f59e0b'; // Giallo / Amber (Default Warning)
    }
    // Altro verde di default come richiesto dall'utente
    return '#10b981'; // Verde (Default Note, Tip, etc.)
  }

  function getCalloutIconSvg(tagName) {
    const norm = (tagName || '').trim().toUpperCase();
    if (['IMPORTANT', 'CAUTION', 'ERROR', 'DANGER'].includes(norm)) {
      return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;
    }
    if (['WARNING', 'ATTENTION'].includes(norm)) {
      return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`;
    }
    if (['TIP', 'IDEA'].includes(norm)) {
      return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"></path><path d="M9 18h6"></path><path d="M10 22h4"></path></svg>`;
    }
    return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>`;
  }

  function hexToRgba(hex, alpha = 1) {
    if (!hex) return `rgba(16, 185, 129, ${alpha})`;
    let c = hex.replace('#', '').trim();
    if (c.length === 3) c = c.split('').map(x => x + x).join('');
    const num = parseInt(c, 16);
    if (isNaN(num)) return `rgba(16, 185, 129, ${alpha})`;
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function processCalloutAlerts(container) {
    if (!container) return;
    const blockquotes = container.querySelectorAll('blockquote');
    let calloutIndex = 0;

    blockquotes.forEach(bq => {
      const firstP = bq.querySelector('p');
      if (!firstP) return;

      const text = firstP.innerHTML;
      const match = text.match(CALLOUT_REGEX);
      if (!match) return;

      const fullTag = match[0];
      const tagName = match[1].trim();
      const colorHex = match[2];

      const color = getCalloutColor(tagName, colorHex);
      const iconSvg = getCalloutIconSvg(tagName);

      firstP.innerHTML = firstP.innerHTML.slice(fullTag.length).trim();
      if (!firstP.innerHTML || firstP.innerHTML === '<br>' || firstP.innerHTML === '<br/>') {
        firstP.remove();
      }

      bq.classList.add('callout-alert');
      bq.dataset.calloutTag = tagName;
      bq.dataset.calloutColor = color;
      bq.dataset.calloutIndex = String(calloutIndex);

      bq.style.setProperty('--callout-color', color);
      bq.style.setProperty('--callout-bg', hexToRgba(color, 0.05));
      bq.style.setProperty('--callout-bg-hover', hexToRgba(color, 0.09));
      bq.style.setProperty('--callout-border', hexToRgba(color, 0.22));
      bq.style.borderLeftColor = color;

      const contentDiv = document.createElement('div');
      contentDiv.className = 'callout-content';
      while (bq.firstChild) {
        contentDiv.appendChild(bq.firstChild);
      }

      const headerDiv = document.createElement('div');
      headerDiv.className = 'callout-header';
      headerDiv.style.color = color;
      headerDiv.setAttribute('title', i18n.t('callout_click_color') || 'Clicca per scegliere il colore');
      headerDiv.innerHTML = `
        <span class="callout-icon">${iconSvg}</span>
        <span class="callout-title">${escapeHtml(tagName)}</span>
        <button type="button" class="callout-color-btn" title="${escapeHtml(i18n.t('callout_click_color') || 'Cambia colore')}">
          <span class="callout-color-preview" style="background-color: ${color};"></span>
          <svg class="callout-color-palette-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="13.5" cy="6.5" r=".5" fill="currentColor"></circle><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"></circle><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"></circle><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"></circle><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"></path></svg>
        </button>
      `;

      bq.appendChild(headerDiv);
      bq.appendChild(contentDiv);

      calloutIndex++;
    });
  }

  let currentCalloutPicker = null;

  function closeCalloutColorPicker() {
    if (currentCalloutPicker) {
      try { currentCalloutPicker.remove(); } catch (_) {}
      currentCalloutPicker = null;
    }
  }

  function openCalloutColorPicker(blockquote, event) {
    closeCalloutColorPicker();

    const calloutIndex = parseInt(blockquote.dataset.calloutIndex, 10);
    const currentColor = blockquote.dataset.calloutColor || '#10b981';
    const currentTag = blockquote.dataset.calloutTag || 'NOTE';
    const defaultColor = getCalloutColor(currentTag, null);

    const popover = document.createElement('div');
    popover.id = 'callout-picker-popover';

    const presets = [
      { color: '#ef4444', name: 'Rosso' },
      { color: '#f97316', name: 'Arancione' },
      { color: '#f59e0b', name: 'Giallo' },
      { color: '#10b981', name: 'Verde' },
      { color: '#007acc', name: 'Azzurro' },
      { color: '#8b5cf6', name: 'Viola' },
      { color: '#ec4899', name: 'Rosa' },
      { color: '#64748b', name: 'Ardesia' }
    ];

    const swatchesHtml = presets.map(p => {
      const isActive = p.color.toLowerCase() === currentColor.toLowerCase() ? ' active' : '';
      return `<button type="button" class="callout-swatch${isActive}" data-color="${p.color}" title="${p.name} (${p.color})" style="background-color: ${p.color};"></button>`;
    }).join('');

    popover.innerHTML = `
      <div class="callout-picker-header">
        <div class="callout-picker-title">
          <span class="callout-picker-badge" style="background-color: ${currentColor};"></span>
          <span>${escapeHtml(currentTag)}</span>
        </div>
        <button type="button" class="callout-picker-close-btn" title="Chiudi">×</button>
      </div>
      
      <div class="callout-picker-section-label">${escapeHtml(i18n.t('callout_presets') || 'Predefiniti')}</div>
      <div class="callout-picker-swatches">
        ${swatchesHtml}
      </div>

      <div class="callout-picker-section-label">${escapeHtml(i18n.t('callout_custom') || 'Personalizzato')}</div>
      <div class="callout-picker-custom-row">
        <input type="color" class="callout-picker-color-input" value="${currentColor}">
        <input type="text" class="callout-picker-hex-input" value="${currentColor}" maxlength="7" spellcheck="false">
        <button type="button" class="callout-picker-apply-btn">OK</button>
      </div>

      <div class="callout-picker-footer">
        <button type="button" class="callout-picker-reset-btn" title="Ripristina colore di default (${defaultColor})">
          ↺ ${escapeHtml(i18n.t('callout_default') || 'Default')}
        </button>
      </div>
    `;

    document.body.appendChild(popover);
    currentCalloutPicker = popover;

    let top = event.clientY + 12;
    let left = event.clientX - 50;

    const popWidth = 250;
    const popHeight = 220;
    if (left + popWidth > window.innerWidth - 16) {
      left = window.innerWidth - popWidth - 16;
    }
    if (left < 16) left = 16;

    if (top + popHeight > window.innerHeight - 16) {
      top = Math.max(16, event.clientY - popHeight - 12);
    }

    popover.style.top = `${top}px`;
    popover.style.left = `${left}px`;

    const closeBtn = popover.querySelector('.callout-picker-close-btn');
    closeBtn?.addEventListener('click', () => closeCalloutColorPicker());

    popover.querySelectorAll('.callout-swatch').forEach(btn => {
      btn.addEventListener('click', () => {
        const chosen = btn.dataset.color;
        closeCalloutColorPicker();
        updateCalloutColorInEditor(calloutIndex, chosen);
      });
    });

    const colorInput = popover.querySelector('.callout-picker-color-input');
    const hexInput = popover.querySelector('.callout-picker-hex-input');
    const applyBtn = popover.querySelector('.callout-picker-apply-btn');

    if (colorInput && hexInput) {
      colorInput.addEventListener('input', () => {
        hexInput.value = colorInput.value;
        const badge = popover.querySelector('.callout-picker-badge');
        if (badge) badge.style.backgroundColor = colorInput.value;
      });

      hexInput.addEventListener('input', () => {
        let val = hexInput.value.trim();
        if (!val.startsWith('#')) val = '#' + val;
        if (/^#[0-9a-fA-F]{6}$/i.test(val)) {
          colorInput.value = val;
          const badge = popover.querySelector('.callout-picker-badge');
          if (badge) badge.style.backgroundColor = val;
        }
      });

      const applyCustom = () => {
        let val = hexInput.value.trim();
        if (!val.startsWith('#')) val = '#' + val;
        if (/^#[0-9a-fA-F]{3,8}$/i.test(val)) {
          closeCalloutColorPicker();
          updateCalloutColorInEditor(calloutIndex, val);
        }
      };

      applyBtn?.addEventListener('click', applyCustom);
      hexInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          applyCustom();
        }
      });
    }

    const resetBtn = popover.querySelector('.callout-picker-reset-btn');
    resetBtn?.addEventListener('click', () => {
      closeCalloutColorPicker();
      updateCalloutColorInEditor(calloutIndex, null);
    });

    const onDocClick = (e) => {
      if (popover && !popover.contains(e.target) && !blockquote.contains(e.target)) {
        closeCalloutColorPicker();
        document.removeEventListener('pointerdown', onDocClick);
      }
    };
    setTimeout(() => {
      document.addEventListener('pointerdown', onDocClick);
    }, 10);
  }

  function updateCalloutColorInEditor(calloutIndex, newColorHex) {
    if (!editor) return;

    const regex = /\[!\s*([A-Za-z0-9_\-]+(?:\s+[A-Za-z0-9_\-]+)*)\s*(?::)?\s*(?:#([0-9a-fA-F]{3,8}))?\s*\]/g;
    let match;
    let currentIndex = 0;
    let found = null;

    while ((match = regex.exec(editor.value)) !== null) {
      if (currentIndex === calloutIndex) {
        found = {
          start: match.index,
          end: match.index + match[0].length,
          tagName: match[1].trim(),
          fullMatch: match[0]
        };
        break;
      }
      currentIndex++;
    }

    if (!found) return;

    let newTagStr;
    if (newColorHex) {
      const cleanHex = newColorHex.startsWith('#') ? newColorHex : '#' + newColorHex;
      newTagStr = `[!${found.tagName} ${cleanHex}]`;
    } else {
      newTagStr = `[!${found.tagName}]`;
    }

    const before = editor.value.substring(0, found.start);
    const after = editor.value.substring(found.end);
    const selStart = editor.selectionStart;
    const selEnd = editor.selectionEnd;

    executeAction("Change Callout Color", () => {
      editor.value = before + newTagStr + after;
      try {
        editor.setSelectionRange(selStart, selEnd);
      } catch (_) {}
      updatePreview();
      setDirty(true);
    });

    const colorMsg = newColorHex ? (newColorHex.startsWith('#') ? newColorHex : '#' + newColorHex) : (i18n.t('callout_default') || 'Default');
  }

  function attachCalloutInteractivity(container) {
    if (!container) return;
    const callouts = container.querySelectorAll('blockquote.callout-alert');
    callouts.forEach(bq => {
      bq.addEventListener('mousemove', (e) => {
        const rect = bq.getBoundingClientRect();
        const isLateral = (e.clientX - rect.left) <= 24;
        if (isLateral) {
          bq.style.cursor = 'pointer';
          bq.setAttribute('title', i18n.t('callout_click_color') || 'Clicca per scegliere il colore');
        } else {
          bq.style.cursor = 'default';
          if (!e.target.closest('.callout-header')) {
            bq.removeAttribute('title');
          }
        }
      });

      bq.addEventListener('click', (e) => {
        const rect = bq.getBoundingClientRect();
        const isLateral = (e.clientX - rect.left) <= 24;
        const isHeader = e.target.closest('.callout-header');
        const isBtn = e.target.closest('.callout-color-btn');

        if (isLateral || isHeader || isBtn) {
          e.preventDefault();
          e.stopPropagation();
          openCalloutColorPicker(bq, e);
        }
      });
    });
  }

  // ===== PREVIEW RENDER (con include) =====
  function updatePreview() {
    if (!editor || !preview) return;

    if (editor.value.length > 0 && typeof stopTypewriterEffect === 'function') {
      stopTypewriterEffect();
    }

    const rawOriginal = editor.value;
    let raw = preprocessCodeIncludes(rawOriginal);
    raw = processMath(raw);
    raw = processConceptWikilinks(raw);

    checkboxCount = 0;

    // Capture current scroll state
    const currentScrollTop = preview.scrollTop;
    isRenderingPreview = true;

    try {
      const tokens = marked.lexer(raw);
    function assignSourceLines(tokenList, startLine) {
      let line = startLine;
      for (const t of tokenList) {
        t.sourceLine = line;
        if (t.items) {
          let itemLine = line;
          for (const item of t.items) {
            item.sourceLine = itemLine;
            if (item.tokens) {
              assignSourceLines(item.tokens, itemLine);
            }
            itemLine += (item.raw.match(/\n/g) || []).length;
          }
        } else if (t.tokens) {
          let subLine = line;
          for (const sub of t.tokens) {
            sub.sourceLine = subLine;
            if (sub.tokens) {
              assignSourceLines(sub.tokens, subLine);
            }
            subLine += (sub.raw && typeof sub.raw === 'string' ? (sub.raw.match(/\n/g) || []).length : 0);
          }
        }
        line += (t.raw.match(/\n/g) || []).length;
      }
      return line;
    }
    assignSourceLines(tokens, 1);

    const html = sanitizeHtml(marked.parser(tokens));

    preview.innerHTML = html;
    processCalloutAlerts(preview);

    const imgs = preview.querySelectorAll('img');
    if (imgs.length > 0) {
      imgs.forEach(img => {
        const src = img.getAttribute('src');
        img.setAttribute('loading', 'lazy');
        img.style.height = 'auto';

        let alt = img.getAttribute('alt') || '';
        const originalAlt = alt.replace(/\u00A0/g, ' ').trim();

        const isBadge = img.classList.contains('badge-img') || isBadgeImage(src, originalAlt);
        if (isBadge) {
          img.classList.add('badge-img');
          img.style.display = 'inline-block';
          img.style.margin = '2px 3px';
          img.style.verticalAlign = 'middle';
          img.style.maxWidth = '100%';
          if (img.parentElement && img.parentElement.tagName === 'A') {
            img.parentElement.classList.add('badge-link');
          }
          const p = img.closest('p');
          if (p && !p.classList.contains('badge-paragraph')) {
            const hasNarrativeText = Array.from(p.childNodes).some(node => {
              if (node.nodeType === Node.TEXT_NODE) return node.textContent.trim().length > 0;
              if (node.nodeType === Node.ELEMENT_NODE) {
                if (node.tagName === 'BR') return false;
                if (node.classList.contains('badge-img')) return false;
                if (node.tagName === 'A' && (node.classList.contains('badge-link') || node.querySelector('.badge-img'))) return false;
                return true;
              }
              return false;
            });
            if (!hasNarrativeText) {
              p.classList.add('badge-paragraph');
            }
          }
        } else {
          let sizeInfo = null;
          const altTrimmed = originalAlt.replace(/\u00A0/g, ' ').trim();
          const sizeDefs = [
            { name: 'small', percent: 25 },
            { name: 'medium', percent: 50 },
            { name: 'large', percent: 75 },
            { name: 'full', percent: 100 }
          ];

          for (const s of sizeDefs) {
            const bracketRegex = new RegExp(String.raw`\[\s*${s.name}\s*\]`, 'i');
            const exactRegex = new RegExp(String.raw`^${s.name}$`, 'i');
            const pipeRegex = new RegExp(String.raw`\|\s*${s.name}\s*$`, 'i');
            const dashRegex = new RegExp(String.raw`\s+-\s+${s.name}\s*$`, 'i');

            if (bracketRegex.test(altTrimmed)) {
              sizeInfo = { name: s.name, percent: s.percent, cleanedAlt: altTrimmed.replace(bracketRegex, '').trim() };
              break;
            } else if (exactRegex.test(altTrimmed)) {
              sizeInfo = { name: s.name, percent: s.percent, cleanedAlt: '' };
              break;
            } else if (pipeRegex.test(altTrimmed)) {
              sizeInfo = { name: s.name, percent: s.percent, cleanedAlt: altTrimmed.replace(pipeRegex, '').trim() };
              break;
            } else if (dashRegex.test(altTrimmed)) {
              sizeInfo = { name: s.name, percent: s.percent, cleanedAlt: altTrimmed.replace(dashRegex, '').trim() };
              break;
            }
          }

          img.classList.remove('img-small', 'img-medium', 'img-large', 'img-full');

          if (sizeInfo) {
            img.classList.add(`img-${sizeInfo.name}`);
            img.setAttribute('data-size', sizeInfo.name);
            img.style.setProperty('width', sizeInfo.percent + '%', 'important');
            img.style.setProperty('max-width', sizeInfo.percent + '%', 'important');
            img.style.setProperty('height', 'auto', 'important');
            img.style.setProperty('display', 'block', 'important');
            img.style.setProperty('margin-left', 'auto', 'important');
            img.style.setProperty('margin-right', 'auto', 'important');
            img.setAttribute('alt', sizeInfo.cleanedAlt);
          } else {
            img.removeAttribute('data-size');
            img.style.removeProperty('width');
            img.style.setProperty('max-width', '100%');
            img.style.setProperty('height', 'auto');
            img.style.setProperty('display', 'block');
            img.style.setProperty('margin', '1.5rem auto');
          }
        }

        if (src && !src.match(/^(?:[a-z]+:)?\/\//i) && currentFilePath) {
          const folder = path.dirname(currentFilePath);
          const absolutePath = path.resolve(folder, src);
          const fileUrl = 'file://' + absolutePath.replace(/\\/g, '/');
          img.setAttribute('src', fileUrl);
        }

        if (!img.complete) {
          img.addEventListener('load', () => {
            scrollMapNeedsRebuild = true;
          }, { once: true });
        }
      });

      // Rimuove eventuali tag <br> tra badge adiacenti per garantire allineamento inline come su GitHub
      preview.querySelectorAll('br').forEach(br => {
        const prev = br.previousElementSibling;
        const next = br.nextElementSibling;
        const isPrevBadge = prev && (prev.classList.contains('badge-img') || prev.classList.contains('badge-link') || prev.querySelector?.('.badge-img'));
        const isNextBadge = next && (next.classList.contains('badge-img') || next.classList.contains('badge-link') || next.querySelector?.('.badge-img'));
        if (isPrevBadge && isNextBadge) {
          br.remove();
        }
      });
    }

    // Restore preview scroll position steadily without jumping
    preview.scrollTop = currentScrollTop;

    scrollMapNeedsRebuild = true;
    requestAnimationFrame(() => {
      isRenderingPreview = false;
    });

    const CODE_COPY_ICON = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>`;
    const CODE_CHECK_ICON = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>`;

    const pres = preview.querySelectorAll('pre');
    if (pres.length > 0) {
      pres.forEach(pre => {
        const codeBlock = pre.querySelector('code');
        if (!codeBlock || pre.querySelector('.code-copy-btn')) return;
        const copyBtn = document.createElement('button');
        copyBtn.className = 'code-copy-btn';
        copyBtn.setAttribute('title', 'Copia codice');
        copyBtn.setAttribute('type', 'button');
        copyBtn.innerHTML = CODE_COPY_ICON;
        copyBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const text = codeBlock.textContent;
          navigator.clipboard.writeText(text).then(() => {
            copyBtn.innerHTML = CODE_CHECK_ICON;
            copyBtn.classList.add('copied');
            setTimeout(() => {
              copyBtn.innerHTML = CODE_COPY_ICON;
              copyBtn.classList.remove('copied');
            }, 2000);
          }).catch(err => console.error('Errore copia codice:', err));
        });
        pre.appendChild(copyBtn);
      });
    }

    // Mermaid init
    if (window.mermaid) {
      try {
        if (!window.__mermaidInitialized) {
          mermaid.initialize({ startOnLoad: false });
          window.__mermaidInitialized = true;
        }
        if (preview.offsetParent) {
          mermaidReady = Promise.resolve(mermaid.init(undefined, ".mermaid")).catch(() => {});
        } else {
          // Anteprima nascosta (visual mode): le misure lì valgono zero, quindi si disegna
          // fuori dall'anteprima. Senza, i diagrammi esportati risultano vuoti.
          mermaidReady = Promise.all(Array.from(preview.querySelectorAll('.mermaid:not([data-processed])'), async (node) => {
            const id = `mermaid-hidden-${++hiddenMermaidCount}`;
            node.setAttribute('data-processed', 'true');
            try {
              const { svg } = await mermaid.render(id, node.textContent);
              node.innerHTML = svg;
            } catch (err) {
              console.warn('Mermaid render warning:', err);
              document.getElementById('d' + id)?.remove();
            }
          }));
        }
      } catch (e) { console.warn('Mermaid init warning:', e); }
    }

    // Math fallback
    if (window.renderMathInElement) {
      try {
        renderMathInElement(preview, {
          delimiters: [
            { left: "$$", right: "$$", display: true },
            { left: "$", right: "$", display: false }
          ],
          throwOnError: false, output: 'html', trust: isTrustedKatexCommand,
          macros: { "\\eqref": "\\href{#1}{}" }
        });
      } catch (_) {}
    }

    // Callout interactive listeners
    attachCalloutInteractivity(preview);
    
    // Re-apply preview search highlights if needed
    const sc = document.getElementById("search-container");
    if (sc && !sc.classList.contains("hidden")) {
      const container = document.getElementById("container");
      const isPreviewOnly = (container && container.className === "solo-preview") || (typeof isReadingMode !== 'undefined' && isReadingMode);
      if (isPreviewOnly) {
         // Debounce or just call it, but be careful not to loop
         setTimeout(() => performSearch(false), 10);
      }
    }
    } finally {
      requestAnimationFrame(() => {
        isRenderingPreview = false;
      });
      setTimeout(() => {
        isRenderingPreview = false;
      }, 50);
    }
  }

  // ====== PATH & CODE AUTOCOMPLETE ============================================
  function getCaretCoordinates(element, position) {
    const properties = [
      'direction', 'boxSizing', 'width', 'height', 'overflowX', 'overflowY',
      'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
      'borderStyle', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
      'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize',
      'fontSizeAdjust', 'lineHeight', 'fontFamily', 'textAlign', 'textTransform',
      'textIndent', 'textDecoration', 'letterSpacing', 'wordSpacing', 'tabSize',
      'whiteSpace', 'wordBreak', 'overflowWrap'
    ];

    const div = document.createElement('div');
    div.id = 'input-textarea-caret-position-mirror-div';
    document.body.appendChild(div);

    const style = div.style;
    const computed = window.getComputedStyle(element);

    style.whiteSpace = 'pre-wrap';
    style.wordWrap = 'break-word';
    style.position = 'absolute';
    style.visibility = 'hidden';
    style.top = '-9999px';
    style.left = '-9999px';

    properties.forEach(prop => {
      style[prop] = computed[prop];
    });

    style.overflow = 'hidden';

    div.textContent = element.value.substring(0, position);

    const span = document.createElement('span');
    span.textContent = element.value.substring(position) || '.';
    div.appendChild(span);

    const coordinates = {
      top: span.offsetTop + parseInt(computed.borderTopWidth || '0', 10),
      left: span.offsetLeft + parseInt(computed.borderLeftWidth || '0', 10),
      height: parseInt(computed.lineHeight || '0', 10) || parseInt(computed.fontSize || '0', 10) || 20
    };

    document.body.removeChild(div);
    return coordinates;
  }

  function detectPathContext(textBeforeCursor) {
    // 1. Markdown image: ![alt](typedPath
    const imgMd = textBeforeCursor.match(/!\[([^\]]*)\]\(([^)]*)$/);
    if (imgMd) {
      return {
        type: 'image',
        alt: imgMd[1],
        typedPath: imgMd[2],
        triggerStart: textBeforeCursor.length - imgMd[2].length,
        syntax: 'md-img'
      };
    }

    // 2. Mark code include: !(alt)[typedPath
    const codeInc = textBeforeCursor.match(/!\(([^)]*)\)\[([^\]]*)$/);
    if (codeInc) {
      return {
        type: 'code',
        alt: codeInc[1],
        typedPath: codeInc[2],
        triggerStart: textBeforeCursor.length - codeInc[2].length,
        syntax: 'mark-code'
      };
    }

    // 3. Markdown link or general include: [text](typedPath
    const linkMd = textBeforeCursor.match(/(?:^|[^!])\[([^\]]*)\]\(([^)]*)$/);
    if (linkMd) {
      return {
        type: 'all',
        alt: linkMd[1],
        typedPath: linkMd[2],
        triggerStart: textBeforeCursor.length - linkMd[2].length,
        syntax: 'md-link'
      };
    }

    // 4. HTML media / link tags: <img src="typedPath, <video src=, <a href=, etc.
    const htmlTag = textBeforeCursor.match(/<(img|source|video|audio|a|link|script)\s+[^>]*?(src|href)=["']([^"']*)$/i);
    if (htmlTag) {
      const isMedia = /^(img|source|video|audio)$/i.test(htmlTag[1]);
      return {
        type: isMedia ? 'image' : 'all',
        alt: '',
        typedPath: htmlTag[3],
        triggerStart: textBeforeCursor.length - htmlTag[3].length,
        syntax: 'html'
      };
    }

    // 5. Explicit relative or local path typed anywhere: ./path or ../path
    const relPath = textBeforeCursor.match(/(?:^|[\s"'\(])(\.{1,2}\/[^\s"'\)]*)$/);
    if (relPath) {
      return {
        type: 'all',
        alt: '',
        typedPath: relPath[1],
        triggerStart: textBeforeCursor.length - relPath[1].length,
        syntax: 'rel-path'
      };
    }

    return null;
  }

  const AUTOCOMPLETE_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'bmp', 'avif']);
  const AUTOCOMPLETE_CODE_EXTS = new Set(['js', 'ts', 'jsx', 'tsx', 'c', 'cpp', 'h', 'hpp', 'py', 'java', 'html', 'css', 'json', 'sh', 'rs', 'go', 'php', 'rb', 'sql', 'md', 'txt', 'xml', 'yaml', 'yml']);

  function getPathSuggestions(typedPath, contextType) {
    const baseDir = currentFilePath ? path.dirname(currentFilePath) : (currentFolderPath || process.cwd());
    let searchDir = baseDir;
    let filePrefix = typedPath || '';

    const lastSlashIndex = Math.max(typedPath.lastIndexOf('/'), typedPath.lastIndexOf('\\'));
    let dirPrefix = '';
    if (lastSlashIndex !== -1) {
      dirPrefix = typedPath.slice(0, lastSlashIndex + 1);
      const subDir = typedPath.slice(0, lastSlashIndex);
      filePrefix = typedPath.slice(lastSlashIndex + 1);
      searchDir = path.resolve(baseDir, subDir);

      // Se non esiste nella cartella del file ma abbiamo currentFolderPath, prova rispetto al workspace root
      if (!fs.existsSync(searchDir) && currentFolderPath && currentFolderPath !== baseDir) {
        const altDir = path.resolve(currentFolderPath, subDir);
        if (fs.existsSync(altDir)) {
          searchDir = altDir;
        }
      }
    }

    if (!fs.existsSync(searchDir)) return [];

    try {
      const stat = fs.statSync(searchDir);
      if (!stat.isDirectory()) return [];

      const entries = fs.readdirSync(searchDir, { withFileTypes: true });
      const results = [];
      const query = filePrefix.toLowerCase();

      for (const entry of entries) {
        const name = entry.name;
        if (name.startsWith('.') && !query.startsWith('.')) continue;
        if (name === 'node_modules' || name === '.git') continue;

        const isDir = entry.isDirectory();
        const ext = isDir ? '' : path.extname(name).slice(1).toLowerCase();

        let category = 'file';
        if (isDir) category = 'folder';
        else if (AUTOCOMPLETE_IMAGE_EXTS.has(ext)) category = 'image';
        else if (AUTOCOMPLETE_CODE_EXTS.has(ext)) category = (ext === 'md' ? 'markdown' : 'code');

        if (query && !name.toLowerCase().includes(query)) continue;

        const insertionPath = dirPrefix + name + (isDir ? '/' : '');

        results.push({
          name: name + (isDir ? '/' : ''),
          insertionPath,
          isDir,
          category,
          ext
        });
      }

      // Ordinamento prioritario: cartelle in cima, poi file corrispondenti al contesto
      results.sort((a, b) => {
        if (a.isDir && !b.isDir) return -1;
        if (!a.isDir && b.isDir) return 1;

        if (contextType === 'image') {
          const aIsImg = a.category === 'image';
          const bIsImg = b.category === 'image';
          if (aIsImg && !bIsImg) return -1;
          if (!aIsImg && bIsImg) return 1;
        } else if (contextType === 'code') {
          const aIsCode = a.category === 'code';
          const bIsCode = b.category === 'code';
          if (aIsCode && !bIsCode) return -1;
          if (!aIsCode && bIsCode) return 1;
        }

        const aStarts = a.name.toLowerCase().startsWith(query);
        const bStarts = b.name.toLowerCase().startsWith(query);
        if (aStarts && !bStarts) return -1;
        if (!aStarts && bStarts) return 1;

        return a.name.localeCompare(b.name);
      });

      return results.slice(0, 50);
    } catch (_) {
      return [];
    }
  }

  const AUTOCOMPLETE_ICONS = {
    folder: `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>`,
    image: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`,
    code: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`,
    markdown: `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm2 14H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z"/></svg>`,
    file: `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm2 14H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z"/></svg>`
  };

  const AUTOCOMPLETE_BADGES = {
    folder: 'cartella',
    image: 'immagine',
    code: 'codice',
    markdown: 'markdown',
    file: 'file'
  };

  let isAutocompleteActive = false;
  let autocompleteItems = [];
  let autocompleteSelectedIndex = 0;
  let autocompleteTriggerStart = 0;
  let autocompleteContext = null;
  let autocompleteDropdownEl = null;

  function ensureAutocompleteDropdown() {
    if (autocompleteDropdownEl) return autocompleteDropdownEl;

    const el = document.createElement('div');
    el.id = 'path-autocomplete-popover';
    el.style.display = 'none';
    el.innerHTML = `
      <div class="autocomplete-header">
        <span class="autocomplete-header-icon">${AUTOCOMPLETE_ICONS.folder}</span>
        <span class="autocomplete-header-title">Suggerimenti percorsi file</span>
      </div>
      <ul class="autocomplete-list" id="autocomplete-list"></ul>
      <div class="autocomplete-footer">
        <span><kbd>↑</kbd><kbd>↓</kbd> Naviga</span>
        <span><kbd>↵</kbd> Seleziona</span>
        <span><kbd>Esc</kbd> Chiudi</span>
      </div>
    `;

    // Evita che il click tolga il focus dall'editor
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
    });

    document.body.appendChild(el);
    autocompleteDropdownEl = el;
    return el;
  }

  function renderAutocompleteList() {
    if (!autocompleteDropdownEl) return;
    const listEl = autocompleteDropdownEl.querySelector('.autocomplete-list');
    const titleEl = autocompleteDropdownEl.querySelector('.autocomplete-header-title');
    const iconEl = autocompleteDropdownEl.querySelector('.autocomplete-header-icon');

    if (autocompleteContext && autocompleteContext.type === 'image') {
      titleEl.textContent = 'Importa immagine / percorsi';
      iconEl.innerHTML = AUTOCOMPLETE_ICONS.image;
    } else if (autocompleteContext && autocompleteContext.type === 'code') {
      titleEl.textContent = 'Includi codice / percorsi';
      iconEl.innerHTML = AUTOCOMPLETE_ICONS.code;
    } else {
      titleEl.textContent = 'Suggerimenti percorsi file';
      iconEl.innerHTML = AUTOCOMPLETE_ICONS.folder;
    }

    if (autocompleteItems.length === 0) {
      listEl.innerHTML = '<li class="autocomplete-empty">Nessun file o cartella corrispondente</li>';
      return;
    }

    let html = '';
    autocompleteItems.forEach((item, index) => {
      const isSelected = index === autocompleteSelectedIndex;
      const icon = AUTOCOMPLETE_ICONS[item.category] || AUTOCOMPLETE_ICONS.file;
      const badge = AUTOCOMPLETE_BADGES[item.category] || item.ext || 'file';
      html += `
        <li class="autocomplete-item ${isSelected ? 'selected' : ''}" data-index="${index}">
          <span class="autocomplete-item-icon">${icon}</span>
          <span class="autocomplete-item-name" title="${escapeHtml(item.insertionPath)}">${escapeHtml(item.name)}</span>
          <span class="autocomplete-item-badge">${escapeHtml(badge)}</span>
        </li>
      `;
    });

    listEl.innerHTML = html;

    listEl.querySelectorAll('.autocomplete-item').forEach(itemEl => {
      itemEl.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(itemEl.dataset.index, 10);
        if (!isNaN(idx)) {
          autocompleteSelectedIndex = idx;
          applySelectedAutocomplete();
          editor && editor.focus();
        }
      });
    });
  }

  function updateAutocompletePosition() {
    if (!isAutocompleteActive || !autocompleteDropdownEl || !editor) return;

    const coords = getCaretCoordinates(editor, editor.selectionStart);
    const editorRect = editor.getBoundingClientRect();

    const viewportTop = editorRect.top + coords.top - editor.scrollTop;
    const viewportLeft = editorRect.left + coords.left - editor.scrollLeft;

    if (viewportTop < editorRect.top - 10 || viewportTop > editorRect.bottom + 10) {
      closeAutocomplete();
      return;
    }

    const dropdownWidth = 320;
    const dropdownHeight = Math.min(260, 45 + autocompleteItems.length * 32);

    let top = viewportTop + coords.height + 4;
    let left = viewportLeft;

    if (top + dropdownHeight > window.innerHeight - 10) {
      top = viewportTop - dropdownHeight - 4;
    }
    if (top < 10) top = 10;

    if (left + dropdownWidth > window.innerWidth - 10) {
      left = window.innerWidth - dropdownWidth - 10;
    }
    if (left < 10) left = 10;

    autocompleteDropdownEl.style.top = `${Math.round(top)}px`;
    autocompleteDropdownEl.style.left = `${Math.round(left)}px`;
  }

  function showAutocompleteDropdown() {
    const dropdown = ensureAutocompleteDropdown();
    renderAutocompleteList();
    dropdown.style.display = 'flex';
    isAutocompleteActive = true;
    updateAutocompletePosition();

    const selectedItemEl = dropdown.querySelector('.autocomplete-item.selected');
    if (selectedItemEl) {
      selectedItemEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function closeAutocomplete() {
    isAutocompleteActive = false;
    autocompleteItems = [];
    autocompleteContext = null;
    if (autocompleteDropdownEl) {
      autocompleteDropdownEl.style.display = 'none';
    }
  }

  function navigateAutocomplete(direction) {
    if (!isAutocompleteActive || autocompleteItems.length === 0) return;
    autocompleteSelectedIndex = (autocompleteSelectedIndex + direction + autocompleteItems.length) % autocompleteItems.length;
    renderAutocompleteList();
    if (autocompleteDropdownEl) {
      const selectedItemEl = autocompleteDropdownEl.querySelector('.autocomplete-item.selected');
      if (selectedItemEl) {
        selectedItemEl.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function applySelectedAutocomplete() {
    if (!isAutocompleteActive || autocompleteItems.length === 0) return;
    const item = autocompleteItems[autocompleteSelectedIndex];
    if (!item) return;

    const cursor = editor.selectionStart;
    const text = editor.value;

    const beforeTrigger = text.slice(0, autocompleteTriggerStart);
    const afterCursor = text.slice(cursor);

    if (item.isDir) {
      executeAction("Path completion (folder)", () => {
        editor.value = beforeTrigger + item.insertionPath + afterCursor;
        const newCursor = beforeTrigger.length + item.insertionPath.length;
        editor.selectionStart = editor.selectionEnd = newCursor;
        updateEditorOverlay();
      });
      checkAndTriggerAutocomplete();
      return;
    }

    executeAction("Path completion", () => {
      editor.value = beforeTrigger + item.insertionPath + afterCursor;
      const newCursor = beforeTrigger.length + item.insertionPath.length;
      editor.selectionStart = editor.selectionEnd = newCursor;
      updatePreview();
      setDirty(true);
      updateEditorOverlay();
    });

    closeAutocomplete();
  }

  function checkAndTriggerAutocomplete() {
    if (!editor) return;
    const cursor = editor.selectionStart;
    if (cursor !== editor.selectionEnd) {
      closeAutocomplete();
      return;
    }

    const text = editor.value;
    const textBefore = text.slice(0, cursor);
    const context = detectPathContext(textBefore);

    if (!context) {
      closeAutocomplete();
      return;
    }

    const suggestions = getPathSuggestions(context.typedPath, context.type);
    if (suggestions.length === 0) {
      closeAutocomplete();
      return;
    }

    autocompleteContext = context;
    autocompleteTriggerStart = context.triggerStart;
    autocompleteItems = suggestions;
    if (autocompleteSelectedIndex >= suggestions.length) {
      autocompleteSelectedIndex = 0;
    }
    showAutocompleteDropdown();
  }

  // ===== Input Editor =====
  editor && editor.addEventListener('keydown', (e) => {
    if (isAutocompleteActive) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        navigateAutocomplete(1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        navigateAutocomplete(-1);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        applySelectedAutocomplete();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeAutocomplete();
        return;
      }
    }
    if (isTypewriterActive) {
      const isModifierOnly = ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key);
      if (!isModifierOnly) {
        stopTypewriterEffect();
      }
    }

    const pairs = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'", '`': '`' };
    const wrapPairs = { ...pairs, '*': '*', '_': '_', '~': '~', '$': '$', '<': '>' };
    const closingChars = [')', ']', '}', '"', "'", '`'];

    // 0. Auto-delete pair su Backspace se il cursore è direttamente tra di essi e non c'è nulla in mezzo
    if (e.key === 'Backspace' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      if (start === end && start > 0) {
        const prevChar = editor.value.charAt(start - 1);
        const nextChar = editor.value.charAt(start);
        if (pairs[prevChar] && pairs[prevChar] === nextChar) {
          e.preventDefault();
          executeAction("Delete Pair", () => {
            const left = editor.value.substring(0, start - 1);
            const right = editor.value.substring(start + 1);
            editor.value = left + right;
            editor.selectionStart = editor.selectionEnd = start - 1;
            editor.dispatchEvent(new Event('input', { bubbles: true }));
            updatePreview();
            setDirty(true);
            updateEditorOverlay();
          });
          return;
        }
      }
    }

    // 1. Overtyping: se premo chiusura e sono davanti a quella chiusura, avanzo
    if (!e.metaKey && !e.ctrlKey && !e.altKey && closingChars.includes(e.key)) {
      const start = editor.selectionStart;
      // Controllo che non ci sia selezione attiva
      if (start === editor.selectionEnd && editor.value.charAt(start) === e.key) {
        e.preventDefault();
        editor.selectionStart = editor.selectionEnd = start + 1;
        return;
      }
    }

    // 2. Selection wrapping con parentesi o simboli markdown
    if (!e.metaKey && !e.ctrlKey && !e.altKey && wrapPairs[e.key]) {
      const start = editor.selectionStart, end = editor.selectionEnd;
      if (start !== end) {
        e.preventDefault();
        const left = editor.value.substring(0, start), right = editor.value.substring(end);
        const selected = editor.value.substring(start, end);
        const pair = wrapPairs[e.key];
        executeAction("Wrap Pair", () => {
          editor.value = left + e.key + selected + pair + right;
          editor.selectionStart = start + 1;
          editor.selectionEnd = start + 1 + selected.length;
          editor.dispatchEvent(new Event('input', { bubbles: true }));
          updatePreview();
          setDirty(true);
          updateEditorOverlay();
        });
        return;
      }
    }

    // 3. Auto-close apertura quando non c'è selezione
    if (!e.metaKey && !e.ctrlKey && !e.altKey && Object.keys(pairs).includes(e.key)) {
      const start = editor.selectionStart, end = editor.selectionEnd;
      if (!shouldAutoClosePair(editor.value.charAt(start - 1), editor.value.charAt(end))) {
        // Adiacente a una parola: lascia digitare il singolo carattere senza chiuderlo
      } else {
        e.preventDefault();
        const left = editor.value.substring(0, start), right = editor.value.substring(end);
        const pair = pairs[e.key];
        executeAction("Auto-close", () => {
          editor.value = left + e.key + pair + right;
          editor.selectionStart = editor.selectionEnd = start + 1;
          editor.dispatchEvent(new Event('input', { bubbles: true }));
          updatePreview();
          setDirty(true);
          updateEditorOverlay();
        });
        return;
      }
    }

    if (e.key === "Tab") {
      e.preventDefault();
      const start = editor.selectionStart, end = editor.selectionEnd;
      if (!e.shiftKey && start === end && closingChars.includes(editor.value.charAt(start))) {
        editor.selectionStart = editor.selectionEnd = start + 1;
        return;
      }

      const tabSpaces = " ".repeat(currentTabSize);

      if (e.shiftKey) {
        executeAction("Unindent", () => {
          const lineStart = editor.value.lastIndexOf('\n', start - 1) + 1;
          let lineEnd = editor.value.indexOf('\n', end);
          if (lineEnd === -1) lineEnd = editor.value.length;

          const block = editor.value.substring(lineStart, lineEnd);
          const unindentRegex = new RegExp(`^(?: {1,${currentTabSize}}|\\t)`, 'gm');
          const unindentedBlock = block.replace(unindentRegex, '');

          editor.value = editor.value.substring(0, lineStart) + unindentedBlock + editor.value.substring(lineEnd);

          if (start === end) {
            const removed = block.length - unindentedBlock.length;
            const newCursor = Math.max(lineStart, start - removed);
            editor.selectionStart = editor.selectionEnd = newCursor;
          } else {
            editor.selectionStart = lineStart;
            editor.selectionEnd = lineStart + unindentedBlock.length;
          }
          updatePreview(); setDirty(true); updateEditorOverlay();
        });
        return;
      }

      executeAction("Indentation", () => {
        if (start === end) {
          const lineStart = editor.value.lastIndexOf('\n', start - 1) + 1;
          let lineEnd = editor.value.indexOf('\n', start);
          if (lineEnd === -1) lineEnd = editor.value.length;
          const currentLine = editor.value.substring(lineStart, lineEnd);

          const hrRegex = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
          const emptyListRegex = /^(\s*)([-*+]|\d+[.)]|(?:[-*+]|\d+[.)])\s+\[[ xX\-]\])\s*$/;
          const listWithTextRegex = /^(\s*)([-*+]|\d+[.)]|(?:[-*+]|\d+[.)])\s+\[[ xX\-]\])\s+/;
          const textMatch = currentLine.match(listWithTextRegex);

          const isHr = hrRegex.test(currentLine);
          const shouldIndentBeforeMarker = !isHr && (
            emptyListRegex.test(currentLine) ||
            (textMatch && start <= lineStart + textMatch[0].length)
          );

          if (shouldIndentBeforeMarker) {
            const beforeLine = editor.value.substring(0, lineStart);
            const rest = editor.value.substring(lineStart);
            editor.value = beforeLine + tabSpaces + rest;
            editor.selectionStart = editor.selectionEnd = start + currentTabSize;
          } else {
            const before = editor.value.substring(0, start);
            const after = editor.value.substring(end);
            editor.value = before + tabSpaces + after;
            editor.selectionStart = editor.selectionEnd = start + currentTabSize;
          }
        } else if (editor.value.substring(start, end).includes('\n')) {
          const lineStart = editor.value.lastIndexOf('\n', start - 1) + 1;
          let lineEnd = editor.value.indexOf('\n', end);
          if (lineEnd === -1) lineEnd = editor.value.length;
          const block = editor.value.substring(lineStart, lineEnd);
          const indentedBlock = block.replace(/^/gm, tabSpaces);
          editor.value = editor.value.substring(0, lineStart) + indentedBlock + editor.value.substring(lineEnd);
          editor.selectionStart = lineStart;
          editor.selectionEnd = lineStart + indentedBlock.length;
        } else {
          const before = editor.value.substring(0, start);
          const selected = editor.value.substring(start, end);
          const after = editor.value.substring(end);
          editor.value = before + tabSpaces + selected + after;
          editor.selectionStart = start + currentTabSize;
          editor.selectionEnd = end + currentTabSize;
        }
        updatePreview(); setDirty(true); updateEditorOverlay();
      }); return;
    }
    const isMod = isMac ? (e.metaKey || e.ctrlKey) : e.ctrlKey;
    if (isMod && !e.altKey) {
      const start = editor.selectionStart, end = editor.selectionEnd;
      const selected = editor.value.substring(start, end);
      const before = editor.value.substring(0, start), after = editor.value.substring(end);
      let formatted = null;
      let actionName = "Formatting Shortcut";
      let cursorStart = start;
      let cursorEnd = end;

      if (e.shiftKey) {
        switch (e.key.toLowerCase()) {
          case "x":
          case "s":
            if (selected.startsWith('~~') && selected.endsWith('~~') && selected.length >= 4) {
              formatted = selected.slice(2, -2);
              actionName = "Remove Strikethrough";
              cursorStart = start;
              cursorEnd = start + formatted.length;
            } else {
              formatted = `~~${selected}~~`;
              actionName = "Strikethrough";
              cursorStart = selected ? start + 2 : start + 2;
              cursorEnd = selected ? end + 2 : start + 2;
            }
            break;
          case "m":
          case "k":
            formatted = `$$\n${selected}\n$$`;
            actionName = "Math block";
            cursorStart = start + 3;
            cursorEnd = start + 3 + selected.length;
            break;
          case "t":
            formatted = `| Header 1 | Header 2 |\n|----------|----------|\n| Cell 1   | Cell 2   |\n| Cell 3   | Cell 4   |`;
            actionName = "Table block";
            cursorStart = start + formatted.length;
            cursorEnd = start + formatted.length;
            break;
          case "q":
            formatted = `> ${selected || 'quote'}`;
            actionName = "Quote";
            cursorStart = start + 2;
            cursorEnd = start + 2 + (selected ? selected.length : 5);
            break;
          case "c":
            formatted = `\`\`\`\n${selected}\n\`\`\``;
            actionName = "Code block";
            cursorStart = start + 4;
            cursorEnd = start + 4 + selected.length;
            break;
          case "u":
          case "8":
          case "*":
            formatted = `* ${selected || 'elem'}`;
            actionName = "Bullet List";
            cursorStart = start + 2;
            cursorEnd = start + 2 + (selected ? selected.length : 4);
            break;
          case "o":
          case "7":
          case "&":
            formatted = `1. ${selected || 'elem'}`;
            actionName = "Numbered List";
            cursorStart = start + 3;
            cursorEnd = start + 3 + (selected ? selected.length : 4);
            break;
          case "h":
          case "-":
          case "_":
            formatted = `***\n`;
            actionName = "Horizontal Rule";
            cursorStart = start + 4;
            cursorEnd = start + 4;
            break;
        }
      } else {
        switch (e.key) {
          case "1":
            formatted = `# ${selected}`;
            actionName = "Heading 1";
            cursorStart = start;
            cursorEnd = start + formatted.length;
            break;
          case "2":
            formatted = `## ${selected}`;
            actionName = "Heading 2";
            cursorStart = start;
            cursorEnd = start + formatted.length;
            break;
          case "3":
            formatted = `### ${selected}`;
            actionName = "Heading 3";
            cursorStart = start;
            cursorEnd = start + formatted.length;
            break;
          case "4":
            formatted = `#### ${selected}`;
            actionName = "Heading 4";
            cursorStart = start;
            cursorEnd = start + formatted.length;
            break;
          case "5":
            formatted = `##### ${selected}`;
            actionName = "Heading 5";
            cursorStart = start;
            cursorEnd = start + formatted.length;
            break;
          case "6":
            formatted = `###### ${selected}`;
            actionName = "Heading 6";
            cursorStart = start;
            cursorEnd = start + formatted.length;
            break;
          case "b": case "B":
            if (selected.startsWith('**') && selected.endsWith('**') && selected.length >= 4) {
              formatted = selected.slice(2, -2);
              actionName = "Remove Bold";
              cursorStart = start;
              cursorEnd = start + formatted.length;
            } else {
              formatted = `**${selected}**`;
              actionName = "Bold";
              cursorStart = selected ? start + 2 : start + 2;
              cursorEnd = selected ? end + 2 : start + 2;
            }
            break;
          case "i": case "I":
            if (selected.startsWith('*') && selected.endsWith('*') && selected.length >= 2 && !selected.startsWith('**')) {
              formatted = selected.slice(1, -1);
              actionName = "Remove Italic";
              cursorStart = start;
              cursorEnd = start + formatted.length;
            } else {
              formatted = `*${selected}*`;
              actionName = "Italic";
              cursorStart = selected ? start + 1 : start + 1;
              cursorEnd = selected ? end + 1 : start + 1;
            }
            break;
          case "u": case "U":
            if (selected.startsWith('<u>') && selected.endsWith('</u>') && selected.length >= 7) {
              formatted = selected.slice(3, -4);
              actionName = "Remove Underline";
              cursorStart = start;
              cursorEnd = start + formatted.length;
            } else {
              formatted = `<u>${selected}</u>`;
              actionName = "Underline";
              cursorStart = selected ? start + 3 : start + 3;
              cursorEnd = selected ? end + 3 : start + 3;
            }
            break;
          case "h": case "H":
          case "`":
            e.preventDefault();
            e.stopPropagation();
            executeAction("Code", () => {
              formatAsCode();
            });
            return;
        }
      }

      if (formatted !== null) {
        e.preventDefault();
        e.stopPropagation();
        executeAction(actionName, () => {
          editor.value = before + formatted + after;
          editor.selectionStart = cursorStart;
          editor.selectionEnd = cursorEnd;
          updatePreview(); setDirty(true); updateEditorOverlay();
        });
        return;
      }
    }
    if (e.key === "Enter") {
      const cursorPos = editor.selectionStart;
      const before = editor.value.substring(0, cursorPos);
      const currentLine = before.split('\n').pop();

      // Checkbox list numerata (es. "1. [ ] Testo")
      const numberedTaskMatch = currentLine.match(/^(\s*)(\d+)\.\s+\[([ xX\-])\]\s*(.*)$/);
      if (numberedTaskMatch) {
        const [, indent, number, check, content] = numberedTaskMatch;
        if (content.trim() === '') {
          e.preventDefault();
          executeAction("Remove List", () => {
            const lineStart = cursorPos - currentLine.length;
            if (indent.length >= currentTabSize) {
              const newIndent = indent.slice(0, -currentTabSize);
              const newLine = `${newIndent}${number}. [ ] `;
              editor.value = editor.value.substring(0, lineStart) + newLine + editor.value.substring(cursorPos);
              editor.selectionStart = editor.selectionEnd = lineStart + newLine.length;
            } else {
              editor.value = editor.value.substring(0, lineStart) + editor.value.substring(cursorPos);
              editor.selectionStart = editor.selectionEnd = lineStart;
            }
            updatePreview(); setDirty(true); updateEditorOverlay();
          });
          return;
        }
        e.preventDefault();
        const nextNumber = parseInt(number, 10) + 1;
        const newLine = `\n${indent}${nextNumber}. [ ] `;
        executeAction("Continue Numbered Checkbox", () => {
          editor.value = editor.value.substring(0, cursorPos) + newLine + editor.value.substring(cursorPos);
          editor.selectionStart = editor.selectionEnd = cursorPos + newLine.length;
          updatePreview(); setDirty(true); updateEditorOverlay();
        });
        return;
      }

      // Checkbox list puntata (es. "- [ ] Testo", "* [ ] Testo", "+ [ ] Testo")
      const taskMatch = currentLine.match(/^(\s*)([*+-])\s+\[([ xX\-])\]\s*(.*)$/);
      if (taskMatch) {
        const [, indent, marker, check, content] = taskMatch;
        if (content.trim() === '') {
          e.preventDefault();
          executeAction("Remove List", () => {
            const lineStart = cursorPos - currentLine.length;
            if (indent.length >= currentTabSize) {
              const newIndent = indent.slice(0, -currentTabSize);
              const newLine = `${newIndent}${marker} [ ] `;
              editor.value = editor.value.substring(0, lineStart) + newLine + editor.value.substring(cursorPos);
              editor.selectionStart = editor.selectionEnd = lineStart + newLine.length;
            } else {
              editor.value = editor.value.substring(0, lineStart) + editor.value.substring(cursorPos);
              editor.selectionStart = editor.selectionEnd = lineStart;
            }
            updatePreview(); setDirty(true); updateEditorOverlay();
          });
          return;
        }
        e.preventDefault();
        const newListItem = `\n${indent}${marker} [ ] `;
        executeAction("Continue Checkbox", () => {
          editor.value = editor.value.substring(0, cursorPos) + newListItem + editor.value.substring(cursorPos);
          editor.selectionStart = editor.selectionEnd = cursorPos + newListItem.length;
          updatePreview(); setDirty(true); updateEditorOverlay();
        });
        return;
      }

      const numberedListMatch = currentLine.match(/^(\s*)(\d+)\.\s(.*)$/);
      if (numberedListMatch) {
        const [, indent, number, content] = numberedListMatch;
        if (content.trim() === '') {
          e.preventDefault();
          executeAction("Remove List", () => {
            const lineStart = cursorPos - currentLine.length;
            if (indent.length >= currentTabSize) {
              const newIndent = indent.slice(0, -currentTabSize);
              const newLine = `${newIndent}${number}. `;
              editor.value = editor.value.substring(0, lineStart) + newLine + editor.value.substring(cursorPos);
              editor.selectionStart = editor.selectionEnd = lineStart + newLine.length;
            } else {
              editor.value = editor.value.substring(0, lineStart) + editor.value.substring(cursorPos);
              editor.selectionStart = editor.selectionEnd = lineStart;
            }
            updatePreview(); setDirty(true); updateEditorOverlay();
          }); return;
        }
        e.preventDefault();
        const nextNumber = parseInt(number, 10) + 1;
        const newLine = `\n${indent}${nextNumber}. `;
        executeAction("Continue Numbered List", () => {
          editor.value = editor.value.substring(0, cursorPos) + newLine + editor.value.substring(cursorPos);
          editor.selectionStart = editor.selectionEnd = cursorPos + newLine.length;
          updatePreview(); setDirty(true); updateEditorOverlay();
        }); return;
      }
      const hrRegex = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
      const listMatch = !hrRegex.test(currentLine) && currentLine.match(/^(\s*)([*+-])(?:\s+(.*)|\s*)$/);
      if (listMatch) {
        const indent = listMatch[1];
        const marker = listMatch[2];
        const content = (listMatch[3] || '').trim();
        if (content === '') {
          e.preventDefault();
          executeAction("Remove List", () => {
            const lineStart = cursorPos - currentLine.length;
            if (indent.length >= currentTabSize) {
              const newIndent = indent.slice(0, -currentTabSize);
              const newLine = `${newIndent}${marker} `;
              editor.value = editor.value.substring(0, lineStart) + newLine + editor.value.substring(cursorPos);
              editor.selectionStart = editor.selectionEnd = lineStart + newLine.length;
            } else {
              editor.value = editor.value.substring(0, lineStart) + editor.value.substring(cursorPos);
              editor.selectionStart = editor.selectionEnd = lineStart;
            }
            updatePreview(); setDirty(true); updateEditorOverlay();
          }); return;
        }
        e.preventDefault();
        const newListItem = `\n${indent}${marker} `;
        executeAction("Continue List", () => {
          editor.value = editor.value.substring(0, cursorPos) + newListItem + editor.value.substring(cursorPos);
          editor.selectionStart = editor.selectionEnd = cursorPos + newListItem.length;
          updatePreview(); setDirty(true); updateEditorOverlay();
        });
      }
    }
  });

  // ===== Caret Coordinates & Obsidian-Style Centered Writing =====
  let caretMirror = null;
  let caretMirrorMarker = null;

  function ensureCaretMirror() {
    if (!caretMirror) {
      caretMirror = document.getElementById('caret-mirror');
      if (!caretMirror) {
        caretMirror = document.createElement('div');
        caretMirror.id = 'caret-mirror';
        document.body.appendChild(caretMirror);
      }
    }
    if (!caretMirrorMarker) {
      caretMirrorMarker = document.createElement('span');
      caretMirrorMarker.textContent = '\u200b';
    }
  }

  let cachedMirrorText = null;
  let cachedMirrorWidth = null;
  let editorLineTops = null;
  let editorLineHeights = null;

  function syncCaretMirrorStyles(element) {
    ensureCaretMirror();
    const styles = window.getComputedStyle(element);
    caretMirror.style.width = element.clientWidth + 'px';
    caretMirror.style.boxSizing = styles.boxSizing;
    caretMirror.style.fontFamily = styles.fontFamily;
    caretMirror.style.fontSize = styles.fontSize;
    caretMirror.style.fontWeight = styles.fontWeight;
    caretMirror.style.fontStyle = styles.fontStyle;
    caretMirror.style.letterSpacing = styles.letterSpacing;
    caretMirror.style.lineHeight = styles.lineHeight;
    caretMirror.style.paddingTop = styles.paddingTop;
    caretMirror.style.paddingBottom = styles.paddingBottom;
    caretMirror.style.paddingLeft = styles.paddingLeft;
    caretMirror.style.paddingRight = styles.paddingRight;
    caretMirror.style.borderTopWidth = styles.borderTopWidth;
    caretMirror.style.borderLeftWidth = styles.borderLeftWidth;
    caretMirror.style.tabSize = styles.tabSize || '4';
    caretMirror.style.whiteSpace = 'pre-wrap';
    caretMirror.style.wordBreak = 'break-word';
    caretMirror.style.overflowWrap = 'break-word';
    return {
      lineHeight: parseFloat(styles.lineHeight) || 25.6,
      paddingTop: parseFloat(styles.paddingTop) || 20
    };
  }

  // ===== Synchronized Scroll Map (Block by Block & Line by Line) =====
  let syncBlocks = [];
  let scrollMapNeedsRebuild = true;

  function buildScrollMap() {
    if (!editor || !preview) return;
    const container = document.getElementById("container");
    if (container && container.classList.contains("solo-editor")) {
      scrollMapNeedsRebuild = true;
      return;
    }

    const editorMax = editor.scrollHeight - editor.clientHeight;
    const previewMax = preview.scrollHeight - preview.clientHeight;

    if (editorMax <= 0 || previewMax <= 0) {
      syncBlocks = [];
      scrollMapNeedsRebuild = false;
      return;
    }

    const text = editor.value;
    const editorWidth = editor.clientWidth;
    const { lineHeight: defaultLineHeight, paddingTop } = syncCaretMirrorStyles(editor);
    const lines = text.split('\n');
    const totalLines = lines.length;

    // Aggiorna caretMirror e le posizioni delle linee solo se il testo o la larghezza dell'editor sono cambiati
    if (text !== cachedMirrorText || editorWidth !== cachedMirrorWidth || !editorLineTops || editorLineTops.length !== totalLines) {
      const lineMinHeight = defaultLineHeight + 'px';
      let mirrorHtml = '';
      for (let i = 0; i < totalLines; i++) {
        const line = lines[i];
        mirrorHtml += `<div style="margin:0;padding:0;min-height:${lineMinHeight}">${line ? escapeHtml(line) : '<br>'}</div>`;
      }
      caretMirror.innerHTML = mirrorHtml;

      editorLineTops = new Float32Array(totalLines);
      editorLineHeights = new Float32Array(totalLines);
      const mirrorChildren = caretMirror.children;
      for (let i = 0; i < totalLines; i++) {
        const child = mirrorChildren[i];
        if (child) {
          editorLineTops[i] = child.offsetTop;
          editorLineHeights[i] = child.offsetHeight;
        } else {
          editorLineTops[i] = paddingTop + i * defaultLineHeight;
          editorLineHeights[i] = defaultLineHeight;
        }
      }
      cachedMirrorText = text;
      cachedMirrorWidth = editorWidth;
    }

    const blockSelector = [
      'h1[data-source-line]', 'h2[data-source-line]', 'h3[data-source-line]', 'h4[data-source-line]',
      'h5[data-source-line]', 'h6[data-source-line]', 'p[data-source-line]', 'ul[data-source-line]',
      'ol[data-source-line]', 'li[data-source-line]', 'pre[data-source-line]', 'blockquote[data-source-line]',
      'table[data-source-line]', 'hr[data-source-line]', 'div[data-source-line]',
      '.katex-display-container', 'img:not(.badge-img)'
    ].join(', ');
    const elements = preview.querySelectorAll(blockSelector);

    const previewRect = preview.getBoundingClientRect();
    const previewScrollTop = preview.scrollTop;

    // Misura il fondo del contenuto testuale dell'editor
    const lastIdx = editorLineTops.length - 1;
    const lastLineTop = lastIdx >= 0 ? editorLineTops[lastIdx] : 0;
    const lastLineHeight = lastIdx >= 0 ? editorLineHeights[lastIdx] : defaultLineHeight;
    const editorContentBottom = Math.max(1, lastLineTop + lastLineHeight - paddingTop);

    // Misura il fondo del contenuto renderizzato del preview
    let previewContentBottom = 0;
    const allPreviewChildren = preview.children;
    if (allPreviewChildren.length > 0) {
      const lastChild = allPreviewChildren[allPreviewChildren.length - 1];
      const lcRect = lastChild.getBoundingClientRect();
      previewContentBottom = Math.max(1, lcRect.bottom - previewRect.top + previewScrollTop - paddingTop);
    } else {
      previewContentBottom = Math.max(1, preview.scrollHeight - paddingTop);
    }

    const rawPoints = [];

    // Punto iniziale garantito: (0, 0)
    rawPoints.push({
      editorTop: 0,
      previewTop: 0
    });

    // Campiona gli elementi solo su documenti eccezionalmente lunghi mantenendo sempre i tipi di blocco primari
    let sampledElements = elements;
    if (elements.length > 250) {
      const step = Math.ceil(elements.length / 150);
      sampledElements = [];
      elements.forEach((el, idx) => {
        const cp = el.getAttribute('data-checkpoint');
        const isVital = cp === 'heading' || cp === 'code' || cp === 'table' ||
                        cp === 'image' || cp === 'blockquote' || cp === 'list' || cp === 'hr' ||
                        el.tagName.toLowerCase() === 'img' || el.classList.contains('katex-display-container');
        if (isVital || idx % step === 0 || idx === elements.length - 1) {
          sampledElements.push(el);
        }
      });
    }

    sampledElements.forEach(el => {
      let lineStart = null;
      const lineAttr = el.getAttribute('data-source-line');
      if (lineAttr) {
        lineStart = parseInt(lineAttr, 10);
      } else if (el.tagName.toLowerCase() === 'img') {
        const parentLine = el.closest('[data-source-line]')?.getAttribute('data-source-line');
        if (parentLine) lineStart = parseInt(parentLine, 10);
      } else if (el.classList.contains('katex-display-container')) {
        const parentLine = el.closest('[data-source-line]')?.getAttribute('data-source-line');
        if (parentLine) lineStart = parseInt(parentLine, 10);
      }
      if (!lineStart || isNaN(lineStart) || lineStart < 1) return;

      const lineIdx = lineStart - 1;
      const lineTop = (lineIdx < editorLineTops.length)
        ? editorLineTops[lineIdx]
        : (paddingTop + lineIdx * defaultLineHeight);

      const elRect = el.getBoundingClientRect();
      if (elRect.width === 0 && elRect.height === 0) return;

      const pTop = elRect.top - previewRect.top + previewScrollTop;
      const pBottom = elRect.bottom - previewRect.top + previewScrollTop;

      if (isNaN(pTop) || pTop < -50) return;

      const ye = Math.max(0, lineTop - paddingTop);
      const yp = Math.max(0, pTop - paddingTop);

      rawPoints.push({
        editorTop: ye,
        previewTop: yp
      });

      // Special Checkpoint: Immagine e testo subito sotto l'immagine
      if (el.tagName.toLowerCase() === 'img') {
        let nextTextLine = lineStart + 1;
        while (nextTextLine <= totalLines) {
          if (lines[nextTextLine - 1].trim().length > 0) break;
          nextTextLine++;
        }
        if (nextTextLine <= totalLines) {
          const nextIdx = nextTextLine - 1;
          const nextTop = (nextIdx < editorLineTops.length)
            ? editorLineTops[nextIdx]
            : (paddingTop + nextIdx * defaultLineHeight);
          rawPoints.push({
            editorTop: Math.max(0, nextTop - paddingTop),
            previewTop: Math.max(0, pBottom - paddingTop)
          });
        }
      }

      // Checkpoint per fine blocco multiriga (code blocks, tabelle, citazioni, paragrafi estesi)
      const lineEndAttr = el.getAttribute('data-source-line-end');
      if (lineEndAttr && el.tagName.toLowerCase() !== 'img') {
        const lineEnd = parseInt(lineEndAttr, 10);
        if (!isNaN(lineEnd) && lineEnd > lineStart && pBottom > pTop + 20) {
          const endIdx = lineEnd - 1;
          const endTop = (endIdx < editorLineTops.length)
            ? editorLineTops[endIdx]
            : (paddingTop + endIdx * defaultLineHeight);
          const endHeight = (endIdx < editorLineHeights.length)
            ? editorLineHeights[endIdx]
            : defaultLineHeight;
          rawPoints.push({
            editorTop: Math.max(0, endTop + endHeight - paddingTop),
            previewTop: Math.max(0, pBottom - paddingTop)
          });
        }
      }
    });

    // Checkpoint per la fine del contenuto testuale (prima dello spazio bianco)
    rawPoints.push({
      editorTop: editorContentBottom,
      previewTop: previewContentBottom
    });

    // Checkpoint per il fondo corsa massimo dello spazio bianco
    rawPoints.push({
      editorTop: editorMax,
      previewTop: previewMax
    });

    // Ordina tutti i punti
    rawPoints.sort((a, b) => a.editorTop - b.editorTop || a.previewTop - b.previewTop);

    // Filtra per garantire stretta monotonia crescente senza superare editorMax o previewMax
    const cleaned = [];
    let lastEditorTop = -1;
    let lastPreviewTop = -1;

    for (const b of rawPoints) {
      if (b.editorTop >= editorMax || b.previewTop >= previewMax) {
        continue;
      }
      if (b.editorTop > lastEditorTop && b.previewTop > lastPreviewTop) {
        cleaned.push(b);
        lastEditorTop = b.editorTop;
        lastPreviewTop = b.previewTop;
      }
    }

    // Aggiungi SEMPRE come punto terminale assoluto (editorMax, previewMax)
    cleaned.push({
      editorTop: editorMax,
      previewTop: previewMax
    });

    syncBlocks = cleaned;
    scrollMapNeedsRebuild = false;
  }

  function getPreviewScrollForEditor(editorScrollTop) {
    if (!editor || !preview) return 0;
    const editorMax = editor.scrollHeight - editor.clientHeight;
    const previewMax = preview.scrollHeight - preview.clientHeight;
    if (editorMax <= 0 || previewMax <= 0) return 0;

    if (syncBlocks.length < 2) {
      return (editorScrollTop / editorMax) * previewMax;
    }

    if (editorScrollTop <= 0.5) return 0;
    if (editorScrollTop >= editorMax - 0.5) return previewMax;

    let low = 0;
    let high = syncBlocks.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (syncBlocks[mid].editorTop <= editorScrollTop) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    const prev = syncBlocks[high];
    const next = syncBlocks[low];
    if (!prev || !next) return prev ? prev.previewTop : 0;

    const range = next.editorTop - prev.editorTop;
    if (range <= 0) return prev.previewTop;

    const progress = (editorScrollTop - prev.editorTop) / range;
    return prev.previewTop + progress * (next.previewTop - prev.previewTop);
  }

  function getEditorScrollForPreview(previewScrollTop) {
    if (!editor || !preview) return 0;
    const editorMax = editor.scrollHeight - editor.clientHeight;
    const previewMax = preview.scrollHeight - preview.clientHeight;
    if (editorMax <= 0 || previewMax <= 0) return 0;

    if (syncBlocks.length < 2) {
      return (previewScrollTop / previewMax) * editorMax;
    }

    if (previewScrollTop <= 0.5) return 0;
    if (previewScrollTop >= previewMax - 0.5) return editorMax;

    let low = 0;
    let high = syncBlocks.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (syncBlocks[mid].previewTop <= previewScrollTop) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    const prev = syncBlocks[high];
    const next = syncBlocks[low];
    if (!prev || !next) return prev ? prev.editorTop : 0;

    const range = next.previewTop - prev.previewTop;
    if (range <= 0) return prev.editorTop;

    const progress = (previewScrollTop - prev.previewTop) / range;
    return prev.editorTop + progress * (next.editorTop - prev.editorTop);
  }

  // ===== Autoscroll Sync =====
  let autoscrollEnabled = true;
  const savedAutoscroll = localStorage.getItem('autoscrollEnabled');
  if (savedAutoscroll !== null) {
    autoscrollEnabled = savedAutoscroll === 'true';
    autoscrollSwitch && (autoscrollSwitch.checked = autoscrollEnabled);
  }
  autoscrollSwitch && autoscrollSwitch.addEventListener("change", function () {
    autoscrollEnabled = this.checked;
    localStorage.setItem('autoscrollEnabled', autoscrollEnabled);
    if (autoscrollEnabled) {
      buildScrollMap();
      if (editor && preview) {
        preview.scrollTop = getPreviewScrollForEditor(editor.scrollTop);
      }
    }
  });

  function markUserScrolling(pane) {
    activeScrollPane = pane;
    clearTimeout(activeScrollTimer);
    activeScrollTimer = setTimeout(() => {
      activeScrollPane = null;
    }, 150);
  }

  if (editor) {
    editor.addEventListener('wheel', () => markUserScrolling('editor'), { passive: true });
    editor.addEventListener('touchstart', () => markUserScrolling('editor'), { passive: true });
    editor.addEventListener('touchmove', () => markUserScrolling('editor'), { passive: true });
    editor.addEventListener('pointerdown', () => markUserScrolling('editor'), { passive: true });
    editor.addEventListener('mouseenter', () => { if (!isSyncingScroll) markUserScrolling('editor'); }, { passive: true });
    editor.addEventListener('keydown', () => { if (!isSyncingScroll) markUserScrolling('editor'); }, { passive: true });
  }

  if (preview) {
    preview.addEventListener('wheel', () => markUserScrolling('preview'), { passive: true });
    preview.addEventListener('touchstart', () => markUserScrolling('preview'), { passive: true });
    preview.addEventListener('touchmove', () => markUserScrolling('preview'), { passive: true });
    preview.addEventListener('pointerdown', () => markUserScrolling('preview'), { passive: true });
    preview.addEventListener('mouseenter', () => { if (!isSyncingScroll) markUserScrolling('preview'); }, { passive: true });
  }

  editor && editor.addEventListener('scroll', () => {
    if (!autoscrollEnabled || isSyncingScroll || isRenderingPreview) return;
    if (activeScrollPane && activeScrollPane !== 'editor') return;

    if (scrollMapNeedsRebuild) {
      buildScrollMap();
    }

    markUserScrolling('editor');
    isSyncingScroll = true;
    preview.scrollTop = getPreviewScrollForEditor(editor.scrollTop);
    requestAnimationFrame(() => { isSyncingScroll = false; });
    setTimeout(() => { isSyncingScroll = false; }, 50);
  });

  preview && preview.addEventListener('scroll', () => {
    if (!autoscrollEnabled || isSyncingScroll || isRenderingPreview || !editor) return;
    if (activeScrollPane && activeScrollPane !== 'preview') return;

    if (scrollMapNeedsRebuild) {
      buildScrollMap();
    }

    markUserScrolling('preview');
    isSyncingScroll = true;
    editor.scrollTop = getEditorScrollForPreview(preview.scrollTop);
    requestAnimationFrame(() => { isSyncingScroll = false; });
    setTimeout(() => { isSyncingScroll = false; }, 50);
  });

  let resizeDebounceTimer = null;
  function scheduleScrollMapRebuildOnResize() {
    scrollMapNeedsRebuild = true;
    if (resizeDebounceTimer) clearTimeout(resizeDebounceTimer);
    resizeDebounceTimer = setTimeout(() => {
      if (!autoscrollEnabled || isSyncingScroll || isRenderingPreview) return;
      const container = document.getElementById("container");
      if (container && container.classList.contains("split-view")) {
        buildScrollMap();
        if (editor && preview) {
          preview.scrollTop = getPreviewScrollForEditor(editor.scrollTop);
        }
      }
    }, 120);
  }

  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => {
      if (isExplorerResizing) return;
      scheduleScrollMapRebuildOnResize();
    });
    if (editor) ro.observe(editor);
    if (preview) ro.observe(preview);
  } else {
    window.addEventListener('resize', () => {
      if (isExplorerResizing) return;
      scheduleScrollMapRebuildOnResize();
    });
  }

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      if (typeof buildScrollMap === 'function') {
        buildScrollMap();
      }
    });
  }

  let updateTimer = null;
  function scheduleUpdate() {
    if (updateTimer) clearTimeout(updateTimer);
    const docLength = editor ? editor.value.length : 0;
    // Aggiornamento reattivo per file normali (180ms), fluido e non bloccante per documenti grandi (320-450ms)
    const delay = docLength > 60000 ? 450 : (docLength > 20000 ? 320 : 180);
    updateTimer = setTimeout(() => {
      updatePreview();
      updateWordCount();
      const sc = document.getElementById("search-container");
      if (sc && !sc.classList.contains("hidden")) {
        performSearch(false);
      }
    }, delay);
  }
  const debouncedUpdate = scheduleUpdate;

  editor && editor.addEventListener("input", () => {
    if (editor.value.length > 0) {
      if (isTypewriterActive) {
        stopTypewriterEffect();
      }
    } else {
      if (typewriterIdleTimer) clearTimeout(typewriterIdleTimer);
      typewriterIdleTimer = setTimeout(() => {
        if (editor && editor.value.length === 0 && !isTypewriterActive) {
          startTypewriterEffect();
        }
      }, 2200);
    }

    if (isProgrammaticEdit) {
      scheduleUpdate();
      return;
    }
    const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
    if (activeTab) {
      activeTab.content = editor.value;
    }
    lastKnownEditorValue = editor.value;

    scheduleUpdate();
    if (!isDirty) {
      setDirty(true);
    }

    // Aggiorna highlight di ricerca solo se la barra di ricerca è aperta ed attiva
    if (searchMatches.length > 0) {
      const searchContainer = document.getElementById("search-container");
      if (searchContainer && !searchContainer.classList.contains("hidden")) {
        performSearch();
      } else {
        clearSearchHighlights();
      }
    }

    // Autocomplete percorsi e file (immagini, codice, link)
    checkAndTriggerAutocomplete();
  });

  if (editor) {
    editor.addEventListener('keyup', (e) => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
        checkAndTriggerAutocomplete();
      }
    });
    editor.addEventListener('scroll', () => {
      updateAutocompletePosition();
    });
    editor.addEventListener('click', () => {
      checkAndTriggerAutocomplete();
    });
  }

  document.addEventListener('pointerdown', (e) => {
    if (autocompleteDropdownEl && !autocompleteDropdownEl.contains(e.target) && e.target !== editor) {
      closeAutocomplete();
    }
  });

  window.addEventListener('resize', () => {
    updateAutocompletePosition();
  });

  // Disattiva typewriter su composizione caratteri speciali/IME
  editor && editor.addEventListener('compositionstart', () => {
    stopTypewriterEffect();
  });

  // Sync scroll for overlay and typewriter placeholder
  const overlay = document.getElementById('editor-overlay');
  const typewriterPlaceholder = document.getElementById('typewriter-placeholder');
  if (editor) {
    editor.addEventListener('scroll', () => {
      if (overlay) {
        overlay.scrollTop = editor.scrollTop;
        overlay.scrollLeft = editor.scrollLeft;
      }
      if (typewriterPlaceholder) {
        typewriterPlaceholder.scrollTop = editor.scrollTop;
        typewriterPlaceholder.scrollLeft = editor.scrollLeft;
      }
    });
    // Initial sync
    if (overlay) updateEditorOverlay();
  }

  // ===== TYPEWRITER OVERLAY PLACEHOLDER MODULE =====
  const TYPEWRITER_QUOTES = {
    it: [
      `## Il mio testamento\nLascio tutti i miei averi al mio gatto, ad eccezione della collezione di calzini spaiati che andrà al mio peggior nemico...`,
      `## Piano di invasione aliena\n1. Atterrare in silenzio nel parcheggio del discount.\n2. Chiedere la password del Wi-Fi agli umani.\n3. Ripartire delusi dopo aver letto i social.`,
      `## Lettera formale di scuse al tostapane\nCaro tostapane,\nti chiedo umilmente scusa per averti urlato contro stamattina. So che bruciare il pane a sinistra era un tuo modo di esprimere la tua personalità artistica.`,
      `## Routine mattutina per dominare il mondo\n- [ ] Ore 07:00: Sveglia e triplo caffè.\n- [ ] Ore 07:15: Crisi esistenziale di rito.\n- [ ] Ore 07:30: Conquista dei primi satelliti orbitali.\n- [ ] Ore 08:00: Doccia e biscotti al cioccolato.`,
      `## Diario segreto di un gatto domestico\n> Ore 03:42: Ho corso a perdifiato lungo il corridoio senza alcun motivo. Gli umani si sono svegliati nel terrore. La mia supremazia è confermata.`,
      `## Scaletta del concerto esclusivo sotto la doccia\n1. Bohemian Rhapsody (in falsetto stonato)\n2. Assolo d'aria con il flacone di shampoo\n3. Ringraziamenti al bagnoschiuma per il supporto morale`,
      `## Trattato di pace con il cavo delle cuffie\nArticolo 1: Il cavo si impegna solennemente a non annodarsi spontaneamente in nove dimensioni ogni volta che viene riposto in tasca per più di venti secondi...`,
      `## Progetto Top Secret: Macchina del Tempo a pedali\n\`\`\`python\ndef viaggia_nel_tempo(anno=1985):\n    pedala_forte()\n    # TODO: procurarsi 1.21 Gigawatt\n\`\`\``,
      `## Lista della spesa per l'apocalisse zombie\n- [x] Caffè in grani (priorità assoluta)\n- [ ] Mazza da baseball con chiodi\n- [ ] Caricabatterie di riserva\n- [ ] Biscotti (per mantenere alto il morale)`,
      `## Regolamento ufficiale della casa\n1. Chi finisce il rotolo di carta igienica deve rimetterne uno nuovo.\n2. Appoggiarlo sopra il porta-rotolo NON conta come averlo rimesso.\n3. Si applicano sanzioni severe.`
    ],
    en: [
      `## My Last Will and Testament\nI leave everything to my cat, except for my collection of tangled USB cables, which goes to whoever manages to untangle them...`,
      `## Alien Invasion Checklist\n1. Land quietly behind the local convenience store.\n2. Ask politely for the Wi-Fi password.\n3. Leave in disappointment after 5 minutes on social media.`,
      `## Formal Apology Letter to the Toaster\nDear toaster,\nI am truly sorry for yelling at you this morning. Burning the crust was an artistic choice, and I failed to respect your craft.`,
      `## Morning Routine for Galactic Domination\n- [ ] 07:00 AM: Wake up & triple espresso.\n- [ ] 07:15 AM: Brief existential crisis.\n- [ ] 07:30 AM: Conquer outer orbital satellites.\n- [ ] 08:00 AM: Breakfast smoothie.`,
      `## Secret Diary of an Indoor Cat\n> 03:42 AM: Screamed outside a closed bedroom door for an hour. Once opened, refused to walk in. Psychological dominance maintained.`,
      `## Setlist: Live World Tour Under the Shower Head\n1. Bohemian Rhapsody (dramatically off-key)\n2. Shampoo bottle microphone solo\n3. Emotional acceptance speech to the shower curtain`,
      `## Peace Treaty with My Earphone Cables\nArticle 1: The cables solemnly swear not to spontaneously braid themselves into a 4D knot whenever placed in a pocket for over 30 seconds...`,
      `## Blueprints: Bicycle-Powered Time Machine\n\`\`\`python\ndef time_travel(year=1985):\n    pedal_faster()\n    # TODO: acquire 1.21 Gigawatts\n\`\`\``,
      `## Zombie Apocalypse Shopping List\n- [x] Coffee beans (top survival priority)\n- [ ] Spiked baseball bat\n- [ ] Portable power bank\n- [ ] Chocolate chip cookies (for emotional stability)`,
      `## Official Household Rules\n1. Whoever finishes the toilet paper roll must replace it.\n2. Balancing the new roll on top of the empty one does NOT count.\n3. Violations will be prosecuted.`
    ]
  };

  let typewriterTimeout = null;
  let typewriterIdleTimer = null;
  let isTypewriterActive = false;
  let lastQuoteIndex = -1;

  function stopTypewriterEffect() {
    if (typewriterTimeout) {
      clearTimeout(typewriterTimeout);
      typewriterTimeout = null;
    }
    if (typewriterIdleTimer) {
      clearTimeout(typewriterIdleTimer);
      typewriterIdleTimer = null;
    }
    isTypewriterActive = false;
    document.body.classList.remove('typewriter-running');
    const placeholderEl = document.getElementById('typewriter-placeholder');
    if (placeholderEl) {
      placeholderEl.classList.remove('active');
      placeholderEl.innerHTML = '';
      placeholderEl.style.display = 'none';
    }
    const visualPlaceholderEl = document.getElementById('visual-typewriter-placeholder');
    if (visualPlaceholderEl) {
      visualPlaceholderEl.classList.remove('active');
      visualPlaceholderEl.innerHTML = '';
      visualPlaceholderEl.style.display = 'none';
    }
  }

  function startTypewriterEffect(forcedQuote = null) {
    if (!editor) return;

    // Se l'editor contiene già del testo reale, non mostrare overlay
    if (editor.value.length > 0) {
      stopTypewriterEffect();
      return;
    }

    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
      if (typeof getVisualEditorMarkdown === 'function' && getVisualEditorMarkdown().length > 0) {
        stopTypewriterEffect();
        return;
      }
    }

    // Se non ci sono tab aperti (schermata empty-state attiva), non mostrare overlay
    const emptyStateEl = document.getElementById('empty-state');
    if (emptyStateEl && !emptyStateEl.classList.contains('hidden')) {
      stopTypewriterEffect();
      return;
    }

    // Non avviare in modalità lettura o solo-preview
    if (typeof isReadingMode !== 'undefined' && isReadingMode) {
      stopTypewriterEffect();
      return;
    }
    const containerEl = document.getElementById('container');
    if (containerEl && containerEl.classList.contains('solo-preview')) {
      stopTypewriterEffect();
      return;
    }

    // Non avviare se collaborazione Yjs è attiva
    if (typeof getCollabState === 'function' && getCollabState().isActive) {
      stopTypewriterEffect();
      return;
    }

    // Cancella eventuali animazioni precedenti
    if (typewriterTimeout) {
      clearTimeout(typewriterTimeout);
      typewriterTimeout = null;
    }
    if (typewriterIdleTimer) {
      clearTimeout(typewriterIdleTimer);
      typewriterIdleTimer = null;
    }

    const placeholderEl = document.getElementById('typewriter-placeholder');
    const visualPlaceholderEl = document.getElementById('visual-typewriter-placeholder');
    if (!placeholderEl && !visualPlaceholderEl) return;

    isTypewriterActive = true;
    document.body.classList.add('typewriter-running');

    if (placeholderEl) {
      placeholderEl.style.display = '';
      placeholderEl.classList.add('active');
      placeholderEl.scrollTop = editor.scrollTop;
      placeholderEl.scrollLeft = editor.scrollLeft;
    }
    if (visualPlaceholderEl) {
      visualPlaceholderEl.style.display = '';
      visualPlaceholderEl.classList.add('active');
      const veContainer = document.getElementById("visual-editor-container");
      if (veContainer) {
        visualPlaceholderEl.scrollTop = veContainer.scrollTop;
      }
    }

    // Assicura che il placeholder nativo dell'editor rimanga vuoto e il cursore sia a 0
    editor.placeholder = '';
    if (document.activeElement === editor) {
      try {
        editor.setSelectionRange(0, 0);
      } catch (_) {}
    }

    // Determina la lingua attuale
    const currentLang = (typeof i18n !== 'undefined' && typeof i18n.getLanguage === 'function')
      ? i18n.getLanguage()
      : (localStorage.getItem('mark.lang') || 'en');
    const pool = (currentLang === 'it') ? TYPEWRITER_QUOTES.it : TYPEWRITER_QUOTES.en;

    let quote = forcedQuote;
    if (!quote) {
      let nextIdx;
      if (pool.length <= 1) {
        nextIdx = 0;
      } else {
        do {
          nextIdx = Math.floor(Math.random() * pool.length);
        } while (nextIdx === lastQuoteIndex);
      }
      lastQuoteIndex = nextIdx;
      quote = pool[nextIdx];
    }

    let charIndex = 0;
    const initialHtml = '<span class="typewriter-start-caret"></span><span class="typewriter-text"></span>';
    if (placeholderEl) placeholderEl.innerHTML = initialHtml;
    if (visualPlaceholderEl) visualPlaceholderEl.innerHTML = initialHtml;

    function escapeTypewriterHtml(str) {
      return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }

    function typeNextChar() {
      const isContentPresent = (editor && editor.value.length > 0) ||
        (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && typeof getVisualEditorMarkdown === 'function' && getVisualEditorMarkdown().length > 0);

      if (!isTypewriterActive || isContentPresent) {
        stopTypewriterEffect();
        return;
      }

      charIndex++;
      const currentSubstr = quote.slice(0, charIndex);
      const textHtml = '<span class="typewriter-start-caret"></span><span class="typewriter-text">' + escapeTypewriterHtml(currentSubstr) + '</span>';
      if (placeholderEl) placeholderEl.innerHTML = textHtml;
      if (visualPlaceholderEl) visualPlaceholderEl.innerHTML = textHtml;

      if (charIndex < quote.length) {
        const currentChar = quote[charIndex - 1];
        let delay = 26 + Math.random() * 20; // 26-46ms base naturale e fluida

        if (currentChar === '\n') {
          delay = 140 + Math.random() * 60; // breve pausa naturale all'a capo
        } else if (['.', '!', '?'].includes(currentChar)) {
          delay = 200 + Math.random() * 80; // pausa di respiro alla fine di una frase
        } else if ([':', ';', ','].includes(currentChar)) {
          delay = 90 + Math.random() * 40; // micro pausa sui segni di punteggiatura
        }

        typewriterTimeout = setTimeout(typeNextChar, delay);
      }
    }

    typewriterTimeout = setTimeout(typeNextChar, 140);
  }

  // ===== Paste immagini =====
  editor && editor.addEventListener('paste', async (e) => {
    stopTypewriterEffect();
    const clipboardItems = e.clipboardData?.items || [];
    for (let i = 0; i < clipboardItems.length; i++) {
      const item = clipboardItems[i];
      if (item.type.indexOf('image') !== -1) {
        e.preventDefault();
        if (!currentFilePath) {
          dialog.showMessageBoxSync({ type: 'info', title: i18n.t('dialog_paste_img_title'), message: i18n.t('dialog_paste_img_message') });
          const file = dialog.showSaveDialogSync({ filters: [{ name: "Markdown", extensions: ["md"] }] });
          if (!file) return;
          fs.writeFileSync(file, editor.value, "utf8");
          currentFilePath = file; setDirty(false);
        }
        const blob = item.getAsFile();
        const reader = new FileReader();
        reader.onload = () => {
          const buffer = Buffer.from(reader.result);
          const timestamp = Date.now();
          const imageExt = (blob.type.split('/')[1] || 'png').split('+')[0];
          const imageName = `image_${timestamp}.${imageExt}`;
          const folderPath = path.dirname(currentFilePath);
          const imagesDir = path.join(folderPath, "images");
          if (!fs.existsSync(imagesDir)) fs.mkdirSync(imagesDir);
          const imagePath = path.join(imagesDir, imageName);
          fs.writeFileSync(imagePath, buffer);
          const relativeImagePath = path.relative(folderPath, imagePath).replace(/\\/g, "/");
          const markdownImage = `![immagine](${relativeImagePath})`;
          executeAction("Paste Image", () => {
            const start = editor.selectionStart; const end = editor.selectionEnd;
            editor.value = editor.value.slice(0, start) + markdownImage + editor.value.slice(end);
            const newCursorPos = start + markdownImage.length;
            editor.setSelectionRange(newCursorPos, newCursorPos);
            updatePreview(); updateWordCount(); setDirty(true);
          });
        };
        reader.readAsArrayBuffer(blob);
      }
    }
  });

  // ===== IPC handlers for Context Menu (Spellcheck) =====
  ipcRenderer.on('word-added-to-dictionary', (event, word) => {
    if (typeof showNotification === 'function') {
      showNotification(i18n.t('notif_word_added_to_dict', { word }), 'success');
    }
  });

  // ===== IPC handlers (file/load/view/theme) =====
  ipcRenderer.on("load-md", (event, filePath, content) => {
    if (typeof openFileInTab === 'function') {
      openFileInTab(filePath, content !== undefined ? content : null);
    }
  });

  ipcRenderer.on("load-pdf", (event, filePath) => {
    if (typeof openFileInTab === 'function') {
      openFileInTab(filePath);
    }
  });

  ipcRenderer.on("export-pdf", () => exportToPdf());
  ipcRenderer.on("pdf-saved", () => {
    showNotification(i18n.t("notif_pdf_saved") || "PDF file exported successfully", "success");
  });
  ipcRenderer.on("pdf-export-error", (event, msg) => {
    showNotification(i18n.t("notif_pdf_export_error", { msg }) || ("Error exporting PDF: " + msg), "error");
  });
  ipcRenderer.on("export-html", () => exportToHtml());
  ipcRenderer.on("new-file", () => createNewFile());
  ipcRenderer.on("open-folder", (event, folderPath) => openFolder(folderPath));
  ipcRenderer.on("trigger-save", () => saveCurrentFile());
  ipcRenderer.on("close-active-tab", () => {
    if (activeTabId && typeof closeTab === 'function') {
      closeTab(activeTabId);
    }
  });
  ipcRenderer.on("toggle-explorer", () => {
    const p = document.getElementById("explorer-panel");
    const r = document.getElementById("explorer-resizer");
    if (p) {
      p.classList.toggle("hidden");
      if (r) r.classList.toggle("hidden", p.classList.contains("hidden"));
      updateExplorerToggleBtn();
    }
  });
  ipcRenderer.on("close-folder", () => {
    if (typeof closeFolder === 'function') closeFolder();
  });
  const toggleViewMode = (targetMode) => {
    if (typeof tabs !== 'undefined' && tabs.length === 0) return;
    const container = document.getElementById("container");
    if (!container) return;
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
      setVisualMode(false);
      container.className = "split-view";
    }
    setPreferredViewMode('split');
    if (container.classList.contains(targetMode)) {
      container.className = "split-view";
      if (editor && editor.value.length === 0 && typeof startTypewriterEffect === 'function') {
        startTypewriterEffect();
      }
    } else {
      container.className = targetMode;
      if (targetMode === "solo-preview") {
        if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      } else if (targetMode === "solo-editor") {
        if (editor && editor.value.length === 0 && typeof startTypewriterEffect === 'function') {
          startTypewriterEffect();
        }
      }
    }
    refreshSearchIfOpen();
    if (typeof updatePreviewExportPosition === 'function') updatePreviewExportPosition();
    setTimeout(() => {
      if (typeof updatePreviewExportPosition === 'function') updatePreviewExportPosition();
      if (typeof buildScrollMap === 'function') {
        buildScrollMap();
        if (autoscrollEnabled && preview && editor && container.className === "split-view") {
          preview.scrollTop = getPreviewScrollForEditor(editor.scrollTop);
        }
      }
    }, 400);
  };

  ipcRenderer.on("toggle-editor-view", () => toggleViewMode("solo-editor"));
  ipcRenderer.on("toggle-preview-view", () => toggleViewMode("solo-preview"));
  ipcRenderer.on("toggle-preview", () => toggleViewMode("solo-editor"));
  ipcRenderer.on("toggle-editor", () => toggleViewMode("solo-preview"));
  ipcRenderer.on("insert-link", () => { if (typeof insertMarkdownLink === 'function') insertMarkdownLink(); });
  ipcRenderer.on("toggle-theme", () => {
    const isDark = document.body.classList.contains("dark");
    applyTheme(isDark ? "light" : "dark");
  });

  // ===== Inserimento immagini via menu =====
  ipcRenderer.on("insert-image-from-file", async (event, imagePath) => {
    if (!editor && !visualEditor) return;
    if (!currentFilePath) {
      dialog.showMessageBoxSync({ type: 'info', title: i18n.t('dialog_paste_img_title'), message: i18n.t('dialog_paste_img_message') });
      const file = dialog.showSaveDialogSync({ filters: [{ name: "Markdown", extensions: ["md"] }] });
      if (!file) return;
      fs.writeFileSync(file, editor ? editor.value : '', "utf8");
      currentFilePath = file; setDirty(false);
    }
    let fileName = path.basename(imagePath).replace(/\s+/g, '_');
    const folderPath = path.dirname(currentFilePath);
    const destDir = path.join(folderPath, "images");
    if (!fs.existsSync(destDir)) fs.mkdirSync(destDir);
    const destPath = path.join(destDir, fileName);
    if (imagePath !== destPath) fs.copyFileSync(imagePath, destPath);
    const relativeImagePath = path.relative(folderPath, destPath).replace(/\\/g, '/');

    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && visualEditor) {
      const markdownImage = `![${fileName}](${relativeImagePath})`;
      const sel = window.getSelection();
      const lineEl = sel?.anchorNode ? getLineFromNode(sel.anchorNode) : null;
      if (lineEl && lineEl.parentElement === visualEditor) {
        const newLineEl = document.createElement('div');
        newLineEl.setAttribute('data-ve-line', 'true');
        const parsed = parseVeLine(markdownImage, false, -1);
        newLineEl.className = parsed.className;
        newLineEl.innerHTML = parsed.html;
        lineEl.after(newLineEl);
        setCaretOffsetInLine(newLineEl, 0);
      } else {
        setVisualEditorMarkdown(getVisualEditorMarkdown() + '\n' + markdownImage);
      }
      syncVisualModeToEditor();
      if (typeof saveVisualSnapshotImmediate === 'function') saveVisualSnapshotImmediate();
      return;
    }

    const cursorPos = editor.selectionStart;
    const textBefore = editor.value.substring(0, cursorPos);
    const textAfter = editor.value.substring(cursorPos);
    const imageTag = `![${fileName}](${relativeImagePath})`;
    executeAction("Image from File", () => {
      editor.value = textBefore + imageTag + textAfter;
      const newCursorPos = cursorPos + imageTag.length;
      editor.setSelectionRange(newCursorPos, newCursorPos);
      updatePreview(); wordCountEl && updateWordCount(); setDirty(true); updateEditorOverlay(); editor.focus();
    });
  });

  // ===== Paste image (scorciatoia) =====
  ipcRenderer.on("paste-image-from-clipboard", () => {
    const target = (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && visualEditor) ? visualEditor : editor;
    if (!target) return;
    target.dispatchEvent(new ClipboardEvent('paste', {
      clipboardData: clipboard.availableFormats().some(format => format.includes('image'))
        ? clipboard
        : new DataTransfer()
    }));
  });

  // ===== FULLSCREEN FILE DRAG & DROP MODULE =====
  const IMAGE_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.tiff', '.tif', '.avif'
  ]);

  const CODE_EXTENSIONS_MAP = {
    '.js': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.jsx': 'jsx',
    '.ts': 'typescript',
    '.tsx': 'tsx',
    '.html': 'html',
    '.htm': 'html',
    '.css': 'css',
    '.scss': 'scss',
    '.sass': 'sass',
    '.less': 'less',
    '.json': 'json',
    '.xml': 'xml',
    '.py': 'python',
    '.pyw': 'python',
    '.rb': 'ruby',
    '.php': 'php',
    '.java': 'java',
    '.c': 'c',
    '.h': 'c',
    '.cpp': 'cpp',
    '.hpp': 'cpp',
    '.cc': 'cpp',
    '.cxx': 'cpp',
    '.cs': 'csharp',
    '.go': 'go',
    '.rs': 'rust',
    '.swift': 'swift',
    '.kt': 'kotlin',
    '.kts': 'kotlin',
    '.sh': 'bash',
    '.bash': 'bash',
    '.zsh': 'bash',
    '.fish': 'bash',
    '.bat': 'batch',
    '.cmd': 'batch',
    '.ps1': 'powershell',
    '.sql': 'sql',
    '.r': 'r',
    '.lua': 'lua',
    '.pl': 'perl',
    '.pm': 'perl',
    '.scala': 'scala',
    '.dart': 'dart',
    '.yaml': 'yaml',
    '.yml': 'yaml',
    '.toml': 'toml',
    '.ini': 'ini',
    '.env': 'shell',
    '.dockerfile': 'dockerfile',
    '.makefile': 'makefile',
    '.vue': 'vue',
    '.svelte': 'svelte',
    '.graphql': 'graphql',
    '.gql': 'graphql',
    '.md': 'markdown',
    '.markdown': 'markdown',
    '.txt': 'text',
    '.log': 'text',
    '.diff': 'diff',
    '.patch': 'diff'
  };

  function isImageFile(filePath, mimeType) {
    if (mimeType && mimeType.startsWith('image/')) return true;
    if (!filePath) return false;
    const ext = path.extname(filePath).toLowerCase();
    return IMAGE_EXTENSIONS.has(ext);
  }

  function processDroppedImage(filePath) {
    if (!filePath) return null;

    if (!currentFilePath) {
      const shouldSave = dialog.showMessageBoxSync({
        type: 'question',
        buttons: [i18n.t('dialog_save') || 'Save', i18n.t('dialog_cancel') || 'Cancel'],
        defaultId: 0,
        title: i18n.t('dialog_paste_img_title') || 'Save Document',
        message: i18n.t('dialog_paste_img_message') || 'Please save the markdown file first so images can be organized.'
      });
      if (shouldSave === 0) {
        const savedPath = dialog.showSaveDialogSync({ filters: [{ name: "Markdown", extensions: ["md"] }] });
        if (savedPath) {
          fs.writeFileSync(savedPath, editor.value, "utf8");
          currentFilePath = savedPath;
          const activeTab = getActiveTab();
          if (activeTab) {
            activeTab.filePath = savedPath;
            activeTab.title = path.basename(savedPath);
          }
          setDirty(false);
          renderTabs();
        }
      }
    }

    let fileName = path.basename(filePath).replace(/\s+/g, '_');
    let relativePath = filePath;

    if (currentFilePath) {
      const docDir = path.dirname(currentFilePath);
      const destDir = path.join(docDir, 'images');
      if (!fs.existsSync(destDir)) {
        fs.mkdirSync(destDir, { recursive: true });
      }

      let destPath = path.join(destDir, fileName);
      if (fs.existsSync(destPath) && path.resolve(destPath) !== path.resolve(filePath)) {
        const ext = path.extname(fileName);
        const name = path.basename(fileName, ext);
        fileName = `${name}_${Date.now()}${ext}`;
        destPath = path.join(destDir, fileName);
      }

      try {
        if (path.resolve(destPath) !== path.resolve(filePath)) {
          fs.copyFileSync(filePath, destPath);
        }
        relativePath = path.relative(docDir, destPath).replace(/\\/g, '/');
      } catch (err) {
        console.error('Error copying image file:', err);
        relativePath = path.relative(docDir, filePath).replace(/\\/g, '/');
      }
    }

    const alt = path.parse(fileName).name;
    return `![${alt}](${relativePath})`;
  }

  function processDroppedCode(filePath) {
    if (!filePath) return null;
    let content;
    try {
      const buffer = fs.readFileSync(filePath);
      const checkLen = Math.min(buffer.length, 1024);
      for (let i = 0; i < checkLen; i++) {
        if (buffer[i] === 0) {
          showNotification(i18n.t('notif_binary_file_skip', { name: path.basename(filePath) }) || `Cannot import binary file: ${path.basename(filePath)}`, "info");
          return null;
        }
      }
      content = buffer.toString('utf8');
    } catch (err) {
      console.error('Error reading code file:', err);
      return null;
    }

    const ext = path.extname(filePath).toLowerCase();
    const base = path.basename(filePath).toLowerCase();
    let lang = CODE_EXTENSIONS_MAP[ext] || CODE_EXTENSIONS_MAP[base] || '';
    if (!lang && ext.startsWith('.')) {
      lang = ext.slice(1);
    }

    const matches = content.match(/`+/g) || [];
    let maxBackticks = 2;
    for (const m of matches) {
      if (m.length > maxBackticks) maxBackticks = m.length;
    }
    const fence = '`'.repeat(maxBackticks + 1);

    return `${fence}${lang}\n${content}\n${fence}`;
  }

  function insertSnippetsIntoEditor(snippets) {
    if (!editor || !snippets || snippets.length === 0) return;
    if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();

    const container = document.getElementById("container");
    if (container && container.classList.contains("solo-preview")) {
      container.className = "split-view";
    }

    const joinedText = snippets.join('\n\n');
    const val = editor.value;

    let start, end;
    const hasSelector = editorHasUserCursor && editorUserCaret && typeof editorUserCaret.start === 'number';

    if (hasSelector) {
      start = Math.max(0, Math.min(editorUserCaret.start, val.length));
      end = Math.max(0, Math.min(editorUserCaret.end, val.length));
    } else {
      start = val.length;
      end = val.length;
    }

    let textToInsert = joinedText;

    if (hasSelector) {
      textToInsert = joinedText;
    } else {
      if (val.length > 0) {
        if (val.endsWith('\n\n')) {
          textToInsert = joinedText + '\n';
        } else if (val.endsWith('\n')) {
          textToInsert = '\n' + joinedText + '\n';
        } else {
          textToInsert = '\n\n' + joinedText + '\n';
        }
      } else {
        textToInsert = joinedText + '\n';
      }
    }

    executeAction("Drop File", () => {
      const textBefore = val.substring(0, start);
      const textAfter = val.substring(end);
      editor.value = textBefore + textToInsert + textAfter;

      const newCursorPos = textBefore.length + textToInsert.length;
      editor.setSelectionRange(newCursorPos, newCursorPos);
      editorHasUserCursor = true;
      editorUserCaret = { start: newCursorPos, end: newCursorPos };

      updatePreview();
      if (wordCountEl && typeof updateWordCount === 'function') updateWordCount();
      setDirty(true);
      if (typeof updateEditorOverlay === 'function') updateEditorOverlay();
      editor.focus();
    });

    requestAnimationFrame(() => {
      if (typeof buildScrollMap === 'function') buildScrollMap();
      if (autoscrollEnabled && preview && editor) {
        preview.scrollTop = getPreviewScrollForEditor(editor.scrollTop);
      }
    });
  }

  function handleDroppedFiles(e) {
    const fileList = e.dataTransfer && e.dataTransfer.files;
    if (!fileList || fileList.length === 0) return;

    if (tabs.length === 0) {
      createNewTab();
    }

    const snippets = [];

    for (let i = 0; i < fileList.length; i++) {
      const file = fileList[i];
      const filePath = file.path;
      if (!filePath) continue;

      try {
        const stats = fs.statSync(filePath);
        if (stats.isDirectory()) {
          continue;
        }
      } catch (_) {
        continue;
      }

      if (isImageFile(filePath, file.type)) {
        const imgSnippet = processDroppedImage(filePath);
        if (imgSnippet) snippets.push(imgSnippet);
      } else {
        const codeSnippet = processDroppedCode(filePath);
        if (codeSnippet) snippets.push(codeSnippet);
      }
    }

    if (snippets.length === 0) return;

    insertSnippetsIntoEditor(snippets);
  }

  let fileDragCounter = 0;
  const fileDropOverlay = document.getElementById('file-drop-overlay');

  function isDraggingFiles(e) {
    if (!e.dataTransfer || !e.dataTransfer.types) return false;
    if (Array.from(e.dataTransfer.types).includes('application/x-mark-explorer-file')) return false;
    return Array.from(e.dataTransfer.types).includes('Files');
  }

  window.addEventListener('dragenter', (e) => {
    if (!isDraggingFiles(e)) return;
    fileDragCounter++;
    if (fileDragCounter === 1 && fileDropOverlay) {
      fileDropOverlay.classList.add('active');
    }
  });

  window.addEventListener('dragleave', (e) => {
    if (!isDraggingFiles(e)) return;
    fileDragCounter--;
    if (fileDragCounter <= 0) {
      fileDragCounter = 0;
      if (fileDropOverlay) fileDropOverlay.classList.remove('active');
    }
  });

  window.addEventListener('dragover', (e) => {
    if (!isDraggingFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });

  window.addEventListener('drop', (e) => {
    if (!isDraggingFiles(e)) return;
    e.preventDefault();
    fileDragCounter = 0;
    if (fileDropOverlay) fileDropOverlay.classList.remove('active');

    handleDroppedFiles(e);
  });

  window.addEventListener('blur', () => {
    fileDragCounter = 0;
    if (fileDropOverlay) fileDropOverlay.classList.remove('active');
  });

  // ===== Search panel =====
  searchInput && searchInput.addEventListener("input", () => {
    performSearch(true);
  });

  searchInput && searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      toggleSearchPanel(false);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) goToPreviousMatch(); else goToNextMatch();
    }
  });

  const searchButton = document.getElementById("search-button");
  if (searchButton) {
    searchButton.replaceWith(searchButton.cloneNode(true));
    const newSearchButton = document.getElementById("search-button");
    newSearchButton && newSearchButton.addEventListener("click", () => {
      // If no matches, search. If matches, go next.
      if (searchMatches.length === 0) performSearch();
      else goToNextMatch();
    });
  }
  // Aggiorna i risultati della ricerca mentre si scrive in visual mode
  let visualSearchRefreshTimer = null;
  visualEditor && visualEditor.addEventListener("input", () => {
    const sc = document.getElementById("search-container");
    if (!sc || sc.classList.contains("hidden")) return;
    clearTimeout(visualSearchRefreshTimer);
    visualSearchRefreshTimer = setTimeout(() => performSearch(false), 200);
  });

  searchPrevBtn && searchPrevBtn.addEventListener("click", goToPreviousMatch);
  searchNextBtn && searchNextBtn.addEventListener("click", goToNextMatch);
  searchCloseBtn && searchCloseBtn.addEventListener("click", () => toggleSearchPanel(false));

  // ===== Shortcut globali =====
  document.addEventListener("keydown", (e) => {
    const isMod = isMac ? (e.metaKey || e.ctrlKey) : e.ctrlKey;
    if (isMod && (e.key === "f" || e.key === "F")) {
      e.preventDefault();
      const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
      if (activeTab && activeTab.isGraph) {
        const graphSearch = document.getElementById('concept-map-search-input');
        if (graphSearch) {
          graphSearch.focus();
          graphSearch.select();
          if (typeof renderConceptMapSearchSuggestions === 'function') {
            renderConceptMapSearchSuggestions(graphSearch.value);
          }
        }
        return;
      }
      toggleSearchPanel(true);
    }
    if (isMod && !e.shiftKey && (e.key === "l" || e.key === "L")) { e.preventDefault(); insertMarkdownLink(); }
    if (isMod && e.shiftKey && (e.key === "l" || e.key === "L")) { e.preventDefault(); toggleViewMode("solo-editor"); }
    if (isMod && e.shiftKey && (e.key === "p" || e.key === "P")) { e.preventDefault(); toggleViewMode("solo-preview"); }

    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && document.activeElement !== editor) {
      const activeEl = document.activeElement;
      const tag = activeEl ? activeEl.tagName : '';
      if (!['INPUT', 'SELECT'].includes(tag) && !activeEl?.closest('.modal:not(.hidden)') && !activeEl?.closest('#search-container')) {
        if (isMod && !e.altKey) {
          if (e.shiftKey) {
            switch (e.key.toLowerCase()) {
              case "x": case "s":
                e.preventDefault(); applyFormattingToActiveVisualBlock('~~', '~~', 'strikethrough'); return;
              case "m": case "k":
                e.preventDefault(); insertMathBlockInVisualMode(); return;
              case "t":
                e.preventDefault(); insertTableBlockInVisualMode(); return;
              case "q": case ">":
                e.preventDefault(); applyQuoteInVisualMode(); return;
              case "c":
                e.preventDefault(); insertCodeBlockInVisualMode(); return;
              case "u": case "8": case "*":
                e.preventDefault(); applyListInVisualMode('bullet'); return;
              case "o": case "7": case "&":
                e.preventDefault(); applyListInVisualMode('number'); return;
              case "h": case "-": case "_":
                e.preventDefault(); insertHorizontalRuleInVisualMode(); return;
            }
          } else {
            switch (e.key.toLowerCase()) {
              case "b":
                e.preventDefault(); applyFormattingToActiveVisualBlock('**', '**', 'bold'); return;
              case "i":
                e.preventDefault(); applyFormattingToActiveVisualBlock('*', '*', 'italic'); return;
              case "u":
                e.preventDefault(); applyFormattingToActiveVisualBlock('<u>', '</u>', 'underline'); return;
              case "1": case "2": case "3": case "4": case "5": case "6":
                e.preventDefault(); applyHeadingInVisualMode(parseInt(e.key, 10)); return;
              case "`": case "h": case "e": {
                e.preventDefault();
                const sel = window.getSelection();
                const lineEl = sel?.anchorNode ? (typeof getLineFromNode === 'function' ? getLineFromNode(sel.anchorNode) : null) : null;
                if (sel && !sel.isCollapsed && lineEl && lineEl.contains(sel.anchorNode) && lineEl.contains(sel.focusNode)) {
                  applyFormattingToActiveVisualBlock('`', '`', 'code');
                } else {
                  insertCodeBlockInVisualMode();
                }
                return;
              }
            }
          }
        }
      }
    }

    const sc = document.getElementById("search-container");
    if (e.key === "Escape" && sc && !sc.classList.contains("hidden")) {
      e.preventDefault();
      toggleSearchPanel(false);
      return;
    }
    if (e.key === "Enter" && sc && !sc.classList.contains("hidden")) {
      // Don't hijack Enter if we are typing in an editor
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT' || ae.isContentEditable)) return;
      if (e.shiftKey) goToPreviousMatch(); else goToNextMatch();
    }
  });

  ipcRenderer.on("open-search", () => toggleSearchPanel(true));

  // ===== PDF export =====
  // In visual mode l'anteprima viene aggiornata in differita: allineala prima di esportare
  function refreshPreviewForExport() {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
      if (typeof syncVisualModeToEditor === 'function') syncVisualModeToEditor();
      updatePreview();
    }
  }

  async function exportToPdf() {
    if (!preview) return;
    refreshPreviewForExport();
    await mermaidReady;
    if (typeof openPdfExportModal === 'function') {
      openPdfExportModal();
    } else {
      performPdfExport();
    }
  }

  function isHeadingOrTitle(el) {
    if (!el) return false;
    if (/^H[1-6]$/i.test(el.tagName)) return true;
    if (el.tagName.toLowerCase() === 'p') {
      const text = el.textContent.trim();
      if (text.length > 0 && text.length < 120) {
        const firstChild = el.firstElementChild;
        if (firstChild && (firstChild.tagName === 'STRONG' || firstChild.tagName === 'B')) {
          const strongText = firstChild.textContent.trim();
          if (strongText === text || (text.startsWith(strongText) && text.length <= strongText.length + 4)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  function preventOrphanHeadings(container) {
    if (!container) return;

    const candidates = Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6, p'));
    const headings = candidates.filter(isHeadingOrTitle);

    for (let i = 0; i < headings.length; i++) {
      const heading = headings[i];
      if (heading.closest('.table-of-contents') || heading.closest('.heading-keep-group')) {
        continue;
      }

      // Raggruppa eventuali titoli consecutivi (es. h1 seguito subito da h2 o titolo in grassetto)
      const consecutiveHeadings = [heading];
      let sibling = heading.nextElementSibling;
      while (sibling && isHeadingOrTitle(sibling)) {
        consecutiveHeadings.push(sibling);
        sibling = sibling.nextElementSibling;
      }

      // Salta ed elimina eventuali nodi vuoti o interruzioni spurie
      while (sibling && (sibling.tagName === 'BR' || (sibling.textContent.trim() === '' && !sibling.querySelector('img, svg, canvas, table')))) {
        const toRemove = sibling;
        sibling = sibling.nextElementSibling;
        toRemove.remove();
      }

      // Crea il wrapper per impedire che il titolo rimanga orfano a fine pagina
      const groupWrapper = document.createElement('div');
      groupWrapper.className = 'heading-keep-group';
      groupWrapper.setAttribute('style', 'break-inside: avoid !important; page-break-inside: avoid !important; margin: 0 !important; padding: 0 !important; display: block !important;');

      heading.parentNode.insertBefore(groupWrapper, heading);

      for (const h of consecutiveHeadings) {
        groupWrapper.appendChild(h);
      }

      if (!sibling) {
        continue;
      }

      const tagName = sibling.tagName.toLowerCase();

      if (tagName === 'ul' || tagName === 'ol') {
        const list = sibling;
        const items = Array.from(list.children).filter(el => el.tagName.toLowerCase() === 'li');

        if (items.length <= 2) {
          // Meno o uguale a 2 elementi: tieni l'intera lista con il titolo
          groupWrapper.appendChild(list);
        } else {
          // Più di 2 elementi: sposta i primi 2 elementi insieme al titolo
          const firstList = document.createElement(tagName);
          for (const attr of list.attributes) {
            firstList.setAttribute(attr.name, attr.value);
          }
          firstList.style.marginBottom = '0px';
          firstList.style.paddingBottom = '0px';

          firstList.appendChild(items[0]);
          firstList.appendChild(items[1]);
          groupWrapper.appendChild(firstList);

          list.style.marginTop = '0px';
          list.style.paddingTop = '0px';
          if (tagName === 'ol') {
            const originalStart = parseInt(list.getAttribute('start') || '1', 10);
            list.setAttribute('start', (originalStart + 2).toString());
          }
        }
      } else if (tagName === 'p') {
        const p = sibling;
        const text = p.textContent.trim();

        // Se il paragrafo ha circa 2-3 righe (fino a 240 caratteri) o meno, mantieni l'intero paragrafo
        if (text.length <= 240) {
          groupWrapper.appendChild(p);
        } else {
          // Se il paragrafo è più lungo, estrai almeno 2 righe (~120-180 caratteri)
          let splitIndex = -1;
          const sentenceMatch = text.slice(110, 220).search(/[.!?]\s+/);
          if (sentenceMatch !== -1) {
            splitIndex = 110 + sentenceMatch + 1;
          } else {
            const spaceMatch = text.slice(130, 190).search(/\s+/);
            if (spaceMatch !== -1) {
              splitIndex = 130 + spaceMatch;
            }
          }

          if (splitIndex > 50 && splitIndex < text.length - 20) {
            try {
              const range = document.createRange();
              let charCount = 0;
              let targetNode = null;
              let targetOffset = 0;

              const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT, null, false);
              let node;
              while ((node = walker.nextNode())) {
                const nextCount = charCount + node.textContent.length;
                if (splitIndex <= nextCount) {
                  targetNode = node;
                  targetOffset = splitIndex - charCount;
                  break;
                }
                charCount = nextCount;
              }

              if (targetNode) {
                range.setStart(p, 0);
                range.setEnd(targetNode, targetOffset);
                const extractedFragment = range.extractContents();

                const leadP = document.createElement('p');
                for (const attr of p.attributes) {
                  leadP.setAttribute(attr.name, attr.value);
                }
                leadP.style.marginBottom = '0px';
                leadP.appendChild(extractedFragment);
                groupWrapper.appendChild(leadP);

                p.style.marginTop = '0px';
                p.style.textIndent = '0px';
              } else {
                groupWrapper.appendChild(p);
              }
            } catch (e) {
              groupWrapper.appendChild(p);
            }
          } else {
            groupWrapper.appendChild(p);
          }
        }
      } else if (tagName === 'blockquote' || tagName === 'pre' || tagName === 'table' || tagName === 'figure') {
        groupWrapper.appendChild(sibling);
      } else {
        groupWrapper.appendChild(sibling);
      }
    }
  }

  function getPreparedPdfHtml() {
    if (!preview) return '';

    const tempDiv = document.createElement('div');
    tempDiv.innerHTML = preview.innerHTML;

    tempDiv.querySelectorAll('.code-copy-btn').forEach(btn => btn.remove());
    tempDiv.querySelectorAll('.callout-color-btn').forEach(btn => btn.remove());
    tempDiv.querySelectorAll('.concept-tag-link').forEach(tagEl => {
      const u = document.createElement('u');
      u.innerHTML = tagEl.innerHTML;
      tagEl.replaceWith(u);
    });

    const imgs = tempDiv.querySelectorAll('img');

    imgs.forEach(img => {
      img.removeAttribute('loading');
      const src = img.getAttribute('src');
      if (!src) return;

      if (/^data:/i.test(src) || /^https?:\/\//i.test(src)) {
        return;
      }

      let filePath = src;

      try {
        if (/^file:\/\//i.test(src)) {
          const u = new URL(src);
          filePath = decodeURIComponent(u.pathname);
          // Su Windows togliamo lo slash iniziale extra
          if (process.platform === 'win32' && filePath.startsWith('/')) {
            filePath = filePath.slice(1);
          }
        } else if (currentFilePath) {
          // Caso: path relativo rispetto al file .md
          const folder = path.dirname(currentFilePath);
          filePath = path.resolve(folder, decodeURIComponent(src));
        }

        // Se il file non esiste, log e continua
        if (!fs.existsSync(filePath)) {
          console.warn('[PDF export] Immagine non trovata:', filePath);
          return;
        }

        const buffer = fs.readFileSync(filePath);
        const base64 = buffer.toString('base64');

        const ext = (path.extname(filePath) || '').toLowerCase();
        let mime = 'image/png';
        if (ext === '.jpg' || ext === '.jpeg') mime = 'image/jpeg';
        else if (ext === '.gif') mime = 'image/gif';
        else if (ext === '.svg') mime = 'image/svg+xml';
        else if (ext === '.webp') mime = 'image/webp';

        const dataUrl = `data:${mime};base64,${base64}`;
        img.setAttribute('src', dataUrl);
      } catch (err) {
        console.error('[PDF export] Errore nel leggere/convertire immagine:', src, err);
      }
    });

    preventOrphanHeadings(tempDiv);

    return tempDiv.innerHTML;
  }

  function performPdfExport(targetFilePath) {
    if (!preview) return;

    const content = getPreparedPdfHtml();

    const exportPdfSettings = {
      font: localStorage.getItem('mark.exportPdfFont') || 'inter',
      fontSize: parseInt(localStorage.getItem('mark.exportPdfFontSize'), 10) || 15,
      pageSize: localStorage.getItem('mark.exportPdfPageSize') || 'A4',
      orientation: localStorage.getItem('mark.exportPdfOrientation') || 'portrait',
      margins: localStorage.getItem('mark.exportPdfMargins') || 'normal',
      textAlign: localStorage.getItem('mark.exportPdfTextAlign') || 'justify',
      toc: localStorage.getItem('mark.exportPdfToc') === 'true',
      pageNumbers: localStorage.getItem('mark.exportPdfPageNumbers') || 'none',
      pageNumberAlign: localStorage.getItem('mark.exportPdfPageAlign') || 'right',
      lang: localStorage.getItem('mark.lang') || 'en'
    };

    const docTitle = path.basename(currentFilePath || "");
    ipcRenderer.send("print-to-pdf", content, docTitle, exportPdfSettings, targetFilePath || null);
  }

  // ===== HTML export data preparation =====
  function getPreparedHtmlDataForExport() {
    if (!preview) return { bodyHtml: '', headings: [], filename: 'document.md' };

    const tempDiv = document.createElement('div');
    tempDiv.innerHTML = preview.innerHTML;

    // 1. Rimuovi eventuali bottoni di copia o colore già presenti nella preview per pulire l'HTML
    tempDiv.querySelectorAll('.code-copy-btn').forEach(btn => btn.remove());
    tempDiv.querySelectorAll('.callout-color-btn').forEach(btn => btn.remove());
    tempDiv.querySelectorAll('.concept-tag-link').forEach(tagEl => {
      const u = document.createElement('u');
      u.innerHTML = tagEl.innerHTML;
      tagEl.replaceWith(u);
    });

    // 2. Converti immagini locali / relative in Base64 data URLs
    const imgs = tempDiv.querySelectorAll('img');
    imgs.forEach(img => {
      img.removeAttribute('loading');
      const src = img.getAttribute('src');
      if (!src) return;

      if (/^data:/i.test(src) || /^https?:\/\//i.test(src)) {
        return;
      }

      let filePath = src;

      try {
        if (/^file:\/\//i.test(src)) {
          const u = new URL(src);
          filePath = decodeURIComponent(u.pathname);
          if (process.platform === 'win32' && filePath.startsWith('/')) {
            filePath = filePath.slice(1);
          }
        } else if (currentFilePath) {
          const folder = path.dirname(currentFilePath);
          filePath = path.resolve(folder, decodeURIComponent(src));
        }

        if (!fs.existsSync(filePath)) {
          console.warn('[HTML export] Immagine non trovata:', filePath);
          return;
        }

        const buffer = fs.readFileSync(filePath);
        const base64 = buffer.toString('base64');

        const ext = (path.extname(filePath) || '').toLowerCase();
        let mime = 'image/png';
        if (ext === '.jpg' || ext === '.jpeg') mime = 'image/jpeg';
        else if (ext === '.gif') mime = 'image/gif';
        else if (ext === '.svg') mime = 'image/svg+xml';
        else if (ext === '.webp') mime = 'image/webp';

        img.setAttribute('src', `data:${mime};base64,${base64}`);
      } catch (err) {
        console.error('[HTML export] Errore nel leggere/convertire immagine:', src, err);
      }
    });

    // 3. Estrai titoli (h1..h6), assegna ID univoci per il Table of Contents e scroll-spy
    const headingEls = tempDiv.querySelectorAll('h1, h2, h3, h4, h5, h6');
    const headings = [];
    const usedIds = new Set();

    headingEls.forEach((h, idx) => {
      let text = (h.textContent || '').trim();
      if (!text) text = `Heading ${idx + 1}`;
      let baseId = text.toLowerCase()
        .replace(/[^\w\s-]/g, '')
        .trim()
        .replace(/\s+/g, '-');
      if (!baseId) baseId = `heading-${idx + 1}`;
      let id = baseId;
      let count = 1;
      while (usedIds.has(id)) {
        id = `${baseId}-${count++}`;
      }
      usedIds.add(id);
      h.id = id;
      const level = parseInt(h.tagName.substring(1), 10) || 1;
      headings.push({ id, level, text });
    });

    preventOrphanHeadings(tempDiv);

    const currentName = currentFilePath ? path.basename(currentFilePath) : "document.md";
    return {
      bodyHtml: tempDiv.innerHTML,
      headings,
      filename: currentName
    };
  }

  function getDefaultHtmlFileName() {
    let docName = '';
    if (currentFilePath) {
      docName = path.basename(currentFilePath).replace(/\.[^/.]+$/, '');
    } else {
      const firstHeading = preview ? preview.querySelector('h1') : null;
      if (firstHeading && firstHeading.textContent.trim()) {
        docName = firstHeading.textContent.trim().replace(/[\\/:*?"<>|]/g, '').slice(0, 40);
      }
    }
    return `${docName || 'document'}.html`;
  }

  // ===== HTML EXPORT MODAL LOGIC =====
  const htmlExportModal = document.getElementById('html-export-modal');
  const htmlExportOverlay = document.getElementById('html-export-overlay');
  const btnCloseHtmlExportModal = document.getElementById('btn-close-html-export-modal');
  const btnCancelHtmlExport = document.getElementById('btn-cancel-html-export');
  const btnConfirmHtmlExport = document.getElementById('btn-confirm-html-export');
  const btnBrowseHtmlLocation = document.getElementById('btn-browse-html-location');
  const htmlExportPathInput = document.getElementById('html-export-path-input');

  const htmlSelectFont = document.getElementById('html-select-font');
  const htmlSelectTextAlign = document.getElementById('html-select-text-align');
  const htmlSelectToc = document.getElementById('html-select-toc');

  const btnHtmlFontDec = document.getElementById('btn-html-font-dec');
  const btnHtmlFontInc = document.getElementById('btn-html-font-inc');
  const htmlFontSizeVal = document.getElementById('html-font-size-val');
  const htmlPreviewIframe = document.getElementById('html-preview-iframe');

  let cachedPreparedHtmlData = null;
  let htmlPreviewDebounceTimer = null;

  function getSavedHtmlFontSize() {
    return parseInt(localStorage.getItem('mark.exportHtmlFontSize'), 10) || 16;
  }

  function setHtmlFontSize(size) {
    const clamped = Math.max(12, Math.min(28, size));
    localStorage.setItem('mark.exportHtmlFontSize', String(clamped));
    if (htmlFontSizeVal) {
      htmlFontSizeVal.textContent = `${clamped} px`;
    }
    updateHtmlPreview();
  }

  btnHtmlFontDec?.addEventListener('click', () => {
    setHtmlFontSize(getSavedHtmlFontSize() - 1);
  });

  btnHtmlFontInc?.addEventListener('click', () => {
    setHtmlFontSize(getSavedHtmlFontSize() + 1);
  });

  function buildHtmlExportString(isForPreview = false) {
    const data = cachedPreparedHtmlData || getPreparedHtmlDataForExport();
    const fontVal = htmlSelectFont ? htmlSelectFont.value : (localStorage.getItem('mark.exportHtmlFont') || 'inter');
    const font = (fontVal === 'jetbrains') ? 'jetbrains' : 'inter';
    const fontSize = getSavedHtmlFontSize();
    const textAlignVal = htmlSelectTextAlign ? htmlSelectTextAlign.value : (localStorage.getItem('mark.exportHtmlTextAlign') || 'left');
    const textAlign = (textAlignVal === 'justify') ? 'justify' : 'left';
    const includeToc = htmlSelectToc ? (htmlSelectToc.value === 'true') : (localStorage.getItem('mark.exportHtmlToc') !== 'false');
    const theme = document.body.classList.contains('dark') ? 'dark' : 'light';
    const lang = (typeof i18n.getLanguage === 'function') ? i18n.getLanguage() : (localStorage.getItem('mark.lang') || 'en');

    return buildExportHtml({
      filename: data.filename,
      bodyHtml: data.bodyHtml,
      headings: data.headings,
      theme,
      lang,
      font,
      fontSize,
      textAlign,
      includeToc,
      isForPreview
    });
  }

  function updateHtmlPreview() {
    clearTimeout(htmlPreviewDebounceTimer);
    htmlPreviewDebounceTimer = setTimeout(() => {
      if (!htmlPreviewIframe) return;
      try {
        const fullHtml = buildHtmlExportString(true);
        htmlPreviewIframe.srcdoc = fullHtml;
      } catch (err) {
        console.error('Error generating HTML preview:', err);
      }
    }, 60);
  }

  function openHtmlExportModal() {
    if (!htmlExportModal) return;

    cachedPreparedHtmlData = getPreparedHtmlDataForExport();

    const defaultFileName = getDefaultHtmlFileName();
    if (htmlExportPathInput) {
      if (currentFolderPath) {
        htmlExportPathInput.value = path.join(currentFolderPath, defaultFileName);
      } else {
        try {
          const docsDir = remote.app.getPath('documents');
          htmlExportPathInput.value = docsDir ? path.join(docsDir, defaultFileName) : defaultFileName;
        } catch (_) {
          htmlExportPathInput.value = defaultFileName;
        }
      }
    }

    if (htmlSelectFont) {
      const savedFont = localStorage.getItem('mark.exportHtmlFont');
      htmlSelectFont.value = (savedFont === 'jetbrains') ? 'jetbrains' : 'inter';
    }
    if (htmlFontSizeVal) {
      htmlFontSizeVal.textContent = `${getSavedHtmlFontSize()} px`;
    }
    if (htmlSelectTextAlign) {
      const savedAlign = localStorage.getItem('mark.exportHtmlTextAlign');
      htmlSelectTextAlign.value = (savedAlign === 'justify') ? 'justify' : 'left';
    }
    if (htmlSelectToc) {
      htmlSelectToc.value = (localStorage.getItem('mark.exportHtmlToc') !== 'false') ? 'true' : 'false';
    }

    updateHtmlPreview();

    htmlExportModal.classList.remove('hidden');
    if (htmlExportPathInput) {
      htmlExportPathInput.focus();
    }
  }

  function closeHtmlExportModal() {
    if (htmlExportModal) {
      htmlExportModal.classList.add('hidden');
    }
  }

  htmlSelectFont?.addEventListener('change', () => {
    localStorage.setItem('mark.exportHtmlFont', htmlSelectFont.value);
    updateHtmlPreview();
  });

  htmlSelectTextAlign?.addEventListener('change', () => {
    localStorage.setItem('mark.exportHtmlTextAlign', htmlSelectTextAlign.value);
    updateHtmlPreview();
  });

  htmlSelectToc?.addEventListener('change', () => {
    localStorage.setItem('mark.exportHtmlToc', htmlSelectToc.value);
    updateHtmlPreview();
  });

  btnCloseHtmlExportModal?.addEventListener('click', closeHtmlExportModal);
  btnCancelHtmlExport?.addEventListener('click', closeHtmlExportModal);
  htmlExportOverlay?.addEventListener('click', closeHtmlExportModal);

  btnBrowseHtmlLocation?.addEventListener('click', () => {
    const defaultFileName = getDefaultHtmlFileName();
    const currentVal = htmlExportPathInput?.value.trim();
    const suggestedPath = currentVal || (currentFolderPath ? path.join(currentFolderPath, defaultFileName) : defaultFileName);
    const result = dialog.showSaveDialogSync({
      title: i18n.t("dialog_save_html_title") || "Save HTML",
      defaultPath: suggestedPath,
      filters: [
        { name: "HTML Files (*.html, *.htm)", extensions: ["html", "htm"] },
        { name: "All Files", extensions: ["*"] }
      ]
    });
    if (result && htmlExportPathInput) {
      htmlExportPathInput.value = result;
    }
  });

  function performHtmlExport(targetFilePath) {
    try {
      const fullHtml = buildHtmlExportString(false);
      fs.writeFileSync(targetFilePath, fullHtml, 'utf8');
      showNotification(i18n.t("notif_html_saved") || "HTML file exported successfully", "success");
    } catch (err) {
      console.error('[HTML export] Export error:', err);
      showNotification(i18n.t("notif_html_export_error", { msg: err.message }) || ("Error: " + err.message), "error");
    }
  }

  btnConfirmHtmlExport?.addEventListener('click', () => {
    let targetPath = htmlExportPathInput?.value.trim();
    if (!targetPath) {
      const defaultFileName = getDefaultHtmlFileName();
      const suggestedPath = currentFolderPath ? path.join(currentFolderPath, defaultFileName) : defaultFileName;
      const result = dialog.showSaveDialogSync({
        title: i18n.t("dialog_save_html_title") || "Save HTML",
        defaultPath: suggestedPath,
        filters: [
          { name: "HTML Files (*.html, *.htm)", extensions: ["html", "htm"] },
          { name: "All Files", extensions: ["*"] }
        ]
      });
      if (!result) return;
      targetPath = result;
      if (htmlExportPathInput) {
        htmlExportPathInput.value = targetPath;
      }
    }

    closeHtmlExportModal();
    performHtmlExport(targetPath);
  });

  async function exportToHtml() {
    refreshPreviewForExport();
    await mermaidReady;
    openHtmlExportModal();
  }

  // ===== FLOATING PREVIEW EXPORT WIDGET =====
  const previewExportWidget = document.getElementById('preview-export-widget');
  const btnPreviewExport = document.getElementById('btn-preview-export');
  const previewExportMenu = document.getElementById('preview-export-menu');
  const btnPreviewExportPdf = document.getElementById('btn-preview-export-pdf');
  const btnPreviewExportHtml = document.getElementById('btn-preview-export-html');

  function updatePreviewExportPosition() {
    if (!previewExportWidget || !preview) return;
    const cont = document.getElementById('container');
    if (!cont || cont.classList.contains('solo-editor')) {
      previewExportWidget.style.display = 'none';
      return;
    }
    previewExportWidget.style.display = 'flex';
    const previewRect = preview.getBoundingClientRect();
    const containerRect = cont.getBoundingClientRect();

    if (cont.classList.contains('visual-mode')) {
      // Allinea il pulsante al bordo destro della colonna di testo della visual mode
      const veEl = document.getElementById('visual-editor');
      const veCont = document.getElementById('visual-editor-container');
      const veRect = veEl ? veEl.getBoundingClientRect() : null;
      const scrollbar = veCont ? (veCont.offsetWidth - veCont.clientWidth) : 0;
      const rightOffset = veRect && veRect.width > 0 ? Math.max(14 + scrollbar, containerRect.right - veRect.right + 14) : 14 + scrollbar;
      previewExportWidget.style.right = `${rightOffset}px`;
    } else if (cont.classList.contains('solo-preview')) {
      const contentRight = Math.min(previewRect.right, previewRect.left + (previewRect.width + Math.min(previewRect.width, 850)) / 2);
      const rightOffset = Math.max(14, containerRect.right - contentRight + 14);
      previewExportWidget.style.right = `${rightOffset}px`;
    } else {
      previewExportWidget.style.right = '14px';
    }
  }

  function closePreviewExportMenu() {
    if (previewExportMenu) previewExportMenu.classList.add('hidden');
    if (previewExportWidget) previewExportWidget.classList.remove('menu-open');
  }

  function openPreviewExportMenu() {
    if (previewExportMenu) previewExportMenu.classList.remove('hidden');
    if (previewExportWidget) {
      previewExportWidget.classList.add('menu-open');
      previewExportWidget.classList.add('visible');
    }
  }

  if (btnPreviewExport && previewExportMenu) {
    btnPreviewExport.addEventListener('click', (e) => {
      e.stopPropagation();
      const isHidden = previewExportMenu.classList.contains('hidden');
      if (isHidden) {
        openPreviewExportMenu();
      } else {
        closePreviewExportMenu();
      }
    });

    btnPreviewExportPdf?.addEventListener('click', (e) => {
      e.stopPropagation();
      closePreviewExportMenu();
      exportToPdf();
    });

    btnPreviewExportHtml?.addEventListener('click', (e) => {
      e.stopPropagation();
      closePreviewExportMenu();
      exportToHtml();
    });

    document.addEventListener('click', (e) => {
      if (previewExportWidget && !previewExportWidget.contains(e.target)) {
        closePreviewExportMenu();
      }
    });
  }

  if (preview && previewExportWidget) {
    preview.addEventListener('mouseenter', () => {
      const cont = document.getElementById('container');
      if (cont && !cont.classList.contains('solo-editor')) {
        updatePreviewExportPosition();
        previewExportWidget.classList.add('visible');
      }
    });

    preview.addEventListener('mouseleave', (e) => {
      if (previewExportWidget.contains(e.relatedTarget)) return;
      if (!previewExportWidget.classList.contains('menu-open')) {
        previewExportWidget.classList.remove('visible');
      }
    });

    previewExportWidget.addEventListener('mouseleave', (e) => {
      if (preview.contains(e.relatedTarget)) return;
      if (document.getElementById('visual-editor-container')?.contains(e.relatedTarget)) return;
      if (!previewExportWidget.classList.contains('menu-open')) {
        previewExportWidget.classList.remove('visible');
      }
    });

    const veContainerEl = document.getElementById('visual-editor-container');
    if (veContainerEl) {
      veContainerEl.addEventListener('mouseenter', () => {
        updatePreviewExportPosition();
        previewExportWidget.classList.add('visible');
      });
      veContainerEl.addEventListener('mouseleave', (e) => {
        if (previewExportWidget.contains(e.relatedTarget)) return;
        if (!previewExportWidget.classList.contains('menu-open')) {
          previewExportWidget.classList.remove('visible');
        }
      });
    }

    window.addEventListener('resize', updatePreviewExportPosition);
    updatePreviewExportPosition();
  }

  // ===== Format Folder Path with ~ for Home Directory =====
  function formatFolderPath(folderPath) {
    if (!folderPath) return '';
    try {
      const home = os.homedir();
      if (!home) return folderPath;

      const normalizedFolder = path.resolve(folderPath);
      const normalizedHome = path.resolve(home);

      const isCaseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
      const folderKey = isCaseInsensitive ? normalizedFolder.toLowerCase() : normalizedFolder;
      const homeKey = isCaseInsensitive ? normalizedHome.toLowerCase() : normalizedHome;

      if (folderKey === homeKey) {
        return '~';
      }

      const relative = path.relative(normalizedHome, normalizedFolder);
      const isInsideHome = relative && !relative.startsWith('..') && !path.isAbsolute(relative);

      if (isInsideHome) {
        return '~/' + relative.split(path.sep).join('/');
      }

      return folderPath;
    } catch (_) {
      return folderPath;
    }
  }

  function collapseAllFolders() {
    if (!fileTree) return;
    const openFolders = fileTree.querySelectorAll('.tree-folder:not(.collapsed)');
    openFolders.forEach(folder => {
      folder.classList.add('collapsed');
    });
  }

  // ===== File tree / IO =====
  function openFolder(folderPath) {
    currentFolderPath = folderPath;

    const displayPath = formatFolderPath(folderPath);
    if (folderPathEl) {
      const changeTooltip = i18n.t('click_to_change_folder') || 'Clicca per cambiare cartella';
      folderPathEl.title = `${folderPath} (${changeTooltip})`;
      folderPathEl.innerHTML = `
        <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor">
          <path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/>
        </svg>
        <span class="folder-path-text">${escapeHtml(displayPath)}</span>
      `;
      folderPathEl.classList.remove('hidden');
    }

    if (fileTree) {
      fileTree.innerHTML = '';
      if (!fileTree.dataset.hasClickListener) {
        fileTree.dataset.hasClickListener = 'true';
        fileTree.addEventListener('click', (e) => {
          if (!e.target.closest('.tree-item')) {
            clearExplorerSelection();
          }
        });
        fileTree.addEventListener('dragover', (e) => {
          if (e.target === fileTree) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            fileTree.classList.add('drag-over');
          }
        });
        fileTree.addEventListener('dragleave', (e) => {
          if (e.target === fileTree) {
            fileTree.classList.remove('drag-over');
          }
        });
        fileTree.addEventListener('drop', (e) => {
          if (e.target === fileTree) {
            e.preventDefault();
            fileTree.classList.remove('drag-over');
            const sourcePath = e.dataTransfer.getData('application/x-mark-explorer-file') || e.dataTransfer.getData('text/plain');
            if (sourcePath && currentFolderPath) {
              moveFileToFolder(sourcePath, currentFolderPath);
            }
          }
        });
      }
    }
    explorerPanel && explorerPanel.classList.remove("hidden");

    const explorerResizer = document.getElementById('explorer-resizer');
    if (explorerResizer) explorerResizer.classList.remove('hidden');

    updateExplorerToggleBtn();
    updateExplorerFolderBtn();

    createFileTree(folderPath, fileTree);

    // Se la cartella aperta è un progetto Mark (.mark/graph.json esiste), apri direttamente la mappa dei concetti
    try {
      const markDir = path.join(folderPath, '.mark');
      const graphJsonPath = path.join(markDir, 'graph.json');
      if (fs.existsSync(markDir) && fs.existsSync(graphJsonPath)) {
        setTimeout(() => {
          if (typeof openConceptMap === 'function') {
            openConceptMap();
          }
        }, 80);
      }
    } catch (_) {}
  }

  async function closeFolder() {
    if (!currentFolderPath && tabs.length === 0) return true;

    // Safety check: verifica se ci sono modifiche non salvate nei tab aperti
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i];
      if (tab.id === activeTabId && editor && !tab.isPdf) {
        tab.content = editor.value;
        if (isDirty) tab.isDirty = true;
      }
      if (tab.isDirty) {
        switchToTab(tab.id);
        const messageText = i18n.t('dialog_unsaved_tab_message', { name: tab.title }) ||
          `Do you want to save the changes you made to "${tab.title}"?`;

        const answer = dialog.showMessageBoxSync({
          type: 'question',
          buttons: [i18n.t('dialog_save'), i18n.t('dialog_dont_save'), i18n.t('dialog_cancel')],
          defaultId: 0,
          cancelId: 2,
          title: i18n.t('dialog_unsaved_title'),
          message: messageText
        });

        if (answer === 0) { // Save
          const saved = await saveSpecificTab(tab);
          if (!saved) return false;
        } else if (answer === 1) { // Don't Save
          tab.isDirty = false;
        } else { // Cancel
          return false;
        }
      }
    }

    // Se c'è una sessione di collaborazione attiva, chiudila
    if (getCollabState().isActive) {
      leaveCollaboration();
      collabTabId = null;
      const bCollab = document.getElementById("btn-collab");
      bCollab?.classList.remove("active-collab");
      const sContainer = document.getElementById("collab-status-container");
      sContainer?.classList.add("hidden");
      if (typeof updateCollabModalView === 'function') updateCollabModalView();
    }

    // Chiudi tutte le schede e azzera lo stato dell'editor
    tabs = [];
    activeTabId = null;
    currentFilePath = null;
    isDirty = false;
    currentPdfTabState = null;

    if (editor) editor.value = '';
    if (preview) preview.innerHTML = '';
    if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();

    // Reset stato cartella aperta nell'explorer
    currentFolderPath = null;
    if (typeof closeConceptMap === 'function') closeConceptMap();
    conceptMapSim = null;
    conceptMapData = null;
    if (folderPathEl) {
      folderPathEl.innerHTML = '';
      folderPathEl.title = '';
      folderPathEl.classList.add('hidden');
    }
    if (fileTree) {
      fileTree.innerHTML = '';
    }
    clearExplorerSelection();

    // Chiudi explorer e aggiorna simbolo su '>'
    if (explorerPanel) explorerPanel.classList.add('hidden');
    if (explorerResizer) explorerResizer.classList.add('hidden');
    updateExplorerToggleBtn();
    updateExplorerFolderBtn();

    // Notifica il processo principale
    ipcRenderer.send('folder-closed');

    // Torna alla schermata iniziale senza schede aperte
    renderTabs();

    return true;
  }

  // ===== COLLABORATION GUARD CONTRO CREAZIONE/JOIN DI UNA NUOVA SESSIONE =====
  function confirmLeaveCollabIfActive(actionKey = 'action_open_file', actionParam = {}) {
    const collabState = getCollabState();
    if (!collabState || !collabState.isActive) {
      return true;
    }

    const actionText = typeof actionKey === 'string' && actionKey.startsWith('action_')
      ? i18n.t(actionKey, actionParam)
      : actionKey;

    const choice = dialog.showMessageBoxSync({
      type: 'warning',
      buttons: [i18n.t('dialog_leave_session'), i18n.t('dialog_stay')],
      defaultId: 1,
      cancelId: 1,
      title: i18n.t('dialog_leave_collab_title'),
      message: i18n.t('dialog_leave_collab_message', { action: actionText })
    });

    if (choice === 0) {
      const cTab = getCollabTab();
      if (cTab && cTab.filePath && cTab.isDirty && typeof saveSpecificTab === 'function') {
        try {
          saveSpecificTab(cTab);
        } catch (e) {
          console.error('[Collab] Errore salvataggio prima di terminare sessione:', e);
        }
      }
      leaveCollaboration();
      collabTabId = null;
      const bCollab = document.getElementById("btn-collab");
      bCollab?.classList.remove("active-collab");
      const sContainer = document.getElementById("collab-status-container");
      sContainer?.classList.add("hidden");
      renderTabs();
      if (typeof updateCollabModalView === 'function') {
        updateCollabModalView();
      }
      showNotification(i18n.t('notif_session_ended'), "info");
      return true;
    }

    return false;
  }

  // ====== MULTI-TAB FILE MANAGEMENT (State declared at top of DOMContentLoaded) ======
  function getActiveTab() {
    return tabs.find(t => t.id === activeTabId) || null;
  }

  function getCollabTab() {
    if (!collabTabId) return null;
    return tabs.find(t => t.id === collabTabId) || null;
  }

  // Ogni scheda ricorda il proprio scroll in ciascuna vista (solo quelle visibili hanno un valore attendibile)
  function saveTabScroll(tab) {
    if (editor && editor.offsetParent) tab.scrollTop = editor.scrollTop;
    if (preview && preview.offsetParent) tab.previewScrollTop = preview.scrollTop;
    if (visualEditorContainer && visualEditorContainer.offsetParent) tab.visualScrollTop = visualEditorContainer.scrollTop;
  }

  function restoreTabScroll(tab) {
    if (editor) editor.scrollTop = tab.scrollTop || 0;
    if (preview) preview.scrollTop = tab.previewScrollTop || 0;
    if (!visualEditorContainer) return;
    const target = tab.visualScrollTop || 0;
    visualEditorContainer.scrollTop = target;
    if (target === 0 || !visualEditor) return;
    // Le immagini non ancora caricate accorciano il documento: riallinea finché l'utente non scrolla
    let applied = visualEditorContainer.scrollTop;
    visualEditor.querySelectorAll('img').forEach(img => {
      if (img.complete) return;
      img.addEventListener('load', () => {
        if (activeTabId !== tab.id || Math.abs(visualEditorContainer.scrollTop - applied) > 2) return;
        visualEditorContainer.scrollTop = target;
        applied = visualEditorContainer.scrollTop;
      }, { once: true });
    });
  }

  function saveStateForActiveTab() {
    const activeTab = getActiveTab();
    if (!activeTab || activeTab.isGraph) return;
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
      if (typeof deactivateCurrentVisualBlock === 'function') deactivateCurrentVisualBlock();
      if (typeof syncVisualModeToEditor === 'function') syncVisualModeToEditor();
      if (typeof visualUndoStack !== 'undefined') {
        activeTab.visualUndoStack = visualUndoStack;
        activeTab.visualRedoStack = visualRedoStack;
        activeTab.currentVisualSnapshot = currentVisualSnapshot;
      }
    }
    if (activeTab.isPdf) {
      const viewportEl = document.getElementById("pdf-pages-viewport");
      if (viewportEl) {
        activeTab.pdfScrollTop = viewportEl.scrollTop;
        activeTab.pdfScrollLeft = viewportEl.scrollLeft;
      }
    } else if (editor) {
      activeTab.content = editor.value;
      saveTabScroll(activeTab);
      activeTab.selectionStart = editor.selectionStart;
      activeTab.selectionEnd = editor.selectionEnd;
      activeTab.lastKnownEditorValue = lastKnownEditorValue;
      activeTab.hasUserCursor = editorHasUserCursor;
      activeTab.userCaret = editorUserCaret;
    }
  }

  function updateTabDirtyIndicator(tabId, dirty) {
    const tabEl = document.querySelector(`.editor-tab[data-tab-id="${tabId}"]`);
    if (tabEl) {
      const dirtySpan = tabEl.querySelector('.tab-dirty');
      if (dirtySpan) {
        if (dirty) {
          dirtySpan.classList.add('visible');
        } else {
          dirtySpan.classList.remove('visible');
        }
      }
    }
  }

  function renderTabs() {
    if (!tabsScrollArea) return;
    tabsScrollArea.innerHTML = '';

    const hasTabs = tabs.length > 0;
    const activeTab = getActiveTab();
    const isPdfActive = !!(activeTab && activeTab.isPdf);
    const isGraphActive = !!(activeTab && activeTab.isGraph);

    const btnViewEditorEl = document.getElementById("btn-view-editor");
    const btnViewSplitEl = document.getElementById("btn-view-split");
    const btnViewPreviewEl = document.getElementById("btn-view-preview");
    const isNonEditorActive = isPdfActive || isGraphActive;
    if (btnViewEditorEl) {
      btnViewEditorEl.disabled = !hasTabs || isNonEditorActive;
      btnViewEditorEl.classList.toggle('disabled', !hasTabs || isNonEditorActive);
    }
    if (btnViewSplitEl) {
      btnViewSplitEl.disabled = !hasTabs || isNonEditorActive;
      btnViewSplitEl.classList.toggle('disabled', !hasTabs || isNonEditorActive);
    }
    if (btnViewPreviewEl) {
      btnViewPreviewEl.disabled = !hasTabs || isNonEditorActive;
      btnViewPreviewEl.classList.toggle('disabled', !hasTabs || isNonEditorActive);
    }

    const btnConceptMapEl = document.getElementById("btn-concept-map");
    if (btnConceptMapEl) {
      btnConceptMapEl.classList.toggle('active', isGraphActive);
    }

    // Pulsanti di formattazione disattivati quando non c'è un documento di testo
    const toolbarEl = document.getElementById("toolbar");
    if (toolbarEl) {
      const toolbarOff = !hasTabs || isNonEditorActive;
      toolbarEl.classList.toggle('toolbar-disabled', toolbarOff);
      toolbarEl.querySelectorAll('button').forEach(b => { b.disabled = toolbarOff; });
      if (toolbarOff) toolbarEl.querySelectorAll('.dropdown.open').forEach(d => d.classList.remove('open'));
    }

    // In modalità lettura, cambiando scheda (es. da concept map a una nota)
    // la modalità va riapplicata al nuovo tipo di contenuto
    if (isReadingMode && readingModeTabId !== activeTabId) {
      queueMicrotask(() => {
        if (isReadingMode && readingModeTabId !== activeTabId) reapplyReadingModeForActiveTab();
      });
    }

    const workspaceViewport = document.getElementById("workspace-viewport");
    const pdfViewerEl = document.getElementById("pdf-viewer-container");
    const conceptMapEl = document.getElementById("concept-map-container");

    if (tabs.length === 0) {
      if (typeof setVisualMode === 'function' && typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
        setVisualMode(false);
      }
      viewModeAutoApplyPending = true;
      if (tabsBar) tabsBar.classList.add('hidden');
      if (workspaceViewport) workspaceViewport.classList.add('hidden');
      if (viewContainer) viewContainer.classList.add('hidden');
      if (pdfViewerEl) pdfViewerEl.classList.add('hidden');
      if (conceptMapEl) conceptMapEl.classList.add('hidden');
      if (emptyState) emptyState.classList.remove('hidden');
      if (wordCountEl) wordCountEl.textContent = i18n.t('word_count', { count: 0 });
      document.querySelectorAll('.tree-item').forEach(item => item.classList.remove('active'));
      if (typeof updateTitlebarTitle === 'function') updateTitlebarTitle();
      return;
    }

    if (tabsBar && !isReadingMode) tabsBar.classList.remove('hidden');
    if (emptyState) emptyState.classList.add('hidden');
    if (workspaceViewport) workspaceViewport.classList.remove('hidden');

    if (isPdfActive) {
      if (viewContainer) viewContainer.classList.add('hidden');
      if (pdfViewerEl) pdfViewerEl.classList.remove('hidden');
      if (conceptMapEl) conceptMapEl.classList.add('hidden');
    } else if (isGraphActive) {
      if (viewContainer) viewContainer.classList.add('hidden');
      if (pdfViewerEl) pdfViewerEl.classList.add('hidden');
      if (conceptMapEl) conceptMapEl.classList.remove('hidden');
      if (typeof updateConceptMapFooter === 'function') {
        updateConceptMapFooter();
      }
    } else {
      if (pdfViewerEl) pdfViewerEl.classList.add('hidden');
      if (conceptMapEl) conceptMapEl.classList.add('hidden');
      if (viewContainer) viewContainer.classList.remove('hidden');
      if (viewModeAutoApplyPending && !isReadingMode) {
        viewModeAutoApplyPending = false;
        if (getPreferredViewMode() === 'visual' && !isVisualModeActive) {
          queueMicrotask(() => {
            if (!isVisualModeActive && canUseVisualMode()) setVisualMode(true);
          });
        }
      }
    }

    tabs.forEach(tab => {
      const isCollab = (collabTabId && tab.id === collabTabId);
      const isPdfTab = !!tab.isPdf;
      const isGraphTab = !!tab.isGraph;
      const tabEl = document.createElement('div');
      tabEl.className = 'editor-tab' +
        (tab.id === activeTabId ? ' active' : '') +
        (isCollab ? ' collab-active-tab' : '') +
        (isGraphTab ? ' graph-active-tab' : '');
      tabEl.dataset.tabId = tab.id;
      tabEl.title = (isCollab ? `[${i18n.t('collab_session_active') || 'Active session'}] ` : '') + (tab.filePath || tab.title);

      const iconHtml = isGraphTab ? GRAPH_FILE_SVG : (isPdfTab ? PDF_FILE_SVG : FILE_SVG);
      const iconClass = isGraphTab ? 'tab-icon-graph' : (isPdfTab ? 'tab-icon-pdf' : '');

      tabEl.innerHTML = `
        <span class="tab-icon ${iconClass}">${iconHtml}</span>
        <span class="tab-title">${escapeHtml(tab.title)}</span>
        <span class="tab-dirty ${tab.isDirty ? 'visible' : ''}">*</span>
        <button class="tab-close-btn" data-tab-id="${tab.id}" title="${escapeHtml(i18n.t('tab_close_btn') || 'Close')}">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor">
            <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
          </svg>
        </button>
      `;

      tabEl.addEventListener('pointerdown', (e) => {
        initTabDrag(e, tab.id, tabEl);
      });

      tabEl.addEventListener('dragstart', (e) => {
        e.preventDefault();
      });

      tabEl.addEventListener('click', (e) => {
        if (isDraggingTab) return;
        if (!e.target.closest('.tab-close-btn')) {
          switchToTab(tab.id);
        }
      });

      tabEl.addEventListener('auxclick', (e) => {
        if (e.button === 1) { // Middle click
          e.preventDefault();
          closeTab(tab.id);
        }
      });

      const closeBtn = tabEl.querySelector('.tab-close-btn');
      if (closeBtn) {
        closeBtn.addEventListener('mousedown', (e) => {
          e.stopPropagation();
        });
        closeBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          closeTab(tab.id);
        });
      }

      tabsScrollArea.appendChild(tabEl);
    });

    document.querySelectorAll('.tree-item').forEach(item => {
      item.classList.remove('active');
      if (activeTab && activeTab.filePath && item.dataset.path === activeTab.filePath) {
        item.classList.add('active');
      }
      if (selectedExplorerPath && item.dataset.path === selectedExplorerPath) {
        item.classList.add('selected');
      } else {
        item.classList.remove('selected');
      }
    });
    if (typeof updateTitlebarTitle === 'function') updateTitlebarTitle();
  }

  function initTabDrag(e, tabId, tabEl) {
    if (e.button !== 0) return;
    if (e.target.closest('.tab-close-btn')) return;
    if (isDraggingTab) return;
    if (!tabs || tabs.length <= 1) return;

    const fromIndex = tabs.findIndex(t => t.id === tabId);
    if (fromIndex === -1) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let isDragging = false;
    let currentTargetIndex = fromIndex;

    const scrollArea = tabsScrollArea;
    if (!scrollArea) return;
    const tabsBarEl = tabsBar || document.getElementById('tabs-bar');
    let indicatorEl = document.getElementById('tab-drop-indicator');
    if (!indicatorEl && tabsBarEl) {
      indicatorEl = document.createElement('div');
      indicatorEl.id = 'tab-drop-indicator';
      tabsBarEl.appendChild(indicatorEl);
    }

    const allTabEls = Array.from(scrollArea.querySelectorAll('.editor-tab'));
    if (allTabEls.length !== tabs.length) return;

    const initialScrollLeft = scrollArea.scrollLeft;
    const tabRects = allTabEls.map(el => el.getBoundingClientRect());
    const draggedWidth = tabRects[fromIndex].width;

    function onPointerMove(moveEvent) {
      const deltaX = moveEvent.clientX - startX;
      const deltaY = moveEvent.clientY - startY;

      if (!isDragging) {
        if (Math.hypot(deltaX, deltaY) < 5) return;
        isDragging = true;
        isDraggingTab = true;

        tabEl.classList.add('is-dragging');
        allTabEls.forEach((el, idx) => {
          if (idx !== fromIndex) {
            el.classList.add('tab-sliding');
          }
        });
        if (indicatorEl) indicatorEl.style.display = 'block';
      }

      // Move dragged tab smoothly with pointer
      tabEl.style.transform = `translateX(${deltaX}px) scale(1.02)`;

      // Auto-scroll near edges of tab scroll area
      const scrollRect = scrollArea.getBoundingClientRect();
      if (moveEvent.clientX < scrollRect.left + 25) {
        scrollArea.scrollLeft -= 6;
      } else if (moveEvent.clientX > scrollRect.right - 25) {
        scrollArea.scrollLeft += 6;
      }

      const scrollDelta = scrollArea.scrollLeft - initialScrollLeft;
      const currentDraggedCenter = (tabRects[fromIndex].left - scrollDelta) + deltaX + (draggedWidth / 2);

      // Determine newTargetIndex
      let newTargetIndex = fromIndex;
      for (let i = 0; i < fromIndex; i++) {
        const siblingCenter = (tabRects[i].left - scrollDelta) + (tabRects[i].width * 0.5);
        if (currentDraggedCenter < siblingCenter) {
          newTargetIndex = i;
          break;
        }
      }
      if (newTargetIndex === fromIndex) {
        for (let i = tabs.length - 1; i > fromIndex; i--) {
          const siblingCenter = (tabRects[i].left - scrollDelta) + (tabRects[i].width * 0.5);
          if (currentDraggedCenter > siblingCenter) {
            newTargetIndex = i;
            break;
          }
        }
      }

      if (newTargetIndex !== currentTargetIndex) {
        currentTargetIndex = newTargetIndex;
        // Shift sibling tabs to visually preview the new arrangement
        allTabEls.forEach((el, i) => {
          if (i === fromIndex) return;
          if (currentTargetIndex > fromIndex && i > fromIndex && i <= currentTargetIndex) {
            el.style.transform = `translateX(-${draggedWidth}px)`;
          } else if (currentTargetIndex < fromIndex && i < fromIndex && i >= currentTargetIndex) {
            el.style.transform = `translateX(${draggedWidth}px)`;
          } else {
            el.style.transform = 'translateX(0px)';
          }
        });
      }

      // Position glowing drop indicator at the target slot boundary
      if (indicatorEl && tabsBarEl) {
        if (currentTargetIndex === fromIndex) {
          indicatorEl.style.display = 'none';
        } else {
          indicatorEl.style.display = 'block';
          const tabsBarRect = tabsBarEl.getBoundingClientRect();
          let indicatorX;
          if (currentTargetIndex > fromIndex) {
            indicatorX = tabRects[currentTargetIndex].right - scrollDelta - draggedWidth - tabsBarRect.left;
          } else {
            indicatorX = tabRects[currentTargetIndex].left - scrollDelta - tabsBarRect.left;
          }
          indicatorEl.style.left = `${indicatorX}px`;
        }
      }
    }

    function onPointerUp() {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);

      if (!isDragging) {
        return;
      }

      if (indicatorEl) indicatorEl.style.display = 'none';

      // Smooth landing glide into the final slot
      let finalDeltaX = 0;
      if (currentTargetIndex > fromIndex) {
        finalDeltaX = (tabRects[currentTargetIndex].right - draggedWidth) - tabRects[fromIndex].left;
      } else if (currentTargetIndex < fromIndex) {
        finalDeltaX = tabRects[currentTargetIndex].left - tabRects[fromIndex].left;
      }

      tabEl.style.transition = 'transform 0.16s cubic-bezier(0.2, 0, 0, 1)';
      tabEl.style.transform = `translateX(${finalDeltaX}px)`;

      setTimeout(() => {
        if (currentTargetIndex !== fromIndex) {
          const [movedTab] = tabs.splice(fromIndex, 1);
          tabs.splice(currentTargetIndex, 0, movedTab);
          renderTabs();
        } else {
          tabEl.classList.remove('is-dragging');
          allTabEls.forEach(el => {
            el.classList.remove('tab-sliding');
            el.style.transform = '';
            el.style.transition = '';
          });
        }
        setTimeout(() => {
          isDraggingTab = false;
        }, 50);
      }, 160);
    }

    function onKeyDown(keyEvent) {
      if (keyEvent.key === 'Escape' && isDragging) {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
        window.removeEventListener('keydown', onKeyDown);

        if (indicatorEl) indicatorEl.style.display = 'none';
        tabEl.style.transition = 'transform 0.15s ease-out';
        tabEl.style.transform = 'translateX(0px)';
        allTabEls.forEach(el => {
          el.style.transform = 'translateX(0px)';
        });
        setTimeout(() => {
          tabEl.classList.remove('is-dragging');
          allTabEls.forEach(el => {
            el.classList.remove('tab-sliding');
            el.style.transform = '';
            el.style.transition = '';
          });
          setTimeout(() => {
            isDraggingTab = false;
          }, 50);
        }, 150);
      }
    }

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('keydown', onKeyDown);
  }

  function switchToTab(tabId) {
    if (activeTabId === tabId) {
      renderTabs();
      return;
    }

    const targetTab = tabs.find(t => t.id === tabId);
    if (!targetTab) return;

    saveStateForActiveTab();
    closeAutocomplete();
    if (typeof hideLinkPreview === 'function') hideLinkPreview();

    activeTabId = targetTab.id;
    currentFilePath = targetTab.filePath;
    isDirty = targetTab.isDirty;

    const pdfViewerEl = document.getElementById("pdf-viewer-container");
    const conceptMapContainer = document.getElementById("concept-map-container");

    if (targetTab.isGraph) {
      isConceptMapActive = true;
      if (pdfViewerEl) pdfViewerEl.classList.add('hidden');
      if (container) container.classList.add('hidden');
      if (conceptMapContainer) conceptMapContainer.classList.remove('hidden');

      if (typeof updateConceptMapFooter === 'function') {
        updateConceptMapFooter();
      }
      if (typeof stopTypewriterEffect === 'function') {
        stopTypewriterEffect();
      }
      if (conceptMapSim) {
        requestAnimationFrame(() => {
          conceptMapSim.resize();
          conceptMapSim.wake();
        });
      }
    } else if (targetTab.isPdf) {
      if (conceptMapContainer) conceptMapContainer.classList.add('hidden');
      if (container) container.classList.add('hidden');
      if (pdfViewerEl) pdfViewerEl.classList.remove('hidden');
      if (wordCountEl) {
        wordCountEl.textContent = i18n.t('pdf_document') || 'PDF Document';
      }
      if (typeof stopTypewriterEffect === 'function') {
        stopTypewriterEffect();
      }

      const pagesContainer = document.getElementById("pdf-pages-canvas-container");
      const viewportEl = document.getElementById("pdf-pages-viewport");
      if (pagesContainer && pagesContainer.dataset.renderedTabId === targetTab.id) {
        // Fast instant restore without re-rendering or white flash
        updatePdfToolbarUI(targetTab);
        if (viewportEl && targetTab.pdfScrollTop !== undefined) {
          viewportEl.scrollTop = targetTab.pdfScrollTop;
          viewportEl.scrollLeft = targetTab.pdfScrollLeft || 0;
        }
      } else {
        renderPdfActiveTab();
      }
    } else {
      if (container) container.classList.remove('hidden');
      if (pdfViewerEl) pdfViewerEl.classList.add('hidden');
      if (conceptMapContainer) conceptMapContainer.classList.add('hidden');

      if (editor) {
        isProgrammaticEdit = true;
        editor.value = targetTab.content;
        lastKnownEditorValue = targetTab.lastKnownEditorValue !== undefined ? targetTab.lastKnownEditorValue : targetTab.content;
        isProgrammaticEdit = false;

        updatePreview();
        updateWordCount();
        updateEditorOverlay();
        if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
          if (typeof syncVisualModeFromEditor === 'function') syncVisualModeFromEditor();
        }
        if (typeof visualUndoStack !== 'undefined') {
          visualUndoStack = Array.isArray(targetTab.visualUndoStack) ? targetTab.visualUndoStack : [];
          visualRedoStack = Array.isArray(targetTab.visualRedoStack) ? targetTab.visualRedoStack : [];
          currentVisualSnapshot = targetTab.currentVisualSnapshot || (typeof getVisualSnapshot === 'function' ? getVisualSnapshot() : null);
        }

        const sStart = targetTab.selectionStart !== undefined ? targetTab.selectionStart : 0;
        const sEnd = targetTab.selectionEnd !== undefined ? targetTab.selectionEnd : 0;
        try {
          editor.setSelectionRange(sStart, sEnd);
        } catch (_) {}
        restoreTabScroll(targetTab);

        if (targetTab.hasUserCursor && targetTab.userCaret) {
          editorHasUserCursor = true;
          editorUserCaret = targetTab.userCaret;
        } else {
          editorHasUserCursor = false;
          editorUserCaret = null;
        }
        requestAnimationFrame(() => {
          if (activeTabId !== targetTab.id) return;
          buildScrollMap();
          // Con il solo editor o la sola anteprima visibile non c'è nulla da sincronizzare
          if (autoscrollEnabled && preview && editor.offsetParent && preview.offsetParent) {
            preview.scrollTop = getPreviewScrollForEditor(editor.scrollTop);
          }
        });

        if (editor.value.length === 0) {
          if (typeof startTypewriterEffect === 'function') startTypewriterEffect();
        } else {
          if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
        }
      }
    }

    // La barra di ricerca appartiene al documento: sulla mappa e sui PDF si chiude
    if (targetTab.isGraph || targetTab.isPdf) {
      const sc = document.getElementById("search-container");
      if (sc && !sc.classList.contains("hidden")) toggleSearchPanel(false, false);
    } else {
      refreshSearchIfOpen();
    }

    renderTabs();

    const activeEl = document.querySelector(`.editor-tab[data-tab-id="${tabId}"]`);
    activeEl?.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'nearest' });
  }

  function createNewTab(title = null, content = '') {
    untitledCounter++;
    const defaultTitle = (i18n.t('untitled_file') || 'untitled') + '-' + untitledCounter;
    const newTab = {
      id: 'tab-' + Date.now() + '-' + Math.random().toString(36).substr(2, 5),
      filePath: null,
      title: title || defaultTitle,
      content: content,
      isDirty: false,
      scrollTop: 0,
      selectionStart: 0,
      selectionEnd: 0,
      lastKnownEditorValue: content
    };

    saveStateForActiveTab();
    tabs.push(newTab);
    switchToTab(newTab.id);
    if (editor) {
      editor.focus();
      try {
        editor.setSelectionRange(0, 0);
      } catch (_) {}
    }
    if (!content && typeof startTypewriterEffect === 'function') {
      startTypewriterEffect();
    }
  }

  function openFileInTab(filePath, content = null) {
    if (!filePath) return null;
    const normalPath = path.resolve(filePath);
    const isPdf = typeof isPdfFile === 'function' ? isPdfFile(normalPath) : normalPath.toLowerCase().endsWith('.pdf');

    // If already open, switch to it
    const existing = tabs.find(t => t.filePath && path.resolve(t.filePath) === normalPath);
    if (existing) {
      switchToTab(existing.id);
      return existing;
    }

    let fileContent = '';
    let pdfBuffer = null;

    if (isPdf) {
      try {
        pdfBuffer = fs.readFileSync(normalPath);
      } catch (err) {
        dialog.showErrorBox(i18n.t('notif_error', { msg: err.message }) || 'Error', err.message);
        return null;
      }
    } else {
      fileContent = content;
      if (fileContent === null) {
        try {
          fileContent = fs.readFileSync(normalPath, 'utf8');
        } catch (err) {
          dialog.showErrorBox(i18n.t('notif_error', { msg: err.message }) || 'Error', err.message);
          return null;
        }
      }
    }

    // Check if there is an untouched, empty untitled tab (never the concept map tab)
    const emptyUntitledTab = tabs.find(t => !t.isGraph && !t.filePath && !t.isDirty && (t.content === '' || (editor && editor.value === '')));
    if (emptyUntitledTab && (tabs.length === 1 || (tabs.length === 2 && tabs.some(t => t.isGraph)))) {
      emptyUntitledTab.filePath = normalPath;
      emptyUntitledTab.title = path.basename(normalPath);
      emptyUntitledTab.isPdf = isPdf;
      emptyUntitledTab.pdfBuffer = pdfBuffer;
      emptyUntitledTab.pageLayout = 'single';
      emptyUntitledTab.zoom = 1.0;
      emptyUntitledTab.currentPage = 1;
      emptyUntitledTab.content = isPdf ? '' : fileContent;
      emptyUntitledTab.isDirty = false;
      emptyUntitledTab.lastKnownEditorValue = isPdf ? '' : fileContent;
      activeTabId = null;
      switchToTab(emptyUntitledTab.id);

      const containingFolder = path.dirname(normalPath);
      if (currentFolderPath !== containingFolder && !currentFolderPath) {
        openFolder(containingFolder);
      }
      return emptyUntitledTab;
    }

    saveStateForActiveTab();

    const newTab = {
      id: 'tab-' + Date.now() + '-' + Math.random().toString(36).substr(2, 5),
      filePath: normalPath,
      title: path.basename(normalPath),
      isPdf: isPdf,
      pdfBuffer: pdfBuffer,
      pageLayout: 'single',
      zoom: 1.0,
      currentPage: 1,
      content: isPdf ? '' : fileContent,
      isDirty: false,
      scrollTop: 0,
      selectionStart: 0,
      selectionEnd: 0,
      lastKnownEditorValue: isPdf ? '' : fileContent
    };

    tabs.push(newTab);
    switchToTab(newTab.id);

    const containingFolder = path.dirname(normalPath);
    if (currentFolderPath !== containingFolder && !currentFolderPath) {
      openFolder(containingFolder);
    }
    return newTab;
  }

  async function saveSpecificTab(tab) {
    if (!tab) return false;

    if (tab.isPdf) {
      // PDF documents are strictly view-only
      tab.isDirty = false;
      if (tab.id === activeTabId) {
        isDirty = false;
      }
      updateTabDirtyIndicator(tab.id, false);
      return true;
    }

    if (tab.id === activeTabId && editor && !tab.isPdf) {
      tab.content = editor.value;
    }

    if (tab.filePath) {
      try {
        fs.writeFileSync(tab.filePath, tab.content, 'utf8');
        tab.isDirty = false;
        if (tab.id === activeTabId) {
          isDirty = false;
        }
        updateTabDirtyIndicator(tab.id, false);
        if (typeof isConceptMapActive !== 'undefined' && isConceptMapActive && currentFolderPath) {
          try {
            const markDir = path.join(currentFolderPath, '.mark');
            const graphJsonPath = path.join(markDir, 'graph.json');
            if (fs.existsSync(graphJsonPath)) {
              const cachedData = JSON.parse(fs.readFileSync(graphJsonPath, 'utf-8'));
              conceptMapData = conceptMapModule.buildConceptGraph(currentFolderPath, cachedData);
              fs.writeFileSync(graphJsonPath, JSON.stringify(conceptMapData, null, 2), 'utf-8');
              if (conceptMapSim) {
                conceptMapSim.setData(conceptMapData);
              }
              updateConceptMapUI();
            }
          } catch (_) {}
        }
        return true;
      } catch (err) {
        dialog.showErrorBox('Error saving file', err.message);
        return false;
      }
    } else {
      const defaultName = tab.title.endsWith('.md') ? tab.title : tab.title + '.md';
      const file = dialog.showSaveDialogSync({
        defaultPath: path.join(currentFolderPath || '', defaultName),
        filters: [{ name: "Markdown", extensions: ["md"] }],
        title: i18n.t('dialog_save')
      });
      if (!file) return false;
      try {
        fs.writeFileSync(file, tab.content, 'utf8');
        tab.filePath = file;
        tab.title = path.basename(file);
        tab.isDirty = false;
        if (tab.id === activeTabId) {
          currentFilePath = file;
          isDirty = false;
        }
        renderTabs();
        if (currentFolderPath && file.startsWith(currentFolderPath)) {
          openFolder(currentFolderPath);
        }
        return true;
      } catch (err) {
        dialog.showErrorBox('Error saving file', err.message);
        return false;
      }
    }
  }

  async function saveCurrentFile() {
    const activeTab = getActiveTab();
    if (!activeTab) return false;
    return await saveSpecificTab(activeTab);
  }

  function createNewFile() {
    createNewTab();
  }

  let isClosingTab = false;

  async function closeTab(tabId) {
    if (isClosingTab) return false;
    if (typeof hideLinkPreview === 'function') hideLinkPreview();
    const tabIndex = tabs.findIndex(t => t.id === tabId);
    if (tabIndex === -1) return true;
    const tab = tabs[tabIndex];

    if (tab.isGraph) {
      closeConceptMap();
      return true;
    }

    if (tab.id === activeTabId && editor && !tab.isPdf) {
      tab.content = editor.value;
      if (isDirty) tab.isDirty = true;
    }

    // Safety check: if unsaved, prompt user
    if (tab.isDirty) {
      if (tab.id !== activeTabId) {
        switchToTab(tab.id);
      }

      const messageText = i18n.t('dialog_unsaved_tab_message', { name: tab.title }) ||
        `Do you want to save the changes you made to "${tab.title}"?`;

      const answer = dialog.showMessageBoxSync({
        type: 'question',
        buttons: [i18n.t('dialog_save'), i18n.t('dialog_dont_save'), i18n.t('dialog_cancel')],
        defaultId: 0,
        cancelId: 2,
        title: i18n.t('dialog_unsaved_title'),
        message: messageText
      });

      if (answer === 0) { // Save
        const saved = await saveSpecificTab(tab);
        if (!saved) return false;
      } else if (answer === 1) { // Don't Save
        tab.isDirty = false;
      } else { // Cancel
        return false;
      }
    }

    isClosingTab = true;
    try {
      // Rimuovi immediatamente il tab dal DOM (feedback visivo a 0ms)
      const closedTabEl = document.querySelector(`.editor-tab[data-tab-id="${tabId}"]`);
      if (closedTabEl) {
        closedTabEl.remove();
      }

      if (getCollabState().isActive && collabTabId && tab.id === collabTabId) {
        leaveCollaboration();
        collabTabId = null;
        const bCollab = document.getElementById("btn-collab");
        bCollab?.classList.remove("active-collab");
        const sContainer = document.getElementById("collab-status-container");
        sContainer?.classList.add("hidden");
        if (typeof updateCollabModalView === 'function') updateCollabModalView();
        showNotification(i18n.t('notif_session_ended'), "info");
      }

      tabs.splice(tabIndex, 1);

      const pagesContainer = document.getElementById("pdf-pages-canvas-container");
      if (pagesContainer && pagesContainer.dataset.renderedTabId === tabId) {
        pagesContainer.innerHTML = '';
        pagesContainer.dataset.renderedTabId = '';
      }

      if (tab.id === activeTabId) {
        if (tabs.length > 0) {
          const nextIdx = Math.min(tabIndex, tabs.length - 1);
          activeTabId = null;
          const nextTab = tabs[nextIdx];
          const nextTabEl = document.querySelector(`.editor-tab[data-tab-id="${nextTab.id}"]`);
          if (nextTabEl) nextTabEl.classList.add('active');
          switchToTab(nextTab.id);
        } else {
          activeTabId = null;
          currentFilePath = null;
          isDirty = false;
          if (editor) editor.value = '';
          if (preview) preview.innerHTML = '';
          const pdfViewerEl = document.getElementById("pdf-viewer-container");
          if (pdfViewerEl) pdfViewerEl.classList.add('hidden');
          if (pagesContainer) {
            pagesContainer.innerHTML = '';
            pagesContainer.dataset.renderedTabId = '';
          }
          if (container) container.classList.remove('hidden');
          if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
          renderTabs();
        }
      } else {
        renderTabs();
      }
    } finally {
      setTimeout(() => {
        isClosingTab = false;
      }, 60);
    }

    return true;
  }

  // ====== EXPLORER SELECTION, ACTIONS & CONTEXT MENU ======
  let selectedExplorerPath = null;
  let selectedExplorerElement = null;
  let isRenamingInExplorer = false;

  function clearExplorerSelection() {
    if (selectedExplorerElement) {
      selectedExplorerElement.classList.remove('selected');
    }
    selectedExplorerPath = null;
    selectedExplorerElement = null;
  }

  function selectExplorerItem(itemPath, element) {
    if (selectedExplorerElement && selectedExplorerElement !== element) {
      selectedExplorerElement.classList.remove('selected');
    }
    selectedExplorerPath = itemPath;
    selectedExplorerElement = element;
    if (element) {
      element.classList.add('selected');
      if (element.tabIndex < 0) {
        element.tabIndex = -1;
      }
      try {
        element.focus();
      } catch (_) {}
    }
  }

  function showFileContextMenu(filePath, fileElement) {
    const { Menu, MenuItem } = require('@electron/remote');
    const menu = new Menu();
    const fileName = path.basename(filePath);
    const isDarwin = platform === 'darwin';

    menu.append(new MenuItem({
      label: i18n.t('ctx_open') || 'Open',
      click: () => {
        openFileInTab(filePath);
      }
    }));

    menu.append(new MenuItem({ type: 'separator' }));

    menu.append(new MenuItem({
      label: isDarwin ? (i18n.t('ctx_reveal_mac') || 'Reveal in Finder') : (i18n.t('ctx_reveal_win') || 'Reveal in File Explorer'),
      click: () => {
        shell.showItemInFolder(filePath);
      }
    }));

    menu.append(new MenuItem({
      label: i18n.t('ctx_copy_content') || 'Copy Content',
      click: () => {
        try {
          let content = '';
          const openTab = tabs.find(t => t.filePath && path.resolve(t.filePath) === path.resolve(filePath));
          if (openTab && openTab.id === activeTabId && editor) {
            content = editor.value;
          } else if (openTab) {
            content = openTab.content;
          } else {
            content = fs.readFileSync(filePath, 'utf8');
          }
          clipboard.writeText(content);
          showNotification(i18n.t('notif_content_copied') || 'File content copied to clipboard', 'success');
        } catch (err) {
          dialog.showErrorBox('Error', err.message);
        }
      }
    }));

    menu.append(new MenuItem({
      label: i18n.t('ctx_copy_path') || 'Copy Path',
      click: () => {
        clipboard.writeText(filePath);
        showNotification(i18n.t('notif_path_copied') || 'Path copied to clipboard', 'info');
      }
    }));

    menu.append(new MenuItem({
      label: i18n.t('ctx_copy_rel_path') || 'Copy Relative Path',
      click: () => {
        const relPath = currentFolderPath ? path.relative(currentFolderPath, filePath) : fileName;
        clipboard.writeText(relPath);
        showNotification(i18n.t('notif_path_copied') || 'Path copied to clipboard', 'info');
      }
    }));

    menu.append(new MenuItem({ type: 'separator' }));

    menu.append(new MenuItem({
      label: i18n.t('ctx_rename') || 'Rename',
      accelerator: 'Enter',
      click: () => {
        startInlineRename(filePath, fileElement);
      }
    }));

    menu.append(new MenuItem({ type: 'separator' }));

    menu.append(new MenuItem({
      label: i18n.t('ctx_delete') || 'Move to Trash',
      accelerator: isDarwin ? 'Cmd+Backspace' : 'Delete',
      click: () => {
        deleteExplorerFile(filePath);
      }
    }));

    menu.popup();
  }

  function showOpenFolderPathContextMenu(folderPath) {
    if (!folderPath) return;
    const { Menu, MenuItem } = require('@electron/remote');
    const menu = new Menu();
    const isDarwin = platform === 'darwin';

    menu.append(new MenuItem({
      label: isDarwin ? (i18n.t('ctx_reveal_mac') || 'Reveal in Finder') : (i18n.t('ctx_reveal_win') || 'Reveal in File Explorer'),
      click: () => {
        shell.showItemInFolder(folderPath);
      }
    }));

    menu.append(new MenuItem({
      label: i18n.t('ctx_copy_path') || 'Copy Path',
      click: () => {
        clipboard.writeText(folderPath);
        showNotification(i18n.t('notif_path_copied') || 'Path copied to clipboard', 'info');
      }
    }));

    menu.append(new MenuItem({
      label: i18n.t('ctx_copy_rel_path') || 'Copy Relative Path',
      click: () => {
        clipboard.writeText(path.basename(folderPath));
        showNotification(i18n.t('notif_path_copied') || 'Path copied to clipboard', 'info');
      }
    }));

    menu.append(new MenuItem({ type: 'separator' }));

    menu.append(new MenuItem({
      label: i18n.t('menu_close_folder') || 'Close Folder',
      click: () => {
        closeFolder();
      }
    }));

    menu.popup();
  }

  function showFolderContextMenu(folderPath, folderElement) {
    const { Menu, MenuItem } = require('@electron/remote');
    const menu = new Menu();
    const isDarwin = platform === 'darwin';

    menu.append(new MenuItem({
      label: isDarwin ? (i18n.t('ctx_reveal_mac') || 'Reveal in Finder') : (i18n.t('ctx_reveal_win') || 'Reveal in File Explorer'),
      click: () => {
        shell.showItemInFolder(folderPath);
      }
    }));

    menu.append(new MenuItem({
      label: i18n.t('ctx_copy_path') || 'Copy Path',
      click: () => {
        clipboard.writeText(folderPath);
        showNotification(i18n.t('notif_path_copied') || 'Path copied to clipboard', 'info');
      }
    }));

    menu.append(new MenuItem({
      label: i18n.t('ctx_copy_rel_path') || 'Copy Relative Path',
      click: () => {
        const relPath = currentFolderPath ? path.relative(currentFolderPath, folderPath) : path.basename(folderPath);
        clipboard.writeText(relPath || '.');
        showNotification(i18n.t('notif_path_copied') || 'Path copied to clipboard', 'info');
      }
    }));

    menu.append(new MenuItem({ type: 'separator' }));

    menu.append(new MenuItem({
      label: i18n.t('ctx_rename') || 'Rename',
      accelerator: 'Enter',
      click: () => {
        startInlineRename(folderPath, folderElement || selectedExplorerElement);
      }
    }));

    menu.append(new MenuItem({ type: 'separator' }));

    menu.append(new MenuItem({
      label: i18n.t('ctx_delete') || 'Move to Trash',
      accelerator: isDarwin ? 'Cmd+Backspace' : 'Delete',
      click: () => {
        deleteExplorerItem(folderPath);
      }
    }));

    if (currentFolderPath && path.resolve(folderPath) === path.resolve(currentFolderPath)) {
      menu.append(new MenuItem({ type: 'separator' }));
      menu.append(new MenuItem({
        label: i18n.t('menu_close_folder') || 'Close Folder',
        click: () => {
          closeFolder();
        }
      }));
    }

    menu.popup();
  }

  function startInlineRename(filePath, fileElement) {
    if (!filePath || !fileElement) return;

    // Se c'è già un input di rinomina aperto nel tree, ripuliscilo
    document.querySelectorAll('.tree-inline-input').forEach(existingInput => {
      const parent = existingInput.parentElement;
      existingInput.remove();
      if (parent) {
        const lbl = parent.querySelector('.tree-label');
        if (lbl) lbl.style.display = '';
      }
    });
    isRenamingInExplorer = false;

    const labelEl = fileElement.querySelector('.tree-label');
    if (!labelEl) return;

    isRenamingInExplorer = true;

    let isDir = false;
    try {
      isDir = fs.existsSync(filePath) && fs.statSync(filePath).isDirectory();
    } catch (_) {}

    const currentName = path.basename(filePath);
    const ext = isDir ? '' : path.extname(currentName);
    const stem = isDir ? currentName : path.basename(currentName, ext);

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'tree-inline-input';
    input.value = currentName;
    input.spellcheck = false;

    labelEl.style.display = 'none';
    fileElement.appendChild(input);
    input.focus();

    try {
      input.setSelectionRange(0, stem.length);
    } catch (_) {}

    let isFinished = false;
    let isCommitting = false;

    const cancel = () => {
      if (isFinished) return;
      isFinished = true;
      isRenamingInExplorer = false;
      input.remove();
      labelEl.style.display = '';
      if (fileElement) {
        try { fileElement.focus(); } catch (_) {}
      }
    };

    const commit = () => {
      if (isFinished || isCommitting) return;
      isCommitting = true;

      try {
        let newName = input.value.trim();
        if (!newName || newName === currentName) {
          cancel();
          return;
        }

        if (!isDir) {
          if (!newName.toLowerCase().endsWith('.md') && currentName.toLowerCase().endsWith('.md')) {
            if (newName.endsWith('.')) {
              newName = newName.slice(0, -1);
            }
            newName += '.md';
          } else if (!newName.toLowerCase().endsWith('.pdf') && currentName.toLowerCase().endsWith('.pdf')) {
            if (newName.endsWith('.')) {
              newName = newName.slice(0, -1);
            }
            newName += '.pdf';
          }
        }

        if (newName === currentName) {
          cancel();
          return;
        }

        if (/[\/\\:\*\?"<>\|]/.test(newName)) {
          dialog.showErrorBox(i18n.t('ctx_rename') || 'Rename', 'Invalid file name.');
          cancel();
          return;
        }

        const dir = path.dirname(filePath);
        const newPath = path.join(dir, newName);

        if (fs.existsSync(newPath) && path.resolve(newPath).toLowerCase() !== path.resolve(filePath).toLowerCase()) {
          dialog.showErrorBox(i18n.t('ctx_rename') || 'Rename', i18n.t('dialog_file_exists') || 'A file with this name already exists.');
          cancel();
          return;
        }

        try {
          fs.renameSync(filePath, newPath);
        } catch (err) {
          dialog.showErrorBox(i18n.t('ctx_rename') || 'Rename', err.message);
          cancel();
          return;
        }

        isFinished = true;
        isRenamingInExplorer = false;
        input.remove();

        if (isDir) {
          const oldDirPrefix = path.resolve(filePath) + path.sep;
          const newDirPrefix = path.resolve(newPath) + path.sep;
          tabs.forEach(t => {
            if (t.filePath) {
              const normalTabPath = path.resolve(t.filePath);
              if (normalTabPath === path.resolve(filePath)) {
                t.filePath = newPath;
                t.title = newName;
              } else if (normalTabPath.startsWith(oldDirPrefix)) {
                t.filePath = newDirPrefix + normalTabPath.slice(oldDirPrefix.length);
              }
            }
          });
          if (currentFolderPath && path.resolve(filePath) === path.resolve(currentFolderPath)) {
            currentFolderPath = newPath;
          }
        } else {
          tabs.forEach(t => {
            if (t.filePath && path.resolve(t.filePath) === path.resolve(filePath)) {
              t.filePath = newPath;
              t.title = newName;
              if (t.id === activeTabId) {
                currentFilePath = newPath;
              }
            }
          });
        }
        renderTabs();

        if (currentFolderPath) {
          openFolder(currentFolderPath);
          setTimeout(() => {
            const newEl = document.querySelector(`.tree-item[data-path="${CSS.escape(newPath)}"]`) ||
                          document.querySelector(`.tree-folder-header[title="${CSS.escape(newName)}"]`);
            if (newEl) {
              selectExplorerItem(newPath, newEl);
            }
          }, 60);
        } else {
          labelEl.textContent = newName;
          labelEl.style.display = '';
          fileElement.title = newName;
          fileElement.dataset.path = newPath;
          selectExplorerItem(newPath, fileElement);
        }
      } finally {
        isCommitting = false;
      }
    };

    // Blocca la propagazione degli eventi del mouse affinché non interferiscano col fileElement genitore
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('mousedown', (e) => e.stopPropagation());
    input.addEventListener('mouseup', (e) => e.stopPropagation());
    input.addEventListener('dblclick', (e) => e.stopPropagation());
    input.addEventListener('contextmenu', (e) => e.stopPropagation());

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        commit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }
    });

    input.addEventListener('blur', () => {
      if (!isFinished) {
        commit();
      }
    });
  }

  async function deleteExplorerItem(itemPath) {
    if (!itemPath || !fs.existsSync(itemPath)) return;
    const itemName = path.basename(itemPath);
    let isDir = false;
    try {
      isDir = fs.statSync(itemPath).isDirectory();
    } catch (_) {}

    const confirmMsg = isDir
      ? (i18n.t('dialog_delete_folder_confirm', { name: itemName }) || `Are you sure you want to move the folder "${itemName}" and all its contents to Trash?`)
      : (i18n.t('dialog_delete_confirm', { name: itemName }) || `Are you sure you want to move "${itemName}" to Trash?`);

    const answer = dialog.showMessageBoxSync({
      type: 'warning',
      buttons: [i18n.t('dialog_move_to_trash') || 'Move to Trash', i18n.t('dialog_cancel') || 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      title: i18n.t('dialog_delete_title') || 'Move to Trash',
      message: confirmMsg
    });

    if (answer !== 0) return;

    try {
      if (shell && typeof shell.trashItem === 'function') {
        await shell.trashItem(itemPath);
      } else if (shell && typeof shell.moveItemToTrash === 'function') {
        shell.moveItemToTrash(itemPath);
      } else {
        if (isDir) {
          fs.rmSync(itemPath, { recursive: true, force: true });
        } else {
          fs.unlinkSync(itemPath);
        }
      }
    } catch (err) {
      dialog.showErrorBox(i18n.t('dialog_delete_title') || 'Error', err.message);
      return;
    }

    const normalItemPath = path.resolve(itemPath);
    const itemDirPrefix = normalItemPath + path.sep;
    const openTabs = tabs.filter(t => {
      if (!t.filePath) return false;
      const normalTabPath = path.resolve(t.filePath);
      return normalTabPath === normalItemPath || normalTabPath.startsWith(itemDirPrefix);
    });

    for (const t of openTabs) {
      t.isDirty = false;
      closeTab(t.id);
    }

    clearExplorerSelection();
    showNotification(i18n.t('notif_item_deleted', { name: itemName }) || `"${itemName}" moved to Trash`, 'info');

    if (currentFolderPath) {
      if (normalItemPath === path.resolve(currentFolderPath)) {
        closeFolder();
      } else {
        openFolder(currentFolderPath);
      }
    }
  }

  const deleteExplorerFile = deleteExplorerItem;

  function isMarkdownFile(filePath) { return typeof filePath === 'string' && filePath.toLowerCase().endsWith('.md'); }
  function isPdfFile(filePath) { return typeof filePath === 'string' && filePath.toLowerCase().endsWith('.pdf'); }
  function isSupportedExplorerFile(filePath) { return isMarkdownFile(filePath) || isPdfFile(filePath); }

  function moveFileToFolder(sourcePath, targetFolder) {
    if (!sourcePath || !targetFolder) return;
    const normalSource = path.resolve(sourcePath);
    const normalTarget = path.resolve(targetFolder);

    if (!fs.existsSync(normalSource)) return;
    if (!fs.existsSync(normalTarget)) return;

    try {
      if (!fs.statSync(normalTarget).isDirectory()) return;
    } catch (_) {
      return;
    }

    // Do not move into its current directory
    if (path.dirname(normalSource) === normalTarget) return;

    const fileName = path.basename(normalSource);
    const destPath = path.join(normalTarget, fileName);

    if (fs.existsSync(destPath)) {
      dialog.showErrorBox(
        i18n.t('dialog_error_title') || 'Error',
        i18n.t('dialog_file_exists') || 'A file with this name already exists in destination.'
      );
      return;
    }

    try {
      fs.renameSync(normalSource, destPath);
    } catch (err) {
      dialog.showErrorBox(i18n.t('dialog_error_title') || 'Error', err.message);
      return;
    }

    // Aggiorna schede aperte se il file spostato è aperto
    tabs.forEach(tab => {
      if (tab.filePath && path.resolve(tab.filePath) === normalSource) {
        tab.filePath = destPath;
        tab.title = fileName;
        if (tab.id === activeTabId) {
          currentFilePath = destPath;
          if (typeof updateTitlebarTitle === 'function') updateTitlebarTitle();
        }
      }
    });
    if (typeof renderTabs === 'function') renderTabs();

    if (currentFolderPath) {
      openFolder(currentFolderPath);
    }

    const folderName = path.basename(normalTarget);
    if (typeof showNotification === 'function') {
      showNotification(i18n.t('notif_file_moved', { name: fileName, folder: folderName }), 'success');
    }
  }

  function createFileTree(folderPath, parentElement) {
    if (!parentElement) return;
    try {
      const items = fs.readdirSync(folderPath);
      // Folders
      items
        .filter(item => !item.startsWith('.') && fs.statSync(path.join(folderPath, item)).isDirectory())
        .sort((a, b) => a.localeCompare(b))
        .forEach(item => {
          const itemPath = path.join(folderPath, item);
          const folderElement = document.createElement('div');
          folderElement.className = 'tree-folder collapsed';
          const folderHeader = document.createElement('div');
          folderHeader.className = 'tree-folder-header';
          folderHeader.title = item;
          folderHeader.innerHTML = `
            <span class="tree-folder-chevron">${FOLDER_CHEVRON_SVG}</span>
            <span class="tree-folder-icon">${FOLDER_SVG}</span>
            <span class="tree-label">${item}</span>
          `;
          const folderContent = document.createElement('div');
          folderContent.className = 'tree-folder-content';
          folderElement.appendChild(folderHeader);
          folderElement.appendChild(folderContent);
          parentElement.appendChild(folderElement);
          folderHeader.addEventListener('click', () => {
            selectExplorerItem(itemPath, folderHeader);
            try { folderHeader.focus(); } catch (_) {}
            folderElement.classList.toggle('collapsed');
            if (!folderElement.dataset.loaded && !folderElement.classList.contains('collapsed')) {
              createFileTree(itemPath, folderContent);
              folderElement.dataset.loaded = 'true';
            }
          });
          folderHeader.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            selectExplorerItem(itemPath, folderHeader);
            showFolderContextMenu(itemPath, folderHeader);
          });
          folderHeader.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            folderHeader.classList.add('drag-over');
          });
          folderHeader.addEventListener('dragleave', (e) => {
            e.preventDefault();
            e.stopPropagation();
            folderHeader.classList.remove('drag-over');
          });
          folderHeader.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();
            folderHeader.classList.remove('drag-over');
            const sourcePath = e.dataTransfer.getData('application/x-mark-explorer-file') || e.dataTransfer.getData('text/plain');
            if (sourcePath) {
              moveFileToFolder(sourcePath, itemPath);
            }
          });
        });
      // Files (.md and .pdf)
      items
        .filter(item => {
          if (item.startsWith('.')) return false;
          const itemPath = path.join(folderPath, item);
          return fs.statSync(itemPath).isFile() && isSupportedExplorerFile(itemPath);
        })
        .sort((a, b) => a.localeCompare(b))
        .forEach(item => {
          const itemPath = path.join(folderPath, item);
          const isPdf = isPdfFile(itemPath);
          const fileElement = document.createElement('div');
          fileElement.className = 'tree-item tree-file' + (isPdf ? ' tree-file-pdf' : '');
          fileElement.title = item;
          fileElement.dataset.path = itemPath;
          fileElement.tabIndex = -1;
          fileElement.draggable = true;
          fileElement.innerHTML = `
            <span class="tree-file-icon ${isPdf ? 'pdf-icon' : ''}">${isPdf ? PDF_FILE_SVG : FILE_SVG}</span>
            <span class="tree-label">${item}</span>
          `;
          fileElement.addEventListener('dragstart', (e) => {
            e.dataTransfer.setData('application/x-mark-explorer-file', itemPath);
            e.dataTransfer.setData('text/plain', itemPath);
            e.dataTransfer.effectAllowed = 'move';
            fileElement.classList.add('is-dragging');
          });
          fileElement.addEventListener('dragend', () => {
            fileElement.classList.remove('is-dragging');
          });
          fileElement.addEventListener('click', (e) => {
            selectExplorerItem(itemPath, fileElement);
            openFileInTab(itemPath);
            try { fileElement.focus(); } catch (_) {}
          });
          fileElement.addEventListener('dblclick', () => {
            if (!isPdf && editor) {
              editor.focus();
            }
          });
          fileElement.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            selectExplorerItem(itemPath, fileElement);
            showFileContextMenu(itemPath, fileElement);
          });
          parentElement.appendChild(fileElement);
        });
    } catch (error) { console.error('Errore durante la lettura della directory:', error); }
  }

  // ===== Toolbar (estratto necessario) =====
  const btnBold = document.getElementById("btn-bold");
  const btnItalic = document.getElementById("btn-italic");
  const btnCode = document.getElementById("btn-code");
  const btnImage = document.getElementById("btn-image");
  const btnUl = document.getElementById("btn-ul");
  const btnOl = document.getElementById("btn-ol");
  const btnLink = document.getElementById("btn-link");
  const btnHr = document.getElementById("btn-hr");
  const dropdownTitle = document.getElementById("dropdown-title");
  const btnTitle = document.getElementById("btn-title");
  const dropdownContent = document.getElementById("dropdown-content");
  const dropdownItems = document.querySelectorAll(".dropdown-item");
  const btnUnderline = document.getElementById("btn-underline");
  const btnViewEditor = document.getElementById("btn-view-editor");
  const btnViewPreview = document.getElementById("btn-view-preview");
  const btnViewSplit = document.getElementById("btn-view-split");
  const btnQuote = document.getElementById("btn-quote");
  const btnTable = document.getElementById("btn-table");
  const btnExtra = document.getElementById("btn-extra");
  const dropdownExtra = document.getElementById("dropdown-extra");
  const btnOptions = document.getElementById("btn-options");
  const dropdownOptions = document.getElementById("dropdown-options");

  function preserveScroll(fn) { const s = editor.scrollTop; fn(); editor.scrollTop = s; }
  function formatAsCode() {
    const start = editor.selectionStart; const end = editor.selectionEnd;
    if (start !== end) {
      const selected = editor.value.substring(start, end);
      editor.value = editor.value.substring(0, start) + "`" + selected + "`" + editor.value.substring(end);
      editor.selectionStart = start; editor.selectionEnd = end + 2;
    } else {
      const block = "```\n\n```"; editor.value = editor.value.substring(0, start) + block + editor.value.substring(end);
      const pos = start + 4; editor.selectionStart = pos; editor.selectionEnd = pos;
    }
    if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    updatePreview(); setDirty(true); updateEditorOverlay(); editor.focus();
  }
  function insertMarkdownLinkBtn() { insertMarkdownLink(); }

  btnBold && btnBold.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && applyFormattingToActiveVisualBlock('**', '**', 'text')) return;
    executeAction("Bold", () => { preserveScroll(() => {
      const start = editor.selectionStart; const end = editor.selectionEnd; const selected = editor.value.substring(start, end);
      const text = `**${selected || 'text'}**`; editor.setRangeText(text, start, end, 'end');
      editor.focus(); editor.setSelectionRange(start + 2, start + 2 + (selected ? selected.length : 4));
      if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      updatePreview(); setDirty(true); updateEditorOverlay();
    });
  });
  });
  btnItalic && btnItalic.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && applyFormattingToActiveVisualBlock('*', '*', 'text')) return;
    executeAction("Italic", () => { preserveScroll(() => {
      const start = editor.selectionStart; const end = editor.selectionEnd; const selected = editor.value.substring(start, end);
      const text = `*${selected || 'text'}*`; editor.setRangeText(text, start, end, 'end');
      editor.focus(); editor.setSelectionRange(start + 1, start + 1 + (selected ? selected.length : 4));
      if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      updatePreview(); setDirty(true); updateEditorOverlay();
    });
  });
  });
  btnCode && btnCode.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
      const sel = window.getSelection();
      const lineEl = sel?.anchorNode ? (typeof getLineFromNode === 'function' ? getLineFromNode(sel.anchorNode) : null) : null;
      if (sel && !sel.isCollapsed && lineEl && lineEl.contains(sel.anchorNode) && lineEl.contains(sel.focusNode)) {
        applyFormattingToActiveVisualBlock('`', '`', 'code');
      } else {
        insertCodeBlockInVisualMode();
      }
      return;
    }
    executeAction("Code block", () => preserveScroll(() => { formatAsCode(); }));
  });
  btnImage && btnImage.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && applyFormattingToActiveVisualBlock('![alt](', ')', 'url')) return;
    executeAction("Image", () => { preserveScroll(() => {
      const start = editor.selectionStart; const end = editor.selectionEnd; const selected = editor.value.substring(start, end);
      const imageMd = `![alt](${selected || 'url'})`; editor.setRangeText(imageMd, start, end, 'end');
      editor.focus(); editor.setSelectionRange(start + 7, start + 10);
      if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      updatePreview(); setDirty(true); updateEditorOverlay();
    });
  });
  });
  btnUl && btnUl.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && (typeof applyListInVisualMode === 'function' ? applyListInVisualMode('bullet') : applyFormattingToActiveVisualBlock('- ', '', 'elem'))) return;
    executeAction("Bullet List", () => { preserveScroll(() => {
      const start = editor.selectionStart; const end = editor.selectionEnd; const selected = editor.value.substring(start, end);
      const listMd = `* ${selected || 'elem'}`; editor.setRangeText(listMd, start, end, 'end');
      editor.focus(); editor.setSelectionRange(start + 2, start + 2 + (selected ? selected.length : 4));
      if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      updatePreview(); setDirty(true); updateEditorOverlay();
    });
  });
  });
  btnOl && btnOl.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && (typeof applyListInVisualMode === 'function' ? applyListInVisualMode('number') : applyFormattingToActiveVisualBlock('1. ', '', 'elem'))) return;
    executeAction("Numbered List", () => { preserveScroll(() => {
      const start = editor.selectionStart; const end = editor.selectionEnd; const selected = editor.value.substring(start, end);
      const listMd = `1. ${selected || 'elem'}`; editor.setRangeText(listMd, start, end, 'end');
      editor.focus(); editor.setSelectionRange(start + 3, start + 3 + (selected ? selected.length : 4));
      if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      updatePreview(); setDirty(true); updateEditorOverlay();
    });
  });
  });
  btnLink && btnLink.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && applyFormattingToActiveVisualBlock('[', '](url)', 'link text')) return;
    executeAction("Link", () => preserveScroll(() => insertMarkdownLinkBtn()));
  });
  btnHr && btnHr.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
      if (typeof insertHorizontalRuleInVisualMode === 'function') insertHorizontalRuleInVisualMode();
      else applyFormattingToActiveVisualBlock('---\n', '', '');
      return;
    }
    executeAction("Horizontal Rule", () => { preserveScroll(() => {
      const start = editor.selectionStart; const end = editor.selectionEnd; editor.setRangeText("***\n", start, end, 'end');
      editor.focus(); editor.setSelectionRange(start + 4, start + 4);
      if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      updatePreview(); setDirty(true); updateEditorOverlay();
    });
  });
  });
  btnUnderline && btnUnderline.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && applyFormattingToActiveVisualBlock('<u>', '</u>', 'text')) return;
    executeAction("Underline", () => { preserveScroll(() => {
      const start = editor.selectionStart; const end = editor.selectionEnd; const selected = editor.value.substring(start, end);
      const text = `<u>${selected || 'text'}</u>`; editor.setRangeText(text, start, end, 'end');
      editor.focus(); editor.setSelectionRange(start + 3, start + 3 + (selected ? selected.length : 4));
      if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      updatePreview(); setDirty(true); updateEditorOverlay();
    });
  });
  });
  btnQuote && btnQuote.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && (typeof applyQuoteInVisualMode === 'function' ? applyQuoteInVisualMode() : applyFormattingToActiveVisualBlock('> ', '', 'quote'))) return;
    executeAction("Quote", () => { preserveScroll(() => {
      const start = editor.selectionStart; const end = editor.selectionEnd; const selected = editor.value.substring(start, end);
      const quoteMd = `> ${selected || 'quote'}`;
      editor.value = editor.value.substring(0, start) + quoteMd + editor.value.substring(end);
      editor.focus(); editor.setSelectionRange(start + 2, start + 2 + (selected ? selected.length : 5));
      if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      updatePreview(); setDirty(true); updateEditorOverlay();
    });
  });
  });
  btnTable && btnTable.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
      if (typeof insertTableBlockInVisualMode === 'function') insertTableBlockInVisualMode();
      return;
    }
    executeAction("Table", () => { preserveScroll(() => {
      const start = editor.selectionStart; const end = editor.selectionEnd;
      const tableMd = `| Header 1 | Header 2 |\n|----------|----------|\n| Cell 1   | Cell 2   |\n| Cell 3   | Cell 4   |`;
      editor.setRangeText(tableMd, start, end, 'end');
      editor.focus(); editor.setSelectionRange(start + tableMd.length, start + tableMd.length);
      if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      editor.dispatchEvent(new Event('input', { bubbles: true })); updatePreview(); setDirty(true); updateEditorOverlay();
    });
  });
  });

  document.getElementById("btn-columns")?.addEventListener("click", () => {
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
      insertColumnsInVisualMode();
      return;
    }
    executeAction("Columns", () => { preserveScroll(() => {
      const start = editor.selectionStart; const end = editor.selectionEnd;
      const left = editor.value.substring(start, end).trim() || i18n.t('columns_left');
      const lead = start > 0 && editor.value[start - 1] !== '\n' ? '\n\n' : '';
      const trail = end < editor.value.length && editor.value[end] !== '\n' ? '\n\n' : '';
      const text = lead + buildColumns(left, i18n.t('columns_right')) + trail;
      editor.setRangeText(text, start, end, 'end');
      const leftStart = start + text.indexOf(left);
      editor.focus(); editor.setSelectionRange(leftStart, leftStart + left.length);
      if (typeof stopTypewriterEffect === 'function') stopTypewriterEffect();
      editor.dispatchEvent(new Event('input', { bubbles: true })); updatePreview(); setDirty(true); updateEditorOverlay();
    });
  });
  });

  btnExtra && btnExtra.addEventListener("click", (e) => {
    e.stopPropagation();
    dropdownExtra.classList.toggle("open");
    document.getElementById("dropdown-title")?.classList.remove("open");
    document.getElementById("dropdown-options")?.classList.remove("open");
    btnExtra.classList.toggle("active");
  });
  btnTitle && btnTitle.addEventListener("click", (e) => {
    e.stopPropagation();
    dropdownTitle.classList.toggle("open");
    document.getElementById("dropdown-extra")?.classList.remove("open");
    document.getElementById("dropdown-options")?.classList.remove("open");
    btnTitle.classList.toggle("active");
  });

  // ===== POP-UP MODAL IMPOSTAZIONI =====
  const settingsModal = document.getElementById('settings-modal');
  const btnCloseSettings = document.getElementById('btn-close-settings');
  const modalOverlay = document.getElementById('modal-overlay');
  const inputTabSize = document.getElementById('input-tab-size');
  const inputFontSize = document.getElementById('input-font-size');

  // Navigazione a schede / categorie impostazioni
  const settingsNavBtns = document.querySelectorAll('.settings-nav-btn');
  const settingsTabPanes = document.querySelectorAll('.settings-tab-pane');

  function switchSettingsTab(tabName) {
    if (!tabName) return;
    settingsNavBtns.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.settingsTab === tabName);
    });
    settingsTabPanes.forEach(pane => {
      pane.classList.toggle('active', pane.id === `pane-settings-${tabName}`);
    });
    localStorage.setItem('mark.activeSettingsTab', tabName);
  }

  settingsNavBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.settingsTab;
      if (tab) switchSettingsTab(tab);
    });
  });

  const savedActiveTab = localStorage.getItem('mark.activeSettingsTab') || 'appearance';
  switchSettingsTab(savedActiveTab);

  // Scorciatoie da tastiera per la sezione Shortcuts
  function renderSettingsShortcuts() {
    const shortcutsMap = {
      'new-file': isMac ? ['⌘', 'N'] : ['Ctrl', 'N'],
      'open-file': isMac ? ['⌘', 'O'] : ['Ctrl', 'O'],
      'open-folder': isMac ? ['⇧', '⌘', 'O'] : ['Ctrl', 'Shift', 'O'],
      'close-folder': isMac ? ['⌥', '⌘', 'O'] : ['Ctrl', 'Alt', 'O'],
      'save-file': isMac ? ['⌘', 'S'] : ['Ctrl', 'S'],
      'close-tab': isMac ? ['⌘', 'W'] : ['Ctrl', 'W'],
      'import-file': isMac ? ['⌥', '⌘', 'I'] : ['Ctrl', 'Alt', 'I'],
      'export-pdf': isMac ? ['⌥', '⌘', 'E'] : ['Ctrl', 'Alt', 'E'],
      'export-html': isMac ? ['⇧', '⌘', 'E'] : ['Ctrl', 'Shift', 'E'],
      'undo': isMac ? ['⌘', 'Z'] : ['Ctrl', 'Z'],
      'find': isMac ? ['⌘', 'F'] : ['Ctrl', 'F'],
      'insert-link': isMac ? ['⌘', 'L'] : ['Ctrl', 'L'],
      'insert-image': isMac ? ['⇧', '⌘', 'I'] : ['Ctrl', 'Shift', 'I'],
      'paste-image': isMac ? ['⇧', '⌘', 'V'] : ['Ctrl', 'Shift', 'V'],
      'toggle-explorer': isMac ? ['⌘', 'R'] : ['Ctrl', 'R'],
      'solo-editor': isMac ? ['⇧', '⌘', 'L'] : ['Ctrl', 'Shift', 'L'],
      'solo-preview': isMac ? ['⇧', '⌘', 'P'] : ['Ctrl', 'Shift', 'P'],
      'toggle-theme': isMac ? ['⌘', 'M'] : ['Ctrl', 'M'],
      'exit-modal': ['Esc']
    };

    document.querySelectorAll('.shortcut-keys[data-shortcut]').forEach(el => {
      const code = el.getAttribute('data-shortcut');
      const keys = shortcutsMap[code];
      if (keys) {
        el.innerHTML = keys.map(k => `<kbd>${k}</kbd>`).join(' ');
      }
    });
  }

  // Impostazioni Export PDF
  const exportFontBtnInter = document.getElementById('export-font-btn-inter');
  const exportFontBtnJetbrains = document.getElementById('export-font-btn-jetbrains');

  function applyExportFont(font) {
    localStorage.setItem('mark.exportPdfFont', font);
    if (exportFontBtnInter && exportFontBtnJetbrains) {
      exportFontBtnInter.classList.toggle('active', font === 'inter');
      exportFontBtnJetbrains.classList.toggle('active', font === 'jetbrains');
    }
  }

  exportFontBtnInter?.addEventListener('click', () => applyExportFont('inter'));
  exportFontBtnJetbrains?.addEventListener('click', () => applyExportFont('jetbrains'));
  applyExportFont(localStorage.getItem('mark.exportPdfFont') || 'inter');

  const inputPdfFontSize = document.getElementById('input-pdf-font-size');
  if (inputPdfFontSize) {
    const savedPdfFontSize = localStorage.getItem('mark.exportPdfFontSize') || '15';
    inputPdfFontSize.value = savedPdfFontSize;
    inputPdfFontSize.addEventListener('input', () => {
      const val = parseInt(inputPdfFontSize.value, 10);
      if (val >= 10 && val <= 28) {
        localStorage.setItem('mark.exportPdfFontSize', String(val));
        const pdfSelectFontSize = document.getElementById('pdf-select-font-size');
        if (pdfSelectFontSize) pdfSelectFontSize.value = String(val);
        if (typeof updatePdfPreview === 'function') updatePdfPreview();
      }
    });
  }

  const selectPdfPageSize = document.getElementById('select-pdf-pagesize');
  if (selectPdfPageSize) {
    const savedPageSize = localStorage.getItem('mark.exportPdfPageSize') || 'A4';
    selectPdfPageSize.value = savedPageSize;
    selectPdfPageSize.addEventListener('change', () => {
      localStorage.setItem('mark.exportPdfPageSize', selectPdfPageSize.value);
    });
  }

  const exportOrientPortrait = document.getElementById('export-orient-portrait');
  const exportOrientLandscape = document.getElementById('export-orient-landscape');

  function applyExportOrientation(orient) {
    localStorage.setItem('mark.exportPdfOrientation', orient);
    if (exportOrientPortrait && exportOrientLandscape) {
      exportOrientPortrait.classList.toggle('active', orient === 'portrait');
      exportOrientLandscape.classList.toggle('active', orient === 'landscape');
    }
  }

  exportOrientPortrait?.addEventListener('click', () => applyExportOrientation('portrait'));
  exportOrientLandscape?.addEventListener('click', () => applyExportOrientation('landscape'));
  applyExportOrientation(localStorage.getItem('mark.exportPdfOrientation') || 'portrait');

  const selectPdfMargins = document.getElementById('select-pdf-margins');
  if (selectPdfMargins) {
    const savedMargins = localStorage.getItem('mark.exportPdfMargins') || 'normal';
    selectPdfMargins.value = savedMargins;
    selectPdfMargins.addEventListener('change', () => {
      localStorage.setItem('mark.exportPdfMargins', selectPdfMargins.value);
    });
  }

  const togglePdfToc = document.getElementById('toggle-pdf-toc');
  if (togglePdfToc) {
    const savedToc = localStorage.getItem('mark.exportPdfToc');
    togglePdfToc.checked = savedToc === 'true';
    togglePdfToc.addEventListener('change', () => {
      localStorage.setItem('mark.exportPdfToc', String(togglePdfToc.checked));
    });
  }

  const selectPdfPageNumbers = document.getElementById('select-pdf-page-numbers');
  const rowPdfPageAlign = document.getElementById('row-pdf-page-align');
  const pageAlignBtns = document.querySelectorAll('#export-page-align-segmented .collab-tab');

  function updatePageAlignVisibility(val) {
    if (rowPdfPageAlign) {
      rowPdfPageAlign.style.display = val === 'none' ? 'none' : 'flex';
    }
  }

  if (selectPdfPageNumbers) {
    const savedPageNums = localStorage.getItem('mark.exportPdfPageNumbers') || 'none';
    selectPdfPageNumbers.value = savedPageNums;
    updatePageAlignVisibility(savedPageNums);
    selectPdfPageNumbers.addEventListener('change', () => {
      localStorage.setItem('mark.exportPdfPageNumbers', selectPdfPageNumbers.value);
      updatePageAlignVisibility(selectPdfPageNumbers.value);
    });
  }

  function applyExportPageAlign(align) {
    localStorage.setItem('mark.exportPdfPageAlign', align);
    pageAlignBtns.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.align === align);
    });
  }

  pageAlignBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const align = btn.dataset.align;
      if (align) applyExportPageAlign(align);
    });
  });
  applyExportPageAlign(localStorage.getItem('mark.exportPdfPageAlign') || 'right');

  // Preview Text Alignment (Giustificato vs A sinistra)
  const previewAlignBtnJustify = document.getElementById('preview-align-btn-justify');
  const previewAlignBtnLeft = document.getElementById('preview-align-btn-left');

  function applyPreviewTextAlign(align) {
    const finalAlign = (align === 'left') ? 'left' : 'justify';
    localStorage.setItem('mark.previewTextAlign', finalAlign);
    if (preview) {
      preview.classList.toggle('align-left', finalAlign === 'left');
    }
    const ve = document.getElementById('visual-editor');
    if (ve) {
      ve.classList.toggle('align-left', finalAlign === 'left');
    }
    if (previewAlignBtnJustify && previewAlignBtnLeft) {
      previewAlignBtnJustify.classList.toggle('active', finalAlign === 'justify');
      previewAlignBtnLeft.classList.toggle('active', finalAlign === 'left');
    }
  }

  previewAlignBtnJustify?.addEventListener('click', () => applyPreviewTextAlign('justify'));
  previewAlignBtnLeft?.addEventListener('click', () => applyPreviewTextAlign('left'));
  applyPreviewTextAlign(localStorage.getItem('mark.previewTextAlign') || 'justify');

  // PDF Export Text Alignment (Giustificato vs A sinistra)
  const exportTextAlignBtnJustify = document.getElementById('export-text-align-btn-justify');
  const exportTextAlignBtnLeft = document.getElementById('export-text-align-btn-left');

  function applyExportPdfTextAlign(align) {
    const finalAlign = (align === 'left') ? 'left' : 'justify';
    localStorage.setItem('mark.exportPdfTextAlign', finalAlign);
    if (exportTextAlignBtnJustify && exportTextAlignBtnLeft) {
      exportTextAlignBtnJustify.classList.toggle('active', finalAlign === 'justify');
      exportTextAlignBtnLeft.classList.toggle('active', finalAlign === 'left');
    }
  }

  exportTextAlignBtnJustify?.addEventListener('click', () => applyExportPdfTextAlign('justify'));
  exportTextAlignBtnLeft?.addEventListener('click', () => applyExportPdfTextAlign('left'));
  applyExportPdfTextAlign(localStorage.getItem('mark.exportPdfTextAlign') || 'justify');

  // ===== PDF EXPORT MODAL LOGIC =====
  const pdfExportModal = document.getElementById('pdf-export-modal');
  const pdfExportOverlay = document.getElementById('pdf-export-overlay');
  const btnClosePdfExportModal = document.getElementById('btn-close-pdf-export-modal');
  const btnCancelPdfExport = document.getElementById('btn-cancel-pdf-export');
  const btnConfirmPdfExport = document.getElementById('btn-confirm-pdf-export');
  const btnBrowsePdfLocation = document.getElementById('btn-browse-pdf-location');
  const pdfExportPathInput = document.getElementById('pdf-export-path-input');

  const pdfSelectPagesize = document.getElementById('pdf-select-pagesize');
  const pdfSelectOrientation = document.getElementById('pdf-select-orientation');
  const pdfSelectFont = document.getElementById('pdf-select-font');
  const pdfSelectMargins = document.getElementById('pdf-select-margins');
  const pdfSelectTextAlign = document.getElementById('pdf-select-text-align');
  const pdfSelectPageNumbers = document.getElementById('pdf-select-page-numbers');
  const pdfSelectToc = document.getElementById('pdf-select-toc');

  const btnPdfFontDec = document.getElementById('btn-pdf-font-dec');
  const btnPdfFontInc = document.getElementById('btn-pdf-font-inc');
  const pdfFontSizeVal = document.getElementById('pdf-font-size-val');

  const btnPdfZoomOut = document.getElementById('btn-pdf-zoom-out');
  const btnPdfZoomIn = document.getElementById('btn-pdf-zoom-in');
  const btnPdfZoomReset = document.getElementById('btn-pdf-zoom-reset');
  const pdfPreviewZoomVal = document.getElementById('pdf-preview-zoom-val');
  const pdfPreviewViewport = document.getElementById('pdf-preview-viewport');
  const pdfPreviewPagesContainer = document.getElementById('pdf-preview-pages-container');

  let cachedPreparedPdfHtml = '';
  let pdfPreviewZoom = 0.65;
  let previewRequestId = 0;
  let previewDebounceTimer = null;

  function getSavedPdfFontSize() {
    return parseInt(localStorage.getItem('mark.exportPdfFontSize'), 10) || 15;
  }

  function setPdfFontSize(size) {
    const clamped = Math.max(10, Math.min(28, size));
    localStorage.setItem('mark.exportPdfFontSize', String(clamped));
    if (pdfFontSizeVal) {
      pdfFontSizeVal.textContent = `${clamped} px`;
    }
    const inputPdfFontSize = document.getElementById('input-pdf-font-size');
    if (inputPdfFontSize) {
      inputPdfFontSize.value = String(clamped);
    }
    updatePdfPreview();
  }

  btnPdfFontDec?.addEventListener('click', () => {
    setPdfFontSize(getSavedPdfFontSize() - 1);
  });

  btnPdfFontInc?.addEventListener('click', () => {
    setPdfFontSize(getSavedPdfFontSize() + 1);
  });

  function applyPdfZoom(level) {
    pdfPreviewZoom = Math.max(0.35, Math.min(1.5, Math.round(level * 100) / 100));
    if (pdfPreviewPagesContainer) {
      pdfPreviewPagesContainer.style.zoom = pdfPreviewZoom;
    }
    if (pdfPreviewZoomVal) {
      pdfPreviewZoomVal.textContent = `${Math.round(pdfPreviewZoom * 100)}%`;
    }
  }

  btnPdfZoomOut?.addEventListener('click', () => applyPdfZoom(pdfPreviewZoom - 0.1));
  btnPdfZoomIn?.addEventListener('click', () => applyPdfZoom(pdfPreviewZoom + 0.1));
  btnPdfZoomReset?.addEventListener('click', () => {
    if (pdfPreviewViewport && pdfPreviewPagesContainer) {
      const viewportWidth = pdfPreviewViewport.clientWidth - 40;
      const firstPage = pdfPreviewPagesContainer.querySelector('.pdf-preview-page-sheet');
      if (firstPage && firstPage.offsetWidth > 0) {
        const fitZoom = Math.max(0.35, Math.min(1.2, viewportWidth / firstPage.offsetWidth));
        applyPdfZoom(fitZoom);
        return;
      }
    }
    applyPdfZoom(0.65);
  });

  pdfPreviewViewport?.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.05 : -0.05;
      applyPdfZoom(pdfPreviewZoom + delta);
    }
  }, { passive: false });

  function schedulePdfPreviewUpdate() {
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = setTimeout(() => {
      updateRealPdfPreview();
    }, 160);
  }

  function updatePdfPreview() {
    schedulePdfPreviewUpdate();
  }

  async function updateRealPdfPreview() {
    if (!pdfPreviewPagesContainer) return;

    const currentReq = ++previewRequestId;

    const pageSize = pdfSelectPagesize ? pdfSelectPagesize.value : (localStorage.getItem('mark.exportPdfPageSize') || 'A4');
    const orientation = pdfSelectOrientation ? pdfSelectOrientation.value : (localStorage.getItem('mark.exportPdfOrientation') || 'portrait');
    const font = pdfSelectFont ? pdfSelectFont.value : (localStorage.getItem('mark.exportPdfFont') || 'inter');
    const fontSize = getSavedPdfFontSize();
    const margins = pdfSelectMargins ? pdfSelectMargins.value : (localStorage.getItem('mark.exportPdfMargins') || 'normal');
    const textAlign = pdfSelectTextAlign ? pdfSelectTextAlign.value : (localStorage.getItem('mark.exportPdfTextAlign') || 'justify');
    const pageNumVal = pdfSelectPageNumbers ? pdfSelectPageNumbers.value : 'none';
    const includeToc = pdfSelectToc ? (pdfSelectToc.value === 'true') : (localStorage.getItem('mark.exportPdfToc') === 'true');

    let pType = 'none';
    let pAlign = 'right';
    if (pageNumVal !== 'none') {
      const parts = pageNumVal.split('-');
      pType = parts[0];
      pAlign = parts[1] || 'right';
    }

    const exportPdfSettings = {
      font: font,
      fontSize: fontSize,
      pageSize: pageSize,
      orientation: orientation,
      margins: margins,
      textAlign: textAlign,
      pageNumbers: pType,
      pageNumberAlign: pAlign,
      toc: includeToc,
      title: currentFilePath ? path.basename(currentFilePath) : (document.title || 'document')
    };

    const content = cachedPreparedPdfHtml || getPreparedPdfHtml();

    if (pdfPreviewPagesContainer.children.length === 0) {
      pdfPreviewPagesContainer.innerHTML = `
        <div class="pdf-preview-loading">
          <div class="pdf-preview-spinner"></div>
          <span>Rendering preview...</span>
        </div>
      `;
    } else {
      pdfPreviewPagesContainer.style.opacity = '0.7';
    }

    try {
      const pdfBuffer = await ipcRenderer.invoke('generate-pdf-preview', content, exportPdfSettings);
      if (currentReq !== previewRequestId) return;

      let pdfjs = window.pdfjsLib;
      if (!pdfjs) {
        pdfjs = require('../../vendor/pdfjs/pdf.js');
      }
      if (pdfjs && pdfjs.GlobalWorkerOptions) {
        try {
          pdfjs.GlobalWorkerOptions.workerSrc = path.join(__dirname, '..', '..', 'vendor', 'pdfjs', 'pdf.worker.js');
        } catch (e) {
          pdfjs.disableWorker = true;
        }
      }

      const loadingTask = pdfjs.getDocument({ data: new Uint8Array(pdfBuffer), isEvalSupported: false });
      const pdfDoc = await loadingTask.promise;
      if (currentReq !== previewRequestId) return;

      pdfPreviewPagesContainer.innerHTML = '';
      pdfPreviewPagesContainer.style.opacity = '1';

      const numPages = pdfDoc.numPages;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      for (let pageNum = 1; pageNum <= numPages; pageNum++) {
        const page = await pdfDoc.getPage(pageNum);
        if (currentReq !== previewRequestId) return;

        const unscaledViewport = page.getViewport(1.0);
        const renderViewport = page.getViewport(dpr);

        const pageSheet = document.createElement('div');
        pageSheet.className = 'pdf-preview-page-sheet';
        pageSheet.style.width = `${Math.round(unscaledViewport.width)}px`;
        pageSheet.style.height = `${Math.round(unscaledViewport.height)}px`;

        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(renderViewport.width);
        canvas.height = Math.floor(renderViewport.height);
        canvas.style.width = '100%';
        canvas.style.height = '100%';

        const ctx = canvas.getContext('2d');
        await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;

        pageSheet.appendChild(canvas);
        pdfPreviewPagesContainer.appendChild(pageSheet);
      }
    } catch (err) {
      console.error('Error generating or rendering PDF preview:', err);
      if (currentReq === previewRequestId) {
        pdfPreviewPagesContainer.style.opacity = '1';
        if (pdfPreviewPagesContainer.children.length === 0) {
          pdfPreviewPagesContainer.innerHTML = `
            <div class="pdf-preview-loading">
              <span style="color:#d9534f;">Failed to generate PDF preview</span>
            </div>
          `;
        }
      }
    }
  }

  function getDefaultPdfFileName() {
    let docName = '';
    if (currentFilePath) {
      docName = path.basename(currentFilePath).replace(/\.[^/.]+$/, '');
    } else {
      const firstHeading = preview ? preview.querySelector('h1') : null;
      if (firstHeading && firstHeading.textContent.trim()) {
        docName = firstHeading.textContent.trim().replace(/[\\/:*?"<>|]/g, '').slice(0, 40);
      }
    }
    return `${docName || 'exported'}.pdf`;
  }

  function openPdfExportModal() {
    if (!pdfExportModal) return;

    const defaultFileName = getDefaultPdfFileName();

    if (currentFolderPath) {
      if (pdfExportPathInput) {
        pdfExportPathInput.value = path.join(currentFolderPath, defaultFileName);
      }
    } else {
      if (pdfExportPathInput) {
        pdfExportPathInput.value = '';
      }
    }

    if (pdfSelectPagesize) {
      pdfSelectPagesize.value = localStorage.getItem('mark.exportPdfPageSize') || 'A4';
    }
    if (pdfSelectOrientation) {
      pdfSelectOrientation.value = localStorage.getItem('mark.exportPdfOrientation') || 'portrait';
    }
    if (pdfSelectFont) {
      pdfSelectFont.value = localStorage.getItem('mark.exportPdfFont') || 'inter';
    }
    const curSize = getSavedPdfFontSize();
    if (pdfFontSizeVal) {
      pdfFontSizeVal.textContent = `${curSize} px`;
    }
    if (pdfSelectMargins) {
      pdfSelectMargins.value = localStorage.getItem('mark.exportPdfMargins') || 'normal';
    }
    if (pdfSelectTextAlign) {
      pdfSelectTextAlign.value = localStorage.getItem('mark.exportPdfTextAlign') || 'justify';
    }
    if (pdfSelectPageNumbers) {
      const pNum = localStorage.getItem('mark.exportPdfPageNumbers') || 'none';
      const pAlign = localStorage.getItem('mark.exportPdfPageAlign') || 'right';
      pdfSelectPageNumbers.value = (pNum === 'none') ? 'none' : `${pNum}-${pAlign}`;
    }
    if (pdfSelectToc) {
      pdfSelectToc.value = localStorage.getItem('mark.exportPdfToc') === 'true' ? 'true' : 'false';
    }

    applyPdfZoom(0.65);
    cachedPreparedPdfHtml = getPreparedPdfHtml();
    updatePdfPreview();

    pdfExportModal.classList.remove('hidden');
    if (pdfExportPathInput && currentFolderPath) {
      pdfExportPathInput.focus();
    }
  }

  function closePdfExportModal() {
    if (pdfExportModal) {
      pdfExportModal.classList.add('hidden');
    }
  }

  pdfSelectPagesize?.addEventListener('change', () => {
    localStorage.setItem('mark.exportPdfPageSize', pdfSelectPagesize.value);
    if (selectPdfPageSize) selectPdfPageSize.value = pdfSelectPagesize.value;
    updatePdfPreview();
  });

  pdfSelectOrientation?.addEventListener('change', () => {
    applyExportOrientation(pdfSelectOrientation.value);
    updatePdfPreview();
  });

  pdfSelectFont?.addEventListener('change', () => {
    applyExportFont(pdfSelectFont.value);
    updatePdfPreview();
  });

  pdfSelectMargins?.addEventListener('change', () => {
    localStorage.setItem('mark.exportPdfMargins', pdfSelectMargins.value);
    if (selectPdfMargins) selectPdfMargins.value = pdfSelectMargins.value;
    updatePdfPreview();
  });

  pdfSelectTextAlign?.addEventListener('change', () => {
    applyExportPdfTextAlign(pdfSelectTextAlign.value);
    updatePdfPreview();
  });

  pdfSelectPageNumbers?.addEventListener('change', () => {
    const val = pdfSelectPageNumbers.value;
    if (val === 'none') {
      localStorage.setItem('mark.exportPdfPageNumbers', 'none');
      if (selectPdfPageNumbers) {
        selectPdfPageNumbers.value = 'none';
        updatePageAlignVisibility('none');
      }
    } else {
      const parts = val.split('-');
      const pNum = parts[0];
      const pAlign = parts[1] || 'right';
      localStorage.setItem('mark.exportPdfPageNumbers', pNum);
      localStorage.setItem('mark.exportPdfPageAlign', pAlign);
      if (selectPdfPageNumbers) {
        selectPdfPageNumbers.value = pNum;
        updatePageAlignVisibility(pNum);
      }
      applyExportPageAlign(pAlign);
    }
    updatePdfPreview();
  });

  pdfSelectToc?.addEventListener('change', () => {
    const enabled = pdfSelectToc.value === 'true';
    localStorage.setItem('mark.exportPdfToc', String(enabled));
    if (togglePdfToc) togglePdfToc.checked = enabled;
    updatePdfPreview();
  });

  btnClosePdfExportModal?.addEventListener('click', closePdfExportModal);
  btnCancelPdfExport?.addEventListener('click', closePdfExportModal);
  pdfExportOverlay?.addEventListener('click', closePdfExportModal);

  btnBrowsePdfLocation?.addEventListener('click', () => {
    const defaultFileName = getDefaultPdfFileName();
    const currentVal = pdfExportPathInput?.value.trim();
    const suggestedPath = currentVal || (currentFolderPath ? path.join(currentFolderPath, defaultFileName) : defaultFileName);
    const result = dialog.showSaveDialogSync({
      title: i18n.t("dialog_save_pdf_title") || "Save PDF",
      defaultPath: suggestedPath,
      filters: [{ name: "PDF", extensions: ["pdf"] }]
    });
    if (result && pdfExportPathInput) {
      pdfExportPathInput.value = result;
    }
  });

  btnConfirmPdfExport?.addEventListener('click', () => {
    let targetPath = pdfExportPathInput?.value.trim();
    if (!targetPath) {
      const defaultFileName = getDefaultPdfFileName();
      const suggestedPath = currentFolderPath ? path.join(currentFolderPath, defaultFileName) : defaultFileName;
      const result = dialog.showSaveDialogSync({
        title: i18n.t("dialog_save_pdf_title") || "Save PDF",
        defaultPath: suggestedPath,
        filters: [{ name: "PDF", extensions: ["pdf"] }]
      });
      if (!result) return;
      targetPath = result;
      if (pdfExportPathInput) {
        pdfExportPathInput.value = targetPath;
      }
    }

    closePdfExportModal();
    performPdfExport(targetPath);
  });

  // Sostituiamo il vecchio click del dropdown agganciando l'apertura del Modal centrale
  if (btnOptions) {
    btnOptions.replaceWith(btnOptions.cloneNode(true)); // Rimuove eventuali vecchi listener di disturbo
    const newBtnOptions = document.getElementById("btn-options");
    newBtnOptions.addEventListener("click", (e) => {
      e.stopPropagation();
      renderSettingsShortcuts();
      settingsModal.classList.remove('hidden');
      dropdownTitle?.classList.remove("open");
      dropdownExtra?.classList.remove("open");
    });
  }

  // Gestione chiusura del Modal
  btnCloseSettings && btnCloseSettings.addEventListener('click', () => settingsModal.classList.add('hidden'));
  modalOverlay && modalOverlay.addEventListener('click', () => settingsModal.classList.add('hidden'));

  // Gestione Tema (Chiaro / Scuro) con selettore a tab
  function applyTheme(theme) {
    if (theme === "dark") {
      document.body.classList.add("dark");
    } else {
      document.body.classList.remove("dark");
    }
    localStorage.setItem("mark-theme", theme);

    if (themeBtnLight && themeBtnDark) {
      themeBtnLight.classList.toggle("active", theme === "light");
      themeBtnDark.classList.toggle("active", theme === "dark");
    }
  }

  function applyLanguage(lang) {
    i18n.setLanguage(lang);
    localStorage.setItem("mark.lang", lang);
    updateOnlineStatus();

    const footerLangDisplay = document.getElementById("footer-lang-display");
    if (footerLangDisplay) {
      footerLangDisplay.textContent = lang.toUpperCase();
    }

    if (preview) {
      preview.setAttribute("lang", lang);
    }
    if (editor) {
      editor.setAttribute("lang", lang);
    }
    if (visualEditor) {
      visualEditor.setAttribute("lang", lang);
    }

    if (langBtnEn && langBtnIt) {
      langBtnEn.classList.toggle("active", lang === "en");
      langBtnIt.classList.toggle("active", lang === "it");
    }

    document.querySelectorAll("[data-i18n]").forEach(el => {
      const key = el.getAttribute("data-i18n");
      el.textContent = i18n.t(key);
    });
    document.querySelectorAll("[data-i18n-title]").forEach(el => {
      const key = el.getAttribute("data-i18n-title");
      el.title = i18n.t(key);
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach(el => {
      const key = el.getAttribute("data-i18n-placeholder");
      el.placeholder = i18n.t(key);
    });

    if (typeof renderSettingsShortcuts === 'function') {
      renderSettingsShortcuts();
    }

    if (editor) {
      editor.placeholder = '';
      if (editor.value.length === 0 && typeof startTypewriterEffect === 'function' && !isReadingMode) {
        startTypewriterEffect();
      }
    }

    if (typeof updateWordCount === "function") {
      updateWordCount();
    }

    if (typeof updateExplorerFolderBtn === "function") {
      updateExplorerFolderBtn();
    }

    ipcRenderer.send("app-language-changed", lang);
  }

  themeBtnLight?.addEventListener("click", () => applyTheme("light"));
  themeBtnDark?.addEventListener("click", () => applyTheme("dark"));
  langBtnEn?.addEventListener("click", () => applyLanguage("en"));
  langBtnIt?.addEventListener("click", () => applyLanguage("it"));

  // Inizializza lingua (default inglese) e tema
  applyTheme(localStorage.getItem("mark-theme") || "light");
  applyLanguage(localStorage.getItem("mark.lang") || "en");

  // ===== GESTIONE COLLABORAZIONE (Yjs + WebRTC) =====
  const btnCollab = document.getElementById("btn-collab");
  const collabModal = document.getElementById("collab-modal");
  const btnCloseCollab = document.getElementById("btn-close-collab");
  const collabOverlay = document.getElementById("collab-overlay");

  const collabDisconnectedView = document.getElementById("collab-disconnected-view");
  const collabConnectedView = document.getElementById("collab-connected-view");

  const tabBtnCreate = document.getElementById("tab-btn-create");
  const tabBtnJoin = document.getElementById("tab-btn-join");
  const collabPaneCreate = document.getElementById("collab-pane-create");
  const collabPaneJoin = document.getElementById("collab-pane-join");

  const collabNewRoomId = document.getElementById("collab-new-room-id");
  const btnCollabCopyId = document.getElementById("btn-collab-copy-id");
  const btnCollabRegenId = document.getElementById("btn-collab-regen-id");
  const btnCollabCreate = document.getElementById("btn-collab-create");

  const collabJoinRoomId = document.getElementById("collab-join-room-id");
  const btnCollabJoin = document.getElementById("btn-collab-join");

  const collabUsersCount = document.getElementById("collab-users-count");
  const collabActiveRoomId = document.getElementById("collab-active-room-id");
  const btnCollabCopyActiveId = document.getElementById("btn-collab-copy-active-id");
  const btnCollabLeave = document.getElementById("btn-collab-leave");

  const collabStatusContainer = document.getElementById("collab-status-container");
  const collabStatusText = document.getElementById("collab-status-text");

  function switchCollabTab(tab) {
    if (tab === "create") {
      tabBtnCreate?.classList.add("active");
      tabBtnJoin?.classList.remove("active");
      collabPaneCreate?.classList.remove("hidden");
      collabPaneJoin?.classList.add("hidden");
      if (collabNewRoomId && !collabNewRoomId.value) {
        collabNewRoomId.value = generateRoomId();
      }
    } else {
      tabBtnJoin?.classList.add("active");
      tabBtnCreate?.classList.remove("active");
      collabPaneJoin?.classList.remove("hidden");
      collabPaneCreate?.classList.add("hidden");
      collabJoinRoomId?.focus();
    }
  }

  tabBtnCreate?.addEventListener("click", () => switchCollabTab("create"));
  tabBtnJoin?.addEventListener("click", () => switchCollabTab("join"));

  function updateCollabModalView() {
    const state = getCollabState();
    if (state.isActive) {
      if (collabDisconnectedView) {
        collabDisconnectedView.classList.add("hidden");
        collabDisconnectedView.style.display = "none";
      }
      if (collabConnectedView) {
        collabConnectedView.classList.remove("hidden");
        collabConnectedView.style.display = "flex";
      }
      if (collabActiveRoomId) collabActiveRoomId.value = state.roomId;
      if (collabUsersCount) collabUsersCount.textContent = state.userCount || 1;
      const cTab = getCollabTab();
      const activeFileEl = document.getElementById("collab-active-file-name");
      if (activeFileEl) {
        activeFileEl.textContent = cTab ? (cTab.filePath ? path.basename(cTab.filePath) : cTab.title) : '-';
      }
    } else {
      if (collabDisconnectedView) {
        collabDisconnectedView.classList.remove("hidden");
        collabDisconnectedView.style.display = "flex";
      }
      if (collabConnectedView) {
        collabConnectedView.classList.add("hidden");
        collabConnectedView.style.display = "none";
      }
      switchCollabTab("create");
    }
  }

  if (btnCollab) {
    btnCollab.addEventListener("click", (e) => {
      e.stopPropagation();
      updateCollabModalView();
      collabModal?.classList.remove("hidden");
      dropdownTitle?.classList.remove("open");
      dropdownExtra?.classList.remove("open");
    });
  }

  btnCloseCollab?.addEventListener("click", () => collabModal?.classList.add("hidden"));
  collabOverlay?.addEventListener("click", () => collabModal?.classList.add("hidden"));

  btnCollabRegenId?.addEventListener("click", () => {
    if (collabNewRoomId) collabNewRoomId.value = generateRoomId();
  });

  function copyTextToClipboard(text) {
    if (clipboard && clipboard.writeText) {
      clipboard.writeText(text);
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(text);
    }
    showNotification(i18n.t('notif_code_copied'), "info");
  }

  btnCollabCopyId?.addEventListener("click", () => {
    if (collabNewRoomId?.value) copyTextToClipboard(collabNewRoomId.value);
  });

  btnCollabCopyActiveId?.addEventListener("click", () => {
    if (collabActiveRoomId?.value) copyTextToClipboard(collabActiveRoomId.value);
  });

  function handleConnectCollab(roomId, isJoining = false) {
    if (!roomId) {
      showNotification(i18n.t('notif_enter_valid_code'), "error");
      return;
    }

    if (typeof stopTypewriterEffect === 'function') {
      stopTypewriterEffect();
    }

    const currentTab = getActiveTab();
    if (!currentTab) return;

    collabTabId = currentTab.id;
    const initialDocContent = currentTab.content !== undefined ? currentTab.content : (editor ? editor.value : '');

    const session = startCollaboration({
      roomId: roomId,
      editor: editor,
      isJoining: isJoining,
      targetTabId: collabTabId,
      initialContent: initialDocContent,
      isTargetActive: () => {
        return activeTabId === collabTabId;
      },
      onRemoteBackgroundUpdate: (newText) => {
        const cTab = tabs.find(t => t.id === collabTabId);
        if (cTab) {
          cTab.content = newText;
          cTab.lastKnownEditorValue = newText;
          cTab.isDirty = true;
          updateTabDirtyIndicator(cTab.id, true);
        }
      },
      onRemoteUpdate: () => {
        if (typeof stopTypewriterEffect === 'function') {
          stopTypewriterEffect();
        }
        if (editor) lastKnownEditorValue = editor.value;
        const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
        if (activeTab && editor) {
          activeTab.content = editor.value;
          activeTab.lastKnownEditorValue = editor.value;
        }
        updatePreview();
        updateWordCount();
        updateEditorOverlay();
        if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) {
          if (typeof syncVisualModeFromEditor === 'function') syncVisualModeFromEditor();
        }
        if (typeof visualUndoStack !== 'undefined') {
          visualUndoStack = Array.isArray(targetTab.visualUndoStack) ? targetTab.visualUndoStack : [];
          visualRedoStack = Array.isArray(targetTab.visualRedoStack) ? targetTab.visualRedoStack : [];
          currentVisualSnapshot = targetTab.currentVisualSnapshot || (typeof getVisualSnapshot === 'function' ? getVisualSnapshot() : null);
        }
        setDirty(true);
      },
      onUsersChange: (count) => {
        if (collabUsersCount) collabUsersCount.textContent = count;
        if (collabStatusText) collabStatusText.textContent = `${roomId} · ${count}`;
        if (count > 1) {
          showNotification(i18n.t('notif_participants_connected', { count: count }), "info");
        }
      },
      onStatusChange: (connected) => {
        if (connected) {
          btnCollab?.classList.add("active-collab");
          collabStatusContainer?.classList.remove("hidden");
          const count = getCollabState().userCount || 1;
          if (collabStatusText) collabStatusText.textContent = `${roomId} · ${count}`;
        } else {
          const state = getCollabState();
          if (!state.isActive) {
            btnCollab?.classList.remove("active-collab");
            collabStatusContainer?.classList.add("hidden");
          }
        }
      },
      showNotification: showNotification
    });

    if (session) {
      btnCollab?.classList.add("active-collab");
      collabStatusContainer?.classList.remove("hidden");
      if (collabStatusText) collabStatusText.textContent = `${roomId} · 1`;
      renderTabs();
      updateCollabModalView();
      collabModal?.classList.add("hidden");
      showNotification(isJoining ? i18n.t('notif_joined_session', { roomId: roomId }) : i18n.t('notif_session_started', { roomId: roomId }), "success");
    }
  }

  btnCollabCreate?.addEventListener("click", () => {
    if (getCollabState().isActive) {
      if (!confirmLeaveCollabIfActive('action_start_new')) {
        return;
      }
    }

    // Assicurati che il file corrente sia salvato sul dispositivo prima di avviare
    if (!currentFilePath || !fs.existsSync(currentFilePath)) {
      const choice = dialog.showMessageBoxSync({
        type: 'question',
        buttons: [i18n.t('dialog_save_file_and_start'), i18n.t('dialog_cancel')],
        defaultId: 0,
        cancelId: 1,
        title: i18n.t('dialog_save_required_title'),
        message: i18n.t('dialog_save_required_message')
      });
      if (choice !== 0) return;

      const defaultName = 'collaborazione.md';
      const savedPath = dialog.showSaveDialogSync({
        title: i18n.t('dialog_save_collab_title'),
        defaultPath: path.join(currentFolderPath || '', defaultName),
        filters: [{ name: "Markdown", extensions: ["md"] }]
      });

      if (!savedPath) {
        showNotification(i18n.t('notif_start_cancelled_no_save'), "info");
        return;
      }

      const fileContent = editor?.value || '';
      const normalSavedPath = path.resolve(savedPath);
      try {
        fs.writeFileSync(normalSavedPath, fileContent, 'utf8');
      } catch (err) {
        console.error('[Collab] Errore salvataggio:', err);
        showNotification(i18n.t('notif_save_error', { msg: err.message }), 'error');
        return;
      }

      // Assicura che la tab attiva apra e rappresenti il file appena salvato
      const activeTab = getActiveTab();
      if (activeTab && (!activeTab.filePath || !fs.existsSync(activeTab.filePath))) {
        activeTab.filePath = normalSavedPath;
        activeTab.title = path.basename(normalSavedPath);
        activeTab.content = fileContent;
        activeTab.lastKnownEditorValue = fileContent;
        activeTab.isDirty = false;
        currentFilePath = normalSavedPath;
        lastKnownEditorValue = fileContent;
        setDirty(false);
        renderTabs();
      } else {
        openFileInTab(normalSavedPath, fileContent);
      }

      if (currentFolderPath && normalSavedPath.startsWith(currentFolderPath)) {
        openFolder(currentFolderPath);
      }
    } else {
      if (isDirty && typeof saveCurrentFile === 'function') {
        saveCurrentFile();
      }
    }

    const roomId = collabNewRoomId?.value || generateRoomId();
    handleConnectCollab(roomId, false);
  });

  btnCollabJoin?.addEventListener("click", () => {
    const roomId = collabJoinRoomId?.value?.trim();
    if (!roomId) {
      showNotification(i18n.t('notif_enter_valid_code'), "error");
      return;
    }

    if (getCollabState().isActive) {
      if (!confirmLeaveCollabIfActive('action_join_other')) {
        return;
      }
    }

    // Se ci sono modifiche non salvate nel file attuale, chiedi se salvarle
    if (isDirty) {
      const answer = dialog.showMessageBoxSync({
        type: 'question',
        buttons: [i18n.t('dialog_save'), i18n.t('dialog_dont_save'), i18n.t('dialog_cancel')],
        defaultId: 0,
        cancelId: 2,
        title: i18n.t('dialog_unsaved_title'),
        message: i18n.t('dialog_unsaved_message')
      });
      if (answer === 0) {
        saveCurrentFile();
      } else if (answer === 2) {
        return;
      }
    }

    // Chiedi dove salvare localmente il file della sessione prima di entrare nella visualizzazione
    const defaultName = `${roomId}.md`;
    const savePath = dialog.showSaveDialogSync({
      title: i18n.t('dialog_save_session_title'),
      defaultPath: path.join(currentFolderPath || '', defaultName),
      filters: [{ name: "Markdown", extensions: ["md"] }]
    });

    if (!savePath) {
      showNotification(i18n.t('notif_connect_cancelled_no_path'), "info");
      return;
    }

    const normalSavePath = path.resolve(savePath);
    try {
      fs.writeFileSync(normalSavePath, '', 'utf8');
    } catch (err) {
      console.error('[Collab] Errore creazione file sessione:', err);
      showNotification(i18n.t('notif_file_create_error', { msg: err.message }), 'error');
      return;
    }

    // Assicura che il file salvato/creato venga aperto e rappresenti la sessione
    const activeTab = getActiveTab();
    if (activeTab && (!activeTab.filePath || !fs.existsSync(activeTab.filePath)) && (!activeTab.content || activeTab.content === '')) {
      activeTab.filePath = normalSavePath;
      activeTab.title = path.basename(normalSavePath);
      activeTab.content = '';
      activeTab.lastKnownEditorValue = '';
      activeTab.isDirty = false;
      currentFilePath = normalSavePath;
      if (editor) {
        editor.value = '';
        lastKnownEditorValue = '';
      }
      setDirty(false);
      renderTabs();
    } else {
      openFileInTab(normalSavePath, '');
    }

    if (editor) {
      editor.value = '';
      lastKnownEditorValue = '';
    }
    setDirty(false);
    updatePreview();
    if (typeof updateWordCount === 'function') updateWordCount();
    if (typeof updateEditorOverlay === 'function') updateEditorOverlay();
    if (currentFolderPath && normalSavePath.startsWith(currentFolderPath)) {
      openFolder(currentFolderPath);
    }

    handleConnectCollab(roomId, true);
  });

  btnCollabLeave?.addEventListener("click", () => {
    const cTab = getCollabTab();
    if (cTab && cTab.filePath && cTab.isDirty && typeof saveSpecificTab === 'function') {
      try {
        saveSpecificTab(cTab);
      } catch (e) {
        console.error('[Collab] Errore salvataggio chiusura sessione:', e);
      }
    }
    leaveCollaboration();
    collabTabId = null;
    btnCollab?.classList.remove("active-collab");
    collabStatusContainer?.classList.add("hidden");
    renderTabs();
    updateCollabModalView();
    showNotification(i18n.t('notif_session_ended'), "info");
  });

  collabStatusContainer?.addEventListener("click", () => {
    if (collabTabId && activeTabId !== collabTabId) {
      switchToTab(collabTabId);
    } else {
      updateCollabModalView();
      collabModal?.classList.remove("hidden");
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (typeof saveStateForActiveTab === 'function') {
      saveStateForActiveTab();
    }
    // Fallback autosave: se autosaveSwitch è attivo, salva prima silenziosamente tutti i file modificati che sono già stati salvati almeno una volta sul disco (hanno filePath)
    if (autosaveSwitch && autosaveSwitch.checked) {
      for (const t of tabs) {
        if (t.isDirty && t.filePath && !t.isPdf) {
          try {
            saveSpecificTab(t);
          } catch (err) {
            console.error('[autosave beforeunload] Error saving file:', t.filePath, err);
          }
        }
      }
    }
    const dirtyTabs = tabs.filter(t => t.isDirty);
    if (dirtyTabs.length > 0) {
      for (const t of dirtyTabs) {
        switchToTab(t.id);
        const choice = dialog.showMessageBoxSync({
          type: 'question',
          buttons: [i18n.t('dialog_save'), i18n.t('dialog_dont_save'), i18n.t('dialog_cancel')],
          defaultId: 0,
          cancelId: 2,
          title: i18n.t('dialog_unsaved_title'),
          message: i18n.t('dialog_unsaved_tab_message', { name: t.title }) || `Do you want to save the changes you made to "${t.title}"?`
        });
        if (choice === 0) {
          const saved = saveSpecificTab(t);
          if (!saved) {
            e.preventDefault();
            e.returnValue = false;
            return false;
          }
        } else if (choice === 2) {
          e.preventDefault();
          e.returnValue = false;
          return false;
        }
      }
    }
    if (getCollabState().isActive) {
      leaveCollaboration();
    }
  });


  // --- Funzione per applicare la dimensione del Font all'editor ---
  function applyEditorFontSize(size) {
    // Usata da tabelle e blocchi della visual mode
    document.documentElement.style.setProperty('--editor-font-size', size + 'px');
    if (editor && overlay) {
      editor.style.fontSize = size + 'px';
      overlay.style.fontSize = size + 'px';
    }
    const tp = document.getElementById('typewriter-placeholder');
    if (tp) tp.style.fontSize = size + 'px';
    const preview = document.getElementById('preview');
    if (preview) {
      preview.style.fontSize = size + 'px';
    }
    const ve = document.getElementById('visual-editor');
    if (ve) {
      ve.style.fontSize = size + 'px';
    }
    const vtp = document.getElementById('visual-typewriter-placeholder');
    if (vtp) vtp.style.fontSize = size + 'px';
  }

  // --- CARICAMENTO INITIALE DELLE NUOVE IMPOSTAZIONI DA LOCALSTORAGE ---
  const savedTabSize = localStorage.getItem('mark.tabSize') || '4';
  currentTabSize = parseInt(savedTabSize, 10);
  if (inputTabSize) inputTabSize.value = currentTabSize;

  const savedFontSize = localStorage.getItem('mark.fontSize') || '16';
  if (inputFontSize) inputFontSize.value = savedFontSize;
  applyEditorFontSize(savedFontSize);

  // --- ASCOLTATORI DI EVENTI PER IL SALVATAGGIO IN REAL-TIME ---
  if (inputTabSize) {
    inputTabSize.addEventListener('input', function() {
      let val = parseInt(this.value, 10);
      if (isNaN(val) || val < 2) val = 2;
      if (val > 8) val = 8;
      currentTabSize = val;
      localStorage.setItem('mark.tabSize', String(val));
    });
  }

  if (inputFontSize) {
    inputFontSize.value = savedFontSize;
    inputFontSize.addEventListener('input', function() {
      let val = parseInt(this.value, 10);
      if (isNaN(val) || val < 12) val = 12;
      if (val > 24) val = 24;
      localStorage.setItem('mark.fontSize', String(val));
      applyEditorFontSize(val);
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (currentCalloutPicker) {
        closeCalloutColorPicker();
        e.preventDefault();
        return;
      }
      const pdfExportModal = document.getElementById('pdf-export-modal');
      if (pdfExportModal && !pdfExportModal.classList.contains('hidden')) {
        pdfExportModal.classList.add('hidden');
        e.preventDefault();
        return;
      }
      const htmlExportModal = document.getElementById('html-export-modal');
      if (htmlExportModal && !htmlExportModal.classList.contains('hidden')) {
        htmlExportModal.classList.add('hidden');
        e.preventDefault();
        return;
      }

      const settingsModal = document.getElementById('settings-modal');
      
      // Se il modal delle impostazioni è aperto, lo chiude
      if (settingsModal && !settingsModal.classList.contains('hidden')) {
        settingsModal.classList.add('hidden');
        e.preventDefault(); // Evita che il tasto ESC provochi altri comportamenti nell'editor
      }
    }
  }, true); 
  
  // Handle Title Dropdown Items
  document.querySelectorAll('#dropdown-title .dropdown-item').forEach(item => {
    item.addEventListener('click', (e) => {
      e.stopPropagation(); // Prevent closing immediately if needed, or let it bubble to close?
      // Actually we want to close the dropdown after selection
      dropdownTitle.classList.remove("open");
      btnTitle.classList.remove("active");

      const level = parseInt(item.dataset.level, 10);
      if (!level) return;

      if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive && (typeof applyHeadingInVisualMode === 'function' ? applyHeadingInVisualMode(level) : applyFormattingToActiveVisualBlock("#".repeat(level) + " ", "", "Title"))) return;

      preserveScroll(() => {
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        const selected = editor.value.substring(start, end);
        const prefix = "#".repeat(level) + " ";
        const text = `${prefix}${selected || 'Title'}`;

        editor.setRangeText(text, start, end, 'end');
        editor.focus();
        // Adjust selection to select the title text (excluding prefix)
        editor.setSelectionRange(start + prefix.length, start + text.length);

        editor.dispatchEvent(new Event('input', { bubbles: true }));
        updatePreview();
        setDirty(true);
        updateEditorOverlay();
      });
    });
  });
  document.addEventListener("click", (e) => {
    if (dropdownExtra && !dropdownExtra.contains(e.target)) { dropdownExtra.classList.remove("open"); btnExtra?.classList.remove("active"); }
    if (dropdownOptions && !dropdownOptions.contains(e.target)) { dropdownOptions.classList.remove("open"); btnOptions?.classList.remove("active"); }
    if (dropdownTitle && !dropdownTitle.contains(e.target)) { dropdownTitle.classList.remove("open"); btnTitle?.classList.remove("active"); }
  });

  function refreshSearchIfOpen() {
    const sc = document.getElementById("search-container");
    if (sc && !sc.classList.contains("hidden")) performSearch(false);
  }

  btnViewEditor && btnViewEditor.addEventListener("click", () => {
    if (typeof hideLinkPreview === 'function') hideLinkPreview();
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) setVisualMode(false);
    const activeTab = getActiveTab();
    if (activeTab && activeTab.isPdf) return;
    if (!tabs || tabs.length === 0) return;
    setPreferredViewMode('split');
    if (container) container.className = "solo-editor";
    refreshSearchIfOpen();
    if (editor && editor.value.length === 0 && typeof startTypewriterEffect === 'function') {
      startTypewriterEffect();
    }
  });

  btnViewSplit && btnViewSplit.addEventListener("click", () => {
    if (typeof hideLinkPreview === 'function') hideLinkPreview();
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) setVisualMode(false);
    const activeTab = getActiveTab();
    if (activeTab && activeTab.isPdf) return;
    if (!tabs || tabs.length === 0) return;
    setPreferredViewMode('split');
    if (container) container.className = "split-view";
    refreshSearchIfOpen();
    if (editor && editor.value.length === 0 && typeof startTypewriterEffect === 'function') {
      startTypewriterEffect();
    }
    setTimeout(() => {
      if (typeof buildScrollMap === 'function') {
        buildScrollMap();
        if (autoscrollEnabled && preview && editor) {
          preview.scrollTop = getPreviewScrollForEditor(editor.scrollTop);
        }
      }
    }, 400);
  });

  btnViewPreview && btnViewPreview.addEventListener("click", () => {
    if (typeof hideLinkPreview === 'function') hideLinkPreview();
    if (typeof isVisualModeActive !== 'undefined' && isVisualModeActive) setVisualMode(false);
    const activeTab = getActiveTab();
    if (activeTab && activeTab.isPdf) return;
    if (!tabs || tabs.length === 0) return;
    setPreferredViewMode('split');
    if (container) container.className = "solo-preview";
    refreshSearchIfOpen();
    if (typeof stopTypewriterEffect === 'function') {
      stopTypewriterEffect();
    }
  });
  // ===== TASK LIST CHECKBOX TOGGLE =====
  if (preview) {
    preview.addEventListener('change', (e) => {
      if (e.target && e.target.classList.contains('task-list-item-checkbox')) {
        const index = parseInt(e.target.dataset.index, 10);
        const isChecked = e.target.checked;
        if (!editor || isNaN(index)) return;

        const newText = toggleTaskInMarkdown(editor.value, index, isChecked);
        const start = editor.selectionStart;
        const end = editor.selectionEnd;

        executeAction("Toggle Checkbox", () => {
          editor.value = newText;
          editor.setSelectionRange(start, end);
          updatePreview();
          setDirty(true);
          if (typeof updateWordCount === 'function') updateWordCount();
          if (typeof updateEditorOverlay === 'function') updateEditorOverlay();
        });
      }
    });
  }

  // ===== EMPTY STATE & SHORTCUTS SETUP =====
  const kbdNew = document.getElementById('kbd-new-file');
  const kbdOpen = document.getElementById('kbd-open-file');
  const kbdFolder = document.getElementById('kbd-open-folder');
  if (kbdNew) kbdNew.textContent = isMac ? '⌘ N' : 'Ctrl + N';
  if (kbdOpen) kbdOpen.textContent = isMac ? '⌘ O' : 'Ctrl + O';
  if (kbdFolder) kbdFolder.textContent = isMac ? '⇧ ⌘ O' : 'Ctrl + Shift + O';

  btnNewTab && btnNewTab.addEventListener("click", () => createNewTab());
  emptyBtnNewFile && emptyBtnNewFile.addEventListener("click", () => createNewTab());
  emptyBtnOpenFile && emptyBtnOpenFile.addEventListener("click", async () => {
    const result = await dialog.showOpenDialog({
      filters: [
        { name: "Documenti supportati", extensions: ["md", "pdf"] },
        { name: "Markdown", extensions: ["md"] },
        { name: "PDF", extensions: ["pdf"] }
      ],
      properties: ["openFile", "multiSelections"]
    });
    if (!result.canceled && result.filePaths.length > 0) {
      for (const fp of result.filePaths) {
        openFileInTab(fp);
      }
    }
  });
  emptyBtnOpenFolder && emptyBtnOpenFolder.addEventListener("click", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    if (!result.canceled && result.filePaths.length > 0) openFolder(result.filePaths[0]);
  });

  // Keyboard shortcut Cmd+W / Ctrl+W to close active tab
  document.addEventListener('keydown', (e) => {
    const isCmdOrCtrl = isMac ? e.metaKey : e.ctrlKey;
    if (isCmdOrCtrl && e.key.toLowerCase() === 'w' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (activeTabId && typeof closeTab === 'function') {
        closeTab(activeTabId);
      }
    }
  });

  // Keyboard shortcut Cmd+Alt+O / Ctrl+Alt+O to close folder
  document.addEventListener('keydown', (e) => {
    const isCmdOrCtrl = isMac ? e.metaKey : e.ctrlKey;
    if (isCmdOrCtrl && e.altKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      if (typeof closeFolder === 'function') {
        closeFolder();
      }
    }
  });

  // Explorer keyboard shortcuts: Rename (Enter / F2) and Delete (Cmd+Backspace on Mac, Delete on Win/Linux)
  document.addEventListener('keydown', (e) => {
    if (isRenamingInExplorer) return;

    const activeEl = document.activeElement;
    const tag = activeEl ? activeEl.tagName : '';
    if (['TEXTAREA', 'INPUT', 'BUTTON', 'SELECT'].includes(tag) || activeEl?.isContentEditable) {
      return;
    }

    if (document.querySelector('.modal:not(.hidden)')) {
      return;
    }

    if (!selectedExplorerPath || !selectedExplorerElement) {
      return;
    }

    const isExplorerFocused =
      document.activeElement === selectedExplorerElement ||
      selectedExplorerElement?.contains(document.activeElement) ||
      document.getElementById('file-tree')?.contains(document.activeElement) ||
      document.getElementById('explorer-panel')?.contains(document.activeElement);

    if (!isExplorerFocused) {
      return;
    }

    // Rename (Enter or F2)
    if ((e.key === 'Enter' || e.key === 'F2') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      startInlineRename(selectedExplorerPath, selectedExplorerElement);
      return;
    }

    // Delete (Canc / Delete / Backspace / Cmd+Backspace on Mac)
    const isDarwin = platform === 'darwin';
    const isDelete =
      e.key === 'Delete' ||
      e.key === 'Backspace' ||
      (isDarwin && (e.metaKey && (e.key === 'Backspace' || e.key === 'Delete')));

    if (isDelete) {
      e.preventDefault();
      deleteExplorerFile(selectedExplorerPath);
      return;
    }

    // Navigation (ArrowDown / ArrowUp)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const allFiles = Array.from(document.querySelectorAll('#file-tree .tree-file'));
      const currentIndex = allFiles.indexOf(selectedExplorerElement);
      if (currentIndex !== -1) {
        e.preventDefault();
        const nextIndex = e.key === 'ArrowDown'
          ? Math.min(allFiles.length - 1, currentIndex + 1)
          : Math.max(0, currentIndex - 1);
        const nextFile = allFiles[nextIndex];
        if (nextFile) {
          selectExplorerItem(nextFile.dataset.path, nextFile);
          openFileInTab(nextFile.dataset.path);
          try { nextFile.focus(); } catch (_) {}
        }
        return;
      }
    }
  });

  // ====== CONCEPT MAP & MARK PROJECT ======
  let isConceptMapActive = false;
  let conceptMapSim = null;
  let conceptMapData = null;
  let physicsSaveTimer = null;

  async function onConceptMapBtnClick() {
    if (!currentFolderPath) {
      try {
        const result = await dialog.showOpenDialog({
          title: i18n.t('concept_map_title') || 'Mappa Concetti',
          properties: ["openDirectory"]
        });
        if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
          return;
        }
        openFolder(result.filePaths[0]);
      } catch (err) {
        console.error("Errore selezione cartella per mappa concetti:", err);
        return;
      }
    }

    if (!currentFolderPath) return;

    const markDir = path.join(currentFolderPath, '.mark');
    const graphJsonPath = path.join(markDir, 'graph.json');

    if (!fs.existsSync(markDir) || !fs.existsSync(graphJsonPath)) {
      openMarkProjectModal();
    } else {
      toggleConceptMap();
    }
  }

  function openMarkProjectModal() {
    const modal = document.getElementById('mark-project-modal');
    const pathEl = document.getElementById('mark-project-folder-path');
    if (pathEl) pathEl.textContent = currentFolderPath || '';
    if (modal) {
      modal.classList.remove('hidden');
      const confirmBtn = document.getElementById('btn-confirm-create-mark-project');
      if (confirmBtn) confirmBtn.focus();
    }
  }

  function closeMarkProjectModal() {
    const modal = document.getElementById('mark-project-modal');
    if (modal) modal.classList.add('hidden');
  }

  function createMarkProject() {
    if (!currentFolderPath) return;
    const markDir = path.join(currentFolderPath, '.mark');
    const graphJsonPath = path.join(markDir, 'graph.json');

    try {
      if (!fs.existsSync(markDir)) {
        fs.mkdirSync(markDir, { recursive: true });
      }
      const graphData = conceptMapModule.buildConceptGraph(currentFolderPath);
      fs.writeFileSync(graphJsonPath, JSON.stringify(graphData, null, 2), 'utf-8');

      closeMarkProjectModal();
      showNotification(i18n.t('concept_map_created') || "Progetto Mark creato con successo!", "success");
      openConceptMap();
    } catch (err) {
      console.error("Errore creazione progetto Mark:", err);
      showNotification("Errore durante la creazione del progetto Mark.", "error");
    }
  }

  function openConceptMap(focusQuery) {
    if (!currentFolderPath) {
      showNotification("Apri prima una cartella per visualizzare la mappa dei concetti", "info");
      return;
    }
    const markDir = path.join(currentFolderPath, '.mark');
    const graphJsonPath = path.join(markDir, 'graph.json');

    if (!fs.existsSync(markDir) || !fs.existsSync(graphJsonPath)) {
      openMarkProjectModal();
      return;
    }

    let cachedData = null;
    if (fs.existsSync(graphJsonPath)) {
      try {
        cachedData = JSON.parse(fs.readFileSync(graphJsonPath, 'utf-8'));
      } catch (_) {}
    }

    // Scan & update graph with latest changes
    conceptMapData = conceptMapModule.buildConceptGraph(currentFolderPath, cachedData);

    // Save back asynchronously
    try {
      fs.writeFileSync(graphJsonPath, JSON.stringify(conceptMapData, null, 2), 'utf-8');
    } catch (_) {}

    isConceptMapActive = true;
    const btn = document.getElementById('btn-concept-map');
    if (btn) btn.classList.add('active');

    // Add or update graph tab with folder name directly
    const folderName = (currentFolderPath ? path.basename(currentFolderPath) : '') || i18n.t('concept_map_title') || 'Mappa';
    let gTab = tabs.find(t => t.isGraph);
    if (!gTab) {
      gTab = {
        id: 'concept-map-tab',
        title: folderName,
        isGraph: true,
        filePath: null,
        isDirty: false
      };
      if (tabs.length === 1 && !tabs[0].isGraph && !tabs[0].filePath && !tabs[0].isDirty && (tabs[0].content === '' || (editor && editor.value === ''))) {
        tabs[0] = gTab;
      } else {
        tabs.push(gTab);
      }
    } else {
      gTab.title = folderName;
    }
    activeTabId = gTab.id;

    const workspaceViewport = document.getElementById('workspace-viewport');
    if (workspaceViewport) workspaceViewport.classList.remove('hidden');
    const emptyState = document.getElementById('empty-state');
    if (emptyState) emptyState.classList.add('hidden');

    if (container) container.classList.add('hidden');
    const conceptMapContainer = document.getElementById('concept-map-container');
    if (conceptMapContainer) conceptMapContainer.classList.remove('hidden');

    updateConceptMapUI();
    renderTabs();

    // Initialize or update simulation
    initOrUpdateConceptMapSimulation();

    if (focusQuery) {
      setTimeout(() => {
        const searchInput = document.getElementById('concept-map-search-input');
        if (searchInput) {
          searchInput.value = focusQuery;
          searchInput.focus({ preventScroll: true });
        }
        if (conceptMapSim) {
          const lower = focusQuery.toLowerCase();
          const matched = conceptMapSim.nodes.find(n => n.name.toLowerCase() === lower || (n.tags && n.tags.some(t => t.toLowerCase() === lower)));
          if (matched && conceptMapSim.canvas) {
            conceptMapSim.transformX = conceptMapSim.canvas.clientWidth / 2 - matched.x * conceptMapSim.scale;
            conceptMapSim.transformY = conceptMapSim.canvas.clientHeight / 2 - matched.y * conceptMapSim.scale;
          }
          conceptMapSim.wake(0.6);
        }
        if (typeof renderConceptMapSearchSuggestions === 'function') {
          renderConceptMapSearchSuggestions(focusQuery);
        }
      }, 70);
    }
  }

  function closeConceptMap() {
    isConceptMapActive = false;
    const btn = document.getElementById('btn-concept-map');
    if (btn) btn.classList.remove('active');

    const conceptMapContainer = document.getElementById('concept-map-container');
    if (conceptMapContainer) conceptMapContainer.classList.add('hidden');

    const containerEl = document.getElementById('container');
    if (containerEl) containerEl.classList.remove('hidden');

    // Remove graph tab from tabs list
    const gIdx = tabs.findIndex(t => t.isGraph);
    if (gIdx !== -1) {
      tabs.splice(gIdx, 1);
    }

    if (activeTabId === 'concept-map-tab') {
      if (tabs.length > 0) {
        switchToTab(tabs[tabs.length - 1].id);
      } else {
        renderTabs();
      }
    } else {
      renderTabs();
    }

    if (conceptMapSim) {
      conceptMapSim.hoveredEdge = null;
    }
    hideConceptMapTooltip();
  }

  function toggleConceptMap() {
    if (isConceptMapActive) {
      if (activeTabId === 'concept-map-tab') {
        closeConceptMap();
      } else {
        switchToTab('concept-map-tab');
      }
    } else {
      openConceptMap();
    }
  }

  function updateConceptMapFooter() {
    if (!wordCountEl) return;
    // La concept map si aggiorna anche in background (es. dopo aver modificato un file):
    // scrivi nodi/collegamenti nella footbar solo se la scheda attiva è proprio la mappa.
    const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
    if (!activeTab || !activeTab.isGraph) return;
    if (!conceptMapData || !Array.isArray(conceptMapData.nodes)) {
      wordCountEl.textContent = '';
      return;
    }
    let nodesCount = conceptMapData.nodes.length;
    let linksCount = conceptMapData.links ? conceptMapData.links.length : 0;
    if (conceptMapSim) {
      const visibleNodes = conceptMapSim.nodes.filter(n => conceptMapSim.isNodeVisible(n));
      const visibleLinks = conceptMapSim.links.filter(l => conceptMapSim.isNodeVisible(l.sourceNode) && conceptMapSim.isNodeVisible(l.targetNode));
      nodesCount = visibleNodes.length;
      linksCount = visibleLinks.length;
    }
    wordCountEl.textContent = i18n.t('concept_map_nodes_count', {
      nodes: nodesCount,
      links: linksCount
    }) || `${nodesCount} nodes · ${linksCount} connections`;
  }

  function updateConceptMapUI() {
    if (!conceptMapData) return;
    const statsEl = document.getElementById('concept-map-stats');

    if (statsEl) {
      statsEl.textContent = i18n.t('concept_map_nodes_count', {
        nodes: conceptMapData.nodes.length,
        links: conceptMapData.links.length
      }) || `${conceptMapData.nodes.length} nodi · ${conceptMapData.links.length} collegamenti`;
    }

    updateConceptMapFooter();
    renderConceptMapLegend(conceptMapData.folders);
  }

  function renderConceptMapLegend(folders) {
    const legend = document.getElementById('concept-map-legend');
    if (!legend) return;
    legend.innerHTML = '';
    legend.style.display = 'none';
  }

  function initOrUpdateConceptMapSimulation() {
    const canvas = document.getElementById('concept-map-canvas');
    if (!canvas || !conceptMapData) return;

    if (!conceptMapSim) {
      conceptMapSim = new conceptMapModule.ConceptGraphSimulation(canvas, {
        onNodeClick: (node) => {
          hideConceptMapTooltip();
          openFileInTab(node.path);
        },
        onNodeDoubleClick: (node) => {
          openFileInTab(node.path);
        },
        onNodeHover: (node, clientX, clientY) => {
          updateConceptMapTooltip(node, null, clientX, clientY);
        },
        onEdgeHover: (edge, clientX, clientY) => {
          updateConceptMapTooltip(null, edge, clientX, clientY);
        },
        onContextMenu: (node, edge, e) => {
          showConceptMapContextMenu(node, edge, e);
        },
        onFilterChange: (depthFilter, hiddenNodeIds) => {
          updateConceptMapFilterBanner(depthFilter, hiddenNodeIds);
          updateConceptMapFooter();
        },
        onSelectionChange: (selectedIds) => {
          updateConceptMapSelectionBanner(selectedIds);
        },
        onFollowChange: (following) => {
          const btnFitEl = document.getElementById('btn-graph-fit');
          if (btnFitEl) btnFitEl.classList.toggle('active', following);
        },
        onGraphDataChange: () => {
          saveConceptMapGraphData();
          updateConceptMapFooter();
        }
      });

      window.addEventListener('resize', () => {
        if (isConceptMapActive && conceptMapSim) {
          conceptMapSim.resize();
        }
      });
    }

    conceptMapSim.setData(conceptMapData);
    syncPhysicsPanelUI();

    requestAnimationFrame(() => {
      conceptMapSim.resize();
      conceptMapSim.fitToView();
    });
  }

  let activeTooltipNode = null;
  let tooltipHideTimer = null;
  let isTooltipInteractive = false;
  let tooltipAnchor = null;
  let tooltipListenersAttached = false;

  function hideConceptMapTooltip() {
    const tooltip = document.getElementById('concept-map-tooltip');
    if (!tooltip) return;
    tooltip.classList.add('hidden');
    tooltip.classList.remove('interactive');
    isTooltipInteractive = false;
    activeTooltipNode = null;
    clearTimeout(tooltipHideTimer);
    tooltipHideTimer = null;
    if (conceptMapSim) conceptMapSim.clearHover();
  }

  // Posiziona il menu accanto al puntatore usando le sue dimensioni reali,
  // spostandolo quanto serve per restare dentro la mappa.
  function placeConceptMapTooltip(clientX, clientY) {
    const tooltip = document.getElementById('concept-map-tooltip');
    const viewport = document.getElementById('concept-map-viewport');
    if (!tooltip || !viewport) return;
    const GAP = 14;
    const EDGE = 12;
    const MAX_WIDTH = 320; // larghezza massima del menu espanso
    const rect = viewport.getBoundingClientRect();

    tooltip.style.maxHeight = `${Math.max(80, rect.height - EDGE * 2)}px`;
    if (clientX !== undefined && clientY !== undefined) {
      const x = clientX - rect.left;
      // Il lato si decide sulla larghezza massima, così non cambia quando il menu si espande
      tooltipAnchor = { x, top: clientY - rect.top + GAP, onLeft: x + GAP + MAX_WIDTH + EDGE > rect.width };
      tooltip.style.left = '0px'; // misura senza il vincolo del bordo destro
    }
    if (!tooltipAnchor) return;

    const width = tooltip.offsetWidth;
    const height = tooltip.offsetHeight;
    const left = tooltipAnchor.onLeft ? tooltipAnchor.x - GAP - width : tooltipAnchor.x + GAP;
    tooltipAnchor.top = Math.max(EDGE, Math.min(tooltipAnchor.top, rect.height - height - EDGE));
    tooltip.style.left = `${Math.max(EDGE, Math.min(left, rect.width - width - EDGE))}px`;
    tooltip.style.top = `${tooltipAnchor.top}px`;
  }

  function renderInteractiveTooltipNode(node) {
    const tooltip = document.getElementById('concept-map-tooltip');
    if (!tooltip || !node) return;

    const tagLabel = i18n.t('concept_map_tags_label') || 'Tags:';
    const headingLabel = i18n.t('concept_map_headings_label') || 'Headings:';
    const connLabel = i18n.t('concept_map_connections') || 'connections';
    const delTagTitle = i18n.t('concept_map_delete_tag') || 'Elimina tag';
    const delHeadingTitle = i18n.t('concept_map_delete_heading') || 'Elimina titolo';

    const tagsHtml = (node.tags && node.tags.length > 0)
      ? `<div class="tooltip-interactive-section">
           <span class="tooltip-section-header">${tagLabel}</span>
           <div class="tooltip-pills-wrap">
             ${node.tags.map(t => `
               <span class="tooltip-pill tooltip-pill-tag">
                 <span class="tooltip-pill-text">${escapeHtml(t)}</span>
                 <button type="button" class="tooltip-pill-x" data-action="delete-tag" data-val="${escapeHtml(t)}" title="${delTagTitle}">&times;</button>
               </span>
             `).join('')}
           </div>
         </div>`
      : '';

    const headingsHtml = (node.headingKeywords && node.headingKeywords.length > 0)
      ? `<div class="tooltip-interactive-section">
           <span class="tooltip-section-header">${headingLabel}</span>
           <div class="tooltip-pills-wrap">
             ${node.headingKeywords.map(k => `
               <span class="tooltip-pill tooltip-pill-heading">
                 <span class="tooltip-pill-text">#${escapeHtml(k)}</span>
                 <button type="button" class="tooltip-pill-x" data-action="delete-heading" data-val="${escapeHtml(k)}" title="${delHeadingTitle}">&times;</button>
               </span>
             `).join('')}
           </div>
         </div>`
      : '';

    tooltip.innerHTML = `
      <div class="tooltip-title">${escapeHtml(node.name)}</div>
      <div class="tooltip-sub">${escapeHtml(node.folderName)} · ${node.degree} ${connLabel}</div>
      ${tagsHtml}
      ${headingsHtml}
    `;
    tooltip.classList.add('interactive');
    placeConceptMapTooltip();
  }

  function setupTooltipEvents() {
    if (tooltipListenersAttached) return;
    const tooltip = document.getElementById('concept-map-tooltip');
    if (!tooltip) return;
    tooltipListenersAttached = true;

    tooltip.addEventListener('mouseenter', () => {
      if (activeTooltipNode) {
        if (tooltipHideTimer) {
          clearTimeout(tooltipHideTimer);
          tooltipHideTimer = null;
        }
        isTooltipInteractive = true;
        renderInteractiveTooltipNode(activeTooltipNode);
        if (conceptMapSim) {
          conceptMapSim.setHoverFrozen(true, activeTooltipNode);
        }
      }
    });

    tooltip.addEventListener('mouseleave', () => {
      isTooltipInteractive = false;
      // La simulazione chiude il menu dopo una breve attesa, se il puntatore non torna
      if (conceptMapSim) conceptMapSim.setHoverFrozen(false);
    });

    tooltip.addEventListener('click', (e) => {
      const btn = e.target.closest('.tooltip-pill-x');
      if (!btn || !activeTooltipNode || !conceptMapSim) return;
      e.stopPropagation();

      const action = btn.dataset.action;
      const val = btn.dataset.val;

      if (action === 'delete-tag') {
        conceptMapSim.removeNodeTag(activeTooltipNode.id, val);
        renderInteractiveTooltipNode(activeTooltipNode);
      } else if (action === 'delete-heading') {
        conceptMapSim.removeNodeHeading(activeTooltipNode.id, val);
        renderInteractiveTooltipNode(activeTooltipNode);
      }
    });
  }

  function updateConceptMapTooltip(node, edge, clientX, clientY) {
    const tooltip = document.getElementById('concept-map-tooltip');
    if (!tooltip) return;
    setupTooltipEvents();

    if (node) {
      if (tooltipHideTimer) {
        clearTimeout(tooltipHideTimer);
        tooltipHideTimer = null;
      }
      activeTooltipNode = node;

      if (isTooltipInteractive) {
        renderInteractiveTooltipNode(node);
      } else {
        const reasonsSummary = [];
        const tagLabel = i18n.t('concept_map_tags_label') || 'Tags:';
        const headingLabel = i18n.t('concept_map_headings_label') || 'Headings:';
        const connLabel = i18n.t('concept_map_connections') || 'connections';

        if (node.tags && node.tags.length > 0) {
          reasonsSummary.push(`<span class="tooltip-reason"><strong>${tagLabel}</strong> ${node.tags.slice(0, 5).map(t => escapeHtml(t)).join(', ')}${node.tags.length > 5 ? '...' : ''}</span>`);
        }
        if (node.headingKeywords && node.headingKeywords.length > 0) {
          reasonsSummary.push(`<span class="tooltip-reason"><strong>${headingLabel}</strong> ${node.headingKeywords.slice(0, 6).map(k => '#' + escapeHtml(k)).join(' ')}${node.headingKeywords.length > 6 ? '...' : ''}</span>`);
        }

        tooltip.innerHTML = `
          <div class="tooltip-title">${escapeHtml(node.name)}</div>
          <div class="tooltip-sub">${escapeHtml(node.folderName)} · ${node.degree} ${connLabel}</div>
          ${reasonsSummary.join('')}
        `;
        tooltip.classList.remove('interactive');
      }

      tooltip.classList.remove('hidden');
      placeConceptMapTooltip(clientX, clientY);
    } else if (edge) {
      if (tooltipHideTimer) {
        clearTimeout(tooltipHideTimer);
        tooltipHideTimer = null;
      }
      activeTooltipNode = null;
      isTooltipInteractive = false;
      tooltip.classList.remove('interactive');

      if (edge.isManual || (edge.reasons && edge.reasons.length > 0 && edge.reasons.every(r => r.type === 'manual'))) {
        tooltip.classList.add('hidden');
        return;
      }
      const activeReasons = edge.activeReasons || edge.reasons || [];
      const reasonsList = activeReasons.filter(r => r.type !== 'manual').map(r => {
        let prefix = '';
        if (r.type === 'direct_link') prefix = 'link:';
        else if (r.type === 'tag') prefix = 'tag:';
        else if (r.type === 'heading') prefix = 'heading:';
        return `<span class="tooltip-reason"><span class="tooltip-tag-prefix">${prefix}</span> ${escapeHtml(r.label.replace(/\[\[|\]\]/g, ''))}</span>`;
      }).join('');

      if (!reasonsList) {
        tooltip.classList.add('hidden');
        return;
      }

      tooltip.innerHTML = reasonsList;

      tooltip.classList.remove('hidden');
      placeConceptMapTooltip(clientX, clientY);
    } else {
      // Un nodo è ancora agganciato (o il puntatore è sul menu): non chiudere
      if (isTooltipInteractive || (conceptMapSim && conceptMapSim.hoveredNode)) {
        return;
      }
      if (tooltipHideTimer) clearTimeout(tooltipHideTimer);
      tooltipHideTimer = setTimeout(() => {
        if (!isTooltipInteractive) {
          hideConceptMapTooltip();
        }
      }, 100);
    }
  }

  function showConceptMapContextMenu(node, edge, e) {
    const { Menu, MenuItem, getCurrentWindow } = require('@electron/remote');
    const menu = new Menu();

    if (edge) {
      menu.append(new MenuItem({
        label: i18n.t('concept_map_ctx_delete_edge') || 'Elimina connessione',
        click: () => {
          if (conceptMapSim) {
            conceptMapSim.deleteLink(edge);
          }
        }
      }));
      menu.append(new MenuItem({ type: 'separator' }));
    }

    if (conceptMapSim && conceptMapSim.selectedNodeIds && conceptMapSim.selectedNodeIds.size >= 2) {
      const count = conceptMapSim.selectedNodeIds.size;
      menu.append(new MenuItem({
        label: (i18n.t('concept_map_connect_selected') || 'Collega nodi selezionati ({count})').replace('{count}', count),
        click: () => {
          conceptMapSim.connectSelectedNodes();
        }
      }));
      menu.append(new MenuItem({
        label: i18n.t('concept_map_selection_cancel') || 'Annulla selezione',
        click: () => {
          conceptMapSim.selectedNodeIds.clear();
          conceptMapSim.wake(0.2);
          updateConceptMapSelectionBanner([]);
        }
      }));
      menu.append(new MenuItem({ type: 'separator' }));
    }

    if (node) {
      menu.append(new MenuItem({
        label: `${i18n.t('concept_map_ctx_open_note') || 'Apri nota'}: ${node.name}`,
        click: () => {
          openFileInTab(node.path);
        }
      }));

      menu.append(new MenuItem({ type: 'separator' }));

      menu.append(new MenuItem({
        label: i18n.t('concept_map_ctx_hide_node') || 'Nascondi nodo',
        click: () => {
          if (conceptMapSim) {
            conceptMapSim.hideNode(node.id);
          }
        }
      }));

      const depthSubmenu = new Menu();
      [1, 2, 3, 4].forEach(depth => {
        let label = '';
        if (depth === 1) label = i18n.t('concept_map_ctx_depth_1') || 'Profondità 1 (solo vicini)';
        else if (depth === 2) label = i18n.t('concept_map_ctx_depth_2') || 'Profondità 2 (vicini dei vicini)';
        else if (depth === 3) label = i18n.t('concept_map_ctx_depth_3') || 'Profondità 3 (3° grado)';
        else label = i18n.t('concept_map_ctx_depth_4') || 'Profondità 4 (4° grado)';

        const isCurrent = conceptMapSim && conceptMapSim.depthFilter &&
                          conceptMapSim.depthFilter.focusNodeId === node.id &&
                          conceptMapSim.depthFilter.depth === depth;

        depthSubmenu.append(new MenuItem({
          label: label,
          type: 'checkbox',
          checked: !!isCurrent,
          click: () => {
            if (conceptMapSim) {
              conceptMapSim.filterByDepth(node.id, depth);
            }
          }
        }));
      });

      menu.append(new MenuItem({
        label: i18n.t('concept_map_ctx_depth_filter') || 'Filtra per profondità',
        submenu: depthSubmenu
      }));
    }

    const hasHidden = conceptMapSim && (conceptMapSim.hiddenNodeIds.size > 0 || conceptMapSim.depthFilter);
    if (hasHidden) {
      menu.append(new MenuItem({ type: 'separator' }));
      menu.append(new MenuItem({
        label: i18n.t('concept_map_ctx_show_all') || 'Mostra tutti i nodi / Reimposta filtri',
        click: () => {
          if (conceptMapSim) {
            conceptMapSim.resetNodeVisibility();
          }
        }
      }));
    }

    if (!node && !edge) {
      menu.append(new MenuItem({
        label: i18n.t('concept_map_fit') || 'Centra visuale',
        click: () => {
          if (conceptMapSim) conceptMapSim.fitToView();
        }
      }));
      menu.append(new MenuItem({
        label: i18n.t('concept_map_refresh') || 'Rianalizza note',
        click: () => {
          if (typeof onConceptMapRefreshClick === 'function') onConceptMapRefreshClick();
        }
      }));
    }

    if (menu.items.length > 0) menu.append(new MenuItem({ type: 'separator' }));
    menu.append(new MenuItem({
      label: isReadingMode ? (i18n.t('exit_reading_mode') || 'Disattiva modalità lettura') : (i18n.t('view_reading_mode') || 'Modalità lettura'),
      click: () => setReadingMode(!isReadingMode)
    }));

    menu.popup({ window: getCurrentWindow() });
  }

  function updateConceptMapFilterBanner(depthFilter, hiddenNodeIds) {
    const banner = document.getElementById('concept-map-filter-banner');
    if (!banner) return;

    const resetLabel = i18n.t('concept_map_filter_reset');
    const closeIcon = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';

    if (depthFilter) {
      banner.classList.remove('hidden');
      const hint = i18n.t(depthFilter.depth === 1 ? 'concept_map_filter_depth_hint_one' : 'concept_map_filter_depth_hint', { depth: depthFilter.depth });
      banner.innerHTML = `
        <div class="cm-filter-text">
          <span class="cm-filter-caption">${escapeHtml(i18n.t('concept_map_filter_focus'))}</span>
          <span class="cm-filter-name" title="${escapeHtml(depthFilter.focusNodeName)}">${escapeHtml(depthFilter.focusNodeName)}</span>
        </div>
        <span class="cm-filter-sep"></span>
        <div class="cm-filter-depth">
          <span class="cm-filter-caption">${escapeHtml(i18n.t('concept_map_filter_depth'))}</span>
          <div class="cm-segmented" role="radiogroup">
            ${[1, 2, 3, 4].map(d => `
              <button type="button" role="radio" aria-checked="${d === depthFilter.depth}" class="cm-segmented-btn ${d === depthFilter.depth ? 'active' : ''}" data-depth="${d}" title="${escapeHtml(i18n.t(d === 1 ? 'concept_map_filter_depth_hint_one' : 'concept_map_filter_depth_hint', { depth: d }))}">${d}</button>
            `).join('')}
          </div>
        </div>
        <span class="cm-filter-sep"></span>
        <button type="button" class="cm-filter-reset" title="${escapeHtml(i18n.t('concept_map_ctx_show_all'))}">${closeIcon}<span>${escapeHtml(resetLabel)}</span></button>
      `;
      banner.setAttribute('title', hint);

      banner.querySelectorAll('.cm-segmented-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const depth = Number(btn.dataset.depth);
          if (conceptMapSim && depth !== depthFilter.depth) {
            conceptMapSim.filterByDepth(depthFilter.focusNodeId, depth);
          }
        });
      });
    } else if (hiddenNodeIds && hiddenNodeIds.size > 0) {
      banner.classList.remove('hidden');
      banner.removeAttribute('title');
      const count = hiddenNodeIds.size;
      banner.innerHTML = `
        <div class="cm-filter-text">
          <span class="cm-filter-caption">${escapeHtml(i18n.t('concept_map_filter_hidden_caption'))}</span>
          <span class="cm-filter-name">${escapeHtml(i18n.t(count === 1 ? 'concept_map_filter_hidden_one' : 'concept_map_filter_hidden_many', { count }))}</span>
        </div>
        <span class="cm-filter-sep"></span>
        <button type="button" class="cm-filter-reset">${closeIcon}<span>${escapeHtml(i18n.t('concept_map_filter_show_all'))}</span></button>
      `;
    } else {
      banner.classList.add('hidden');
      banner.removeAttribute('title');
      banner.innerHTML = '';
      return;
    }

    const resetBtn = banner.querySelector('.cm-filter-reset');
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        if (conceptMapSim) conceptMapSim.resetNodeVisibility();
      });
    }
  }

  function updateConceptMapSelectionBanner(selectedIds) {
    const banner = document.getElementById('concept-map-selection-banner');
    if (!banner) return;
    if (Array.isArray(selectedIds) && selectedIds.length >= 2) {
      banner.classList.remove('hidden');
      const count = selectedIds.length;
      const label = (i18n.t('concept_map_connect_selected') || 'Collega nodi ({count})').replace('{count}', count);
      banner.innerHTML = `
        <span>${escapeHtml(i18n.t('concept_map_selected_count', { count }))}</span>
        <button type="button" class="selection-banner-action-btn" id="btn-banner-connect">${escapeHtml(label)}</button>
        <button type="button" class="filter-banner-close-btn" id="btn-banner-clear-sel" title="${escapeHtml(i18n.t('concept_map_selection_cancel') || 'Annulla')}">&times;</button>
      `;
      const btnConnect = banner.querySelector('#btn-banner-connect');
      if (btnConnect) {
        btnConnect.addEventListener('click', () => {
          if (conceptMapSim) conceptMapSim.connectSelectedNodes();
        });
      }
      const btnClear = banner.querySelector('#btn-banner-clear-sel');
      if (btnClear) {
        btnClear.addEventListener('click', () => {
          if (conceptMapSim) {
            conceptMapSim.selectedNodeIds.clear();
            conceptMapSim.wake(0.2);
            updateConceptMapSelectionBanner([]);
          }
        });
      }
    } else {
      banner.classList.add('hidden');
      banner.innerHTML = '';
    }
  }

  function getConceptMapSuggestions(query = '') {
    if (!conceptMapData || !Array.isArray(conceptMapData.nodes)) return [];
    const counts = new Map();
    for (const n of conceptMapData.nodes) {
      if (Array.isArray(n.tags)) {
        for (const t of n.tags) {
          const clean = t.trim();
          if (clean && clean.length <= 20) {
            counts.set(clean, (counts.get(clean) || 0) + 1);
          }
        }
      }
    }
    if (counts.size < 6) {
      for (const n of conceptMapData.nodes) {
        if (Array.isArray(n.headingKeywords)) {
          for (const k of n.headingKeywords) {
            const clean = k.trim();
            if (clean && clean.length <= 16 && !conceptMapModule.STOP_WORDS?.has(clean.toLowerCase())) {
              counts.set(clean, (counts.get(clean) || 0) + 1);
            }
          }
        }
      }
    }

    const q = (query || '').trim().toLowerCase();
    let list = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(entry => entry[0]);

    if (q) {
      list = list.filter(item => item.toLowerCase().includes(q) && item.toLowerCase() !== q);
    }
    // Con una ricerca in corso lo spazio serve ai risultati
    return list.slice(0, q ? 4 : 10);
  }

  // Testo delle note, riletto quando si torna sulla ricerca. Per le schede aperte vale il contenuto a schermo
  const conceptMapNoteCache = new Map();
  let conceptMapNotesFreshSince = 0;

  function getConceptMapNoteLines(node) {
    const cached = conceptMapNoteCache.get(node.path);
    const tab = tabs.find(t => t.filePath && !t.isPdf && path.resolve(t.filePath) === node.path);
    if (!tab && cached && cached.checkedAt >= conceptMapNotesFreshSince) return cached.lines;
    let content = '';
    try {
      if (tab) {
        content = tab.content || '';
      } else {
        const { mtimeMs } = fs.statSync(node.path);
        if (cached && cached.mtimeMs === mtimeMs) {
          cached.checkedAt = Date.now();
          return cached.lines;
        }
        content = fs.readFileSync(node.path, 'utf8');
        const lines = parseNoteLines(content);
        conceptMapNoteCache.set(node.path, { mtimeMs, lines, checkedAt: Date.now() });
        return lines;
      }
    } catch (_) {
      return [];
    }
    if (cached && cached.content === content) return cached.lines;
    const lines = parseNoteLines(content);
    conceptMapNoteCache.set(node.path, { content, lines, checkedAt: Date.now() });
    return lines;
  }

  const CONCEPT_MAP_MAX_RESULTS = 30;
  let conceptMapResults = [];

  function openConceptMapResult(result, query) {
    if (!result) return;
    hideConceptMapTooltip();
    document.getElementById('concept-map-search-input')?.blur();
    if (openFileInTab(result.node.path) && result.target) openSearchAt(query, result.target);
  }

  function setActiveConceptMapResult(index) {
    const rows = Array.from(document.querySelectorAll('#concept-map-search-suggestions .search-result'));
    if (rows.length === 0) return;
    const next = (index + rows.length) % rows.length;
    rows.forEach((row, i) => row.classList.toggle('active', i === next));
    rows[next].scrollIntoView({ block: 'nearest' });
  }

  function buildConceptMapResultHtml(result, index) {
    const { node, tags, quote, count, isHeading } = result;
    const tagsHtml = tags.slice(0, 2).map(t => `<span class="search-result-tag">#${escapeHtml(t)}</span>`).join('');
    const countHtml = count > 1
      ? `<span class="search-result-count" title="${escapeHtml(i18n.t('concept_map_search_count', { count }))}">${count}</span>` : '';
    const quoteHtml = quote
      ? `<span class="search-result-quote${isHeading ? ' is-heading' : ''}">${escapeHtml(quote.before)}<mark>${escapeHtml(quote.match)}</mark>${escapeHtml(quote.after)}</span>` : '';
    return `<button type="button" class="search-result" data-index="${index}" tabindex="-1">` +
      `<span class="search-result-head"><span class="search-result-name">${escapeHtml(node.name)}</span>${tagsHtml}${countHtml}</span>${quoteHtml}</button>`;
  }

  // Aggiorna elenco e nodi evidenziati per il testo cercato
  function renderConceptMapSearchSuggestions(query = '') {
    const container = document.getElementById('concept-map-search-suggestions');
    if (!container) return;
    const trimmed = (query || '').trim();
    conceptMapResults = searchNotes(conceptMapSim ? conceptMapSim.nodes : [], getConceptMapNoteLines, trimmed);
    if (conceptMapSim) conceptMapSim.setSearchQuery(trimmed, conceptMapResults.map(r => r.node.id));
    container.closest('.concept-map-search-box')?.classList.toggle('has-query', !!trimmed);

    const pills = getConceptMapSuggestions(query).map(tag => {
      const label = tag.startsWith('#') ? tag : '#' + tag;
      return `<button type="button" class="search-suggestion-pill" data-tag="${escapeHtml(tag)}" title="${escapeHtml(label)}">${escapeHtml(label)}</button>`;
    }).join('');

    let results = '';
    if (trimmed) {
      const hidden = conceptMapResults.length - CONCEPT_MAP_MAX_RESULTS;
      const rows = conceptMapResults.slice(0, CONCEPT_MAP_MAX_RESULTS).map(buildConceptMapResultHtml).join('');
      const note = conceptMapResults.length === 0 ? i18n.t('concept_map_search_empty')
        : (hidden > 0 ? i18n.t('concept_map_search_more', { count: hidden }) : '');
      results = `<div class="search-results">${rows}${note ? `<div class="search-results-note">${escapeHtml(note)}</div>` : ''}</div>`;
    }

    container.innerHTML = pills + results;
    container.classList.toggle('hidden', !pills && !results);
  }

  const GRAPH_ANIMATE_PLAY_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20"/></svg>`;
  const GRAPH_ANIMATE_STOP_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>`;

  function updateAnimateButtonUI(isDynamic) {
    const btnAnimate = document.getElementById('btn-graph-animate');
    if (!btnAnimate) return;
    btnAnimate.innerHTML = isDynamic ? GRAPH_ANIMATE_STOP_SVG : GRAPH_ANIMATE_PLAY_SVG;
    btnAnimate.classList.toggle('active', isDynamic);
    btnAnimate.setAttribute('title', isDynamic ? (i18n.t('concept_map_stop_animate') || 'Ferma movimento dinamico') : (i18n.t('concept_map_animate') || 'Animazione dinamica'));
  }

  function updateIosSliderVisual(sliderId, fillId, valId, formatFn) {
    const s = document.getElementById(sliderId);
    if (!s) return;
    const min = Number(s.min);
    const max = Number(s.max);
    const val = Number(s.value);
    const pct = Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
    const fill = document.getElementById(fillId);
    if (fill) fill.style.width = `${pct}%`;
    const displayVal = formatFn ? formatFn(val) : String(val);
    const v = document.getElementById(valId);
    if (v) v.textContent = displayVal;
    // Sync fill-content value span (dual-text contrast overlay)
    const vFill = document.getElementById(valId + '-fill');
    if (vFill) vFill.textContent = displayVal;
  }

  function updateAllIosSliders() {
    updateIosSliderVisual('physics-slider-repulsion', 'fill-repulsion', 'physics-val-repulsion');
    updateIosSliderVisual('physics-slider-distance', 'fill-distance', 'physics-val-distance');
    updateIosSliderVisual('physics-slider-gravity', 'fill-gravity', 'physics-val-gravity');
    updateIosSliderVisual('physics-slider-friction', 'fill-friction', 'physics-val-friction');
    updateIosSliderVisual('physics-slider-node-size', 'fill-node-size', 'physics-val-node-size');
    updateIosSliderVisual('physics-slider-link-width', 'fill-link-width', 'physics-val-link-width');
  }

  function updateTileUI(tileId, checkboxId) {
    const tile = document.getElementById(tileId);
    const cb = document.getElementById(checkboxId);
    if (!tile || !cb) return;
    tile.classList.toggle('active', cb.checked);
  }

  function updateAllTilesUI() {
    updateTileUI('tile-check-link-tags', 'physics-check-link-tags');
    updateTileUI('tile-check-link-headings', 'physics-check-link-headings');
    updateTileUI('tile-check-labels', 'physics-check-labels');
    updateTileUI('tile-check-hide-orphans', 'physics-check-hide-orphans');
  }

  function syncPhysicsPanelUI() {
    if (!conceptMapSim) return;
    const p = conceptMapSim.physics;

    const sRep = document.getElementById('physics-slider-repulsion');
    const sDist = document.getElementById('physics-slider-distance');
    const sGrav = document.getElementById('physics-slider-gravity');
    const sFric = document.getElementById('physics-slider-friction');
    const sNodeSize = document.getElementById('physics-slider-node-size');
    const sLinkWidth = document.getElementById('physics-slider-link-width');
    const cLabels = document.getElementById('physics-check-labels');
    const cDynamic = document.getElementById('physics-check-dynamic');
    const cHideOrphans = document.getElementById('physics-check-hide-orphans');
    const cLinkTags = document.getElementById('physics-check-link-tags');
    const cLinkHeadings = document.getElementById('physics-check-link-headings');

    if (sRep) sRep.value = p.repulsion;
    if (sDist) sDist.value = p.linkDistance;
    if (sGrav) sGrav.value = p.gravity;
    if (sFric) sFric.value = p.friction;

    const nodeSizeVal = (p.nodeSize !== undefined ? p.nodeSize : 4.0);
    if (sNodeSize) sNodeSize.value = nodeSizeVal;

    const linkWidthVal = (p.linkWidth !== undefined ? p.linkWidth : 1.8);
    if (sLinkWidth) sLinkWidth.value = linkWidthVal;

    if (cLabels) cLabels.checked = !!p.showAllLabels;
    if (cDynamic) cDynamic.checked = !!p.dynamicIdle;
    if (cHideOrphans) cHideOrphans.checked = !!p.hideOrphans;
    if (cLinkTags) cLinkTags.checked = p.linkByTags !== false;
    if (cLinkHeadings) cLinkHeadings.checked = !!p.linkByHeadings;

    updateAllIosSliders();
    updateAllTilesUI();
    updateAnimateButtonUI(!!p.dynamicIdle);
    syncPhysicsResetButtons();
  }

  function syncPhysicsResetButtons() {
    if (!conceptMapSim) return;
    const p = conceptMapSim.physics;
    const def = conceptMapModule.DEFAULT_PHYSICS || {
      repulsion: 220,
      linkDistance: 130,
      gravity: 0.008,
      friction: 0.85,
      nodeSize: 4.0,
      linkWidth: 1.8,
      dynamicIdle: false,
      showAllLabels: true,
      hideOrphans: false,
      linkByTags: true,
      linkByHeadings: false
    };

    let isDifferent = false;
    for (const key of Object.keys(def)) {
      if (typeof def[key] === 'boolean') {
        if (!!p[key] !== !!def[key]) isDifferent = true;
      } else if (typeof def[key] === 'number') {
        if (Math.abs(Number(p[key]) - Number(def[key])) > 0.0001) isDifferent = true;
      }
    }

    const resetDefaultsBtn = document.getElementById('btn-reset-physics-defaults');
    if (resetDefaultsBtn) {
      resetDefaultsBtn.style.opacity = isDifferent ? '1' : '0.55';
    }
  }

  let graphDataSaveTimer = null;
  function saveConceptMapGraphData() {
    if (!currentFolderPath || !conceptMapSim) return;
    const graphJsonPath = path.join(currentFolderPath, '.mark', 'graph.json');
    if (!fs.existsSync(graphJsonPath)) return;

    if (graphDataSaveTimer) clearTimeout(graphDataSaveTimer);
    graphDataSaveTimer = setTimeout(() => {
      try {
        if (fs.existsSync(graphJsonPath)) {
          const raw = fs.readFileSync(graphJsonPath, 'utf-8');
          const data = JSON.parse(raw);
          data.physics = { ...conceptMapSim.physics };
          data.deletedLinks = Array.from(conceptMapSim.deletedLinkKeys || []);
          data.customLinks = conceptMapSim.customLinks || [];
          data.nodeOverrides = conceptMapSim.nodeOverrides || {};
          fs.writeFileSync(graphJsonPath, JSON.stringify(data, null, 2), 'utf-8');
        }
      } catch (_) {}
    }, 300);
  }

  function savePhysicsConfig() {
    if (!currentFolderPath || !conceptMapSim) return;
    const graphJsonPath = path.join(currentFolderPath, '.mark', 'graph.json');
    if (!fs.existsSync(graphJsonPath)) return;

    if (physicsSaveTimer) clearTimeout(physicsSaveTimer);
    physicsSaveTimer = setTimeout(() => {
      try {
        if (fs.existsSync(graphJsonPath)) {
          const raw = fs.readFileSync(graphJsonPath, 'utf-8');
          const data = JSON.parse(raw);
          data.physics = { ...conceptMapSim.physics };
          data.deletedLinks = Array.from(conceptMapSim.deletedLinkKeys || []);
          data.customLinks = conceptMapSim.customLinks || [];
          data.nodeOverrides = conceptMapSim.nodeOverrides || {};
          fs.writeFileSync(graphJsonPath, JSON.stringify(data, null, 2), 'utf-8');
        }
      } catch (_) {}
    }, 600);
  }

  function setupConceptMap() {
    const btnConceptMap = document.getElementById('btn-concept-map');
    if (btnConceptMap) {
      btnConceptMap.addEventListener('click', onConceptMapBtnClick);
    }

    // Project Modal
    const btnConfirmCreate = document.getElementById('btn-confirm-create-mark-project');
    const btnCancelCreate = document.getElementById('btn-cancel-mark-project');
    const btnCloseModal = document.getElementById('btn-close-mark-project-modal');
    const modalOverlay = document.getElementById('mark-project-modal-overlay');

    if (btnConfirmCreate) btnConfirmCreate.addEventListener('click', createMarkProject);
    if (btnCancelCreate) btnCancelCreate.addEventListener('click', closeMarkProjectModal);
    if (btnCloseModal) btnCloseModal.addEventListener('click', closeMarkProjectModal);
    if (modalOverlay) modalOverlay.addEventListener('click', closeMarkProjectModal);

    // Conferma con tasto Invio ed esci con Escape quando il modal è aperto
    document.addEventListener('keydown', (e) => {
      const modal = document.getElementById('mark-project-modal');
      if (modal && !modal.classList.contains('hidden')) {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          createMarkProject();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeMarkProjectModal();
        }
      }
    });

    // Concept Map Floating Action buttons
    const btnAnimate = document.getElementById('btn-graph-animate');
    const btnPhysicsToggle = document.getElementById('btn-graph-physics-toggle');
    const btnFit = document.getElementById('btn-graph-fit');
    const searchInput = document.getElementById('concept-map-search-input');

    if (btnAnimate) {
      btnAnimate.addEventListener('click', () => {
        if (conceptMapSim) {
          const isDynamic = conceptMapSim.toggleDynamicIdle();
          updateAnimateButtonUI(isDynamic);
          savePhysicsConfig();
          syncPhysicsResetButtons();
        }
      });
    }

    if (btnPhysicsToggle) {
      btnPhysicsToggle.addEventListener('click', () => {
        const panel = document.getElementById('concept-map-physics-panel');
        if (panel) {
          panel.classList.toggle('hidden');
          btnPhysicsToggle.classList.toggle('active', !panel.classList.contains('hidden'));
        }
      });
    }

    const btnClosePhysics = document.getElementById('btn-close-physics-panel');
    if (btnClosePhysics) {
      btnClosePhysics.addEventListener('click', () => {
        const panel = document.getElementById('concept-map-physics-panel');
        if (panel) panel.classList.add('hidden');
        if (btnPhysicsToggle) btnPhysicsToggle.classList.remove('active');
      });
    }

    // Chiudi pannello impostazioni fisica anche con tasto Escape
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const panel = document.getElementById('concept-map-physics-panel');
        if (panel && !panel.classList.contains('hidden')) {
          panel.classList.add('hidden');
          if (btnPhysicsToggle) btnPhysicsToggle.classList.remove('active');
          e.stopPropagation();
        }
      }
    });

    if (btnFit) {
      btnFit.addEventListener('click', () => {
        if (conceptMapSim) conceptMapSim.fitAndFollow();
      });
    }

    const shortcutContainer = document.getElementById('concept-map-search-shortcut');
    if (shortcutContainer) {
      if (isMac) {
        shortcutContainer.innerHTML = `<kbd class="concept-map-search-key">⌘</kbd><kbd class="concept-map-search-key">F</kbd>`;
      } else {
        shortcutContainer.innerHTML = `<kbd class="concept-map-search-key">Ctrl</kbd><kbd class="concept-map-search-key">F</kbd>`;
      }
    }

    if (searchInput) {
      let searchTimer = null;
      searchInput.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => renderConceptMapSearchSuggestions(searchInput.value), 90);
      });
      searchInput.addEventListener('focus', () => {
        conceptMapNotesFreshSince = Date.now();
        renderConceptMapSearchSuggestions(searchInput.value);
      });
      const clearBtn = document.getElementById('concept-map-search-clear');
      clearBtn?.addEventListener('mousedown', (e) => e.preventDefault());
      clearBtn?.addEventListener('click', () => {
        clearTimeout(searchTimer);
        searchInput.value = '';
        renderConceptMapSearchSuggestions('');
        searchInput.focus();
      });
      const suggestionsEl = document.getElementById('concept-map-search-suggestions');
      // Il campo resta attivo mentre si clicca o si scorre l'elenco
      suggestionsEl?.addEventListener('mousedown', (e) => e.preventDefault());
      suggestionsEl?.addEventListener('click', (e) => {
        const pill = e.target.closest('.search-suggestion-pill');
        if (pill) {
          searchInput.value = pill.dataset.tag;
          renderConceptMapSearchSuggestions(searchInput.value);
          return;
        }
        const row = e.target.closest('.search-result');
        if (row) openConceptMapResult(conceptMapResults[Number(row.dataset.index)], searchInput.value.trim());
      });
      searchInput.addEventListener('blur', () => {
        setTimeout(() => {
          const container = document.getElementById('concept-map-search-suggestions');
          if (container && document.activeElement !== searchInput) container.classList.add('hidden');
        }, 180);
      });
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          clearTimeout(searchTimer);
          searchInput.value = '';
          renderConceptMapSearchSuggestions('');
          const container = document.getElementById('concept-map-search-suggestions');
          if (container) container.classList.add('hidden');
          searchInput.blur();
          return;
        }
        const active = suggestionsEl?.querySelector('.search-result.active');
        const index = active ? Number(active.dataset.index) : -1;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          setActiveConceptMapResult(e.key === 'ArrowDown' ? index + 1 : (active ? index - 1 : -1));
        } else if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          clearTimeout(searchTimer);
          if (!active) renderConceptMapSearchSuggestions(searchInput.value);
          openConceptMapResult(conceptMapResults[Math.max(0, index)], searchInput.value.trim());
        }
      });
    }

    // Wiring dei blocchi switch (iOS Control Center style)
    function wireTileBlock(tileId, checkboxId, onChangeCallback) {
      const tile = document.getElementById(tileId);
      const cb = document.getElementById(checkboxId);
      if (!tile || !cb) return;

      const toggleAction = (e) => {
        if (e.target !== cb) {
          cb.checked = !cb.checked;
        }
        updateAllTilesUI();
        if (onChangeCallback) onChangeCallback(cb.checked);
      };

      tile.addEventListener('click', toggleAction);
      tile.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          cb.checked = !cb.checked;
          updateAllTilesUI();
          if (onChangeCallback) onChangeCallback(cb.checked);
        }
      });
    }

    wireTileBlock('tile-check-link-tags', 'physics-check-link-tags', (checked) => {
      if (conceptMapSim) {
        conceptMapSim.physics.linkByTags = checked;
        conceptMapSim.updateActiveLinks();
        conceptMapSim.wake(0.6);
        savePhysicsConfig();
        updateConceptMapFooter();
        syncPhysicsResetButtons();
      }
    });

    wireTileBlock('tile-check-link-headings', 'physics-check-link-headings', (checked) => {
      if (conceptMapSim) {
        conceptMapSim.physics.linkByHeadings = checked;
        conceptMapSim.updateActiveLinks();
        conceptMapSim.wake(0.6);
        savePhysicsConfig();
        updateConceptMapFooter();
        syncPhysicsResetButtons();
      }
    });

    wireTileBlock('tile-check-labels', 'physics-check-labels', (checked) => {
      if (conceptMapSim) {
        conceptMapSim.physics.showAllLabels = checked;
        conceptMapSim.wake();
        savePhysicsConfig();
        syncPhysicsResetButtons();
      }
    });

    wireTileBlock('tile-check-hide-orphans', 'physics-check-hide-orphans', (checked) => {
      if (conceptMapSim) {
        conceptMapSim.physics.hideOrphans = checked;
        conceptMapSim.wake();
        savePhysicsConfig();
        updateConceptMapFooter();
        syncPhysicsResetButtons();
      }
    });

    // Wiring degli slider pieni stile iOS
    function wireIosSlider(sliderId, fillId, valId, paramKey, onUpdateExtra) {
      const s = document.getElementById(sliderId);
      if (!s) return;
      s.addEventListener('input', (e) => {
        const val = Number(e.target.value);
        updateIosSliderVisual(sliderId, fillId, valId);
        if (conceptMapSim) {
          conceptMapSim.physics[paramKey] = val;
          if (onUpdateExtra) onUpdateExtra(val);
          conceptMapSim.wake();
          savePhysicsConfig();
          syncPhysicsResetButtons();
        }
      });
    }

    wireIosSlider('physics-slider-repulsion', 'fill-repulsion', 'physics-val-repulsion', 'repulsion');
    wireIosSlider('physics-slider-distance', 'fill-distance', 'physics-val-distance', 'linkDistance');
    wireIosSlider('physics-slider-gravity', 'fill-gravity', 'physics-val-gravity', 'gravity');
    wireIosSlider('physics-slider-friction', 'fill-friction', 'physics-val-friction', 'friction');
    wireIosSlider('physics-slider-node-size', 'fill-node-size', 'physics-val-node-size', 'nodeSize', () => {
      conceptMapSim?.updateNodeRadii();
    });
    wireIosSlider('physics-slider-link-width', 'fill-link-width', 'physics-val-link-width', 'linkWidth');

    // Doppio clic sulla card dello slider per ripristinare il singolo valore predefinito
    function wireSliderCardReset(cardId, sliderId, fillId, valId, paramKey, onUpdateExtra) {
      const card = document.getElementById(cardId);
      const s = document.getElementById(sliderId);
      if (!card || !s) return;
      card.addEventListener('dblclick', (e) => {
        e.preventDefault();
        const def = conceptMapModule.DEFAULT_PHYSICS || {};
        const defVal = def[paramKey];
        if (defVal === undefined) return;
        s.value = defVal;
        updateIosSliderVisual(sliderId, fillId, valId);
        if (conceptMapSim) {
          conceptMapSim.physics[paramKey] = defVal;
          if (onUpdateExtra) onUpdateExtra(defVal);
          conceptMapSim.wake(0.6);
          savePhysicsConfig();
          syncPhysicsResetButtons();
        }
      });
    }

    wireSliderCardReset('card-slider-node-size', 'physics-slider-node-size', 'fill-node-size', 'physics-val-node-size', 'nodeSize', () => {
      conceptMapSim?.updateNodeRadii();
    });
    wireSliderCardReset('card-slider-link-width', 'physics-slider-link-width', 'fill-link-width', 'physics-val-link-width', 'linkWidth');
    wireSliderCardReset('card-slider-repulsion', 'physics-slider-repulsion', 'fill-repulsion', 'physics-val-repulsion', 'repulsion');
    wireSliderCardReset('card-slider-distance', 'physics-slider-distance', 'fill-distance', 'physics-val-distance', 'linkDistance');
    wireSliderCardReset('card-slider-gravity', 'physics-slider-gravity', 'fill-gravity', 'physics-val-gravity', 'gravity');
    wireSliderCardReset('card-slider-friction', 'physics-slider-friction', 'fill-friction', 'physics-val-friction', 'friction');

    // Ripristino valori predefiniti generali della fisica
    const btnResetDefaults = document.getElementById('btn-reset-physics-defaults');
    if (btnResetDefaults) {
      btnResetDefaults.addEventListener('click', () => {
        if (!conceptMapSim) return;
        const def = conceptMapModule.DEFAULT_PHYSICS || {};
        conceptMapSim.physics = {
          ...conceptMapSim.physics,
          repulsion: def.repulsion !== undefined ? def.repulsion : 220,
          linkDistance: def.linkDistance !== undefined ? def.linkDistance : 130,
          gravity: def.gravity !== undefined ? def.gravity : 0.008,
          friction: def.friction !== undefined ? def.friction : 0.85,
          nodeSize: def.nodeSize !== undefined ? def.nodeSize : 4.0,
          linkWidth: def.linkWidth !== undefined ? def.linkWidth : 1.8,
          showAllLabels: def.showAllLabels !== undefined ? def.showAllLabels : true,
          hideOrphans: def.hideOrphans !== undefined ? def.hideOrphans : false,
          linkByTags: def.linkByTags !== undefined ? def.linkByTags : true,
          linkByHeadings: def.linkByHeadings !== undefined ? def.linkByHeadings : false
        };
        conceptMapSim.updateNodeRadii();
        conceptMapSim.updateActiveLinks();
        conceptMapSim.wake(0.8);
        savePhysicsConfig();
        updateConceptMapFooter();
        syncPhysicsPanelUI();
      });
    }

    // Reset all manual graph modifications (deleted tags, headings, deleted links, custom links)
    const btnResetModifications = document.getElementById('btn-reset-graph-modifications');
    if (btnResetModifications) {
      btnResetModifications.addEventListener('click', () => {
        if (!currentFolderPath || !conceptMapSim) return;
        const cleanData = conceptMapModule.buildConceptGraph(currentFolderPath, {
          physics: conceptMapSim.physics
        });
        cleanData.deletedLinks = [];
        cleanData.customLinks = [];
        cleanData.nodeOverrides = {};

        conceptMapSim.setData(cleanData);
        conceptMapSim.deletedLinkKeys.clear();
        conceptMapSim.customLinks = [];
        conceptMapSim.nodeOverrides = {};

        saveConceptMapGraphData();
        updateConceptMapFooter();
        conceptMapSim.wake(0.8);
        hideConceptMapTooltip();
      });
    }
  }

  // Initial startup: if no file or folder has been opened after brief delay, create initial tab
  setTimeout(() => {
    if (tabs.length === 0 && !currentFolderPath) {
      createNewTab();
    } else if (tabs.length === 0) {
      renderTabs();
    }
  }, 120);

  // ===== PRIMO RENDER + link esterni =====
  setupExternalLinks();
  setupLinkPreviewTooltip();
  setupConceptMap();
  updatePreview();

  // ===== MOSTRA DOCUMENTO =====
  requestAnimationFrame(() => {
    document.documentElement.style.visibility = 'visible';
  });

  // ====== TITLEBAR MENUS & WINDOW CONTROLS (Linux & Windows) ==================
  function updateTitlebarTitle() {
    const titleEl = document.getElementById('titlebar-title');
    if (!titleEl) return;
    const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
    if (activeTab && activeTab.title) {
      const dirtyDot = activeTab.isDirty ? ' •' : '';
      const text = `${activeTab.title}${dirtyDot} — Mark`;
      titleEl.textContent = text;
      document.title = text;
    } else {
      titleEl.textContent = 'Mark';
      document.title = 'Mark';
    }
  }

  function initTitlebar() {
    const titlebar = document.getElementById('titlebar');
    if (!titlebar) return;

    const dropdowns = document.querySelectorAll('.titlebar-menu-dropdown');
    let isAnyMenuOpen = false;

    function closeAllMenus() {
      dropdowns.forEach(d => d.classList.remove('open'));
      isAnyMenuOpen = false;
    }

    function openMenu(dropdown) {
      closeAllMenus();
      dropdown.classList.add('open');
      isAnyMenuOpen = true;

      // Close toolbar dropdowns if any
      document.getElementById('dropdown-title')?.classList.remove('open');
      document.getElementById('dropdown-extra')?.classList.remove('open');
      document.getElementById('dropdown-options')?.classList.remove('open');
    }

    dropdowns.forEach(dropdown => {
      const trigger = dropdown.querySelector('.titlebar-menu-trigger');
      if (!trigger) return;

      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        if (dropdown.classList.contains('open')) {
          closeAllMenus();
        } else {
          openMenu(dropdown);
        }
      });

      // Seamless hover switching between menus like VS Code/Antigravity
      trigger.addEventListener('mouseenter', () => {
        if (isAnyMenuOpen && !dropdown.classList.contains('open')) {
          openMenu(dropdown);
        }
      });
    });

    // Close when clicking outside
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.titlebar-menu-dropdown')) {
        closeAllMenus();
      }
    });

    // Close on Escape
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isAnyMenuOpen) {
        closeAllMenus();
      }
    });

    // Handle menu item actions
    document.querySelectorAll('.titlebar-menu-item').forEach(item => {
      item.addEventListener('click', async (e) => {
        e.stopPropagation();
        const action = item.dataset.action;
        closeAllMenus();
        if (!action) return;

        switch (action) {
          // FILE ACTIONS
          case 'new-file':
            if (typeof createNewTab === 'function') createNewTab();
            break;

          case 'open-file':
            try {
              const result = await dialog.showOpenDialog({
                filters: [
                  { name: "Documenti supportati", extensions: ["md", "pdf"] },
                  { name: "Markdown", extensions: ["md"] },
                  { name: "PDF", extensions: ["pdf"] }
                ],
                properties: ["openFile", "multiSelections"]
              });
              if (!result.canceled && result.filePaths.length > 0) {
                for (const fp of result.filePaths) {
                  if (typeof openFileInTab === 'function') openFileInTab(fp);
                }
              }
            } catch (err) {
              console.error('[Titlebar] Error opening file:', err);
            }
            break;

          case 'open-folder':
            try {
              const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
              if (!result.canceled && result.filePaths.length > 0) {
                if (typeof openFolder === 'function') openFolder(result.filePaths[0]);
              }
            } catch (err) {
              console.error('[Titlebar] Error opening folder:', err);
            }
            break;

          case 'close-folder':
            if (typeof closeFolder === 'function') closeFolder();
            break;

          case 'save-file':
            if (typeof saveCurrentFile === 'function') saveCurrentFile();
            break;

          case 'close-tab':
            if (activeTabId && typeof closeTab === 'function') closeTab(activeTabId);
            break;

          case 'import-doc':
            try {
              const result = await dialog.showOpenDialog({
                filters: [{ name: "Documenti supportati", extensions: IMPORT_EXTENSIONS }],
                properties: ["openFile"]
              });
              if (!result.canceled && result.filePaths.length > 0) {
                const filePath = result.filePaths[0];
                const markdown = await convertDocumentToMarkdown(filePath);
                const targetPath = filePath.replace(/\.[^/.]+$/, "") + ".md";
                if (typeof openFileInTab === 'function') {
                  openFileInTab(targetPath, markdown);
                }
              }
            } catch (err) {
              dialog.showErrorBox(i18n.t("dialog_import_error_title") || "Errore importazione", err.message);
            }
            break;

          case 'export-pdf':
            if (typeof exportToPdf === 'function') exportToPdf();
            break;

          case 'export-html':
            if (typeof exportToHtml === 'function') exportToHtml();
            break;

          case 'open-settings':
            document.getElementById("btn-options")?.click();
            break;

          case 'quit-app':
            ipcRenderer.send('window-close');
            break;

          // EDIT ACTIONS
          case 'undo':
            if (isVisualModeActive && visualEditor) {
              if (typeof visualModeUndo === 'function') visualModeUndo();
              else document.execCommand('undo');
            } else if (editor) {
              editor.focus();
              document.execCommand('undo');
            }
            break;

          case 'redo':
            if (isVisualModeActive && visualEditor) {
              if (typeof visualModeRedo === 'function') visualModeRedo();
              else document.execCommand('redo');
            } else if (editor) {
              editor.focus();
              document.execCommand('redo');
            }
            break;

          case 'cut':
            if (isVisualModeActive && visualEditor) {
              document.execCommand('cut');
            } else if (editor) {
              editor.focus();
              document.execCommand('cut');
            }
            break;

          case 'copy':
            if (isVisualModeActive && visualEditor) {
              document.execCommand('copy');
            } else if (editor) {
              editor.focus();
              document.execCommand('copy');
            }
            break;

          case 'paste':
            if (isVisualModeActive && visualEditor) {
              document.execCommand('paste');
            } else if (editor) {
              editor.focus();
              document.execCommand('paste');
            }
            break;

          case 'select-all':
            if (isVisualModeActive && visualEditor) {
              const sel = window.getSelection();
              const range = document.createRange();
              range.selectNodeContents(visualEditor);
              sel.removeAllRanges();
              sel.addRange(range);
            } else if (editor) {
              editor.focus();
              document.execCommand('selectAll');
            }
            break;

          case 'find':
            if (isConceptMapActive && activeTabId === 'concept-map-tab') {
              const searchInput = document.getElementById('concept-map-search-input');
              if (searchInput) {
                searchInput.focus();
                searchInput.select();
                return;
              }
            }
            if (typeof toggleSearchPanel === 'function') toggleSearchPanel(true);
            break;

          case 'insert-link':
            if (typeof insertMarkdownLink === 'function') insertMarkdownLink();
            break;

          case 'insert-image':
            try {
              const result = await dialog.showOpenDialog({
                filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "gif", "webp"] }],
                properties: ["openFile"]
              });
              if (!result.canceled && result.filePaths.length > 0) {
                ipcRenderer.emit('insert-image-from-file', null, result.filePaths[0]);
              }
            } catch (err) {
              console.error('[Titlebar] Error inserting image:', err);
            }
            break;

          case 'paste-image':
            if (typeof pasteImageFromClipboard === 'function') pasteImageFromClipboard();
            break;

          // VIEW ACTIONS
          case 'toggle-explorer':
            document.getElementById("btn-toggle-explorer")?.click();
            break;

          case 'toggle-visual-mode':
            toggleVisualModeByUser();
            break;

          case 'view-editor':
            document.getElementById("btn-view-editor")?.click();
            break;

          case 'view-split':
            document.getElementById("btn-view-split")?.click();
            break;

          case 'view-preview':
            document.getElementById("btn-view-preview")?.click();
            break;

          case 'toggle-reading-mode':
            if (typeof setReadingMode === 'function') setReadingMode(!isReadingMode);
            break;

          case 'toggle-dark-mode':
            if (typeof applyTheme === 'function') {
              const isDark = document.body.classList.contains("dark");
              applyTheme(isDark ? "light" : "dark");
            }
            break;
        }
      });
    });

    // Double-click on draggable titlebar background to maximize / restore
    titlebar.addEventListener('dblclick', (e) => {
      if (!e.target.closest('.titlebar-left') && !e.target.closest('.titlebar-right')) {
        ipcRenderer.send('window-maximize');
      }
    });

    updateTitlebarTitle();
  }

  // ====== INTEGRATED PDF VIEWER ENGINE ======
  let currentPdfRenderTasks = [];
  let pdfRenderGeneration = 0;
  let pdfRenderDebounceTimer = null;

  function getPageViewport(page, scale) {
    try {
      const vp = page.getViewport({ scale });
      if (vp && !isNaN(vp.width)) return vp;
    } catch (_) {}
    try {
      const vp = page.getViewport(scale);
      if (vp && !isNaN(vp.width)) return vp;
    } catch (_) {}
    return page.getViewport({ scale });
  }

  function updatePdfToolbarUI(tab) {
    const pageInput = document.getElementById("pdf-current-page-input");
    const totalPgEl = document.getElementById("pdf-total-pages");
    const zoomLevelText = document.getElementById("pdf-zoom-level-text");
    const btnPrev = document.getElementById("pdf-btn-prev-page");
    const btnNext = document.getElementById("pdf-btn-next-page");
    const btnLayout = document.getElementById("pdf-btn-page-layout");
    const layoutLabel = document.getElementById("pdf-layout-label");

    if (!tab || !tab.isPdf) return;

    const totalPages = tab.totalPages || 1;
    const curPage = tab.currentPage || 1;
    const zoom = tab.zoom || 1.0;
    const isDouble = tab.pageLayout === 'double';

    if (pageInput && document.activeElement !== pageInput) {
      pageInput.value = curPage;
    }
    if (totalPgEl) totalPgEl.textContent = totalPages;
    if (zoomLevelText) zoomLevelText.textContent = `${Math.round(zoom * 100)}%`;

    if (btnPrev) btnPrev.disabled = curPage <= 1;
    if (btnNext) btnNext.disabled = curPage >= totalPages;

    if (btnLayout) {
      btnLayout.classList.toggle('active', isDouble);
      const titleText = isDouble
        ? (i18n.t('pdf_layout_double') || 'Doppia pagina (clicca per 1 sola pagina)')
        : (i18n.t('pdf_layout_single') || '1 sola pagina (clicca per doppia pagina)');
      btnLayout.title = titleText;
      if (layoutLabel) {
        layoutLabel.textContent = isDouble
          ? (i18n.t('pdf_layout_double_label') || 'Double Page')
          : (i18n.t('pdf_layout_single_label') || 'Single Page');
      }
    }
  }

  function togglePdfPageLayout(forcedLayout) {
    const tab = getActiveTab();
    if (!tab || !tab.isPdf) return;

    const newLayout = forcedLayout || (tab.pageLayout === 'double' ? 'single' : 'double');
    tab.pageLayout = newLayout;

    const pagesContainer = document.getElementById("pdf-pages-canvas-container");
    if (pagesContainer) {
      pagesContainer.classList.toggle('layout-double-page', newLayout === 'double');
    }

    updatePdfToolbarUI(tab);
    goToPdfPage(tab.currentPage || 1, false);
  }

  function goToPdfPage(pageNum, smooth = true) {
    const tab = getActiveTab();
    if (!tab || !tab.isPdf) return;
    const total = tab.totalPages || 1;
    const target = Math.max(1, Math.min(total, pageNum));
    tab.currentPage = target;
    updatePdfToolbarUI(tab);

    const targetPageEl = document.querySelector(`.pdf-page-wrapper[data-page-num="${target}"]`);
    if (targetPageEl) {
      targetPageEl.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    }
  }

  function goToNextPdfPage() {
    const tab = getActiveTab();
    if (!tab || !tab.isPdf) return;
    if ((tab.currentPage || 1) < (tab.totalPages || 1)) {
      goToPdfPage((tab.currentPage || 1) + 1, true);
    }
  }

  function goToPrevPdfPage() {
    const tab = getActiveTab();
    if (!tab || !tab.isPdf) return;
    if ((tab.currentPage || 1) > 1) {
      goToPdfPage((tab.currentPage || 1) - 1, true);
    }
  }

  function handlePdfFitWidth() {
    const tab = getActiveTab();
    if (!tab || !tab.isPdf) return;
    const viewportEl = document.getElementById("pdf-pages-viewport");
    if (!viewportEl) return;

    const firstWrapper = document.querySelector('.pdf-page-wrapper');
    if (!firstWrapper) return;

    const currentZoom = tab.zoom || 1.0;
    const isDouble = tab.pageLayout === 'double';
    const basePageWidth = firstWrapper.offsetWidth / currentZoom;
    const availWidth = Math.max(200, viewportEl.clientWidth - 56);
    const targetWidth = isDouble ? (basePageWidth * 2 + 24) : basePageWidth;
    const fitZoom = Math.max(0.35, Math.min(3.5, availWidth / targetWidth));

    handlePdfZoom(fitZoom);
  }

  function handlePdfZoom(targetZoom, anchorClientX, anchorClientY) {
    const tab = getActiveTab();
    if (!tab || !tab.isPdf) return;

    const viewportEl = document.getElementById("pdf-pages-viewport");
    const pagesContainer = document.getElementById("pdf-pages-canvas-container");
    if (!viewportEl || !pagesContainer) return;

    const oldZoom = tab.zoom || 1.0;
    const newZoom = Math.min(3.5, Math.max(0.35, Math.round(targetZoom * 100) / 100));
    if (Math.abs(newZoom - oldZoom) < 0.005) return;

    const vpRect = viewportEl.getBoundingClientRect();

    // Determine anchor point relative to viewport visible area
    let anchorX, anchorY;
    if (anchorClientX !== undefined && anchorClientY !== undefined) {
      anchorX = anchorClientX - vpRect.left;
      anchorY = anchorClientY - vpRect.top;
    } else {
      anchorX = vpRect.width / 2;
      anchorY = vpRect.height / 2;
    }

    // Coordinates in the scrolled document space before zoom
    const contentX = viewportEl.scrollLeft + anchorX;
    const contentY = viewportEl.scrollTop + anchorY;

    // Projected new scroll coordinates to keep the exact anchor point under the cursor
    const ratio = newZoom / oldZoom;
    const targetScrollLeft = Math.max(0, (contentX * ratio) - anchorX);
    const targetScrollTop = Math.max(0, (contentY * ratio) - anchorY);

    tab.zoom = newZoom;
    updatePdfToolbarUI(tab);

    renderPdfActiveTab({ targetScroll: { left: targetScrollLeft, top: targetScrollTop } });
  }

  async function renderPdfActiveTab(options = {}) {
    const tab = getActiveTab();
    if (!tab || !tab.isPdf || !tab.pdfBuffer) return;

    const pagesContainer = document.getElementById("pdf-pages-canvas-container");
    const viewportEl = document.getElementById("pdf-pages-viewport");
    if (!pagesContainer || !viewportEl) return;

    const thisGen = ++pdfRenderGeneration;

    // Cancel in-flight render tasks
    currentPdfRenderTasks.forEach(task => {
      try { task.cancel(); } catch (_) {}
    });
    currentPdfRenderTasks = [];

    if (!pdfjsLib) {
      pagesContainer.innerHTML = '<div style="padding: 40px; color: #ef4444; font-size: 14px;">PDF.js library not available.</div>';
      return;
    }

    let pdfDoc = tab.cachedPdfDoc;
    if (!pdfDoc) {
      try {
        const data = new Uint8Array(tab.pdfBuffer);
        // isEvalSupported: false evita che un PDF malevolo possa eseguire codice (CVE-2024-4367)
        const loadingTask = pdfjsLib.getDocument({ data, isEvalSupported: false });
        pdfDoc = await loadingTask.promise;
        tab.cachedPdfDoc = pdfDoc;
      } catch (err) {
        console.error('Error loading PDF document:', err);
        pagesContainer.innerHTML = `<div style="padding: 40px; color: #ef4444; font-size: 14px;">Error loading PDF: ${escapeHtml(err.message)}</div>`;
        return;
      }
    }

    if (thisGen !== pdfRenderGeneration) return;

    tab.totalPages = pdfDoc.numPages;
    if (!tab.currentPage || tab.currentPage > tab.totalPages) {
      tab.currentPage = 1;
    }
    if (!tab.zoom) tab.zoom = 1.0;
    if (!tab.pageLayout) tab.pageLayout = 'single';

    updatePdfToolbarUI(tab);

    const zoom = tab.zoom;
    const dpr = window.devicePixelRatio || 1;

    // Check if DOM can be preserved/reused for smooth zoom with 0 white-flash
    const existingWrappers = pagesContainer.querySelectorAll('.pdf-page-wrapper');
    const isReusingDom = (pagesContainer.dataset.renderedTabId === tab.id) &&
                         (existingWrappers.length === pdfDoc.numPages);

    // Pre-calculate page viewports
    const pageDataList = [];
    for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      if (thisGen !== pdfRenderGeneration) return;
      const cssViewport = getPageViewport(page, zoom);
      const renderViewport = getPageViewport(page, zoom * dpr);
      pageDataList.push({ pageNum, page, cssViewport, renderViewport });
    }

    if (thisGen !== pdfRenderGeneration) return;

    if (isReusingDom) {
      pagesContainer.classList.toggle('layout-double-page', tab.pageLayout === 'double');

      // Synchronously update wrapper and canvas display dimensions
      for (let i = 0; i < pageDataList.length; i++) {
        const { cssViewport } = pageDataList[i];
        const pageWrapper = existingWrappers[i];
        if (!pageWrapper) continue;
        const canvas = pageWrapper.querySelector('.pdf-page-canvas');
        const textLayerDiv = pageWrapper.querySelector('.textLayer');

        const cssW = Math.floor(cssViewport.width);
        const cssH = Math.floor(cssViewport.height);

        pageWrapper.style.width = `${cssW}px`;
        pageWrapper.style.height = `${cssH}px`;
        if (canvas) {
          canvas.style.width = `${cssW}px`;
          canvas.style.height = `${cssH}px`;
        }
        if (textLayerDiv) {
          textLayerDiv.style.width = `${cssW}px`;
          textLayerDiv.style.height = `${cssH}px`;
        }
      }

      // Immediately restore or set target anchored scroll coordinates
      if (options.targetScroll) {
        viewportEl.scrollLeft = options.targetScroll.left;
        viewportEl.scrollTop = options.targetScroll.top;
      }

      // Debounce high-DPI rasterization and textLayer sync so rapid zooming is silky smooth
      clearTimeout(pdfRenderDebounceTimer);
      pdfRenderDebounceTimer = setTimeout(async () => {
        if (thisGen !== pdfRenderGeneration) return;
        for (let i = 0; i < pageDataList.length; i++) {
          if (thisGen !== pdfRenderGeneration) return;
          const { page, cssViewport, renderViewport } = pageDataList[i];
          const pageWrapper = existingWrappers[i];
          if (!pageWrapper) continue;
          const canvas = pageWrapper.querySelector('.pdf-page-canvas');
          const textLayerDiv = pageWrapper.querySelector('.textLayer');

          if (canvas) {
            const rw = Math.floor(renderViewport.width);
            const rh = Math.floor(renderViewport.height);

            if (canvas.width !== rw || canvas.height !== rh) {
              canvas.width = rw;
              canvas.height = rh;
            }

            const ctx = canvas.getContext('2d');
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            const renderContext = {
              canvasContext: ctx,
              viewport: renderViewport
            };

            const renderTask = page.render(renderContext);
            currentPdfRenderTasks.push(renderTask);
            await renderTask.promise.catch(() => {});
          }

          // Re-render textLayer cleanly with transparent selectable spans
          if (textLayerDiv) {
            textLayerDiv.innerHTML = '';
            try {
              const textContent = await page.getTextContent();
              if (thisGen !== pdfRenderGeneration) return;
              if (textContent && textContent.items && textContent.items.length > 0) {
                textLayerDiv.innerHTML = '';
                const textTask = pdfjsLib.renderTextLayer({
                  textContent: textContent,
                  container: textLayerDiv,
                  viewport: cssViewport,
                  textDivs: []
                });
                currentPdfRenderTasks.push(textTask);
                await textTask.promise.catch(() => {});
              }
            } catch (_) {}
          }
        }
      }, 35);
    } else {
      // First render for this tab: build full layout with spreads
      pagesContainer.innerHTML = '';
      pagesContainer.dataset.renderedTabId = tab.id;
      pagesContainer.classList.toggle('layout-double-page', tab.pageLayout === 'double');

      function createPageWrapper(pageData) {
        const { pageNum, cssViewport, renderViewport } = pageData;
        const pageIndex = pageNum - 1;
        const cssW = Math.floor(cssViewport.width);
        const cssH = Math.floor(cssViewport.height);

        const pageWrapper = document.createElement('div');
        pageWrapper.className = 'pdf-page-wrapper';
        pageWrapper.dataset.pageNum = pageNum;
        pageWrapper.dataset.pageIndex = pageIndex;
        pageWrapper.style.width = `${cssW}px`;
        pageWrapper.style.height = `${cssH}px`;

        const canvas = document.createElement('canvas');
        canvas.className = 'pdf-page-canvas';
        canvas.width = Math.floor(renderViewport.width);
        canvas.height = Math.floor(renderViewport.height);
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;

        const textLayerDiv = document.createElement('div');
        textLayerDiv.className = 'textLayer';
        textLayerDiv.dataset.pageIndex = pageIndex;
        textLayerDiv.style.width = `${cssW}px`;
        textLayerDiv.style.height = `${cssH}px`;

        pageWrapper.appendChild(canvas);
        pageWrapper.appendChild(textLayerDiv);
        return pageWrapper;
      }

      for (let i = 0; i < pageDataList.length; i += 2) {
        const spreadEl = document.createElement('div');
        spreadEl.className = 'pdf-page-spread';
        spreadEl.appendChild(createPageWrapper(pageDataList[i]));
        if (i + 1 < pageDataList.length) {
          spreadEl.appendChild(createPageWrapper(pageDataList[i + 1]));
        }
        pagesContainer.appendChild(spreadEl);
      }

      // Apply initial scroll
      if (options.targetScroll) {
        viewportEl.scrollLeft = options.targetScroll.left;
        viewportEl.scrollTop = options.targetScroll.top;
      } else {
        viewportEl.scrollTop = tab.pdfScrollTop || 0;
        viewportEl.scrollLeft = tab.pdfScrollLeft || 0;
      }

      // Render canvases and text layers
      const allWrappers = pagesContainer.querySelectorAll('.pdf-page-wrapper');
      for (let i = 0; i < pageDataList.length; i++) {
        if (thisGen !== pdfRenderGeneration) return;
        const { page, cssViewport, renderViewport } = pageDataList[i];
        const pageWrapper = allWrappers[i];
        if (!pageWrapper) continue;
        const canvas = pageWrapper.querySelector('.pdf-page-canvas');
        const textLayerDiv = pageWrapper.querySelector('.textLayer');

        if (canvas) {
          const ctx = canvas.getContext('2d');
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          const renderContext = {
            canvasContext: ctx,
            viewport: renderViewport
          };

          const renderTask = page.render(renderContext);
          currentPdfRenderTasks.push(renderTask);
          await renderTask.promise.catch(() => {});
        }

        if (textLayerDiv) {
          textLayerDiv.innerHTML = '';
          try {
            const textContent = await page.getTextContent();
            if (thisGen !== pdfRenderGeneration) return;
            if (textContent && textContent.items && textContent.items.length > 0) {
              textLayerDiv.innerHTML = '';
              const textTask = pdfjsLib.renderTextLayer({
                textContent: textContent,
                container: textLayerDiv,
                viewport: cssViewport,
                textDivs: []
              });
              currentPdfRenderTasks.push(textTask);
              await textTask.promise.catch(() => {});
            }
          } catch (_) {}
        }
      }
    }
  }

  function initPdfViewerControls() {
    const btnPrev = document.getElementById("pdf-btn-prev-page");
    const btnNext = document.getElementById("pdf-btn-next-page");
    const pageInput = document.getElementById("pdf-current-page-input");
    const btnZoomIn = document.getElementById("pdf-btn-zoom-in");
    const btnZoomOut = document.getElementById("pdf-btn-zoom-out");
    const btnZoomLevel = document.getElementById("pdf-zoom-level");
    const zoomMenu = document.getElementById("pdf-zoom-menu");
    const btnLayout = document.getElementById("pdf-btn-page-layout");
    const viewportEl = document.getElementById("pdf-pages-viewport");

    btnPrev?.addEventListener("click", () => {
      goToPrevPdfPage();
    });

    btnNext?.addEventListener("click", () => {
      goToNextPdfPage();
    });

    btnLayout?.addEventListener("click", () => {
      togglePdfPageLayout();
    });

    const pdfViewerEl = document.getElementById("pdf-viewer-container");
    if (pdfViewerEl && !pdfViewerEl.dataset.hasContextListener) {
      pdfViewerEl.dataset.hasContextListener = "true";
      pdfViewerEl.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const { Menu, MenuItem, getCurrentWindow } = require('@electron/remote');
        const menu = new Menu();
        const activeTab = getActiveTab();

        if (!isReadingMode) {
          menu.append(new MenuItem({
            label: i18n.t('view_reading_mode') || 'Modalità lettura',
            click: () => { setReadingMode(true); }
          }));
        } else {
          menu.append(new MenuItem({
            label: i18n.t('exit_reading_mode') || 'Disattiva modalità lettura',
            click: () => { setReadingMode(false); }
          }));
        }

        menu.append(new MenuItem({ type: 'separator' }));

        if (activeTab && activeTab.isPdf) {
          const isDouble = activeTab.pageLayout === 'double';
          menu.append(new MenuItem({
            label: isDouble ? (i18n.t('pdf_layout_single_menu') || 'Passa a 1 sola pagina') : (i18n.t('pdf_layout_double_menu') || 'Passa a doppia pagina'),
            click: () => { togglePdfPageLayout(); }
          }));

          menu.append(new MenuItem({
            label: i18n.t('pdf_zoom_fit') || 'Adatta alla larghezza',
            click: () => { handlePdfFitWidth(); }
          }));
        }

        menu.popup({ window: getCurrentWindow() });
      });
    }

    if (pageInput) {
      pageInput.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopImmediatePropagation();
          const val = parseInt(pageInput.value.trim(), 10);
          if (!isNaN(val)) {
            goToPdfPage(val, true);
          }
          pageInput.blur();
        } else if (e.key === "Escape") {
          const tab = getActiveTab();
          pageInput.value = (tab && tab.currentPage) || 1;
          pageInput.blur();
        }
      });

      pageInput.addEventListener("blur", () => {
        const tab = getActiveTab();
        if (!tab || !tab.isPdf) return;
        const val = parseInt(pageInput.value.trim(), 10);
        if (!isNaN(val) && val !== tab.currentPage) {
          goToPdfPage(val, true);
        } else {
          pageInput.value = tab.currentPage || 1;
        }
      });

      pageInput.addEventListener("focus", () => {
        pageInput.select();
      });
    }

    btnZoomIn?.addEventListener("click", () => {
      const tab = getActiveTab();
      if (!tab || !tab.isPdf) return;
      handlePdfZoom((tab.zoom || 1.0) + 0.15);
    });

    btnZoomOut?.addEventListener("click", () => {
      const tab = getActiveTab();
      if (!tab || !tab.isPdf) return;
      handlePdfZoom((tab.zoom || 1.0) - 0.15);
    });

    btnZoomLevel?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (zoomMenu) {
        zoomMenu.classList.toggle("hidden");
      }
    });

    zoomMenu?.addEventListener("click", (e) => {
      e.stopPropagation();
      const option = e.target.closest(".pdf-zoom-menu-item");
      if (!option) return;

      const zoomTarget = option.dataset.zoom;
      if (zoomTarget === "fit") {
        handlePdfFitWidth();
      } else {
        const parsed = parseFloat(zoomTarget);
        if (!isNaN(parsed)) {
          handlePdfZoom(parsed);
        }
      }
      zoomMenu.classList.add("hidden");
    });

    document.addEventListener("click", (e) => {
      if (zoomMenu && !zoomMenu.classList.contains("hidden")) {
        if (!e.target.closest(".pdf-zoom-selector-wrapper")) {
          zoomMenu.classList.add("hidden");
        }
      }
    });

    if (viewportEl) {
      let scrollTimeout = null;
      viewportEl.addEventListener("scroll", () => {
        clearTimeout(scrollTimeout);
        scrollTimeout = setTimeout(() => {
          const tab = getActiveTab();
          if (!tab || !tab.isPdf) return;
          const pageWrappers = document.querySelectorAll('.pdf-page-wrapper');
          const vpRect = viewportEl.getBoundingClientRect();
          let closestPage = tab.currentPage || 1;
          let minDiff = Infinity;

          pageWrappers.forEach(pw => {
            const rect = pw.getBoundingClientRect();
            const diff = Math.abs(rect.top - vpRect.top - 20);
            if (diff < minDiff) {
              minDiff = diff;
              closestPage = parseInt(pw.dataset.pageNum, 10);
            }
          });

          if (closestPage !== tab.currentPage) {
            tab.currentPage = closestPage;
            updatePdfToolbarUI(tab);
          }
        }, 50);
      });

      viewportEl.addEventListener("wheel", (e) => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          const tab = getActiveTab();
          if (!tab || !tab.isPdf) return;

          const oldZoom = tab.zoom || 1.0;
          let factor;
          if (Math.abs(e.deltaY) < 25) {
            factor = Math.exp(-e.deltaY * 0.015);
          } else {
            factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
          }
          const newZoom = oldZoom * factor;
          handlePdfZoom(newZoom, e.clientX, e.clientY);
        }
      }, { passive: false });
    }

    // Keyboard navigation for PDF: Arrow keys, PageUp/Down, Home/End, Zoom shortcuts
    window.addEventListener('keydown', (e) => {
      const tab = getActiveTab();
      if (!tab || !tab.isPdf) return;

      // Don't intercept if user is typing in an input/textarea or if a modal is open
      const activeEl = document.activeElement;
      const tag = activeEl ? activeEl.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || (activeEl && activeEl.isContentEditable)) {
        return;
      }
      if (document.querySelector('.modal:not(.hidden)')) {
        return;
      }

      const viewport = document.getElementById("pdf-pages-viewport");
      if (!viewport) return;

      const isCmdOrCtrl = isMac ? e.metaKey : e.ctrlKey;

      if (isCmdOrCtrl && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        handlePdfZoom((tab.zoom || 1.0) + 0.15);
      } else if (isCmdOrCtrl && (e.key === '-' || e.key === '_')) {
        e.preventDefault();
        handlePdfZoom((tab.zoom || 1.0) - 0.15);
      } else if (isCmdOrCtrl && e.key === '0') {
        e.preventDefault();
        handlePdfZoom(1.0);
      } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault();
        goToNextPdfPage();
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        goToPrevPdfPage();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        viewport.scrollBy({ top: 120, behavior: 'smooth' });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        viewport.scrollBy({ top: -120, behavior: 'smooth' });
      } else if (e.key === 'Home') {
        e.preventDefault();
        goToPdfPage(1, true);
      } else if (e.key === 'End') {
        e.preventDefault();
        goToPdfPage(tab.totalPages || 1, true);
      }
    });
  }

  // ==========================================================================
  // ====== VISUAL MODE ENGINE (Obsidian-like Live Preview Single Field) =======
  // ==========================================================================

  const CODE_COPY_ICON = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>`;
  const CODE_CHECK_ICON = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>`;

  function escapeVeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function resolveImageSrc(src) {
    if (!src) return '';
    if (src.match(/^(?:[a-z]+:)?\/\//i) || src.startsWith('data:')) {
      return src;
    }
    if (typeof currentFilePath !== 'undefined' && currentFilePath) {
      try {
        const folder = path.dirname(currentFilePath);
        const absolutePath = path.resolve(folder, src);
        return 'file://' + absolutePath.replace(/\\/g, '/');
      } catch (_) {
        return src;
      }
    }
    return src;
  }

  function getImageSize(alt) {
    const altTrimmed = (alt || '').replace(/\u00A0/g, ' ').trim();
    const sizeDefs = [
      { name: 'small', percent: 25 },
      { name: 'medium', percent: 50 },
      { name: 'large', percent: 75 },
      { name: 'full', percent: 100 }
    ];
    for (const s of sizeDefs) {
      const bracketRegex = new RegExp(String.raw`\[\s*${s.name}\s*\]`, 'i');
      const pipeRegex = new RegExp(String.raw`\|\s*${s.name}\s*$`, 'i');
      const dashRegex = new RegExp(String.raw`\s+-\s+${s.name}\s*$`, 'i');
      const exactRegex = new RegExp(String.raw`^${s.name}$`, 'i');
      if (bracketRegex.test(altTrimmed) ||
          pipeRegex.test(altTrimmed) ||
          dashRegex.test(altTrimmed) ||
          exactRegex.test(altTrimmed)) {
        return s;
      }
    }
    return { name: 'full', percent: 100, isDefault: true };
  }

  function renderKatexDisplay(latex) {
    const trimmed = (latex || '').trim();
    const k = typeof getKatex === 'function' ? getKatex() : null;
    if (!k) return `<div class="katex-display-container">${escapeVeHtml(trimmed)}</div>`;
    try {
      const rendered = k.renderToString(trimmed, {
        displayMode: true,
        throwOnError: false,
        trust: isTrustedKatexCommand,
        output: 'html'
      });
      return `<div class="katex-display-container">${rendered}</div>`;
    } catch (_) {
      return `<div class="katex-display-container katex-error">${escapeVeHtml(trimmed)}</div>`;
    }
  }

  function renderKatexInline(latex) {
    const trimmed = (latex || '').trim();
    const k = typeof getKatex === 'function' ? getKatex() : null;
    if (!k) return escapeVeHtml(trimmed);
    try {
      return k.renderToString(trimmed, {
        displayMode: false,
        throwOnError: false,
        trust: isTrustedKatexCommand,
        output: 'html'
      });
    } catch (_) {
      return escapeVeHtml(trimmed);
    }
  }

  function parseMarkdownTableToHTML(tableLines) {
    if (!tableLines || tableLines.length < 2) return '';
    const parseRow = (line) => {
      return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
    };

    const headers = parseRow(tableLines[0]);
    let alignDefs = [];
    let startIndex = 1;
    if (tableLines.length >= 2 && /^\|?(\s*:?-+:?\s*\|?)+$/.test(tableLines[1].trim())) {
      const sepCells = parseRow(tableLines[1]);
      alignDefs = sepCells.map(c => {
        const left = c.startsWith(':');
        const right = c.endsWith(':');
        if (left && right) return 'center';
        if (right) return 'right';
        if (left) return 'left';
        return '';
      });
      startIndex = 2;
    }

    let html = '<table class="ve-table"><thead><tr>';
    headers.forEach((h, i) => {
      const align = alignDefs[i] ? ` align="${alignDefs[i]}"` : '';
      html += `<th${align}>${parseVeInline(h, 0, false, -1)}</th>`;
    });
    html += '</tr></thead><tbody>';

    for (let i = startIndex; i < tableLines.length; i++) {
      const cells = parseRow(tableLines[i]);
      html += '<tr>';
      headers.forEach((_, colIdx) => {
        const cellVal = cells[colIdx] || '';
        const align = alignDefs[colIdx] ? ` align="${alignDefs[colIdx]}"` : '';
        html += `<td${align}>${parseVeInline(cellVal, 0, false, -1)}</td>`;
      });
      html += '</tr>';
    }
    html += '</tbody></table>';
    return html;
  }

  function parseMarkdownBlocks(markdown) {
    if (typeof markdown !== 'string') markdown = '';
    const lines = markdown.split('\n');
    const blocks = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // 0. Doppia colonna (:::columns ... ||| ... :::)
      const columns = scanColumns(lines, i);
      if (columns) {
        blocks.push({ type: 'columns', raw: columns.raw, left: columns.left, right: columns.right });
        i = columns.next;
        continue;
      }

      // 1. Fenced Code Block (``` or ~~~)
      const codeMatch = line.match(/^(\s*)(```|~~~)(.*)$/);
      if (codeMatch) {
        const fence = codeMatch[2];
        const lang = codeMatch[3].trim();
        const codeLines = [line];
        i++;
        while (i < lines.length) {
          codeLines.push(lines[i]);
          if (lines[i].trim().startsWith(fence)) {
            i++;
            break;
          }
          i++;
        }
        blocks.push({
          type: 'code',
          lang: lang,
          raw: codeLines.join('\n'),
          lines: codeLines
        });
        continue;
      }

      // 2. Math Display Block ($$ ... $$)
      if (line.trim().startsWith('$$')) {
        const mathLines = [line];
        i++;
        if (!line.trim().slice(2).includes('$$')) {
          while (i < lines.length) {
            mathLines.push(lines[i]);
            if (lines[i].includes('$$')) {
              i++;
              break;
            }
            i++;
          }
        }
        blocks.push({
          type: 'math',
          raw: mathLines.join('\n'),
          lines: mathLines
        });
        continue;
      }

      // 2b. HTML Block (<div>, <p align>, <details>, <!-- -->, ...) dopo una riga vuota
      if (isVeHtmlBlockStart(line) && (i === 0 || lines[i - 1].trim() === '')) {
        const collected = collectVeHtmlBlock(lines, i);
        blocks.push({
          type: 'html',
          raw: collected.lines.join('\n'),
          lines: collected.lines
        });
        i = collected.next;
        continue;
      }

      // 3. Blockquotes: consecutive > lines
      if (line.match(/^(\s*)(>\s?)(.*)$/)) {
        const quoteLines = [line];
        i++;
        while (i < lines.length && lines[i].match(/^(\s*)(>\s?)(.*)$/)) {
          quoteLines.push(lines[i]);
          i++;
        }
        blocks.push({
          type: 'quote',
          raw: quoteLines.join('\n'),
          lines: quoteLines
        });
        continue;
      }

      // 4. Table Block (| ... |)
      if (line.trim().startsWith('|') && line.trim().endsWith('|') && line.trim().length > 2) {
        const tableLines = [line];
        i++;
        while (i < lines.length && lines[i].trim().startsWith('|') && lines[i].trim().endsWith('|')) {
          tableLines.push(lines[i]);
          i++;
        }
        if (tableLines.length >= 2 && /^\|?(\s*:?-+:?\s*\|?)+$/.test(tableLines[1].trim())) {
          blocks.push({
            type: 'table',
            raw: tableLines.join('\n'),
            lines: tableLines
          });
          continue;
        } else {
          for (const tl of tableLines) {
            blocks.push({ type: 'line', raw: tl });
          }
          continue;
        }
      }

      // 5. Regular line
      blocks.push({ type: 'line', raw: line });
      i++;
    }

    // Filter out single empty separator line adjacent to blocks so Visual Mode matches Preview
    const filtered = [];
    for (let k = 0; k < blocks.length; k++) {
      const b = blocks[k];
      if (b.type === 'line' && b.raw === '') {
        const nextIsBlock = k < blocks.length - 1 && blocks[k + 1].type !== 'line';
        const prevIsBlock = k > 0 && blocks[k - 1].type !== 'line';
        if (nextIsBlock || prevIsBlock) {
          continue;
        }
      }
      filtered.push(b);
    }

    return filtered;
  }

  // Immagine markdown: il testo alternativo può contenere [small], l'indirizzo può contenere (1)
  const VE_MD_IMAGE = String.raw`!\[(?:[^\[\]\n]|\[[^\[\]\n]*\])*\]\((?:[^()\n]|\([^()\n]*\))+\)`;

  function parseVeInline(text, lineOffset = 0, isLineActive = false, caretOffset = -1) {
    const tokenRegex = new RegExp(/(\*\*([^\*\n]+)\*\*)|(__([^_\n]+)__)|(~~([^~\n]+)~~)|(==([^=\n]+)==)|(`([^`\n]+)`)|(<u>([\s\S]*?)<\/u>)|(\[(?!!\[|<img\s)([^\]\n]+)\]\(([^)\n]+)\))|((?<!\*)\*([^\*\n]+)\*(?!\*))|((?<!_)_([^_\n]+)_(?!_))|(\$\$([^\$\n]+)\$\$)|((?<!\\|\$)\$([^\$\n]+)\$(?!\$))|(\[\[([^\]\|\n\r]+?)(?:\|([^\]\n\r]+?))?\]\])|(<(b|strong|i|em|s|del|strike|ins|mark|sub|sup|kbd|small|big|span|font|a|code|abbr|cite|q|var|samp|dfn|time|bdi)(\s[^<>]*)?>([\s\S]*?)<\/\28>)|(<(?:br|img|hr|wbr)(?:\s[^<>]*)?\/?>)/.source + `|(?<image>${VE_MD_IMAGE})|\\[(?<linkedImage>${VE_MD_IMAGE}|<img\\s[^<>]*>)\\]\\((?<imageLink>[^)\\n]+)\\)`, 'gi');

    let result = '';
    let lastIndex = 0;
    let match;

    while ((match = tokenRegex.exec(text)) !== null) {
      const matchStart = match.index;
      const matchEnd = match.index + match[0].length;

      if (matchStart > lastIndex) {
        result += escapeVeHtml(text.slice(lastIndex, matchStart));
      }

      const tokenStartInLine = lineOffset + matchStart;
      const tokenEndInLine = lineOffset + matchEnd;
      const isCaretInside = isLineActive && caretOffset >= tokenStartInLine && caretOffset <= tokenEndInLine;
      const delimClass = isCaretInside ? 've-delim' : 've-delim ve-hidden';

      if (match[1]) {
        const content = match[2];
        result += `<span class="ve-token ve-token-bold" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">**</span><strong>${parseVeInline(content, tokenStartInLine + 2, isLineActive, caretOffset)}</strong><span class="${delimClass}">**</span></span>`;
      } else if (match[3]) {
        const content = match[4];
        result += `<span class="ve-token ve-token-bold" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">__</span><strong>${parseVeInline(content, tokenStartInLine + 2, isLineActive, caretOffset)}</strong><span class="${delimClass}">__</span></span>`;
      } else if (match[5]) {
        const content = match[6];
        result += `<span class="ve-token ve-token-del" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">~~</span><del>${parseVeInline(content, tokenStartInLine + 2, isLineActive, caretOffset)}</del><span class="${delimClass}">~~</span></span>`;
      } else if (match[7]) {
        const content = match[8];
        result += `<span class="ve-token ve-token-mark" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">==</span><mark>${parseVeInline(content, tokenStartInLine + 2, isLineActive, caretOffset)}</mark><span class="${delimClass}">==</span></span>`;
      } else if (match[9]) {
        const content = match[10];
        result += `<span class="ve-token ve-token-code" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">\`</span><code>${escapeVeHtml(content)}</code><span class="${delimClass}">\`</span></span>`;
      } else if (match[11]) {
        const content = match[12];
        result += `<span class="ve-token ve-token-underline" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">&lt;u&gt;</span><u>${parseVeInline(content, tokenStartInLine + 3, isLineActive, caretOffset)}</u><span class="${delimClass}">&lt;/u&gt;</span></span>`;
      } else if (match[13]) {
        const linkText = match[14];
        const linkUrl = match[15];
        result += `<span class="ve-token ve-token-link" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">[</span><span class="ve-link-text">${escapeVeHtml(linkText)}</span><span class="${delimClass}">](<span class="ve-link-url">${escapeVeHtml(linkUrl)}</span>)</span></span>`;
      } else if (match[16]) {
        const content = match[17];
        result += `<span class="ve-token ve-token-italic" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">*</span><em>${parseVeInline(content, tokenStartInLine + 1, isLineActive, caretOffset)}</em><span class="${delimClass}">*</span></span>`;
      } else if (match[18]) {
        const content = match[19];
        result += `<span class="ve-token ve-token-italic" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">_</span><em>${parseVeInline(content, tokenStartInLine + 1, isLineActive, caretOffset)}</em><span class="${delimClass}">_</span></span>`;
      } else if (match[20] || match[22]) {
        const isDouble = !!match[20];
        const mathContent = isDouble ? match[21] : match[23];
        const delim = isDouble ? '$$' : '$';
        const rendered = renderKatexInline(mathContent);
        const rawClass = isCaretInside ? 've-math-raw' : 've-math-raw ve-hidden';
        const previewClass = isCaretInside ? 'katex-inline-container ve-hidden' : 'katex-inline-container';
        result += `<span class="ve-token ve-token-math" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">${delim}</span><span class="${previewClass}" data-ve-ui="true" contenteditable="false">${rendered}</span><span class="${rawClass}">${escapeVeHtml(mathContent)}</span><span class="${delimClass}">${delim}</span></span>`;
      } else if (match[24]) {
        const tagTarget = match[25].trim();
        const tagAlias = match[26] ? match[26].trim() : tagTarget;
        const display = tagAlias || tagTarget;
        result += `<span class="ve-token ve-token-wikilink" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">[[</span><span class="ve-link-text concept-tag-link" data-tag="${escapeVeHtml(tagTarget)}">${escapeVeHtml(display)}</span><span class="${delimClass}">]]</span></span>`;
      } else if (match[27]) {
        // Tag HTML inline con contenuto: <sup>..</sup>, <span style="..">..</span>, ...
        const tag = match[28].toLowerCase();
        const attrs = match[29] || '';
        const content = match[30];
        const openRaw = `<${match[28]}${attrs}>`;
        const closeRaw = `</${match[28]}>`;
        const openTag = buildVeInlineHtmlOpenTag(tag, attrs);
        result += `<span class="ve-token ve-token-html" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${delimClass}">${escapeVeHtml(openRaw)}</span>${openTag}${parseVeInline(content, tokenStartInLine + openRaw.length, isLineActive, caretOffset)}</${tag}><span class="${delimClass}">${escapeVeHtml(closeRaw)}</span></span>`;
      } else if (match.groups.image || match.groups.linkedImage || /^<img\s/i.test(match[31] || '')) {
        const source = match.groups.image || match.groups.linkedImage || match[31];
        const isTyping = isLineActive && caretOffset > tokenStartInLine && caretOffset < tokenEndInLine;
        result += buildVeImageToken(source, match.groups.imageLink, isTyping);
      } else if (match[31]) {
        // Tag HTML void: <br>, <hr>, <wbr>
        const rawTag = match[31];
        const rendered = renderVeVoidHtml(rawTag);
        const rawClass = isCaretInside ? 've-html-raw' : 've-html-raw ve-hidden';
        const previewClass = isCaretInside ? 've-html-inline-preview ve-hidden' : 've-html-inline-preview';
        result += `<span class="ve-token ve-token-html ve-token-html-void" data-ve-start="${tokenStartInLine}" data-ve-end="${tokenEndInLine}"><span class="${previewClass}" data-ve-ui="true" contenteditable="false">${rendered}</span><span class="${rawClass}">${escapeVeHtml(rawTag)}</span></span>`;
      }

      lastIndex = matchEnd;
    }

    if (lastIndex < text.length) {
      result += escapeVeHtml(text.slice(lastIndex));
    }
    return result;
  }

  const VE_CALLOUT_RE = /^\s*\[!\s*([A-Za-z0-9_\-]+(?:\s+[A-Za-z0-9_\-]+)*)\s*:?\s*(?:#([0-9a-fA-F]{3,8}))?\s*\]/i;

  // Colora il riquadro di un blockquote in visual mode se la prima riga è un callout
  function applyVisualCalloutStyles(bq) {
    if (!bq) return;
    const first = bq.querySelector('.ve-line');
    const raw = first ? getLineRawText(first).replace(/^\s*>\s?/, '') : '';
    const m = raw.match(VE_CALLOUT_RE);
    if (m) {
      const color = getCalloutColor(m[1].trim(), m[2]);
      bq.classList.add('ve-callout');
      bq.style.setProperty('--callout-color', color);
      bq.style.setProperty('--callout-bg', hexToRgba(color, 0.05));
      bq.style.setProperty('--callout-border', hexToRgba(color, 0.22));
    } else if (bq.classList.contains('ve-callout')) {
      bq.classList.remove('ve-callout');
      bq.style.removeProperty('--callout-color');
      bq.style.removeProperty('--callout-bg');
      bq.style.removeProperty('--callout-border');
    }
  }

  function refreshVisualCallouts(root) {
    if (!root) return;
    root.querySelectorAll('blockquote.ve-blockquote-block').forEach(applyVisualCalloutStyles);
  }

  function isCaretOnEdgeVisualRow(lineEl, edge) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return true;
    const rects = sel.getRangeAt(0).getClientRects();
    const caretRect = rects.length ? rects[0] : null;
    if (!caretRect || (caretRect.top === 0 && caretRect.bottom === 0)) return true;
    const lineRect = lineEl.getBoundingClientRect();
    const lh = Math.max(caretRect.height, 12);
    return edge === 'bottom' ? caretRect.bottom + lh / 2 > lineRect.bottom : caretRect.top - lh / 2 < lineRect.top;
  }

  // Frecce su/giù da una riga adiacente a una tabella: entra nella tabella
  function handleVeArrowIntoTable(e) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return false;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
    const sel = window.getSelection();
    if (!sel || !sel.isCollapsed || !sel.anchorNode) return false;
    const lineEl = getLineFromNode(sel.anchorNode);
    if (!lineEl || lineEl.classList.contains('ve-cell') || lineEl.closest('.ve-block')) return false;
    const outer = isVeContainer(lineEl.parentElement) ? lineEl : lineEl.closest('blockquote.ve-blockquote-block');
    if (!outer || !isVeContainer(outer.parentElement)) return false;
    if (outer !== lineEl) {
      const inner = outer.querySelectorAll('.ve-line');
      const edgeLine = e.key === 'ArrowDown' ? inner[inner.length - 1] : inner[0];
      if (edgeLine !== lineEl) return false;
    }
    const sibling = e.key === 'ArrowDown' ? outer.nextElementSibling : outer.previousElementSibling;
    const isColumns = !!sibling && sibling.classList.contains('ve-columns');
    if (!sibling || !(isColumns || sibling.classList.contains('ve-table-block'))) return false;
    if (!isCaretOnEdgeVisualRow(lineEl, e.key === 'ArrowDown' ? 'bottom' : 'top')) return false;
    e.preventDefault();
    e.stopPropagation();
    if (isColumns) {
      const column = sibling.querySelector('.ve-column');
      if (e.key === 'ArrowDown') focusVeColumnEdge(column, 'start');
      else focusVeColumnEdge(column, 'end');
      return true;
    }
    const cells = sibling.querySelectorAll('.ve-cell');
    if (e.key === 'ArrowDown') {
      focusVeLineAt(cells[0], 0);
    } else {
      const rows = sibling.querySelector('table').rows;
      const lastRowFirst = rows[rows.length - 1].querySelector('.ve-cell');
      focusVeLineAt(lastRowFirst || cells[cells.length - 1], 0);
    }
    return true;
  }

  function parseVeLine(rawLine, isLineActive = false, caretOffset = -1) {
    if (rawLine === '') {
      return { className: 've-line', html: '<br>' };
    }

    // Heading: # Title
    const headingMatch = rawLine.match(/^(\s*)(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const indent = headingMatch[1];
      const hashes = headingMatch[2];
      const level = hashes.length;
      const content = headingMatch[3];
      const marker = indent + hashes + ' ';
      const delimClass = isLineActive ? 've-delim ve-heading-marker' : 've-delim ve-heading-marker ve-hidden';
      const innerHtml = `<span class="${delimClass}">${escapeVeHtml(marker)}</span>${parseVeInline(content, marker.length, isLineActive, caretOffset)}`;
      return { className: `ve-line ve-h${level}`, html: innerHtml };
    }

    // Horizontal rule: ---, ***, ___
    const hrMatch = rawLine.match(/^(\s*)(-{3,}|\*{3,}|_{3,})\s*$/);
    if (hrMatch) {
      const delimClass = isLineActive ? 've-delim ve-hr-marker' : 've-delim ve-hr-marker ve-hidden';
      const innerHtml = `<span class="${delimClass}">${escapeVeHtml(rawLine)}</span><hr class="ve-hr" data-ve-ui="true">`;
      return { className: 've-line ve-hr-line', html: innerHtml };
    }

    // Blockquote: > quote (Stile identico a preview)
    const quoteMatch = rawLine.match(/^(\s*)(>\s?)(.*)$/);
    if (quoteMatch) {
      const indent = quoteMatch[1];
      const marker = indent + quoteMatch[2];
      const content = quoteMatch[3];
      const delimClass = isLineActive ? 've-delim ve-quote-marker' : 've-delim ve-quote-marker ve-hidden';
      const calloutMatch = content.match(VE_CALLOUT_RE);
      if (calloutMatch) {
        // Callout: > [!NOTE] / [!WARNING] / [!TAG:#hex] -> intestazione con icona (sorgente visibile solo sulla riga attiva)
        const tagRaw = calloutMatch[0];
        const tagName = calloutMatch[1].trim();
        const color = getCalloutColor(tagName, calloutMatch[2]);
        const tagClass = isLineActive ? 've-delim ve-callout-tag' : 've-delim ve-callout-tag ve-hidden';
        const headerClass = isLineActive ? 've-callout-header ve-hidden' : 've-callout-header';
        const headerHtml = `<span class="${headerClass}" data-ve-ui="true" contenteditable="false" style="color:${color}"><span class="callout-icon">${getCalloutIconSvg(tagName)}</span><span class="callout-title">${escapeVeHtml(tagName)}</span></span>`;
        const rest = content.slice(tagRaw.length);
        const innerHtml = `<span class="${delimClass}">${escapeVeHtml(marker)}</span><span class="${tagClass}">${escapeVeHtml(tagRaw)}</span>${headerHtml}${parseVeInline(rest, marker.length + tagRaw.length, isLineActive, caretOffset)}`;
        return { className: 've-line ve-quote-line ve-callout-line', html: innerHtml };
      }
      const innerHtml = `<span class="${delimClass}">${escapeVeHtml(marker)}</span>${parseVeInline(content, marker.length, isLineActive, caretOffset)}`;
      return { className: 've-line ve-quote-line', html: innerHtml };
    }

    // Task list: - [ ] or - [x]
    const taskMatch = rawLine.match(/^(\s*)([-*+])\s+\[([ xX])\]\s*(.*)$/);
    if (taskMatch) {
      const indent = taskMatch[1];
      const bullet = taskMatch[2];
      const checkState = taskMatch[3];
      const checked = checkState.toLowerCase() === 'x';
      const content = taskMatch[4];
      const marker = indent + bullet + ' [' + checkState + '] ';
      const delimClass = isLineActive ? 've-delim ve-task-marker' : 've-delim ve-task-marker ve-hidden';
      const indentCount = indent.length;
      const indentClass = indentCount > 0 ? ` ve-indent-${Math.min(4, Math.floor(indentCount / 2))}` : '';
      const checkboxHtml = `<input type="checkbox" class="ve-task-checkbox" data-ve-ui="true" ${checked ? 'checked' : ''}>`;
      const innerHtml = `${checkboxHtml}<span class="${delimClass}">${escapeVeHtml(marker)}</span>${parseVeInline(content, marker.length, isLineActive, caretOffset)}`;
      return { className: `ve-line ve-task${checked ? ' ve-task-done' : ''}${indentClass}`, html: innerHtml };
    }

    // Bullet list: - item (con supporto per sottoliste indentate)
    const bulletMatch = rawLine.match(/^(\s*)([-*+])\s+(.*)$/);
    if (bulletMatch) {
      const indent = bulletMatch[1];
      const bullet = bulletMatch[2];
      const content = bulletMatch[3];
      const marker = indent + bullet + ' ';
      const delimClass = isLineActive ? 've-delim ve-bullet-marker' : 've-delim ve-bullet-marker ve-hidden';
      const indentCount = indent.length;
      const dotChar = indentCount >= 4 ? '▪ ' : (indentCount >= 2 ? '◦ ' : '• ');
      const dotHtml = `<span class="ve-bullet-dot" data-ve-ui="true">${dotChar}</span>`;
      const innerHtml = `${dotHtml}<span class="${delimClass}">${escapeVeHtml(marker)}</span>${parseVeInline(content, marker.length, isLineActive, caretOffset)}`;
      const indentClass = indentCount > 0 ? ` ve-indent-${Math.min(4, Math.floor(indentCount / 2))}` : '';
      return { className: `ve-line ve-list-bullet${indentClass}`, html: innerHtml };
    }

    // Numbered list: 1. item
    const numMatch = rawLine.match(/^(\s*)(\d+\.)\s+(.*)$/);
    if (numMatch) {
      const indent = numMatch[1];
      const num = numMatch[2];
      const content = numMatch[3];
      const marker = indent + num + ' ';
      const delimClass = isLineActive ? 've-delim ve-number-marker' : 've-delim ve-number-marker ve-hidden';
      const indentCount = indent.length;
      const indentClass = indentCount > 0 ? ` ve-indent-${Math.min(4, Math.floor(indentCount / 2))}` : '';
      const numHtml = `<span class="ve-number-label" data-ve-ui="true">${escapeVeHtml(num)} </span>`;
      const innerHtml = `${numHtml}<span class="${delimClass}">${escapeVeHtml(marker)}</span>${parseVeInline(content, marker.length, isLineActive, caretOffset)}`;
      return { className: `ve-line ve-list-number${indentClass}`, html: innerHtml };
    }

    // Code fence line
    const fenceMatch = rawLine.match(/^(\s*)(```|~~~)(.*)$/);
    if (fenceMatch) {
      return { className: 've-line ve-code-line ve-code-fence', html: `<span class="ve-delim">${escapeVeHtml(rawLine)}</span>` };
    }

    // Standard line
    return { className: 've-line', html: parseVeInline(rawLine, 0, isLineActive, caretOffset) };
  }

  function createCodeBlockElement(block) {
    const div = document.createElement('div');
    div.className = 've-block ve-code-block';
    div.setAttribute('data-ve-block', 'code');
    div.setAttribute('data-ve-raw', block.raw);
    div.setAttribute('contenteditable', 'false');

    const lang = block.lang || '';
    const codeLines = block.lines.slice(1, block.lines.length - 1);
    const codeBody = codeLines.join('\n');
    const highlighted = typeof getCachedHighlightedCode === 'function' ? getCachedHighlightedCode(codeBody, lang) : escapeVeHtml(codeBody);

    // Stile pulito identico a #preview pre, senza blocchi/header vuoti sopra (stringa inline senza newlines per pre-wrap)
    div.innerHTML = `<div class="ve-code-preview" data-ve-ui="true"><pre class="hljs"><code class="language-${escapeVeHtml(lang)}">${highlighted}</code><button class="code-copy-btn" type="button" title="Copia codice">${CODE_COPY_ICON}</button></pre></div>`;
    return div;
  }

  function createMathBlockElement(block) {
    const div = document.createElement('div');
    div.className = 've-block ve-math-block';
    div.setAttribute('data-ve-block', 'math');
    div.setAttribute('data-ve-raw', block.raw);
    div.setAttribute('contenteditable', 'false');

    let mathBody = '';
    if (block.lines.length === 1) {
      mathBody = block.lines[0].trim().replace(/^\$\$/, '').replace(/\$\$$/, '').trim();
    } else {
      const mathLines = block.lines.slice(1, block.lines.length - 1);
      mathBody = mathLines.join('\n');
    }

    const trimmedBody = (mathBody || '').trim();
    if (!trimmedBody) {
      div.innerHTML = `<div class="ve-math-preview ve-math-empty" data-ve-ui="true"><span class="ve-math-empty-dollars">$$\n$$</span></div>`;
    } else {
      div.innerHTML = `<div class="ve-math-preview" data-ve-ui="true">${renderKatexDisplay(mathBody)}</div>`;
    }
    return div;
  }

  // ===== HTML IN VISUAL MODE =====
  // Blocchi HTML (div, p, details, center, ...) renderizzati come anteprima, editabili al click;
  // tag inline (<b>, <sup>, <span style>, <br>, <img>, ...) renderizzati dentro la riga.
  const VE_HTML_BLOCK_TAGS = 'address|article|aside|blockquote|center|details|dialog|div|dl|dt|dd|fieldset|figure|figcaption|footer|form|h[1-6]|header|hr|iframe|li|main|nav|ol|p|picture|pre|section|summary|table|thead|tbody|tr|td|th|ul|video|audio|style|script|textarea';
  const VE_HTML_BLOCK_START_RE = new RegExp(`^ {0,3}(?:<!--|<\\/?(?:${VE_HTML_BLOCK_TAGS})(?=[\\s/>]|$))`, 'i');

  function isVeHtmlBlockStart(line) {
    return VE_HTML_BLOCK_START_RE.test(line || '');
  }

  // Raccoglie le righe di un blocco HTML a partire da lines[start]. Ritorna l'indice dopo il blocco.
  function collectVeHtmlBlock(lines, start) {
    const first = lines[start] || '';
    const collected = [first];
    let i = start + 1;
    const rawEnd = first.match(/^ {0,3}<(pre|script|style|textarea)(?=[\s>]|$)/i);
    if (/^ {0,3}<!--/.test(first)) {
      if (first.indexOf('-->') !== -1) return { lines: collected, next: i };
      while (i < lines.length) {
        collected.push(lines[i]);
        i++;
        if (lines[i - 1].indexOf('-->') !== -1) break;
      }
      return { lines: collected, next: i };
    }
    if (rawEnd) {
      const closeRe = new RegExp(`</${rawEnd[1]}>`, 'i');
      if (closeRe.test(first)) return { lines: collected, next: i };
      while (i < lines.length) {
        collected.push(lines[i]);
        i++;
        if (closeRe.test(lines[i - 1])) break;
      }
      return { lines: collected, next: i };
    }
    while (i < lines.length && lines[i].trim() !== '') {
      collected.push(lines[i]);
      i++;
    }
    // Tag contenitore non ancora chiuso (es. <details> con righe vuote dentro):
    // prosegui oltre le righe vuote fino alla chiusura corrispondente
    const openMatch = first.match(/^ {0,3}<([a-z][a-z0-9]*)(?=[\s>]|$)/i);
    if (openMatch) {
      const tag = openMatch[1].toLowerCase();
      const openRe = new RegExp(`<${tag}(?=[\\s>/]|$)`, 'gi');
      const closeRe = new RegExp(`</${tag}\\s*>`, 'gi');
      const depthOf = (arr) => arr.reduce((d, l) => d + (l.match(openRe) || []).length - (l.match(closeRe) || []).length, 0);
      let depth = depthOf(collected);
      if (depth > 0) {
        let j = i;
        const extra = [];
        while (j < lines.length && depth > 0) {
          extra.push(lines[j]);
          depth += (lines[j].match(openRe) || []).length - (lines[j].match(closeRe) || []).length;
          j++;
        }
        if (depth <= 0) {
          return { lines: collected.concat(extra), next: j };
        }
      }
    }
    return { lines: collected, next: i };
  }

  // Rimuove script, handler on* e URL javascript: dall'HTML renderizzato nell'editor
  function sanitizeVeHtmlFragment(root) {
    root.querySelectorAll('script, style, object, embed, base, meta, link').forEach(n => n.remove());
    root.querySelectorAll('*').forEach(el => {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = (attr.value || '').trim().toLowerCase();
        if (name.startsWith('on') || ((name === 'href' || name === 'src' || name === 'xlink:href' || name === 'action') && val.startsWith('javascript:'))) {
          el.removeAttribute(attr.name);
        }
      }
      if (el.tagName === 'IMG') {
        const src = el.getAttribute('src');
        if (src) el.setAttribute('src', resolveImageSrc(src));
        el.setAttribute('draggable', 'false');
      }
      if (el.tagName === 'A') el.setAttribute('tabindex', '-1');
    });
  }

  function renderVeHtmlToString(raw) {
    let html = '';
    try {
      const prepared = typeof processMath === 'function' ? processMath(raw || '') : (raw || '');
      html = (typeof marked !== 'undefined' && marked.parse) ? marked.parse(prepared) : prepared;
    } catch (_) {
      html = raw || '';
    }
    const tpl = document.createElement('template');
    tpl.innerHTML = sanitizeHtml(html);
    sanitizeVeHtmlFragment(tpl.content);
    const wrapper = document.createElement('div');
    wrapper.appendChild(tpl.content);
    return wrapper.innerHTML;
  }

  // ===== IMMAGINI RIDIMENSIONABILI =====
  // Ogni immagine, markdown o HTML, è una ".ve-img-frame": un clic la seleziona, gli angoli la
  // ridimensionano, il codice non si vede mai. Una markdown resta tale finché non la si ridimensiona
  // a mano o la si allinea; allora diventa <img width="..."> nello stesso punto.
  const VE_IMG_TAG = /<img\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;

  // <div align="..."> (o <p>) con una sola immagine: l'unica forma che si può allineare
  function parseVeImageBlock(raw) {
    if (!/^\s*<(div|p)\b[^>]*>\s*<img\b[^>]*>\s*<\/\1>\s*$/i.test(raw || '')) return null;
    const tpl = document.createElement('template');
    tpl.innerHTML = raw;
    const wrapper = tpl.content.firstElementChild;
    const img = wrapper && wrapper.firstElementChild;
    if (!img || img.tagName !== 'IMG' || !img.getAttribute('src')) return null;
    const align = (wrapper.getAttribute('align') || '').toLowerCase();
    return { wrapper, img, align: ['left', 'right'].includes(align) ? align : 'center' };
  }

  function serializeVeImageBlock({ wrapper, img }) {
    const tag = wrapper.tagName.toLowerCase();
    const open = wrapper.cloneNode(false).outerHTML.replace(`</${tag}>`, '');
    return `${open}\n  ${img.outerHTML}\n</${tag}>`;
  }

  function buildVeImageBlockRaw(src, alt) {
    return `<div align="center">\n  <img src="${escapeVeHtml(src)}" alt="${escapeVeHtml(alt)}">\n</div>`;
  }

  function stripImageSizeTag(alt) {
    const names = 'small|medium|large|full';
    return alt
      .replace(new RegExp(`\\[\\s*(?:${names})\\s*\\]`, 'ig'), '')
      .replace(new RegExp(`(?:\\|\\s*|\\s+-\\s+|^)(?:${names})\\s*$`, 'i'), '')
      .trim();
  }

  // Sorgente markdown o <img ...> -> elemento <img> equivalente
  function veImageFromSource(source) {
    const tpl = document.createElement('template');
    if (!source.startsWith('!')) {
      tpl.innerHTML = source;
      return tpl.content.querySelector('img');
    }
    const [, alt, target] = source.match(/^!\[(.*)\]\((.*)\)$/);
    const [, url, title] = target.trim().match(/^(.*?)(?:\s+["'](.*)["'])?$/);
    tpl.innerHTML = '<img>';
    const img = tpl.content.firstChild;
    img.setAttribute('src', url.replace(/^<(.*)>$/, '$1'));
    img.setAttribute('alt', stripImageSizeTag(alt));
    if (title) img.setAttribute('title', title);
    const size = getImageSize(alt);
    if (!size.isDefault) img.setAttribute('width', `${size.percent}%`);
    return img;
  }

  function buildVeImageFrame(img) {
    const tpl = document.createElement('template');
    tpl.innerHTML = sanitizeHtml(img.outerHTML);
    sanitizeVeHtmlFragment(tpl.content);
    const clean = tpl.content.querySelector('img') || document.createElement('img');
    clean.setAttribute('draggable', 'false');
    const frame = document.createElement('span');
    frame.className = 've-img-frame';
    // Una larghezza in percentuale si riferisce al contenitore, non alla cornice
    const percent = [clean.style.width, clean.getAttribute('width')].find(w => /^\s*[\d.]+%\s*$/.test(w || ''));
    if (percent) {
      frame.style.width = percent.trim();
      clean.removeAttribute('width');
      clean.style.width = '100%';
    }
    frame.appendChild(clean);
    if (isBadgeImage(img.getAttribute('src'), img.getAttribute('alt'))) {
      frame.classList.add('ve-img-badge');
    } else {
      ['nw', 'ne', 'sw', 'se'].forEach(corner => {
        const handle = document.createElement('span');
        handle.className = `ve-img-handle ve-img-handle-${corner}`;
        handle.dataset.corner = corner;
        frame.appendChild(handle);
      });
    }
    return frame;
  }

  // Immagine dentro una riga. Il sorgente resta nel DOM, nascosto: si vede solo mentre lo si digita
  function buildVeImageToken(source, link, isTyping) {
    const img = veImageFromSource(source);
    const frame = buildVeImageFrame(img);
    const view = frame.classList.contains('ve-img-badge') ? 've-img-inline' : 've-img-align';
    const part = (cls, text) => text ? `<span class="${cls}">${escapeVeHtml(text)}</span>` : '';
    return `<span class="ve-token ve-token-image${isTyping ? ' ve-image-typing' : ''}">` +
      part('ve-img-link', link && '[') + part('ve-img-source', source) + part('ve-img-link', link && `](${link})`) +
      `<span class="${view}" data-align="center" data-ve-ui="true" contenteditable="false">${frame.outerHTML}</span></span>`;
  }

  // Dove si trova l'immagine e qual è il suo sorgente
  function locateVeImage(frame) {
    const blockEl = frame.closest('.ve-html-block');
    if (blockEl) {
      const raw = blockEl.getAttribute('data-ve-raw');
      const index = Array.from(blockEl.querySelectorAll('.ve-img-frame')).indexOf(frame);
      const found = Array.from(raw.matchAll(VE_IMG_TAG))[index];
      return found ? { blockEl, raw, index, start: found.index, source: found[0] } : null;
    }
    const token = frame.closest('.ve-token-image');
    const lineEl = token && getLineFromNode(token);
    if (!lineEl) return null;
    const offsetOf = (node) => {
      const range = document.createRange();
      range.setStart(lineEl, 0);
      range.setEndBefore(node);
      const holder = document.createElement('div');
      holder.appendChild(range.cloneContents());
      return getLineRawText(holder).length;
    };
    const sourceEl = token.querySelector('.ve-img-source');
    const tokenStart = offsetOf(token);
    return {
      lineEl, token, raw: getLineRawText(lineEl),
      index: Array.from(lineEl.querySelectorAll('.ve-img-frame')).indexOf(frame),
      start: offsetOf(sourceEl), source: sourceEl.textContent,
      tokenStart, tokenEnd: tokenStart + getLineRawText(token).length
    };
  }

  function setVeImageBlockRaw(blockEl, raw) {
    blockEl.setAttribute('data-ve-raw', raw);
    blockEl.innerHTML = `<div class="ve-html-preview" data-ve-ui="true">${buildVeHtmlPreviewInner(raw)}</div>`;
  }

  // Sostituisce il sorgente dell'immagine e ritorna la sua nuova cornice
  function replaceVeImageSource(frame, source) {
    const at = locateVeImage(frame);
    if (!at) return null;
    const raw = at.raw.slice(0, at.start) + source + at.raw.slice(at.start + at.source.length);
    if (at.blockEl) setVeImageBlockRaw(at.blockEl, raw);
    else renderVeLine(at.lineEl, raw, false, -1);
    syncVisualModeToEditor();
    saveVisualSnapshotImmediate();
    return (at.blockEl || at.lineEl).querySelectorAll('.ve-img-frame')[at.index] || null;
  }

  function setVeImageWidth(frame, width) {
    const at = locateVeImage(frame);
    if (!at) return null;
    const img = veImageFromSource(at.source);
    img.removeAttribute('height');
    img.style.removeProperty('width');
    img.style.removeProperty('height');
    if (!img.getAttribute('style')) img.removeAttribute('style');
    if (width) img.setAttribute('width', width);
    else img.removeAttribute('width');
    return replaceVeImageSource(frame, img.outerHTML);
  }

  // Dimensione dal menu: per le markdown è un tag nel testo alternativo, es. ![foto [small]](foto.png)
  function setVeImageSize(frame, size) {
    const at = locateVeImage(frame);
    if (!at) return null;
    if (!at.source.startsWith('!')) return setVeImageWidth(frame, size ? `${size.percent}%` : '');
    const [, alt, target] = at.source.match(/^!\[(.*)\]\((.*)\)$/);
    return replaceVeImageSource(frame, `![${`${stripImageSizeTag(alt)}${size ? ` [${size.name}]` : ''}`.trim()}](${target})`);
  }

  // Allineamento attuale, o null se l'immagine sta in mezzo ad altro contenuto
  function getVeImageAlign(frame) {
    const at = locateVeImage(frame);
    if (!at || frame.classList.contains('ve-img-badge')) return null;
    if (at.blockEl) return parseVeImageBlock(at.raw)?.align || null;
    return isVeContainer(at.lineEl.parentElement) && at.raw.trim() === at.source ? 'center' : null;
  }

  function setVeImageAlign(frame, align) {
    const at = locateVeImage(frame);
    let blockEl = at.blockEl;
    if (blockEl) {
      const parsed = parseVeImageBlock(at.raw);
      parsed.wrapper.setAttribute('align', align);
      setVeImageBlockRaw(blockEl, serializeVeImageBlock(parsed));
    } else {
      if (align === 'center') return frame;
      deselectVeImage();
      const raw = `<div align="${align}">\n  ${veImageFromSource(at.source).outerHTML}\n</div>`;
      blockEl = createHtmlBlockElement({ type: 'html', raw });
      at.lineEl.replaceWith(blockEl);
      if (!blockEl.nextElementSibling) blockEl.after(createEmptyVeLine());
    }
    syncVisualModeToEditor();
    saveVisualSnapshotImmediate();
    return blockEl.querySelector('.ve-img-frame');
  }

  let selectedVeImage = null;

  function deselectVeImage() {
    if (selectedVeImage) selectedVeImage.classList.remove('ve-img-selected');
    selectedVeImage = null;
    if (visualEditor) visualEditor.classList.remove('ve-image-selected');
  }

  function isVeImageAlone(at) {
    return !!at.blockEl || (isVeContainer(at.lineEl.parentElement) && getLineRawText(at.token) === at.raw.trim());
  }

  // Scrivendo con un'immagine selezionata si continua sotto, su una riga vuota
  function openVeLineAfterImage(frame) {
    const at = locateVeImage(frame);
    if (!at || !isVeImageAlone(at)) return false;
    const host = at.blockEl || at.lineEl;
    let next = host.nextElementSibling;
    if (!next || !next.classList.contains('ve-line') || getLineRawText(next) !== '') {
      next = createEmptyVeLine();
      host.after(next);
    }
    focusVeLineAt(next, 0);
    return true;
  }

  function selectVeImage(frame) {
    if (currentActiveBlockEl) deactivateBlockEditor(currentActiveBlockEl);
    deselectVeImage();
    const at = frame && locateVeImage(frame);
    if (!at) return;
    selectedVeImage = frame;
    frame.classList.add('ve-img-selected');
    // Il cursore (nascosto) va subito dopo l'immagine: scrivendo si continua da lì
    const alone = isVeImageAlone(at);
    const next = alone ? (at.blockEl || at.lineEl).nextElementSibling : at.lineEl;
    if (next && next.classList.contains('ve-line')) {
      if (lastActiveLineEl && lastActiveLineEl !== next) foldLineDelimiters(lastActiveLineEl);
      (next.closest('[contenteditable="true"]') || visualEditor).focus({ preventScroll: true });
      setCaretOffsetInLine(next, alone ? 0 : at.tokenEnd);
      lastActiveLineEl = next;
    }
    visualEditor.classList.add('ve-image-selected');
  }

  function deleteVeImage(frame) {
    const at = locateVeImage(frame);
    deselectVeImage();
    if (!at) return;
    let caretLine = at.lineEl;
    let caretOffset = at.tokenStart;
    if (at.lineEl) {
      renderVeLine(at.lineEl, at.raw.slice(0, at.tokenStart) + at.raw.slice(at.tokenEnd), true, at.tokenStart);
    } else {
      const raw = at.raw.slice(0, at.start) + at.raw.slice(at.start + at.source.length);
      const rest = document.createElement('template');
      rest.innerHTML = raw;
      if (rest.content.textContent.trim() || rest.content.querySelector('img, video, audio, iframe, svg, table, hr')) {
        setVeImageBlockRaw(at.blockEl, raw.replace(/\n[ \t]*(?=\n)/g, ''));
      } else {
        // Lascia una riga vuota: senza, i paragrafi sopra e sotto si unirebbero
        caretLine = createEmptyVeLine();
        caretOffset = 0;
        at.blockEl.replaceWith(caretLine);
      }
    }
    syncVisualModeToEditor();
    saveVisualSnapshotImmediate();
    if (caretLine) focusVeLineAt(caretLine, caretOffset);
  }

  // Immagine attaccata al cursore, dal lato in cui agirebbe Backspace o Canc
  function findVeImageAtCaret(key) {
    const sel = window.getSelection();
    if (!sel || !sel.isCollapsed || !sel.anchorNode) return null;
    const lineEl = getLineFromNode(sel.anchorNode);
    if (!lineEl || !visualEditor.contains(lineEl) || lineEl.closest('.ve-block.ve-active')) return null;
    const back = key === 'Backspace';
    const offset = getCaretOffsetInLine(lineEl);
    for (const frame of lineEl.querySelectorAll('.ve-token-image:not(.ve-image-typing) .ve-img-frame')) {
      const at = locateVeImage(frame);
      if (at && offset === (back ? at.tokenEnd : at.tokenStart)) return frame;
    }
    if (!isVeContainer(lineEl.parentElement) || offset !== (back ? 0 : getLineRawText(lineEl).length)) return null;
    const sibling = back ? lineEl.previousElementSibling : lineEl.nextElementSibling;
    if (!sibling || !sibling.classList.contains('ve-html-block') || sibling.textContent.trim()) return null;
    const frames = sibling.querySelectorAll('.ve-img-frame');
    return frames[back ? frames.length - 1 : 0] || null;
  }

  // Inserisce l'immagine incollata come blocco HTML centrato, dopo la riga indicata
  function insertVeImageBlock(src, alt, lineEl) {
    const blockEl = createHtmlBlockElement({ type: 'html', raw: buildVeImageBlockRaw(src, alt) });
    let anchor = lineEl && visualEditor.contains(lineEl) ? lineEl : visualEditor.lastElementChild;
    while (anchor && !isVeContainer(anchor.parentElement)) anchor = anchor.parentElement;
    if (!anchor) {
      visualEditor.appendChild(blockEl);
    } else {
      anchor.after(blockEl);
      if (anchor.classList.contains('ve-line') && getLineRawText(anchor).trim() === '') anchor.remove();
    }
    if (!blockEl.nextElementSibling || !blockEl.nextElementSibling.classList.contains('ve-line')) {
      blockEl.after(createEmptyVeLine());
    }
    syncVisualModeToEditor();
    selectVeImage(blockEl.querySelector('.ve-img-frame'));
    saveVisualSnapshotImmediate();
    const img = blockEl.querySelector('img');
    const reveal = () => blockEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
    if (img && !img.complete) img.addEventListener('load', reveal, { once: true });
    else reveal();
  }

  // Attaccato a un'immagine il browser sposta altrove il testo digitato, o lo perde (celle):
  // lo si inserisce nel sorgente della riga
  function insertTextBesideVeImage(text) {
    if (!text || text.includes('\n')) return false;
    const at = ['Backspace', 'Delete'].map(findVeImageAtCaret).map(f => f && locateVeImage(f)).find(a => a && a.lineEl);
    if (!at) return false;
    const offset = getCaretOffsetInLine(at.lineEl);
    renderVeLine(at.lineEl, at.raw.slice(0, offset) + text + at.raw.slice(offset), true, offset + text.length);
    setCaretOffsetInLine(at.lineEl, offset + text.length);
    syncVisualModeToEditor();
    recordVisualChange(true);
    return true;
  }

  function startVeImageResize(e, handle) {
    const frame = handle.closest('.ve-img-frame');
    const img = frame.querySelector('img');
    const box = frame.closest('td, th') ? frame.closest('.ve-table-block') : frame.closest('.ve-img-align, .ve-html-preview');
    if (!img || !box) return;
    e.preventDefault();
    e.stopPropagation();
    selectVeImage(frame);

    const startX = e.clientX;
    const startWidth = img.getBoundingClientRect().width;
    const maxWidth = box.clientWidth;
    const direction = handle.dataset.corner.endsWith('e') ? 1 : -1;
    // Centrata, l'immagine cresce da entrambi i lati: raddoppiando, l'angolo resta sotto il puntatore
    const factor = box.dataset.align === 'center' ? 2 : 1;
    const initial = { frame: frame.style.width, img: img.style.width };
    let width = Math.round(startWidth);

    const onMove = (ev) => {
      width = Math.round(Math.max(40, Math.min(maxWidth, startWidth + (ev.clientX - startX) * direction * factor)));
      frame.style.width = '';
      img.style.height = 'auto';
      img.style.width = `${width}px`;
    };
    const finish = (ev) => {
      handle.removeEventListener('pointermove', onMove);
      ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => handle.removeEventListener(type, finish));
      frame.classList.remove('ve-img-resizing');
      if (ev.type !== 'pointercancel' && width !== Math.round(startWidth)) {
        selectVeImage(setVeImageWidth(frame, String(width)));
        return;
      }
      frame.style.width = initial.frame;
      img.style.width = initial.img;
      img.style.height = '';
    };
    frame.classList.add('ve-img-resizing');
    handle.setPointerCapture(e.pointerId);
    handle.addEventListener('pointermove', onMove);
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => handle.addEventListener(type, finish));
  }

  if (visualEditor) {
    visualEditor.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const handle = e.target.closest('.ve-img-handle');
      if (handle) startVeImageResize(e, handle);
    });
    // Evita che il clic sull'immagine sposti il cursore o avvii il trascinamento nativo
    visualEditor.addEventListener('mousedown', (e) => {
      if (e.target.closest('.ve-img-frame')) e.preventDefault();
    });
    document.addEventListener('mousedown', (e) => {
      if (selectedVeImage && !(e.target.closest && e.target.closest('.ve-img-frame'))) deselectVeImage();
    }, true);
    document.addEventListener('keydown', (e) => {
      if (['Shift', 'Meta', 'Control', 'Alt'].includes(e.key)) return;
      if (!selectedVeImage) {
        if (!isVisualModeActive || e.isComposing) return;
        if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) {
          if (visualEditor.contains(document.activeElement) && insertTextBesideVeImage(e.key)) {
            e.preventDefault();
            e.stopPropagation();
          }
          return;
        }
        if (e.key !== 'Backspace' && e.key !== 'Delete') return;
        // Accanto a un'immagine il primo tasto la seleziona, il secondo la elimina
        const frame = visualEditor.contains(document.activeElement) && findVeImageAtCaret(e.key);
        if (!frame) return;
        e.preventDefault();
        e.stopPropagation();
        selectVeImage(frame);
        return;
      }
      if (!selectedVeImage.isConnected || !visualEditor.contains(document.activeElement)) {
        deselectVeImage();
        return;
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        e.stopPropagation();
        deleteVeImage(selectedVeImage);
      } else {
        const frame = selectedVeImage;
        const isCommand = e.metaKey || e.ctrlKey;
        deselectVeImage();
        if (e.key === 'Enter' && !isCommand) {
          if (openVeLineAfterImage(frame)) {
            e.preventDefault();
            e.stopPropagation();
            syncVisualModeToEditor();
            saveVisualSnapshotImmediate();
          }
        } else if (isCommand ? e.key.toLowerCase() === 'v' : (e.key.length === 1 || e.key === 'Dead' || e.key === 'Process')) {
          if (openVeLineAfterImage(frame)) return;
          // Una cella con la sola immagine non ha posto per il cursore, e il browser lo toglie: va rimesso
          const at = locateVeImage(frame);
          if (at) setCaretOffsetInLine(at.lineEl, at.tokenEnd);
          if (!isCommand && e.key.length === 1 && insertTextBesideVeImage(e.key)) {
            e.preventDefault();
            e.stopPropagation();
          }
        }
      }
    }, true);
    // Copre l'incolla e i caratteri che non arrivano da un tasto singolo
    visualEditor.addEventListener('beforeinput', (e) => {
      if (e.isComposing || !['insertText', 'insertFromPaste'].includes(e.inputType)) return;
      if (insertTextBesideVeImage(e.data || e.dataTransfer?.getData('text/plain'))) e.preventDefault();
    });
  }

  function buildVeHtmlPreviewInner(raw) {
    const imageBlock = parseVeImageBlock(raw);
    if (imageBlock) {
      return `<div class="ve-img-align" data-align="${imageBlock.align}">${buildVeImageFrame(imageBlock.img).outerHTML}</div>`;
    }
    const rendered = renderVeHtmlToString(raw);
    const tmp = document.createElement('div');
    tmp.innerHTML = rendered;
    const hasVisible = (tmp.textContent || '').trim() !== '' || tmp.querySelector('img, video, audio, iframe, hr, table, svg, input, picture');
    if (!hasVisible) {
      // Solo commenti o tag vuoti: mostra il sorgente attenuato così resta cliccabile
      return `<div class="ve-html-placeholder">${escapeVeHtml((raw || '').trim())}</div>`;
    }
    const images = Array.from(tmp.querySelectorAll('img'));
    if (images.length > 0 && images.length === ((raw || '').match(VE_IMG_TAG) || []).length) {
      images.forEach(img => img.replaceWith(buildVeImageFrame(img)));
      return tmp.innerHTML;
    }
    return rendered;
  }

  function createHtmlBlockElement(block) {
    const div = document.createElement('div');
    div.className = 've-block ve-html-block';
    div.setAttribute('data-ve-block', 'html');
    div.setAttribute('data-ve-raw', block.raw);
    div.setAttribute('contenteditable', 'false');
    div.innerHTML = `<div class="ve-html-preview" data-ve-ui="true">${buildVeHtmlPreviewInner(block.raw)}</div>`;
    return div;
  }

  // Tag HTML inline consentiti (con contenuto) e void (senza contenuto)
  const VE_INLINE_HTML_TAGS = ['b', 'strong', 'i', 'em', 's', 'del', 'strike', 'ins', 'mark', 'sub', 'sup', 'kbd', 'small', 'big', 'span', 'font', 'a', 'code', 'abbr', 'cite', 'q', 'var', 'samp', 'dfn', 'time', 'bdi'];
  const VE_INLINE_HTML_ALLOWED_ATTRS = ['style', 'class', 'title', 'href', 'color', 'size', 'face', 'align', 'dir', 'lang', 'datetime', 'target'];

  function buildVeInlineHtmlOpenTag(tag, attrString) {
    const tpl = document.createElement('template');
    tpl.innerHTML = `<${tag}${attrString || ''}></${tag}>`;
    const src = tpl.content.firstElementChild;
    const el = document.createElement(tag);
    if (src) {
      for (const attr of Array.from(src.attributes)) {
        const name = attr.name.toLowerCase();
        if (!VE_INLINE_HTML_ALLOWED_ATTRS.includes(name)) continue;
        if (name === 'href' && /^\s*javascript:/i.test(attr.value)) continue;
        el.setAttribute(name, attr.value);
      }
    }
    if (tag === 'a') el.setAttribute('tabindex', '-1');
    el.classList.add('ve-inline-html');
    const outer = el.outerHTML;
    return outer.slice(0, outer.length - (`</${tag}>`).length);
  }

  function renderVeVoidHtml(rawTag) {
    const tpl = document.createElement('template');
    tpl.innerHTML = sanitizeHtml(rawTag);
    sanitizeVeHtmlFragment(tpl.content);
    const wrapper = document.createElement('span');
    wrapper.appendChild(tpl.content);
    return wrapper.innerHTML;
  }

  // ===== DOPPIA COLONNA =====
  // ".ve-columns" contiene due ".ve-column", ognuna con le stesse righe e blocchi dell'editor principale.
  function isVeContainer(el) {
    return !!el && (el === visualEditor || (el.nodeType === 1 && el.classList.contains('ve-column')));
  }

  function createColumnsElement({ raw, left, right }) {
    const el = document.createElement('div');
    el.className = 've-columns';
    el.setAttribute('contenteditable', 'false');
    [left, right].forEach((text, idx) => {
      const col = document.createElement('div');
      col.className = 've-column';
      col.setAttribute('contenteditable', 'true');
      col.setAttribute('spellcheck', 'true');
      col.setAttribute('data-placeholder', i18n.t(idx === 0 ? 'columns_left' : 'columns_right'));
      col.appendChild(buildVeBlocks(parseMarkdownBlocks(text || '')));
      el.appendChild(col);
    });
    ensureVeColumnLines(el);
    // Finché il contenuto non cambia si conserva il markdown originale, spaziatura inclusa
    el.veOriginal = { raw, serialized: serializeVeColumns(el) };
    return el;
  }

  function serializeVeColumns(el) {
    const [left, right] = Array.from(el.children).map(col => serializeVeNodes(Array.from(col.children)).replace(/^\n+|\n+$/g, ''));
    return buildColumns(left || '', right || '');
  }

  function getVeColumnsRaw(el) {
    const serialized = serializeVeColumns(el);
    return el.veOriginal && el.veOriginal.raw && el.veOriginal.serialized === serialized ? el.veOriginal.raw : serialized;
  }

  // Ogni colonna finisce sempre con una riga scrivibile, anche dopo tabelle, immagini o cancellazioni
  function ensureVeColumnLines(root = visualEditor) {
    if (!root) return;
    root.querySelectorAll('.ve-column').forEach(col => {
      Array.from(col.childNodes).forEach(node => {
        if (node.nodeType !== 3) return;
        if (!node.nodeValue.trim()) { node.remove(); return; }
        const line = createEmptyVeLine();
        node.replaceWith(line);
        renderVeLine(line, node.nodeValue, false, -1);
      });
      const last = col.lastElementChild;
      if (last && last.classList.contains('ve-line')) return;
      const line = createEmptyVeLine();
      const sel = window.getSelection();
      const hadCaret = !last && sel && sel.anchorNode === col;
      col.appendChild(line);
      if (hadCaret) setCaretOffsetInLine(line, 0);
    });
  }

  function focusVeColumnEdge(column, edge) {
    if (!column) return;
    const child = edge === 'start' ? column.firstElementChild : column.lastElementChild;
    if (!child) return;
    let lines = child.classList.contains('ve-line') ? [child] : Array.from(child.querySelectorAll('.ve-line'));
    if (lines.length === 0) lines = Array.from(column.children).filter(c => c.classList.contains('ve-line'));
    if (lines.length) focusVeLineAt(edge === 'start' ? lines[0] : lines[lines.length - 1], edge === 'start' ? 0 : Infinity);
  }

  function insertColumnsInVisualMode(targetLine = null) {
    if (!visualEditor) return;
    const sel = window.getSelection();
    let anchor = targetLine || (sel?.anchorNode && visualEditor.contains(sel.anchorNode) ? getLineFromNode(sel.anchorNode) : null) || visualEditor.lastElementChild;
    // Le colonne non si annidano: da dentro una colonna si inserisce sotto
    while (anchor && anchor.parentElement !== visualEditor) anchor = anchor.parentElement;
    const columns = createColumnsElement({ raw: '', left: '', right: '' });
    if (!anchor) visualEditor.appendChild(columns);
    else if (targetLine || (anchor.classList.contains('ve-line') && getLineRawText(anchor).trim() === '')) anchor.replaceWith(columns);
    else anchor.after(columns);
    if (!columns.nextElementSibling) columns.after(createEmptyVeLine());
    syncVisualModeToEditor();
    focusVeColumnEdge(columns.firstElementChild, 'start');
    saveVisualSnapshotImmediate();
  }

  // Scioglie le colonne: i contenuti restano, uno sotto l'altro
  function unwrapVeColumns(columns) {
    const [left, right] = Array.from(columns.children);
    const isEmpty = (col) => serializeVeNodes(Array.from(col.children)).trim() === '';
    const nodes = [left, right].filter(col => !isEmpty(col)).flatMap((col, idx) => {
      const children = Array.from(col.children);
      while (children.length > 1 && children[children.length - 1].classList.contains('ve-line') && getLineRawText(children[children.length - 1]) === '') children.pop();
      return idx > 0 ? [createEmptyVeLine(), ...children] : children;
    });
    if (nodes.length === 0) nodes.push(createEmptyVeLine());
    columns.replaceWith(...nodes);
    syncVisualModeToEditor();
    saveVisualSnapshotImmediate();
    const first = nodes[0].classList.contains('ve-line') ? nodes[0] : nodes[0].querySelector('.ve-line');
    if (first) focusVeLineAt(first, 0);
  }

  function handleVeColumnsKey(e) {
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backspace', 'Delete'].includes(e.key)) return false;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing) return false;
    const sel = window.getSelection();
    if (!sel || !sel.isCollapsed || !sel.anchorNode) return false;
    const lineEl = getLineFromNode(sel.anchorNode);
    const column = lineEl && lineEl.closest('.ve-column');
    if (!column || lineEl.closest('.ve-block')) return false;

    const columns = column.closest('.ve-columns');
    const isLeft = column === columns.firstElementChild;
    const lines = Array.from(column.querySelectorAll('.ve-line'));
    const isFirst = lines[0] === lineEl && !(column.firstElementChild.classList.contains('ve-block'));
    const isLast = lines[lines.length - 1] === lineEl;
    const offset = getCaretOffsetInLine(lineEl);
    const length = getLineRawText(lineEl).length;
    const done = () => { e.preventDefault(); e.stopPropagation(); return true; };

    if (e.key === 'ArrowUp' && isFirst && isCaretOnEdgeVisualRow(lineEl, 'top')) {
      exitVeTable(columns, 'before');
      return done();
    }
    if (e.key === 'ArrowDown' && isLast && isCaretOnEdgeVisualRow(lineEl, 'bottom')) {
      exitVeTable(columns, 'after');
      return done();
    }
    if (e.key === 'ArrowLeft' && isFirst && offset === 0) {
      if (isLeft) exitVeTable(columns, 'before');
      else focusVeColumnEdge(columns.firstElementChild, 'end');
      return done();
    }
    if (e.key === 'ArrowRight' && isLast && offset >= length) {
      if (isLeft) focusVeColumnEdge(columns.lastElementChild, 'start');
      else exitVeTable(columns, 'after');
      return done();
    }
    if (e.key === 'Backspace' && isFirst && offset === 0) {
      if (isLeft) unwrapVeColumns(columns);
      else focusVeColumnEdge(columns.firstElementChild, 'end');
      return done();
    }
    // Canc a fine colonna: non deve toccare il contenuto accanto
    if (e.key === 'Delete' && isLast && offset >= length) return done();
    return false;
  }

  // ===== TABELLE EDITABILI (stile Obsidian) =====
  // Ogni cella è una ".ve-line.ve-cell" editabile: riusa parsing inline, cursore e
  // delimitatori delle righe normali; il markdown della tabella viene rigenerato dalle celle.
  const VE_TABLE_SEP_RE = /^\|?(\s*:?-+:?\s*\|?)+$/;

  function splitVeTableRow(line) {
    let t = (line || '').trim();
    if (t.startsWith('|')) t = t.slice(1);
    if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
    return t.split(/(?<!\\)\|/).map(c => c.trim());
  }

  function veTableAlign(sepCell) {
    const c = (sepCell || '').trim();
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return '';
  }

  function buildVeTableCellHtml(tag, raw, align) {
    const alignAttr = align ? ` align="${align}" data-align="${align}"` : '';
    const inner = parseVeInline(raw || '', 0, false, -1) || '<br>';
    return `<${tag}${alignAttr}><div class="ve-line ve-cell" data-ve-line="true" contenteditable="true" spellcheck="true">${inner}</div></${tag}>`;
  }

  function createTableBlockElement(block) {
    const div = document.createElement('div');
    div.className = 've-block ve-table-block';
    div.setAttribute('data-ve-block', 'table');
    div.setAttribute('data-ve-raw', block.raw);
    div.setAttribute('contenteditable', 'false');

    const lines = block.lines || (block.raw || '').split('\n');
    const headers = splitVeTableRow(lines[0] || '');
    let aligns = [];
    let start = 1;
    if (lines.length >= 2 && VE_TABLE_SEP_RE.test((lines[1] || '').trim())) {
      aligns = splitVeTableRow(lines[1]).map(veTableAlign);
      start = 2;
    }
    const cols = Math.max(1, headers.length);
    let html = '<table class="ve-table ve-table-edit"><thead><tr>';
    for (let c = 0; c < cols; c++) html += buildVeTableCellHtml('th', headers[c] || '', aligns[c] || '');
    html += '</tr></thead><tbody>';
    for (let r = start; r < lines.length; r++) {
      const cells = splitVeTableRow(lines[r]);
      html += '<tr>';
      for (let c = 0; c < cols; c++) html += buildVeTableCellHtml('td', cells[c] || '', aligns[c] || '');
      html += '</tr>';
    }
    html += '</tbody></table>';
    div.innerHTML = html;
    return div;
  }

  function serializeVeTable(blockEl) {
    const table = blockEl.querySelector('table');
    if (!table || table.rows.length === 0) return blockEl.getAttribute('data-ve-raw') || '';
    const esc = (t) => t.replace(/\n/g, ' ').replace(/(?<!\\)\|/g, '\\|');
    const rowRaw = (tr) => '| ' + Array.from(tr.cells).map(td => {
      const cell = td.querySelector('.ve-cell');
      return esc(cell ? getLineRawText(cell) : '');
    }).join(' | ') + ' |';
    const rows = Array.from(table.rows);
    const aligns = Array.from(rows[0].cells).map(td => td.getAttribute('data-align') || '');
    const sep = '| ' + aligns.map(a => a === 'center' ? ':---:' : a === 'right' ? '---:' : a === 'left' ? ':---' : '---').join(' | ') + ' |';
    return [rowRaw(rows[0]), sep, ...rows.slice(1).map(rowRaw)].join('\n');
  }

  // Le tabelle non toccate mantengono il markdown originale (spaziatura inclusa)
  function getVeTableRaw(blockEl) {
    if (blockEl.dataset.veDirty === '1') {
      const raw = serializeVeTable(blockEl);
      blockEl.setAttribute('data-ve-raw', raw);
      return raw;
    }
    return blockEl.getAttribute('data-ve-raw') || '';
  }

  function markVeTableDirty(el) {
    const b = el && el.closest ? el.closest('.ve-table-block') : null;
    if (b) b.dataset.veDirty = '1';
  }

  // Ri-renderizza una riga (o cella di tabella) a partire dal suo markdown grezzo
  function renderVeLine(lineEl, raw, isActive, caretOffset) {
    if (lineEl.classList.contains('ve-cell')) {
      lineEl.innerHTML = parseVeInline((raw || '').replace(/\n/g, ' '), 0, isActive, caretOffset) || '<br>';
      markVeTableDirty(lineEl);
      return;
    }
    const parsed = parseVeLine(raw, isActive, caretOffset);
    lineEl.className = parsed.className;
    lineEl.innerHTML = parsed.html;
    const bq = lineEl.closest('blockquote.ve-blockquote-block');
    if (bq) applyVisualCalloutStyles(bq);
  }

  function createEmptyVeLine() {
    const line = document.createElement('div');
    line.className = 've-line';
    line.setAttribute('data-ve-line', 'true');
    line.innerHTML = '<br>';
    return line;
  }

  // Sposta focus e cursore su una riga/cella (le celle sono host editabili separati)
  function focusVeLineAt(lineEl, offset) {
    if (!lineEl) return;
    const host = lineEl.closest('[contenteditable="true"]') || visualEditor;
    if (host && document.activeElement !== host) host.focus({ preventScroll: true });
    const len = getLineRawText(lineEl).length;
    if (lastActiveLineEl && lastActiveLineEl !== lineEl) foldLineDelimiters(lastActiveLineEl);
    setCaretOffsetInLine(lineEl, Math.max(0, Math.min(offset, len)));
    lastActiveLineEl = lineEl;
    updateVisualDelimitersVisibility();
    lineEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
  }

  function exitVeTable(blockEl, where) {
    let target = where === 'before' ? blockEl.previousElementSibling : blockEl.nextElementSibling;
    if (target && !target.classList.contains('ve-line') && !target.classList.contains('ve-block')) {
      const inner = target.querySelectorAll('.ve-line');
      target = inner.length ? (where === 'before' ? inner[inner.length - 1] : inner[0]) : null;
    } else if (target && !target.classList.contains('ve-line')) {
      target = null;
    }
    if (!target) {
      target = createEmptyVeLine();
      if (where === 'before') blockEl.before(target); else blockEl.after(target);
      syncVisualModeToEditor();
    }
    focusVeLineAt(target, where === 'before' ? Infinity : 0);
  }

  function createVeTableRow(table) {
    const header = table.rows[0];
    const tr = document.createElement('tr');
    tr.innerHTML = Array.from(header.cells).map(th => buildVeTableCellHtml('td', '', th.getAttribute('data-align') || '')).join('');
    return tr;
  }

  function getVeTableBody(table) {
    let tb = table.tBodies[0];
    if (!tb) {
      tb = document.createElement('tbody');
      table.appendChild(tb);
    }
    return tb;
  }

  function handleTableCellKey(e) {
    const sel = window.getSelection();
    if (!sel || !sel.anchorNode || !visualEditor) return false;
    const startEl = sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentElement : sel.anchorNode;
    const cell = startEl && startEl.closest ? startEl.closest('.ve-cell') : null;
    if (!cell || !visualEditor.contains(cell)) return false;
    if (e.isComposing) return true;

    const block = cell.closest('.ve-table-block');
    const table = cell.closest('table');
    const rows = Array.from(table.rows);
    const tr = cell.closest('tr');
    const ri = rows.indexOf(tr);
    const ci = Array.from(tr.cells).indexOf(cell.closest('th, td'));
    const flat = [];
    rows.forEach(r => Array.from(r.cells).forEach(td => { const c = td.querySelector('.ve-cell'); if (c) flat.push(c); }));
    const flatIdx = flat.indexOf(cell);
    const cellAt = (r, c) => rows[r]?.cells[Math.min(c, rows[r].cells.length - 1)]?.querySelector('.ve-cell') || null;
    const raw = getLineRawText(cell);
    const off = getCaretOffsetInLine(cell);
    const hasMods = e.metaKey || e.ctrlKey || e.altKey;
    const stop = () => { e.preventDefault(); e.stopPropagation(); };
    const commit = () => {
      markVeTableDirty(cell);
      syncVisualModeToEditor();
      saveVisualSnapshotImmediate();
    };

    switch (e.key) {
      case 'Tab': {
        stop();
        if (e.shiftKey) {
          if (flatIdx > 0) focusVeLineAt(flat[flatIdx - 1], Infinity);
          return true;
        }
        if (flatIdx < flat.length - 1) {
          focusVeLineAt(flat[flatIdx + 1], Infinity);
          return true;
        }
        const newRow = createVeTableRow(table);
        getVeTableBody(table).appendChild(newRow);
        commit();
        focusVeLineAt(newRow.querySelector('.ve-cell'), 0);
        return true;
      }
      case 'Enter': {
        stop();
        if (hasMods || e.shiftKey) return true;
        const rowEmpty = Array.from(tr.cells).every(td => {
          const c = td.querySelector('.ve-cell');
          return !c || getLineRawText(c).trim() === '';
        });
        // Invio su una riga vuota in fondo: la toglie ed esce dalla tabella
        if (ri > 0 && rowEmpty && ri === rows.length - 1 && rows.length > 2) {
          tr.remove();
          commit();
          exitVeTable(block, 'after');
          return true;
        }
        const newRow = createVeTableRow(table);
        const tbody = getVeTableBody(table);
        if (ri === 0) tbody.insertBefore(newRow, tbody.firstChild);
        else tr.after(newRow);
        commit();
        focusVeLineAt(newRow.querySelector('.ve-cell'), 0);
        return true;
      }
      case 'Escape':
        stop();
        exitVeTable(block, 'after');
        return true;
      case 'ArrowUp':
      case 'ArrowDown': {
        if (hasMods || e.shiftKey) return true;
        stop();
        const target = cellAt(e.key === 'ArrowUp' ? ri - 1 : ri + 1, ci);
        if (target) focusVeLineAt(target, off);
        else exitVeTable(block, e.key === 'ArrowUp' ? 'before' : 'after');
        return true;
      }
      case 'ArrowLeft':
      case 'ArrowRight': {
        if (hasMods || e.shiftKey || !sel.isCollapsed) return true;
        const isLeft = e.key === 'ArrowLeft';
        if ((isLeft && off === 0) || (!isLeft && off >= raw.length)) {
          stop();
          const target = flat[flatIdx + (isLeft ? -1 : 1)];
          if (target) focusVeLineAt(target, isLeft ? Infinity : 0);
          else exitVeTable(block, isLeft ? 'before' : 'after');
          return true;
        }
        handleInlineMathKey(e);
        return true;
      }
      case 'Backspace':
      case 'Delete': {
        if (!sel.isCollapsed) return true;
        if (handleInlineMathKey(e)) return true;
        const atEdge = e.key === 'Backspace' ? off === 0 : off >= raw.length;
        if (!atEdge) return true;
        stop();
        const tableEmpty = flat.every(c => getLineRawText(c).trim() === '');
        if (e.key === 'Backspace' && tableEmpty) {
          const line = createEmptyVeLine();
          block.replaceWith(line);
          syncVisualModeToEditor();
          saveVisualSnapshotImmediate();
          focusVeLineAt(line, 0);
          return true;
        }
        if (e.key === 'Backspace' && flatIdx > 0) focusVeLineAt(flat[flatIdx - 1], Infinity);
        return true;
      }
      default:
        return false;
    }
  }

  function insertCodeBlockInVisualMode() {
    if (!visualEditor) return;
    const sel = window.getSelection();
    let lineEl = sel?.anchorNode ? (typeof getLineFromNode === 'function' ? getLineFromNode(sel.anchorNode) : null) : null;
    if (!lineEl) {
      const lines = visualEditor.querySelectorAll('.ve-line');
      if (lines.length > 0) lineEl = lines[lines.length - 1];
    }

    let codeBody = '';
    if (sel && !sel.isCollapsed && lineEl && lineEl.contains(sel.anchorNode) && lineEl.contains(sel.focusNode)) {
      const selected = sel.toString();
      if (selected) codeBody = selected;
    } else if (lineEl) {
      const raw = getLineRawText(lineEl);
      if (raw && raw !== '<br>') {
        codeBody = raw;
      }
    }

    const codeBlock = createCodeBlockElement({
      type: 'code',
      lang: '',
      raw: `\`\`\`\n${codeBody}\n\`\`\``,
      lines: ['```', codeBody, '```']
    });

    if (lineEl && isVeContainer(lineEl.parentElement)) {
      if (getLineRawText(lineEl).trim() === '') {
        lineEl.replaceWith(codeBlock);
      } else {
        lineEl.after(codeBlock);
      }
    } else if (visualEditor.children.length > 0) {
      visualEditor.appendChild(codeBlock);
    } else {
      visualEditor.appendChild(codeBlock);
    }

    // Attiva la modalità di modifica del blocco codice per inserire comandi
    activateBlockEditor(codeBlock);
    syncVisualModeToEditor();
    if (typeof saveVisualSnapshotImmediate === 'function') {
      saveVisualSnapshotImmediate();
    }
  }

  function insertMathBlockInVisualMode() {
    if (!visualEditor) return;
    const sel = window.getSelection();
    let lineEl = sel?.anchorNode ? (typeof getLineFromNode === 'function' ? getLineFromNode(sel.anchorNode) : null) : null;
    if (!lineEl) {
      const lines = visualEditor.querySelectorAll('.ve-line');
      if (lines.length > 0) lineEl = lines[lines.length - 1];
    }

    let mathBody = '';
    if (sel && !sel.isCollapsed && lineEl && lineEl.contains(sel.anchorNode) && lineEl.contains(sel.focusNode)) {
      const selected = sel.toString().trim();
      if (selected) mathBody = selected;
    }

    const mathBlock = createMathBlockElement({
      type: 'math',
      raw: `$$\n${mathBody}\n$$`,
      lines: ['$$', mathBody, '$$']
    });

    if (lineEl && isVeContainer(lineEl.parentElement)) {
      if (getLineRawText(lineEl).trim() === '') {
        lineEl.replaceWith(mathBlock);
      } else {
        lineEl.after(mathBlock);
      }
    } else {
      visualEditor.appendChild(mathBlock);
    }

    activateBlockEditor(mathBlock);
    syncVisualModeToEditor();
    if (typeof saveVisualSnapshotImmediate === 'function') {
      saveVisualSnapshotImmediate();
    }
  }

  function insertTableBlockInVisualMode() {
    if (!visualEditor) return;
    const sel = window.getSelection();
    let lineEl = sel?.anchorNode ? (typeof getLineFromNode === 'function' ? getLineFromNode(sel.anchorNode) : null) : null;
    if (!lineEl) {
      const lines = visualEditor.querySelectorAll('.ve-line');
      if (lines.length > 0) lineEl = lines[lines.length - 1];
    }

    const tableRaw = `| Header 1 | Header 2 |\n|----------|----------|\n| Cell 1   | Cell 2   |\n| Cell 3   | Cell 4   |`;
    const tableLines = tableRaw.split('\n');
    const tableBlock = createTableBlockElement({
      type: 'table',
      raw: tableRaw,
      lines: tableLines
    });

    if (lineEl && isVeContainer(lineEl.parentElement)) {
      if (getLineRawText(lineEl).trim() === '') {
        lineEl.replaceWith(tableBlock);
      } else {
        lineEl.after(tableBlock);
      }
    } else {
      visualEditor.appendChild(tableBlock);
    }

    activateBlockEditor(tableBlock);
    syncVisualModeToEditor();
    if (typeof saveVisualSnapshotImmediate === 'function') {
      saveVisualSnapshotImmediate();
    }
  }

  function insertHorizontalRuleInVisualMode() {
    if (!visualEditor) return;
    const sel = window.getSelection();
    let lineEl = sel?.anchorNode ? (typeof getLineFromNode === 'function' ? getLineFromNode(sel.anchorNode) : null) : null;
    if (!lineEl) {
      const lines = visualEditor.querySelectorAll('.ve-line');
      if (lines.length > 0) lineEl = lines[lines.length - 1];
    }
    const hrEl = document.createElement('div');
    hrEl.setAttribute('data-ve-line', 'true');
    const parsed = parseVeLine('---', false, -1);
    hrEl.className = parsed.className;
    hrEl.innerHTML = parsed.html;

    const nextLine = document.createElement('div');
    nextLine.className = 've-line';
    nextLine.setAttribute('data-ve-line', 'true');
    nextLine.innerHTML = '<br>';

    if (lineEl && isVeContainer(lineEl.parentElement)) {
      if (getLineRawText(lineEl).trim() === '') {
        lineEl.replaceWith(hrEl);
      } else {
        lineEl.after(hrEl);
      }
      hrEl.after(nextLine);
    } else {
      visualEditor.appendChild(hrEl);
      visualEditor.appendChild(nextLine);
    }
    setCaretOffsetInLine(nextLine, 0);
    syncVisualModeToEditor();
    if (typeof saveVisualSnapshotImmediate === 'function') {
      saveVisualSnapshotImmediate();
    }
  }

  function applyHeadingInVisualMode(level) {
    if (!isVisualModeActive || !visualEditor) return false;
    const selInfo = typeof getSelectedVisualLines === 'function' ? getSelectedVisualLines() : null;
    const lines = selInfo && selInfo.isMultiLine ? selInfo.lines : [selInfo?.startLine || (window.getSelection()?.anchorNode ? getLineFromNode(window.getSelection().anchorNode) : null)];
    const validLines = lines.filter(Boolean);
    if (validLines.length === 0) {
      const allLines = visualEditor.querySelectorAll('.ve-line');
      if (allLines.length > 0) validLines.push(allLines[allLines.length - 1]);
      else return false;
    }

    const targetPrefix = '#'.repeat(level) + ' ';

    validLines.forEach(lineEl => {
      const raw = getLineRawText(lineEl);
      const headingMatch = raw.match(/^(\s*)(#{1,6})\s+(.*)$/);
      let newRaw = '';
      if (headingMatch) {
        const currentLevel = headingMatch[2].length;
        const indent = headingMatch[1];
        const content = headingMatch[3];
        if (currentLevel === level) {
          // Toggle off: remove heading
          newRaw = indent + content;
        } else {
          // Change heading level
          newRaw = indent + targetPrefix + content;
        }
      } else {
        newRaw = targetPrefix + raw;
      }
      const parsed = parseVeLine(newRaw, true, 0);
      lineEl.className = parsed.className;
      lineEl.innerHTML = parsed.html;
    });

    if (validLines.length === 1) {
      setCaretOffsetInLine(validLines[0], targetPrefix.length);
    }
    syncVisualModeToEditor();
    if (typeof saveVisualSnapshotImmediate === 'function') {
      saveVisualSnapshotImmediate();
    }
    return true;
  }

  function applyQuoteInVisualMode() {
    if (!isVisualModeActive || !visualEditor) return false;
    const selInfo = typeof getSelectedVisualLines === 'function' ? getSelectedVisualLines() : null;
    const lines = selInfo && selInfo.isMultiLine ? selInfo.lines : [selInfo?.startLine || (window.getSelection()?.anchorNode ? getLineFromNode(window.getSelection().anchorNode) : null)];
    const validLines = lines.filter(Boolean);
    if (validLines.length === 0) return false;

    validLines.forEach(lineEl => {
      const raw = getLineRawText(lineEl);
      const quoteMatch = raw.match(/^(\s*)(>\s?)(.*)$/);
      let newRaw = '';
      if (quoteMatch) {
        newRaw = quoteMatch[1] + quoteMatch[3];
      } else {
        newRaw = '> ' + raw;
      }
      const parsed = parseVeLine(newRaw, true, 0);
      lineEl.className = parsed.className;
      lineEl.innerHTML = parsed.html;
    });

    if (validLines.length === 1) {
      setCaretOffsetInLine(validLines[0], 2);
    }
    syncVisualModeToEditor();
    if (typeof saveVisualSnapshotImmediate === 'function') {
      saveVisualSnapshotImmediate();
    }
    return true;
  }

  function applyListInVisualMode(type = 'bullet') {
    if (!isVisualModeActive || !visualEditor) return false;
    const selInfo = typeof getSelectedVisualLines === 'function' ? getSelectedVisualLines() : null;
    const lines = selInfo && selInfo.isMultiLine ? selInfo.lines : [selInfo?.startLine || (window.getSelection()?.anchorNode ? getLineFromNode(window.getSelection().anchorNode) : null)];
    const validLines = lines.filter(Boolean);
    if (validLines.length === 0) return false;

    validLines.forEach((lineEl, idx) => {
      const raw = getLineRawText(lineEl);
      const prefix = type === 'number' ? `${idx + 1}. ` : '- ';
      const listMatch = raw.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
      let newRaw = '';
      if (listMatch) {
        newRaw = listMatch[1] + listMatch[3];
      } else {
        newRaw = prefix + raw;
      }
      const parsed = parseVeLine(newRaw, true, 0);
      lineEl.className = parsed.className;
      lineEl.innerHTML = parsed.html;
    });

    if (validLines.length === 1) {
      setCaretOffsetInLine(validLines[0], type === 'number' ? 3 : 2);
    }
    syncVisualModeToEditor();
    if (typeof saveVisualSnapshotImmediate === 'function') {
      saveVisualSnapshotImmediate();
    }
    return true;
  }

  function activateBlockEditor(blockEl) {
    if (currentActiveBlockEl && currentActiveBlockEl !== blockEl) {
      deactivateBlockEditor(currentActiveBlockEl);
    }
    if (blockEl && blockEl.getAttribute('data-ve-block') === 'table') {
      // Le tabelle sono sempre editabili cella per cella: basta portarci il cursore
      if (!blockEl.querySelector('.ve-cell')) {
        const fresh = createTableBlockElement({ type: 'table', raw: blockEl.getAttribute('data-ve-raw') || '' });
        blockEl.replaceWith(fresh);
        blockEl = fresh;
      }
      focusVeLineAt(blockEl.querySelector('.ve-cell'), 0);
      return;
    }
    currentActiveBlockEl = blockEl;
    blockEl.classList.add('ve-active');
    blockEl.setAttribute('contenteditable', 'true');
    const type = blockEl.getAttribute('data-ve-block');
    const raw = blockEl.getAttribute('data-ve-raw') || '';
    const rawLines = raw.split('\n');

    if (type === 'code') {
      const fenceMatch = rawLines[0].match(/^(\s*)(```|~~~)(.*)$/);
      const lang = fenceMatch ? fenceMatch[3].trim() : '';
      let codeLines = rawLines.slice(1, rawLines.length - 1);
      if (codeLines.length === 0) codeLines = [''];
      
      let html = `<div class="ve-code-editor">`;
      html += `<div class="ve-line ve-code-fence" data-ve-line="true"><span class="ve-delim">\`\`\`${escapeVeHtml(lang)}</span></div>`;
      codeLines.forEach(l => {
        html += `<div class="ve-line ve-code-line" data-ve-line="true">${escapeVeHtml(l) || '<br>'}</div>`;
      });
      html += `<div class="ve-line ve-code-fence" data-ve-line="true"><span class="ve-delim">\`\`\`</span></div>`;
      html += `</div>`;
      blockEl.innerHTML = html;

      const firstLine = blockEl.querySelector('.ve-code-line') || blockEl.querySelector('.ve-line');
      if (firstLine) setCaretOffsetInLine(firstLine, 0);
    } else if (type === 'math') {
      let mathLines = rawLines.length === 1
        ? [rawLines[0].replace(/^\$\$/, '').replace(/\$\$$/, '')]
        : rawLines.slice(1, rawLines.length - 1);
      if (mathLines.length === 0) mathLines = [''];

      let html = `<div class="ve-math-editor">`;
      html += `<div class="ve-line ve-math-fence" data-ve-line="true"><span class="ve-delim">$$</span></div>`;
      mathLines.forEach(l => {
        html += `<div class="ve-line ve-math-line" data-ve-line="true">${escapeVeHtml(l) || '<br>'}</div>`;
      });
      html += `<div class="ve-line ve-math-fence" data-ve-line="true"><span class="ve-delim">$$</span></div>`;
      html += `<div class="ve-math-live" data-ve-ui="true">${renderKatexDisplay(mathLines.join('\n'))}</div>`;
      html += `</div>`;
      blockEl.innerHTML = html;

      const firstLine = blockEl.querySelector('.ve-math-line') || blockEl.querySelector('.ve-line');
      if (firstLine) setCaretOffsetInLine(firstLine, 0);
    } else if (type === 'html') {
      let html = `<div class="ve-html-editor">`;
      rawLines.forEach(l => {
        html += `<div class="ve-line ve-html-line" data-ve-line="true">${escapeVeHtml(l) || '<br>'}</div>`;
      });
      html += `<div class="ve-html-live" data-ve-ui="true">${buildVeHtmlPreviewInner(raw)}</div>`;
      html += `</div>`;
      blockEl.innerHTML = html;

      const firstLine = blockEl.querySelector('.ve-html-line');
      if (firstLine) setCaretOffsetInLine(firstLine, 0);
    } else if (type === 'table') {
      let html = `<div class="ve-table-editor">`;
      rawLines.forEach(l => {
        html += `<div class="ve-line ve-table-line" data-ve-line="true">${escapeVeHtml(l) || '<br>'}</div>`;
      });
      html += `</div>`;
      blockEl.innerHTML = html;

      const firstLine = blockEl.querySelector('.ve-table-line');
      if (firstLine) setCaretOffsetInLine(firstLine, 0);
    }

  }

  function isBlockEmpty(blockEl) {
    if (!blockEl) return true;
    if (blockEl.querySelector('.ve-math-empty')) return true;
    const raw = blockEl.getAttribute('data-ve-raw') || '';
    const type = blockEl.getAttribute('data-ve-block');
    if (type === 'math') {
      return raw.replace(/[$ \t\n\r]/g, '') === '';
    }
    if (type === 'code') {
      return raw.replace(/[`~ \t\n\r]/g, '') === '';
    }
    if (type === 'table') {
      return raw.replace(/[|\-: \t\n\r]/g, '') === '';
    }
    return raw.trim() === '';
  }

  function isBlockValid(type, innerLines) {
    if (!Array.isArray(innerLines) || innerLines.length === 0) return false;
    
    if (type === 'code') {
      if (innerLines.length < 2) return false;
      const firstMatch = innerLines[0].trim().match(/^(\s*)(```|~~~)/);
      if (!firstMatch) return false;
      const fence = firstMatch[2];
      const lastTrim = innerLines[innerLines.length - 1].trim();
      return lastTrim.startsWith(fence);
    }

    if (type === 'math') {
      if (innerLines.length >= 2) {
        const firstTrim = innerLines[0].trim();
        const lastTrim = innerLines[innerLines.length - 1].trim();
        return firstTrim.startsWith('$$') && lastTrim.endsWith('$$');
      }
      if (innerLines.length === 1) {
        const lineTrim = innerLines[0].trim();
        return lineTrim.startsWith('$$') && lineTrim.endsWith('$$') && lineTrim.length >= 4;
      }
      return false;
    }

    if (type === 'html') {
      return isVeHtmlBlockStart(innerLines[0]) && innerLines.join('').trim() !== '';
    }

    if (type === 'table') {
      if (innerLines.length < 2) return false;
      if (!innerLines[0].includes('|')) return false;
      return /^\|?(\s*:?-+:?\s*\|?)+$/.test(innerLines[1].trim());
    }

    return false;
  }

  function unwrapBlockToLines(blockEl, targetLineIndex = -1, targetOffset = -1) {
    if (!blockEl || !blockEl.parentNode) return null;
    const parent = blockEl.parentNode;

    let innerLines = [];
    const lineEls = Array.from(blockEl.querySelectorAll('.ve-line'));
    if (lineEls.length > 0) {
      innerLines = lineEls.map(l => getLineRawText(l));
    } else {
      const raw = blockEl.getAttribute('data-ve-raw') || '';
      innerLines = raw ? raw.split('\n') : [''];
    }

    if (innerLines.length === 0) innerLines = [''];

    const createdLineEls = [];
    const fragment = document.createDocumentFragment();
    for (let idx = 0; idx < innerLines.length; idx++) {
      const text = innerLines[idx];
      const div = document.createElement('div');
      div.setAttribute('data-ve-line', 'true');
      const parsed = parseVeLine(text, false, -1);
      div.className = parsed.className;
      div.innerHTML = parsed.html;
      fragment.appendChild(div);
      createdLineEls.push(div);
    }

    if (currentActiveBlockEl === blockEl) {
      currentActiveBlockEl = null;
    }

    parent.insertBefore(fragment, blockEl);
    blockEl.remove();

    if (targetLineIndex >= 0 && targetLineIndex < createdLineEls.length) {
      const targetLine = createdLineEls[targetLineIndex];
      lastActiveLineEl = targetLine;
      const maxLen = getLineRawText(targetLine).length;
      const offset = targetOffset >= 0 ? Math.min(targetOffset, maxLen) : maxLen;
      setCaretOffsetInLine(targetLine, offset);
    }

    syncVisualModeToEditor();
    if (typeof saveVisualSnapshotImmediate === 'function') {
      saveVisualSnapshotImmediate();
    }
    return createdLineEls;
  }

  // Apre il blocco di codice con il cursore nel punto cliccato, senza perdere lo scorrimento orizzontale
  function openVeCodeAtPoint(blockEl, x, y) {
    const code = blockEl.querySelector('code');
    const scrollLeft = code ? code.scrollLeft : 0;
    const point = code && document.caretRangeFromPoint(x, y);
    let before = null;
    if (point && code.contains(point.startContainer)) {
      const r = document.createRange();
      r.selectNodeContents(code);
      r.setEnd(point.startContainer, point.startOffset);
      before = r.toString().split('\n');
    }
    activateBlockEditor(blockEl);
    const line = before && blockEl.querySelectorAll('.ve-code-line')[before.length - 1];
    if (!line) return;
    setCaretOffsetInLine(line, before[before.length - 1].length);
    lastActiveLineEl = line;
    blockEl.querySelector('.ve-code-editor').scrollLeft = scrollLeft;
  }

  function deactivateBlockEditor(blockEl) {
    if (!blockEl || !blockEl.classList.contains('ve-active')) return;
    blockEl.classList.remove('ve-active');
    blockEl.setAttribute('contenteditable', 'false');
    const type = blockEl.getAttribute('data-ve-block');

    const innerLines = Array.from(blockEl.querySelectorAll('.ve-line')).map(l => getLineRawText(l));

    // Se i delimitatori sono stati rimossi o il blocco è vuoto/invalido, converti subito in normali righe
    if (!isBlockValid(type, innerLines)) {
      unwrapBlockToLines(blockEl);
      return;
    }

    const updatedRaw = innerLines.join('\n');
    blockEl.setAttribute('data-ve-raw', updatedRaw);

    if (type === 'code') {
      const langMatch = innerLines[0]?.match(/^(\s*)([`]{3}|~~~)(.*)$/);
      const lang = langMatch ? langMatch[3].trim() : '';
      const codeBody = innerLines.slice(1, innerLines.length - 1).join('\n');
      const highlighted = typeof getCachedHighlightedCode === 'function' ? getCachedHighlightedCode(codeBody, lang) : escapeVeHtml(codeBody);
      blockEl.innerHTML = `<div class="ve-code-preview" data-ve-ui="true"><pre class="hljs"><code class="language-${escapeVeHtml(lang)}">${highlighted}</code><button class="code-copy-btn" type="button" title="Copia codice">${CODE_COPY_ICON}</button></pre></div>`;
    } else if (type === 'math') {
      const mathBody = innerLines.length > 2
        ? innerLines.slice(1, innerLines.length - 1).join('\n')
        : (innerLines[0] || '').replace(/^\$\$/, '').replace(/\$\$/, '');
      const trimmedBody = (mathBody || '').trim();
      if (!trimmedBody) {
        blockEl.innerHTML = `<div class="ve-math-preview ve-math-empty" data-ve-ui="true"><span class="ve-math-empty-dollars">$$\n$$</span></div>`;
      } else {
        blockEl.innerHTML = `<div class="ve-math-preview" data-ve-ui="true">${renderKatexDisplay(mathBody)}</div>`;
      }
    } else if (type === 'table') {
      blockEl.innerHTML = `<div class="ve-table-preview" data-ve-ui="true">${parseMarkdownTableToHTML(innerLines)}</div>`;
    } else if (type === 'html') {
      // Righe vuote finali chiuderebbero il blocco HTML: rimuovile
      while (innerLines.length > 1 && innerLines[innerLines.length - 1].trim() === '') innerLines.pop();
      const htmlRaw = innerLines.join('\n');
      blockEl.setAttribute('data-ve-raw', htmlRaw);
      blockEl.innerHTML = `<div class="ve-html-preview" data-ve-ui="true">${buildVeHtmlPreviewInner(htmlRaw)}</div>`;
    }

    if (currentActiveBlockEl === blockEl) {
      currentActiveBlockEl = null;
    }
    syncVisualModeToEditor();
  }

  let formatTimeout = null;
  function debouncedCheckAndFormatCompletedBlocks(editorEl) {
    clearTimeout(formatTimeout);
    formatTimeout = setTimeout(() => {
      checkAndFormatCompletedBlocks(editorEl);
    }, 250);
  }

  // Divide i blockquote che contengono righe non più citate (es. ">" cancellato):
  // le righe senza ">" escono dal riquadro, le altre restano raggruppate.
  function normalizeVisualBlockquotes(editorEl) {
    let changed = false;
    const quoteRe = /^(\s*)(>\s?)(.*)$/;
    const bqs = Array.from(editorEl.querySelectorAll(':scope > blockquote.ve-blockquote-block'));
    for (const bq of bqs) {
      const lines = Array.from(bq.children).filter(c => c.classList && c.classList.contains('ve-line'));
      if (lines.length === 0) {
        bq.remove();
        changed = true;
        continue;
      }
      if (lines.every(l => quoteRe.test(getLineRawText(l)))) continue;

      const parent = bq.parentNode;
      const anchor = bq.nextSibling;
      let currentGroup = null;
      let firstGroupUsed = false;
      const outNodes = [];
      for (const line of lines) {
        if (quoteRe.test(getLineRawText(line))) {
          if (!currentGroup) {
            if (!firstGroupUsed) {
              currentGroup = bq;
              firstGroupUsed = true;
            } else {
              currentGroup = document.createElement('blockquote');
              currentGroup.className = 've-blockquote-block';
              currentGroup.setAttribute('data-ve-block', 'quote');
            }
            outNodes.push(currentGroup);
          }
          currentGroup.appendChild(line);
        } else {
          line.classList.remove('ve-quote-line');
          outNodes.push(line);
          currentGroup = null;
        }
      }
      if (!firstGroupUsed) bq.remove();
      for (const n of outNodes) parent.insertBefore(n, anchor);
      changed = true;
    }
    return changed;
  }

  function checkAndFormatCompletedBlocks(editorEl) {
    if (!editorEl || !isVisualModeActive) return;
    if (editorEl === visualEditor) {
      visualEditor.querySelectorAll('.ve-column').forEach(col => checkAndFormatCompletedBlocks(col));
    }
    const sel = window.getSelection();
    const currentActiveLine = sel?.anchorNode ? getLineFromNode(sel.anchorNode) : null;
    if (currentActiveLine && currentActiveLine.closest('.ve-block.ve-active')) return;

    // Salva la posizione del cursore: spostare nodi nel DOM la farebbe perdere
    const savedCaretLine = (sel && sel.isCollapsed && currentActiveLine && editorEl.contains(currentActiveLine)) ? currentActiveLine : null;
    const savedCaretOffset = savedCaretLine ? getCaretOffsetInLine(savedCaretLine) : 0;

    let changed = normalizeVisualBlockquotes(editorEl);
    let pendingMathActivation = null;

    const children = Array.from(editorEl.children);
    let i = 0;

    while (i < children.length) {
      const child = children[i];
      if (!child.classList.contains('ve-line')) {
        i++;
        continue;
      }
      const text = getLineRawText(child);

      // 0. Doppia colonna: converte quando è chiusa e il cursore è fuori dalle sue righe
      if (editorEl === visualEditor && COLUMNS_OPEN_RE.test(text)) {
        const end = children.findIndex((c, idx) => idx > i && c.classList.contains('ve-line') && COLUMNS_CLOSE_RE.test(getLineRawText(c)));
        const nodes = end > i ? children.slice(i, end + 1) : [];
        if (nodes.length && !nodes.some(n => n.classList.contains('ve-columns') || n.contains(sel?.anchorNode))) {
          const found = scanColumns(serializeVeNodes(nodes).split('\n'), 0);
          if (found) {
            editorEl.insertBefore(createColumnsElement(found), child);
            nodes.forEach(n => n.remove());
            changed = true;
            i = end + 1;
            continue;
          }
        }
      }

      // 1. Fenced Code Block (``` or ~~~)
      const codeMatch = text.match(/^(\s*)(```|~~~)(.*)$/);
      if (codeMatch) {
        const fence = codeMatch[2];
        const lang = codeMatch[3].trim();
        const codeLines = [text];
        const nodesToReplace = [child];
        let j = i + 1;
        let closed = false;

        while (j < children.length && children[j].classList.contains('ve-line')) {
          const nextText = getLineRawText(children[j]);
          codeLines.push(nextText);
          nodesToReplace.push(children[j]);
          if (nextText.trim().startsWith(fence)) {
            closed = true;
            break;
          }
          j++;
        }

        if (closed) {
          const isCursorInBlock = nodesToReplace.some(n => n.contains(sel?.anchorNode));
          const codeBlock = createCodeBlockElement({
            type: 'code',
            lang: lang,
            raw: codeLines.join('\n'),
            lines: codeLines
          });
          editorEl.insertBefore(codeBlock, nodesToReplace[0]);
          for (const n of nodesToReplace) {
            editorEl.removeChild(n);
          }

          changed = true;
          i = j + 1;
          continue;
        }
      }

      // 2. Math Block ($$)
      if (text.trim().startsWith('$$')) {
        const mathLines = [text];
        const nodesToReplace = [child];
        let j = i + 1;
        let closed = false;

        if (text.trim().length > 2 && text.trim().slice(2).includes('$$')) {
          closed = true;
        } else {
          while (j < children.length && children[j].classList.contains('ve-line')) {
            const nextText = getLineRawText(children[j]);
            mathLines.push(nextText);
            nodesToReplace.push(children[j]);
            if (nextText.includes('$$')) {
              closed = true;
              break;
            }
            j++;
          }
        }

        if (closed) {
          const caretLineIdx = nodesToReplace.findIndex(n => n.contains(sel?.anchorNode));
          const caretOffInLine = caretLineIdx >= 0 ? getCaretOffsetInLine(nodesToReplace[caretLineIdx]) : 0;
          const mathBlock = createMathBlockElement({
            type: 'math',
            raw: mathLines.join('\n'),
            lines: mathLines
          });
          editorEl.insertBefore(mathBlock, nodesToReplace[0]);
          for (const n of nodesToReplace) {
            editorEl.removeChild(n);
          }
          // Il cursore era dentro il blocco appena chiuso: resta dentro (editor del blocco attivo)
          if (caretLineIdx >= 0) {
            pendingMathActivation = { block: mathBlock, lines: mathLines.slice(), lineIdx: caretLineIdx, offset: caretOffInLine };
          }

          changed = true;
          i = j + 1;
          continue;
        }
      }

      // 2b. HTML Block: converte quando il cursore esce dalle righe
      const prevChild = i > 0 ? children[i - 1] : null;
      const prevIsBlank = !prevChild || !prevChild.classList.contains('ve-line') || getLineRawText(prevChild).trim() === '';
      if (child.parentElement === editorEl && prevIsBlank && isVeHtmlBlockStart(text)) {
        const lineTexts = [];
        let j = i;
        while (j < children.length && children[j].classList.contains('ve-line')) {
          lineTexts.push(getLineRawText(children[j]));
          j++;
        }
        const collected = collectVeHtmlBlock(lineTexts, 0);
        const nodesToReplace = children.slice(i, i + collected.next);
        const isEditingHtml = nodesToReplace.some(n => n.contains(sel?.anchorNode));
        if (!isEditingHtml) {
          const htmlBlock = createHtmlBlockElement({
            type: 'html',
            raw: collected.lines.join('\n'),
            lines: collected.lines
          });
          editorEl.insertBefore(htmlBlock, nodesToReplace[0]);
          for (const n of nodesToReplace) {
            editorEl.removeChild(n);
          }
          changed = true;
          i = i + collected.next;
          continue;
        }
      }

      // 3. Table Block (| ... |)
      if (text.trim().startsWith('|') && text.trim().endsWith('|') && text.trim().length > 2) {
        const tableLines = [text];
        const nodesToReplace = [child];
        let j = i + 1;
        while (j < children.length && children[j].classList.contains('ve-line')) {
          const nextText = getLineRawText(children[j]);
          if (nextText.trim().startsWith('|') && nextText.trim().endsWith('|')) {
            tableLines.push(nextText);
            nodesToReplace.push(children[j]);
            j++;
          } else {
            break;
          }
        }

        if (tableLines.length >= 2 && /^\|?(\s*:?-+:?\s*\|?)+$/.test(tableLines[1].trim())) {
          const isEditingTable = nodesToReplace.some(n => n.contains(sel?.anchorNode));
          if (!isEditingTable) {
            const tableBlock = createTableBlockElement({
              type: 'table',
              raw: tableLines.join('\n'),
              lines: tableLines
            });
            editorEl.insertBefore(tableBlock, nodesToReplace[0]);
            for (const n of nodesToReplace) {
              editorEl.removeChild(n);
            }

            changed = true;
            i = j;
            continue;
          }
        }
      }

      // 4. Blockquotes: consecutive > lines not already in blockquote
      const quoteMatch = text.match(/^(\s*)(>\s?)(.*)$/);
      if (quoteMatch && child.parentElement === editorEl) {
        const quoteLines = [text];
        const nodesToReplace = [child];
        let j = i + 1;
        while (j < children.length && children[j].classList.contains('ve-line')) {
          const nextText = getLineRawText(children[j]);
          if (nextText.match(/^(\s*)(>\s?)(.*)$/)) {
            quoteLines.push(nextText);
            nodesToReplace.push(children[j]);
            j++;
          } else {
            break;
          }
        }

        const bq = document.createElement('blockquote');
        bq.className = 've-blockquote-block';
        bq.setAttribute('data-ve-block', 'quote');
        // Inserisci prima il contenitore, poi spostaci dentro le righe
        editorEl.insertBefore(bq, nodesToReplace[0]);
        for (const node of nodesToReplace) {
          bq.appendChild(node);
        }
        changed = true;
        i = j;
        continue;
      }

      i++;
    }

    refreshVisualCallouts(editorEl);

    if (pendingMathActivation && pendingMathActivation.block.isConnected) {
      const { block, lines, lineIdx, offset } = pendingMathActivation;
      activateBlockEditor(block);
      const blockLines = Array.from(block.querySelectorAll('.ve-line'));
      let targetIdx = lineIdx;
      let targetOff = offset;
      if (lines.length === 1) {
        targetIdx = 1;
        targetOff = Math.max(0, offset - 2);
      } else if (lines.slice(1, -1).join('').trim() === '') {
        targetIdx = 1;
        targetOff = 0;
      }
      const targetLine = blockLines[Math.min(targetIdx, blockLines.length - 1)];
      if (targetLine) {
        setCaretOffsetInLine(targetLine, Math.min(targetOff, getLineRawText(targetLine).length));
        lastActiveLineEl = targetLine;
      }
    }

    if (changed) {
      if (savedCaretLine && savedCaretLine.isConnected) {
        setCaretOffsetInLine(savedCaretLine, savedCaretOffset);
        lastActiveLineEl = savedCaretLine;
        updateVisualDelimitersVisibility();
      }
      syncVisualModeToEditor();
      if (typeof saveVisualSnapshotImmediate === 'function') {
        saveVisualSnapshotImmediate();
      }
    }
  }

  function getLineFromNode(node) {
    if (!node || !visualEditor) return null;
    if (isVeContainer(node)) {
      // Il cursore è sulla radice (o su una colonna): l'offset indica una posizione tra i figli
      const sel = window.getSelection();
      const offset = (sel && sel.anchorNode === node) ? sel.anchorOffset : 0;
      const nodes = node.childNodes;
      if (nodes.length === 0) return null;
      const atEnd = offset >= nodes.length;
      let child = nodes[Math.min(offset, nodes.length - 1)];
      while (child && child.nodeType !== 1) child = atEnd ? child.previousSibling : child.nextSibling;
      if (!child) return null;
      if (child.classList.contains('ve-line')) return child;
      const inner = child.querySelectorAll('.ve-line');
      if (inner.length === 0) return null;
      return atEnd ? inner[inner.length - 1] : inner[0];
    }
    let curr = node.nodeType === 3 ? node.parentElement : node;
    while (curr && curr !== visualEditor) {
      if (curr.classList && curr.classList.contains('ve-line')) {
        return curr;
      }
      curr = curr.parentElement;
    }
    return null;
  }

  function getLineRawText(lineEl) {
    if (!lineEl) return '';
    let text = '';
    function walk(node) {
      if (node.nodeType === 3) {
        text += node.nodeValue;
      } else if (node.nodeType === 1) {
        if (node.hasAttribute('data-ve-ui') ||
            node.classList.contains('ve-task-checkbox') ||
            node.classList.contains('ve-bullet-dot') ||
            node.classList.contains('ve-number-label') ||
            node.classList.contains('katex-inline-container')) {
          return;
        }
        for (let child = node.firstChild; child; child = child.nextSibling) {
          walk(child);
        }
      }
    }
    walk(lineEl);
    return text.replace(/\r?\n$/, '');
  }

  // Testo caricato e sua serializzazione: la visual mode uniforma le righe vuote attorno ai blocchi,
  // quindi finché nulla cambia si restituisce il testo originale
  let veLoadedSource = { text: '', serialized: '' };

  function getVisualEditorMarkdown() {
    if (!visualEditor) return '';
    const serialized = serializeVeNodes(Array.from(visualEditor.children));
    if (serialized === veLoadedSource.serialized) return veLoadedSource.text;
    const endsWithBlock = visualEditor.lastElementChild?.matches('.ve-block, .ve-columns, .ve-blockquote-block, blockquote');
    return endsWithBlock && veLoadedSource.text.endsWith('\n') && !serialized.endsWith('\n') ? serialized + '\n' : serialized;
  }

  function serializeVeNodes(children) {
    if (children.length === 0) return '';

    const parts = [];
    for (let cIdx = 0; cIdx < children.length; cIdx++) {
      const child = children[cIdx];
      if (!child || child.nodeType !== 1) {
        const text = child ? (child.textContent || '') : '';
        if (text) parts.push({ text, isBlock: false });
        continue;
      }
      const isBlock = child.classList && (child.classList.contains('ve-block') || child.classList.contains('ve-columns') || child.classList.contains('ve-blockquote-block') || child.tagName === 'BLOCKQUOTE');
      let text = '';
      if (child.classList && child.classList.contains('ve-columns')) {
        text = getVeColumnsRaw(child);
      } else if (child.tagName === 'BLOCKQUOTE' || (child.classList && child.classList.contains('ve-blockquote-block'))) {
        const innerLines = Array.from(child.querySelectorAll('.ve-line'));
        if (innerLines.length > 0) {
          text = innerLines.map(l => getLineRawText(l)).join('\n');
        }
      } else if (child.classList && child.classList.contains('ve-table-block')) {
        text = getVeTableRaw(child);
      } else if (child.hasAttribute && child.hasAttribute('data-ve-raw')) {
        const innerLines = Array.from(child.querySelectorAll('.ve-line'));
        if (innerLines.length > 0) {
          text = innerLines.map(l => getLineRawText(l)).join('\n');
        } else {
          text = child.getAttribute('data-ve-raw') || '';
        }
      } else if (child.classList && child.classList.contains('ve-line')) {
        text = getLineRawText(child);
      } else {
        text = getLineRawText(child);
      }
      parts.push({ text, isBlock });
    }

    let result = '';
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const prev = i > 0 ? parts[i - 1] : null;
      if (i > 0) {
        if (p.isBlock || prev?.isBlock) {
          result += '\n\n';
        } else {
          result += '\n';
        }
      }
      result += p.text;
    }
    return result;
  }

  function setVisualEditorMarkdown(markdownText) {
    if (!visualEditor) return;
    visualEditor.setAttribute('contenteditable', 'true');
    visualEditor.setAttribute('spellcheck', 'true');
    
    if (typeof markdownText !== 'string') markdownText = '';
    const blocks = parseMarkdownBlocks(markdownText);
    visualEditor.innerHTML = '';

    if (blocks.length === 0) {
      const emptyLine = document.createElement('div');
      emptyLine.className = 've-line';
      emptyLine.setAttribute('data-ve-line', 'true');
      emptyLine.innerHTML = '<br>';
      visualEditor.appendChild(emptyLine);
    } else {
      visualEditor.appendChild(buildVeBlocks(blocks));
    }
    veLoadedSource = { text: markdownText, serialized: serializeVeNodes(Array.from(visualEditor.children)) };
  }

  function buildVeBlocks(blocks) {
    const fragment = document.createDocumentFragment();
    for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
      const block = blocks[bIdx];
      if (block.type === 'code') {
        fragment.appendChild(createCodeBlockElement(block));
      } else if (block.type === 'math') {
        fragment.appendChild(createMathBlockElement(block));
      } else if (block.type === 'table') {
        fragment.appendChild(createTableBlockElement(block));
      } else if (block.type === 'columns') {
        fragment.appendChild(createColumnsElement(block));
      } else if (block.type === 'html') {
        fragment.appendChild(createHtmlBlockElement(block));
      } else if (block.type === 'quote') {
        const bq = document.createElement('blockquote');
        bq.className = 've-blockquote-block';
        bq.setAttribute('data-ve-block', 'quote');
        for (const ql of block.lines) {
          const parsed = parseVeLine(ql, false, -1);
          const lineEl = document.createElement('div');
          lineEl.className = parsed.className;
          lineEl.setAttribute('data-ve-line', 'true');
          lineEl.innerHTML = parsed.html;
          bq.appendChild(lineEl);
        }
        applyVisualCalloutStyles(bq);
        fragment.appendChild(bq);
      } else {
        const parsed = parseVeLine(block.raw, false, -1);
        const lineEl = document.createElement('div');
        lineEl.className = parsed.className;
        lineEl.setAttribute('data-ve-line', 'true');
        lineEl.innerHTML = parsed.html;
        fragment.appendChild(lineEl);
      }
    }
    return fragment;
  }

  function isVeUiNode(node) {
    return node.nodeType === 1 && (
      node.hasAttribute('data-ve-ui') ||
      node.classList.contains('ve-task-checkbox') ||
      node.classList.contains('ve-bullet-dot') ||
      node.classList.contains('ve-number-label') ||
      node.classList.contains('katex-inline-container'));
  }

  function getCaretOffsetInLine(lineEl) {
    const sel = window.getSelection();
    if (!sel || !sel.anchorNode || !lineEl.contains(sel.anchorNode)) {
      return 0;
    }
    let pointNode = sel.anchorNode;
    let pointOffset = sel.anchorOffset;

    // Se il cursore è dentro un elemento di sola UI (es. KaTeX renderizzato),
    // consideralo posizionato subito prima di quell'elemento.
    let outermostUi = null;
    for (let c = pointNode.nodeType === 3 ? pointNode.parentElement : pointNode; c && c !== lineEl; c = c.parentElement) {
      if (isVeUiNode(c)) outermostUi = c;
    }
    if (outermostUi) {
      pointNode = outermostUi.parentNode;
      pointOffset = Array.prototype.indexOf.call(pointNode.childNodes, outermostUi);
    }

    const range = document.createRange();
    range.setStart(lineEl, 0);
    try {
      range.setEnd(pointNode, pointOffset);
    } catch (_) {
      return 0;
    }

    let offset = 0;
    let done = false;
    function walk(node) {
      if (done) return;
      if (node.nodeType === 3) {
        if (node === range.endContainer) {
          offset += range.endOffset;
          done = true;
          return;
        }
        if (range.comparePoint(node, node.nodeValue.length) === 0) {
          offset += node.nodeValue.length;
        } else {
          done = true;
        }
      } else if (node.nodeType === 1) {
        if (isVeUiNode(node)) {
          if (range.comparePoint(node, 0) !== 0) done = true;
          return;
        }
        for (let child = node.firstChild; child; child = child.nextSibling) {
          walk(child);
          if (done) return;
        }
      }
    }
    for (let child = lineEl.firstChild; child; child = child.nextSibling) {
      walk(child);
      if (done) break;
    }
    return offset;
  }

  function setCaretOffsetInLine(lineEl, targetOffset) {
    if (!lineEl) return;
    const sel = window.getSelection();
    if (!sel) return;

    let currentOffset = 0;
    let targetNode = null;
    let targetNodeOffset = 0;

    function walk(node) {
      if (targetNode) return;
      if (node.nodeType === 3) {
        const len = node.nodeValue.length;
        if (currentOffset + len >= targetOffset) {
          targetNode = node;
          targetNodeOffset = Math.max(0, Math.min(len, targetOffset - currentOffset));
          return;
        }
        currentOffset += len;
      } else if (node.nodeType === 1) {
        if (node.hasAttribute('data-ve-ui') ||
            node.classList.contains('ve-task-checkbox') ||
            node.classList.contains('ve-bullet-dot') ||
            node.classList.contains('ve-number-label') ||
            node.classList.contains('katex-inline-container')) {
          return;
        }
        for (let child = node.firstChild; child; child = child.nextSibling) {
          walk(child);
          if (targetNode) return;
        }
      }
    }

    walk(lineEl);

    const range = document.createRange();
    const imageToken = targetNode?.parentElement?.closest('.ve-token-image:not(.ve-image-typing)');
    if (imageToken) {
      // Il codice di un'immagine non si mostra: il cursore va prima o dopo
      const atStart = targetNodeOffset === 0 && targetNode === imageToken.firstChild.firstChild;
      if (atStart) range.setStartBefore(imageToken);
      else range.setStartAfter(imageToken);
      range.collapse(true);
    } else if (targetNode) {
      const hiddenParent = targetNode.parentElement?.closest('.ve-hidden');
      if (hiddenParent) {
        hiddenParent.classList.remove('ve-hidden');
      }
      range.setStart(targetNode, targetNodeOffset);
      range.collapse(true);
    } else {
      range.selectNodeContents(lineEl);
      range.collapse(false);
    }

    sel.removeAllRanges();
    sel.addRange(range);
  }

  function foldLineDelimiters(lineEl) {
    if (!lineEl) return;
    const delims = lineEl.querySelectorAll('.ve-delim');
    delims.forEach((d) => d.classList.add('ve-hidden'));
    const mathRaws = lineEl.querySelectorAll('.ve-math-raw');
    mathRaws.forEach((m) => m.classList.add('ve-hidden'));
    const mathPreviews = lineEl.querySelectorAll('.katex-inline-container');
    mathPreviews.forEach((k) => k.classList.remove('ve-hidden'));
    lineEl.querySelectorAll('.ve-html-raw').forEach((m) => m.classList.add('ve-hidden'));
    lineEl.querySelectorAll('.ve-image-typing').forEach((t) => t.classList.remove('ve-image-typing'));
    lineEl.querySelectorAll('.ve-html-inline-preview').forEach((k) => k.classList.remove('ve-hidden'));
    lineEl.querySelectorAll(':scope > .ve-callout-header').forEach((h) => h.classList.remove('ve-hidden'));
  }

  function unfoldLineDelimiters(lineEl) {
    if (!lineEl) return;
    const lineDelims = lineEl.querySelectorAll(':scope > .ve-delim, :scope > .ve-heading-marker, :scope > .ve-bullet-marker, :scope > .ve-task-marker, :scope > .ve-number-marker, :scope > .ve-quote-marker, :scope > .ve-hr-marker');
    lineDelims.forEach((d) => d.classList.remove('ve-hidden'));
    lineEl.querySelectorAll(':scope > .ve-callout-header').forEach((h) => h.classList.add('ve-hidden'));
  }

  // Click su un'area vuota dell'editor (padding/margini): posiziona il cursore sulla riga
  // più vicina in verticale invece di saltare a fine documento. Ritorna false se il punto
  // è sotto l'ultima riga.
  function placeVisualCaretNearPoint(x, y) {
    if (!visualEditor) return false;
    const tops = Array.from(visualEditor.children).filter(el => el.nodeType === 1);
    if (tops.length === 0) return false;
    const lastRect = tops[tops.length - 1].getBoundingClientRect();
    if (y > lastRect.bottom) return false;

    let best = null;
    let bestDist = Infinity;
    for (const el of tops) {
      const r = el.getBoundingClientRect();
      const dist = y < r.top ? r.top - y : (y > r.bottom ? y - r.bottom : 0);
      if (dist < bestDist) { bestDist = dist; best = el; }
      if (dist === 0) break;
    }
    if (!best) return false;

    let lineEl = null;
    if (best.classList.contains('ve-line')) {
      lineEl = best;
    } else if (best.classList.contains('ve-blockquote-block')) {
      const lines = Array.from(best.querySelectorAll('.ve-line'));
      let bd = Infinity;
      for (const l of lines) {
        const r = l.getBoundingClientRect();
        const d = y < r.top ? r.top - y : (y > r.bottom ? y - r.bottom : 0);
        if (d < bd) { bd = d; lineEl = l; }
      }
    } else {
      return true; // blocco (codice/math/tabella): lascia il comportamento di default
    }
    if (!lineEl) return false;

    const r = lineEl.getBoundingClientRect();
    const raw = getLineRawText(lineEl);
    const targetY = Math.min(Math.max(y, r.top + 1), r.bottom - 1);
    const targetX = Math.min(Math.max(x, r.left + 1), r.right - 1);
    let placed = false;
    if (document.caretRangeFromPoint) {
      const cr = document.caretRangeFromPoint(targetX, targetY);
      if (cr && lineEl.contains(cr.startContainer)) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(cr);
        placed = true;
      }
    }
    if (!placed) setCaretOffsetInLine(lineEl, x < r.left + r.width / 2 ? 0 : raw.length);
    if (lastActiveLineEl && lastActiveLineEl !== lineEl) foldLineDelimiters(lastActiveLineEl);
    lastActiveLineEl = lineEl;
    updateVisualDelimitersVisibility();
    return true;
  }

  // Frecce / Backspace / Canc vicino a una formula inline $...$: muove o cancella un
  // carattere alla volta nel sorgente, così la formula si scompone invece di sparire.
  function handleInlineMathKey(e) {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
    if (!['ArrowLeft', 'ArrowRight', 'Backspace', 'Delete'].includes(e.key)) return false;
    const sel = window.getSelection();
    if (!sel || !sel.isCollapsed || !sel.anchorNode) return false;
    const lineEl = getLineFromNode(sel.anchorNode);
    if (!lineEl || (lineEl.closest('.ve-block') && !lineEl.classList.contains('ve-cell')) ||
        lineEl.classList.contains('ve-code-line') || lineEl.classList.contains('ve-math-line') || lineEl.classList.contains('ve-table-line')) return false;
    const tokens = Array.from(lineEl.querySelectorAll('.ve-token-math')).map(t => ({
      start: parseInt(t.getAttribute('data-ve-start'), 10),
      end: parseInt(t.getAttribute('data-ve-end'), 10)
    })).filter(t => !isNaN(t.start) && !isNaN(t.end));
    if (tokens.length === 0) return false;

    const raw = getLineRawText(lineEl);
    const off = getCaretOffsetInLine(lineEl);
    const within = (o) => tokens.some(t => o >= t.start && o <= t.end);

    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const target = e.key === 'ArrowLeft' ? off - 1 : off + 1;
      if (target < 0 || target > raw.length) return false;
      if (!within(off) && !within(target)) return false;
      e.preventDefault();
      e.stopPropagation();
      setCaretOffsetInLine(lineEl, target);
      lastActiveLineEl = lineEl;
      updateVisualDelimitersVisibility();
      setCaretOffsetInLine(lineEl, target);
      return true;
    }

    const delPos = e.key === 'Backspace' ? off - 1 : off;
    if (delPos < 0 || delPos >= raw.length) return false;
    if (!tokens.some(t => delPos >= t.start && delPos < t.end)) return false;
    e.preventDefault();
    e.stopPropagation();
    const newRaw = raw.slice(0, delPos) + raw.slice(delPos + 1);
    renderVeLine(lineEl, newRaw, true, delPos);
    setCaretOffsetInLine(lineEl, delPos);
    lastActiveLineEl = lineEl;
    updateVisualDelimitersVisibility();
    setCaretOffsetInLine(lineEl, delPos);
    syncVisualModeToEditor();
    recordVisualChange(true);
    if (typeof debouncedCheckAndFormatCompletedBlocks === 'function') {
      debouncedCheckAndFormatCompletedBlocks(visualEditor);
    }
    return true;
  }

  function updateVisualDelimitersVisibility() {
    if (!isVisualModeActive || !visualEditor) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    if (!sel || !sel.anchorNode || !visualEditor.contains(sel.anchorNode)) {
      if (lastActiveLineEl) {
        foldLineDelimiters(lastActiveLineEl);
        lastActiveLineEl = null;
      }
      if (currentActiveBlockEl) {
        deactivateBlockEditor(currentActiveBlockEl);
      }
      return;
    }

    // Check if selection moved out of active block
    if (currentActiveBlockEl && !currentActiveBlockEl.contains(sel.anchorNode)) {
      deactivateBlockEditor(currentActiveBlockEl);
    }

    const currentLineEl = getLineFromNode(sel.anchorNode);

    if (lastActiveLineEl && lastActiveLineEl !== currentLineEl) {
      foldLineDelimiters(lastActiveLineEl);
    }

    if (currentLineEl) {
      lastActiveLineEl = currentLineEl;
      unfoldLineDelimiters(currentLineEl);

      const caretOffset = getCaretOffsetInLine(currentLineEl);
      const tokens = currentLineEl.querySelectorAll('.ve-token');
      tokens.forEach((token) => {
        if (token.classList.contains('ve-token-image')) {
          if (!token.contains(sel.anchorNode)) token.classList.remove('ve-image-typing');
          return;
        }
        const start = parseInt(token.getAttribute('data-ve-start'), 10);
        const end = parseInt(token.getAttribute('data-ve-end'), 10);
        const isInside = !isNaN(start) && !isNaN(end) && caretOffset >= start && caretOffset <= end;
        const delims = token.querySelectorAll('.ve-delim');
        delims.forEach((d) => {
          d.classList.toggle('ve-hidden', !isInside);
        });
        const mathRaw = token.querySelector('.ve-math-raw');
        if (mathRaw) {
          mathRaw.classList.toggle('ve-hidden', !isInside);
        }
        const mathPreview = token.querySelector('.katex-inline-container');
        if (mathPreview) {
          mathPreview.classList.toggle('ve-hidden', isInside);
        }
        const htmlRaw = token.querySelector(':scope > .ve-html-raw');
        if (htmlRaw) htmlRaw.classList.toggle('ve-hidden', !isInside);
        const htmlPreview = token.querySelector(':scope > .ve-html-inline-preview');
        if (htmlPreview) htmlPreview.classList.toggle('ve-hidden', isInside);
      });
    }
  }

  // ===== VISUAL MODE UNDO / REDO MANAGER =====
  let visualUndoStack = [];
  let visualRedoStack = [];
  let currentVisualSnapshot = null;
  let visualTypingTimer = null;
  let isVisualTypingBurst = false;
  let isRestoringVisualSnapshot = false;
  const MAX_VISUAL_HISTORY = 150;

  function getVisualCaretPosition() {
    if (!visualEditor) return null;
    const sel = window.getSelection();
    if (!sel || !sel.anchorNode || !visualEditor.contains(sel.anchorNode)) return null;

    const lineEl = getLineFromNode(sel.anchorNode);
    if (!lineEl) return null;

    const offset = getCaretOffsetInLine(lineEl);
    const allLines = Array.from(visualEditor.querySelectorAll('.ve-line'));
    const lineIndex = allLines.indexOf(lineEl);

    const blockEl = lineEl.closest('.ve-block');
    let blockIndex = -1;
    let lineInBlockIndex = -1;
    if (blockEl) {
      const allBlocks = Array.from(visualEditor.querySelectorAll('.ve-block'));
      blockIndex = allBlocks.indexOf(blockEl);
      const blockLines = Array.from(blockEl.querySelectorAll('.ve-line'));
      lineInBlockIndex = blockLines.indexOf(lineEl);
    }
    return { lineIndex, offset, blockIndex, lineInBlockIndex };
  }

  function getVisualSnapshot() {
    if (!visualEditor) return null;
    return {
      markdown: getVisualEditorMarkdown(),
      cursor: getVisualCaretPosition()
    };
  }

  function initVisualHistory() {
    if (!isVisualModeActive) return;
    const currentMd = getVisualEditorMarkdown();
    const cursor = getVisualCaretPosition();
    currentVisualSnapshot = { markdown: currentMd, cursor };
    visualUndoStack = [];
    visualRedoStack = [];
    isVisualTypingBurst = false;
    if (visualTypingTimer) {
      clearTimeout(visualTypingTimer);
      visualTypingTimer = null;
    }
  }

  function finalizeVisualTypingBurst() {
    if (visualTypingTimer) {
      clearTimeout(visualTypingTimer);
      visualTypingTimer = null;
    }
    if (!isVisualTypingBurst) return;
    isVisualTypingBurst = false;
    saveVisualSnapshotImmediate();
  }

  function recordVisualChange(isTyping = false) {
    if (isRestoringVisualSnapshot || !isVisualModeActive) return;

    if (isTyping) {
      if (!isVisualTypingBurst) {
        if (!currentVisualSnapshot) {
          currentVisualSnapshot = getVisualSnapshot();
        }
        isVisualTypingBurst = true;
      }
      if (visualTypingTimer) clearTimeout(visualTypingTimer);
      visualTypingTimer = setTimeout(() => {
        finalizeVisualTypingBurst();
      }, 400);
      return;
    }

    finalizeVisualTypingBurst();
    saveVisualSnapshotImmediate();
  }

  function saveVisualSnapshotImmediate() {
    if (isRestoringVisualSnapshot || !isVisualModeActive) return;
    const currentMd = getVisualEditorMarkdown();
    const currentCursor = getVisualCaretPosition();

    if (!currentVisualSnapshot) {
      currentVisualSnapshot = { markdown: currentMd, cursor: currentCursor };
      return;
    }

    if (currentVisualSnapshot.markdown === currentMd) {
      currentVisualSnapshot.cursor = currentCursor;
      return;
    }

    visualUndoStack.push(currentVisualSnapshot);
    if (visualUndoStack.length > MAX_VISUAL_HISTORY) {
      visualUndoStack.shift();
    }
    currentVisualSnapshot = { markdown: currentMd, cursor: currentCursor };
    visualRedoStack = [];
  }

  function restoreVisualSnapshot(snapshot) {
    if (!snapshot || !visualEditor) return;
    setVisualEditorMarkdown(snapshot.markdown);

    if (editor) {
      isProgrammaticEdit = true;
      editor.value = snapshot.markdown;
      isProgrammaticEdit = false;

      const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
      if (activeTab) {
        activeTab.content = snapshot.markdown;
      }
      setDirty(true);
      if (typeof updateWordCount === 'function') updateWordCount();
      if (typeof updatePreview === 'function') updatePreview();
      if (typeof updateEditorOverlay === 'function') updateEditorOverlay();
    }

    const cursor = snapshot.cursor;
    if (!cursor) {
      const firstLine = visualEditor.querySelector('.ve-line');
      if (firstLine) setCaretOffsetInLine(firstLine, 0);
      return;
    }

    if (cursor.blockIndex >= 0) {
      const allBlocks = Array.from(visualEditor.querySelectorAll('.ve-block'));
      if (cursor.blockIndex < allBlocks.length) {
        const targetBlock = allBlocks[cursor.blockIndex];
        activateBlockEditor(targetBlock);
        const blockLines = Array.from(targetBlock.querySelectorAll('.ve-line'));
        if (blockLines.length > 0) {
          const lineIdx = Math.min(Math.max(0, cursor.lineInBlockIndex), blockLines.length - 1);
          const targetLine = blockLines[lineIdx];
          const maxOffset = getLineRawText(targetLine).length;
          const offset = Math.min(Math.max(0, cursor.offset), maxOffset);
          setCaretOffsetInLine(targetLine, offset);
          targetLine.scrollIntoView({ behavior: 'auto', block: 'nearest' });
          return;
        }
      }
    }

    const allLines = Array.from(visualEditor.querySelectorAll('.ve-line'));
    if (allLines.length > 0) {
      const lineIdx = Math.min(Math.max(0, cursor.lineIndex), allLines.length - 1);
      const targetLine = allLines[lineIdx];
      const maxOffset = getLineRawText(targetLine).length;
      const offset = Math.min(Math.max(0, cursor.offset), maxOffset);
      lastActiveLineEl = targetLine;
      setCaretOffsetInLine(targetLine, offset);
      targetLine.scrollIntoView({ behavior: 'auto', block: 'nearest' });
    }
  }

  function visualModeUndo() {
    if (!isVisualModeActive) return;

    if (isVisualTypingBurst) {
      if (visualTypingTimer) {
        clearTimeout(visualTypingTimer);
        visualTypingTimer = null;
      }
      isVisualTypingBurst = false;

      const currentMd = getVisualEditorMarkdown();
      const currentCursor = getVisualCaretPosition();

      if (currentVisualSnapshot && currentVisualSnapshot.markdown !== currentMd) {
        visualRedoStack.push({ markdown: currentMd, cursor: currentCursor });
        const targetState = currentVisualSnapshot;
        isRestoringVisualSnapshot = true;
        try {
          restoreVisualSnapshot(targetState);
        } finally {
          isRestoringVisualSnapshot = false;
        }
        return;
      }
    }

    if (visualUndoStack.length === 0) {
      return;
    }

    const currentMd = getVisualEditorMarkdown();
    const currentCursor = getVisualCaretPosition();
    const currentState = { markdown: currentMd, cursor: currentCursor };

    const prevState = visualUndoStack.pop();
    visualRedoStack.push(currentState);
    currentVisualSnapshot = prevState;

    isRestoringVisualSnapshot = true;
    try {
      restoreVisualSnapshot(prevState);
    } finally {
      isRestoringVisualSnapshot = false;
    }
  }

  function visualModeRedo() {
    if (!isVisualModeActive) return;

    finalizeVisualTypingBurst();

    if (visualRedoStack.length === 0) {
      return;
    }

    const currentMd = getVisualEditorMarkdown();
    const currentCursor = getVisualCaretPosition();
    const currentState = { markdown: currentMd, cursor: currentCursor };

    const nextState = visualRedoStack.pop();
    visualUndoStack.push(currentState);
    currentVisualSnapshot = nextState;

    isRestoringVisualSnapshot = true;
    try {
      restoreVisualSnapshot(nextState);
    } finally {
      isRestoringVisualSnapshot = false;
    }
  }

  let syncTimeout = null;
  function syncVisualModeToEditor(force = false) {
    if ((!isVisualModeActive && !force) || !editor) return;
    ensureVeColumnLines();
    const currentMd = getVisualEditorMarkdown();
    if (editor.value !== currentMd) {
      isProgrammaticEdit = true;
      editor.value = currentMd;
      isProgrammaticEdit = false;

      const activeTab = getActiveTab();
      if (activeTab) {
        activeTab.content = currentMd;
      }
      setDirty(true);
      if (typeof updateWordCount === 'function') updateWordCount();

      clearTimeout(syncTimeout);
      syncTimeout = setTimeout(() => {
        updatePreview();
        updateEditorOverlay();
      }, 150);
    }
  }

  function syncVisualModeFromEditor() {
    if (!isVisualModeActive) return;
    const content = editor ? editor.value : '';
    setVisualEditorMarkdown(content);
    if (visualEditor) {
      const firstLine = visualEditor.querySelector('.ve-line');
      if (firstLine) {
        setCaretOffsetInLine(firstLine, 0);
      }
    }
  }

  function deactivateCurrentVisualBlock() {
    if (lastActiveLineEl) {
      foldLineDelimiters(lastActiveLineEl);
      lastActiveLineEl = null;
    }
    if (currentActiveBlockEl) {
      deactivateBlockEditor(currentActiveBlockEl);
    }
  }

  function setVisualMode(active) {
    if (typeof hideLinkPreview === 'function') hideLinkPreview();
    const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
    if (active && (!activeTab || activeTab.isPdf || activeTab.isGraph || tabs.length === 0)) return;

    const containerEl = document.getElementById("container") || (typeof viewContainer !== 'undefined' ? viewContainer : null);
    if (!containerEl) return;

    const targetActive = !!active;
    const modeChanged = targetActive !== isVisualModeActive;
    if (activeTab && modeChanged) saveTabScroll(activeTab);
    const veContainer = document.getElementById("visual-editor-container") || visualEditorContainer;
    const ve = document.getElementById("visual-editor") || visualEditor;

    if (targetActive) {
      if (containerEl.classList.contains("solo-editor")) {
        previousViewMode = "solo-editor";
      } else if (containerEl.classList.contains("solo-preview")) {
        previousViewMode = "solo-preview";
      } else {
        previousViewMode = "split-view";
      }

      isVisualModeActive = true;
      containerEl.className = "visual-mode";
      if (veContainer) veContainer.classList.remove("hidden");
      if (ve) {
        ve.classList.toggle('align-left', (localStorage.getItem('mark.previewTextAlign') || 'justify') === 'left');
      }

      syncVisualModeFromEditor();
      initVisualHistory();
      if ((!editor || editor.value.length === 0) && typeof startTypewriterEffect === 'function') {
        startTypewriterEffect();
      }
      if (ve) {
        ve.focus();
      }
    } else {
      deactivateCurrentVisualBlock();
      syncVisualModeToEditor(true);
      isVisualModeActive = false;

      if (veContainer) veContainer.classList.add("hidden");
      containerEl.className = previousViewMode || "split-view";

      updatePreview();
      if ((!editor || editor.value.length === 0) && typeof startTypewriterEffect === 'function') {
        startTypewriterEffect();
      }
      editor?.focus();
    }

    if (modeChanged && activeTab && !activeTab.isPdf && !activeTab.isGraph) restoreTabScroll(activeTab);

    if (typeof updatePreviewExportPosition === 'function') {
      requestAnimationFrame(() => updatePreviewExportPosition());
    }

    // Ricalcola la ricerca aperta sul nuovo editor (visual o testuale)
    const searchContainerEl = document.getElementById("search-container");
    if (searchContainerEl && !searchContainerEl.classList.contains("hidden")) {
      setTimeout(() => performSearch(false), 30);
    }
  }

  function getRangeOffsetInLine(lineEl, container, inOffset) {
    let offset = 0;
    let found = false;
    function walk(node) {
      if (found) return;
      if (node === container && node.nodeType === 1) {
        for (let i = 0; i < inOffset && i < node.childNodes.length; i++) {
          walk(node.childNodes[i]);
        }
        found = true;
        return;
      }
      if (node.nodeType === 3) {
        if (node === container) {
          offset += inOffset;
          found = true;
          return;
        }
        offset += node.nodeValue.length;
      } else if (node.nodeType === 1) {
        if (node.hasAttribute('data-ve-ui') ||
            node.classList.contains('ve-task-checkbox') ||
            node.classList.contains('ve-bullet-dot') ||
            node.classList.contains('ve-number-label') ||
            node.classList.contains('katex-inline-container')) {
          return;
        }
        for (let child = node.firstChild; child; child = child.nextSibling) {
          walk(child);
          if (found) return;
        }
      }
    }
    walk(lineEl);
    return offset;
  }

  function setSelectionRangeInLine(lineEl, startOffset, endOffset) {
    if (!lineEl) return;
    const sel = window.getSelection();
    if (!sel) return;

    if (startOffset === endOffset) {
      setCaretOffsetInLine(lineEl, startOffset);
      return;
    }

    let currentOffset = 0;
    let startNode = null, startNodeOffset = 0;
    let endNode = null, endNodeOffset = 0;

    function walk(node) {
      if (startNode && endNode) return;
      if (node.nodeType === 3) {
        const len = node.nodeValue.length;
        if (!startNode && currentOffset + len >= startOffset) {
          startNode = node;
          startNodeOffset = Math.max(0, Math.min(len, startOffset - currentOffset));
        }
        if (!endNode && currentOffset + len >= endOffset) {
          endNode = node;
          endNodeOffset = Math.max(0, Math.min(len, endOffset - currentOffset));
        }
        currentOffset += len;
      } else if (node.nodeType === 1) {
        if (node.hasAttribute('data-ve-ui') ||
            node.classList.contains('ve-task-checkbox') ||
            node.classList.contains('ve-bullet-dot') ||
            node.classList.contains('ve-number-label') ||
            node.classList.contains('katex-inline-container')) {
          return;
        }
        for (let child = node.firstChild; child; child = child.nextSibling) {
          walk(child);
          if (startNode && endNode) return;
        }
      }
    }

    walk(lineEl);

    if (startNode && !endNode) {
      let lastTextNode = null;
      function findLast(n) {
        if (n.nodeType === 3) { lastTextNode = n; return; }
        if (n.nodeType === 1) {
          if (n.hasAttribute('data-ve-ui')) return;
          for (let c = n.lastChild; c; c = c.previousSibling) {
            findLast(c);
            if (lastTextNode) return;
          }
        }
      }
      findLast(lineEl);
      if (lastTextNode) {
        endNode = lastTextNode;
        endNodeOffset = lastTextNode.nodeValue.length;
      }
    }

    if (startNode && endNode) {
      const range = document.createRange();
      range.setStart(startNode, startNodeOffset);
      range.setEnd(endNode, endNodeOffset);
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      setCaretOffsetInLine(lineEl, endOffset);
    }
  }

  function getSelectedVisualLines() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !visualEditor) return null;
    const anchorLine = getLineFromNode(sel.anchorNode);
    const focusLine = getLineFromNode(sel.focusNode);
    if (!anchorLine || !focusLine) return null;

    if (anchorLine === focusLine) {
      return { isMultiLine: false, startLine: anchorLine, endLine: anchorLine };
    }

    const position = anchorLine.compareDocumentPosition(focusLine);
    let startLine = anchorLine;
    let endLine = focusLine;
    let startContainer = sel.anchorNode;
    let startOffset = sel.anchorOffset;
    let endContainer = sel.focusNode;
    let endOffset = sel.focusOffset;

    if (position & Node.DOCUMENT_POSITION_PRECEDING) {
      startLine = focusLine;
      endLine = anchorLine;
      startContainer = sel.focusNode;
      startOffset = sel.focusOffset;
      endContainer = sel.anchorNode;
      endOffset = sel.anchorOffset;
    }

    const allLines = Array.from(visualEditor.querySelectorAll('.ve-line'));
    const startIdx = allLines.indexOf(startLine);
    const endIdx = allLines.indexOf(endLine);
    if (startIdx === -1 || endIdx === -1) {
      return { isMultiLine: false, startLine: anchorLine, endLine: anchorLine };
    }

    const selectedLines = allLines.slice(Math.min(startIdx, endIdx), Math.max(startIdx, endIdx) + 1);
    return {
      isMultiLine: true,
      lines: selectedLines,
      startLine,
      endLine,
      startOffsetInLine: getRangeOffsetInLine(startLine, startContainer, startOffset),
      endOffsetInLine: getRangeOffsetInLine(endLine, endContainer, endOffset)
    };
  }

  function applyFormattingToActiveVisualBlock(prefix, suffix, defaultText = 'text') {
    if (!isVisualModeActive || !visualEditor) return false;
    const sel = window.getSelection();
    let lineEl = sel?.anchorNode ? (typeof getLineFromNode === 'function' ? getLineFromNode(sel.anchorNode) : null) : null;
    if (!lineEl) {
      const lines = visualEditor.querySelectorAll('.ve-line');
      if (lines.length > 0) lineEl = lines[lines.length - 1];
      else return false;
    }

    // Check if multi-line selection
    const selInfo = typeof getSelectedVisualLines === 'function' ? getSelectedVisualLines() : null;
    if (selInfo && selInfo.isMultiLine && selInfo.lines.length > 1) {
      selInfo.lines.forEach((l, idx) => {
        const raw = getLineRawText(l);
        let newRaw = raw;
        if (suffix) {
          if (idx === 0) {
            const start = selInfo.startOffsetInLine;
            const before = raw.slice(0, start);
            const selected = raw.slice(start);
            newRaw = before + prefix + selected + suffix;
          } else if (idx === selInfo.lines.length - 1) {
            const end = selInfo.endOffsetInLine;
            const selected = raw.slice(0, end);
            const after = raw.slice(end);
            newRaw = prefix + selected + suffix + after;
          } else {
            newRaw = prefix + raw + suffix;
          }
        } else {
          newRaw = prefix + raw;
        }
        if (l.classList.contains('ve-code-line') || l.classList.contains('ve-code-fence') ||
            l.classList.contains('ve-math-line') || l.classList.contains('ve-math-fence') ||
            l.classList.contains('ve-table-line')) {
          l.innerHTML = escapeVeHtml(newRaw) || '<br>';
        } else {
          const parsed = parseVeLine(newRaw, false, -1);
          l.className = parsed.className;
          l.innerHTML = parsed.html;
        }
      });
      syncVisualModeToEditor();
      if (typeof saveVisualSnapshotImmediate === 'function') {
        saveVisualSnapshotImmediate();
      }
      return true;
    }

    const rawText = getLineRawText(lineEl);
    let startOffset = getCaretOffsetInLine(lineEl);
    let endOffset = startOffset;

    if (sel && !sel.isCollapsed && lineEl.contains(sel.anchorNode) && lineEl.contains(sel.focusNode)) {
      const range = sel.getRangeAt(0);
      const startRange = range.cloneRange();
      startRange.collapse(true);
      const endRange = range.cloneRange();
      endRange.collapse(false);

      startOffset = getRangeOffsetInLine(lineEl, startRange.startContainer, startRange.startOffset);
      endOffset = getRangeOffsetInLine(lineEl, endRange.startContainer, endRange.startOffset);
    }

    if (startOffset > endOffset) {
      const tmp = startOffset;
      startOffset = endOffset;
      endOffset = tmp;
    }

    const hasSelection = startOffset !== endOffset;
    let selectedText = hasSelection ? rawText.slice(startOffset, endOffset) : '';

    // Check if already formatted to toggle off
    let isAlreadyFormatted = false;
    let unformattedStart = startOffset;
    let unformattedEnd = endOffset;
    let unwrappedText = selectedText;

    if (suffix && hasSelection) {
      if (selectedText.startsWith(prefix) && selectedText.endsWith(suffix) && selectedText.length >= prefix.length + suffix.length) {
        isAlreadyFormatted = true;
        unwrappedText = selectedText.slice(prefix.length, selectedText.length - suffix.length);
      } else if (
        startOffset >= prefix.length &&
        rawText.slice(startOffset - prefix.length, startOffset) === prefix &&
        rawText.slice(endOffset, endOffset + suffix.length) === suffix
      ) {
        isAlreadyFormatted = true;
        unformattedStart = startOffset - prefix.length;
        unformattedEnd = endOffset + suffix.length;
        unwrappedText = selectedText;
      }
    }

    let replacement = '';
    let newRaw = '';
    let selectStart = startOffset;
    let selectEnd = endOffset;

    if (isAlreadyFormatted) {
      replacement = unwrappedText;
      newRaw = rawText.slice(0, unformattedStart) + replacement + rawText.slice(unformattedEnd);
      selectStart = unformattedStart;
      selectEnd = unformattedStart + replacement.length;
    } else {
      const textToWrap = selectedText || (hasSelection ? '' : (defaultText === 'text' ? '' : defaultText));
      replacement = prefix + textToWrap + suffix;
      newRaw = rawText.slice(0, startOffset) + replacement + rawText.slice(endOffset);
      if (hasSelection || textToWrap.length > 0) {
        selectStart = startOffset + prefix.length;
        selectEnd = selectStart + textToWrap.length;
      } else {
        selectStart = startOffset + prefix.length;
        selectEnd = selectStart;
      }
    }

    if (lineEl.classList.contains('ve-code-line') || lineEl.classList.contains('ve-code-fence') ||
        lineEl.classList.contains('ve-math-line') || lineEl.classList.contains('ve-math-fence') ||
        lineEl.classList.contains('ve-table-line')) {
      lineEl.innerHTML = escapeVeHtml(newRaw) || '<br>';
    } else {
      renderVeLine(lineEl, newRaw, true, selectStart);
    }

    if (selectStart === selectEnd) {
      setCaretOffsetInLine(lineEl, selectStart);
    } else {
      setSelectionRangeInLine(lineEl, selectStart, selectEnd);
    }
    syncVisualModeToEditor();
    if (typeof saveVisualSnapshotImmediate === 'function') {
      saveVisualSnapshotImmediate();
    }
    return true;
  }

  if (visualEditor) {
    visualEditor.setAttribute('contenteditable', 'true');
    visualEditor.setAttribute('spellcheck', 'true');

    // Paste handler for images and text in Visual Mode
    visualEditor.addEventListener('paste', async (e) => {
      stopTypewriterEffect();
      // Incolla in una cella di tabella: solo testo su una riga
      const pasteSel = window.getSelection();
      const pasteNode = pasteSel?.anchorNode;
      const pasteEl = pasteNode ? (pasteNode.nodeType === 3 ? pasteNode.parentElement : pasteNode) : null;
      if (pasteEl && pasteEl.closest && pasteEl.closest('.ve-cell')) {
        e.preventDefault();
        const text = (e.clipboardData?.getData('text/plain') || '').replace(/\r?\n+/g, ' ');
        if (text) document.execCommand('insertText', false, text);
        return;
      }
      const clipboardItems = e.clipboardData?.items || [];
      const hasPasteContent = !!e.clipboardData?.getData('text/plain') || Array.from(clipboardItems).some(it => it.type.indexOf('image') !== -1);
      if (hasPasteContent && pasteSel && !pasteSel.isCollapsed) clearVeSelection();
      for (let i = 0; i < clipboardItems.length; i++) {
        const item = clipboardItems[i];
        if (item.type.indexOf('image') !== -1) {
          e.preventDefault();
          const caretNode = window.getSelection()?.anchorNode;
          const pasteLineEl = caretNode ? getLineFromNode(caretNode) : null;

          if (!currentFilePath) {
            dialog.showMessageBoxSync({
              type: 'info',
              title: i18n.t('dialog_paste_img_title') || 'Salvataggio richiesto',
              message: i18n.t('dialog_paste_img_message') || 'Salva il file prima di incollare immagini.'
            });
            const file = dialog.showSaveDialogSync({ filters: [{ name: "Markdown", extensions: ["md"] }] });
            if (!file) return;
            fs.writeFileSync(file, editor ? editor.value : '', "utf8");
            currentFilePath = file;
            setDirty(false);
          }

          const blob = item.getAsFile();
          const reader = new FileReader();
          reader.onload = () => {
            const buffer = Buffer.from(reader.result);
            const timestamp = Date.now();
            const imageExt = (blob.type.split('/')[1] || 'png').split('+')[0];
            const imageName = `image_${timestamp}.${imageExt}`;
            const folderPath = path.dirname(currentFilePath);
            const imagesDir = path.join(folderPath, "images");
            if (!fs.existsSync(imagesDir)) fs.mkdirSync(imagesDir);
            const imagePath = path.join(imagesDir, imageName);
            fs.writeFileSync(imagePath, buffer);
            const relativeImagePath = path.relative(folderPath, imagePath).replace(/\\/g, "/");
            insertVeImageBlock(relativeImagePath, imageName, pasteLineEl);
          };
          reader.readAsArrayBuffer(blob);
          return;
        }
      }

      // Plain text paste with multi-line or block detection
      const pastedText = e.clipboardData?.getData('text/plain');
      if (pastedText && (pastedText.includes('\n') || pastedText.includes('```') || pastedText.includes('$$') || pastedText.includes('|'))) {
        e.preventDefault();
        const sel = window.getSelection();
        const lineEl = sel?.anchorNode ? getLineFromNode(sel.anchorNode) : null;
        if (lineEl && lineEl.closest('.ve-block.ve-active')) {
          document.execCommand('insertText', false, pastedText);
          syncVisualModeToEditor();
          saveVisualSnapshotImmediate();
          return;
        }

        const lines = pastedText.split('\n');
        if (lineEl) {
          const caretOffset = getCaretOffsetInLine(lineEl);
          const rawText = getLineRawText(lineEl);
          const before = rawText.slice(0, caretOffset);
          const after = rawText.slice(caretOffset);

          const firstCombined = before + lines[0];
          const lastCombined = (lines.length > 1 ? lines[lines.length - 1] : firstCombined) + after;

          if (lines.length === 1) {
            const parsed = parseVeLine(firstCombined + after, true, firstCombined.length);
            lineEl.className = parsed.className;
            lineEl.innerHTML = parsed.html;
            setCaretOffsetInLine(lineEl, firstCombined.length);
          } else {
            const parsedFirst = parseVeLine(firstCombined, false, -1);
            lineEl.className = parsedFirst.className;
            lineEl.innerHTML = parsedFirst.html;

            let prev = lineEl;
            for (let idx = 1; idx < lines.length - 1; idx++) {
              const div = document.createElement('div');
              div.setAttribute('data-ve-line', 'true');
              const p = parseVeLine(lines[idx], false, -1);
              div.className = p.className;
              div.innerHTML = p.html;
              prev.after(div);
              prev = div;
            }
            const lastDiv = document.createElement('div');
            lastDiv.setAttribute('data-ve-line', 'true');
            const pLast = parseVeLine(lastCombined, true, lines[lines.length - 1].length);
            lastDiv.className = pLast.className;
            lastDiv.innerHTML = pLast.html;
            prev.after(lastDiv);
            setCaretOffsetInLine(lastDiv, lines[lines.length - 1].length);
          }
        } else {
          setVisualEditorMarkdown(getVisualEditorMarkdown() + '\n' + pastedText);
        }

        checkAndFormatCompletedBlocks(visualEditor);
        syncVisualModeToEditor();
        saveVisualSnapshotImmediate();
        return;
      }
    });

    visualEditor.addEventListener('beforeinput', (e) => {
      if (typeof isTypewriterActive !== 'undefined' && isTypewriterActive) {
        stopTypewriterEffect();
      }
      if (!e.cancelable || e.isComposing) return;
      if (/^delete(Content|Word|SoftLine|HardLine|EntireSoftLine)/.test(e.inputType)) {
        if (deleteVeSelection()) e.preventDefault();
      } else if ((e.inputType === 'insertText' || e.inputType === 'insertReplacementText') && e.data) {
        if (deleteVeSelection({ typing: true })) {
          e.preventDefault();
          document.execCommand('insertText', false, e.data);
        }
      }
    });

    let isHandlingInput = false;
    visualEditor.addEventListener('input', () => {
      if (typeof isTypewriterActive !== 'undefined' && isTypewriterActive) {
        stopTypewriterEffect();
      } else if (!editor || editor.value.length === 0) {
        if (typewriterIdleTimer) clearTimeout(typewriterIdleTimer);
        typewriterIdleTimer = setTimeout(() => {
          const isStillEmpty = (!editor || editor.value.length === 0) && (typeof getVisualEditorMarkdown !== 'function' || getVisualEditorMarkdown().length === 0);
          if (isStillEmpty && !isTypewriterActive && typeof startTypewriterEffect === 'function') {
            startTypewriterEffect();
          }
        }, 500);
      }
      if (isHandlingInput) return;
      isHandlingInput = true;
      try {
        const sel = window.getSelection();
        const lineEl = sel?.anchorNode ? getLineFromNode(sel.anchorNode) : null;
        if (!lineEl) {
          const lines = visualEditor.querySelectorAll('.ve-line');
          if (lines.length === 0) {
            visualEditor.innerHTML = '<div class="ve-line" data-ve-line="true"><br></div>';
            const fl = visualEditor.querySelector('.ve-line');
            setCaretOffsetInLine(fl, 0);
          }
          syncVisualModeToEditor();
          recordVisualChange(true);
          return;
        }

        // If inside an active block editor (code, math, table)
        const insideBlock = lineEl.closest('.ve-block');
        if (insideBlock && insideBlock.classList.contains('ve-active')) {
          const type = insideBlock.getAttribute('data-ve-block');
          const lineEls = Array.from(insideBlock.querySelectorAll('.ve-line'));
          const innerLines = lineEls.map(l => getLineRawText(l));

          // Se i delimitatori sono stati eliminati o il blocco è vuoto/invalido, converti subito in normali righe
          if (!isBlockValid(type, innerLines)) {
            const lineIndex = lineEls.indexOf(lineEl);
            const caretOffset = getCaretOffsetInLine(lineEl);
            unwrapBlockToLines(insideBlock, Math.max(0, lineIndex), caretOffset);
            return;
          }

          if (type === 'math') {
            const mathLive = insideBlock.querySelector('.ve-math-live');
            if (mathLive) {
              const mathBody = innerLines.length > 2
                ? innerLines.slice(1, innerLines.length - 1).join('\n')
                : (innerLines[0] || '').replace(/^\$\$/, '').replace(/\$\$/, '');
              mathLive.innerHTML = renderKatexDisplay(mathBody);
            }
          }
          if (type === 'html') {
            const htmlLive = insideBlock.querySelector('.ve-html-live');
            if (htmlLive) htmlLive.innerHTML = buildVeHtmlPreviewInner(innerLines.join('\n'));
          }
          syncVisualModeToEditor();
          recordVisualChange(true);
          return;
        }

        const caretOffset = getCaretOffsetInLine(lineEl);
        const rawText = getLineRawText(lineEl);
        renderVeLine(lineEl, rawText, true, caretOffset);
        setCaretOffsetInLine(lineEl, caretOffset);
        syncVisualModeToEditor();
        recordVisualChange(true);

        // Real-time block completion detection
        debouncedCheckAndFormatCompletedBlocks(visualEditor);
      } finally {
        isHandlingInput = false;
      }
    });

    visualEditor.addEventListener('keydown', (e) => {
      if (typeof isTypewriterActive !== 'undefined' && isTypewriterActive && !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab'].includes(e.key)) {
        stopTypewriterEffect();
      }
      const isCmdOrCtrl = e.metaKey || e.ctrlKey;
      // Accenti e IME: la composizione non si può annullare, quindi la selezione si toglie prima
      if (!isCmdOrCtrl && !e.isComposing && (e.key === 'Dead' || e.key === 'Process')) {
        deleteVeSelection({ typing: true });
      }
      if (e.key === 'Enter' && !isCmdOrCtrl && !e.isComposing) {
        const enterSel = window.getSelection();
        const enterNode = enterSel && !enterSel.isCollapsed ? enterSel.anchorNode : null;
        if (enterNode && !(enterNode.nodeType === 3 ? enterNode.parentElement : enterNode).closest('.ve-cell')) clearVeSelection();
      }
      if (isCmdOrCtrl && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        e.stopPropagation();
        visualModeUndo();
        return;
      }
      if ((isCmdOrCtrl && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z') ||
          (isCmdOrCtrl && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') ||
          (!isMac && e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'y')) {
        e.preventDefault();
        e.stopPropagation();
        visualModeRedo();
        return;
      }
      if (handleTableCellKey(e)) {
        return;
      }
      if (handleVeColumnsKey(e)) {
        return;
      }
      if (handleVeArrowIntoTable(e)) {
        return;
      }
      if (handleInlineMathKey(e)) {
        return;
      }

      // Visual Mode text formatting and block insertion shortcuts
      if (isCmdOrCtrl && !e.altKey) {
        if (e.shiftKey) {
          switch (e.key.toLowerCase()) {
            case "x":
            case "s":
              e.preventDefault();
              e.stopPropagation();
              applyFormattingToActiveVisualBlock('~~', '~~', 'strikethrough');
              return;
            case "m":
            case "k":
              e.preventDefault();
              e.stopPropagation();
              insertMathBlockInVisualMode();
              return;
            case "t":
              e.preventDefault();
              e.stopPropagation();
              insertTableBlockInVisualMode();
              return;
            case "q":
            case ">":
              e.preventDefault();
              e.stopPropagation();
              applyQuoteInVisualMode();
              return;
            case "c":
              e.preventDefault();
              e.stopPropagation();
              insertCodeBlockInVisualMode();
              return;
            case "u":
            case "8":
            case "*":
              e.preventDefault();
              e.stopPropagation();
              applyListInVisualMode('bullet');
              return;
            case "o":
            case "7":
            case "&":
              e.preventDefault();
              e.stopPropagation();
              applyListInVisualMode('number');
              return;
            case "h":
            case "-":
            case "_":
              e.preventDefault();
              e.stopPropagation();
              insertHorizontalRuleInVisualMode();
              return;
          }
        } else {
          switch (e.key.toLowerCase()) {
            case "b":
              e.preventDefault();
              e.stopPropagation();
              applyFormattingToActiveVisualBlock('**', '**', 'bold');
              return;
            case "i":
              e.preventDefault();
              e.stopPropagation();
              applyFormattingToActiveVisualBlock('*', '*', 'italic');
              return;
            case "u":
              e.preventDefault();
              e.stopPropagation();
              applyFormattingToActiveVisualBlock('<u>', '</u>', 'underline');
              return;
            case "l":
              e.preventDefault();
              e.stopPropagation();
              applyFormattingToActiveVisualBlock('[', '](url)', 'link text');
              return;
            case "`":
            case "h":
            case "e": {
              e.preventDefault();
              e.stopPropagation();
              const sel = window.getSelection();
              const lineEl = sel?.anchorNode ? getLineFromNode(sel.anchorNode) : null;
              if (sel && !sel.isCollapsed && lineEl && lineEl.contains(sel.anchorNode) && lineEl.contains(sel.focusNode)) {
                applyFormattingToActiveVisualBlock('`', '`', 'code');
              } else {
                insertCodeBlockInVisualMode();
              }
              return;
            }
            case "1":
            case "2":
            case "3":
            case "4":
            case "5":
            case "6":
              e.preventDefault();
              e.stopPropagation();
              applyHeadingInVisualMode(parseInt(e.key, 10));
              return;
          }
        }
      }

      const vePairs = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'", '`': '`' };
      const veWrapPairs = { ...vePairs, '*': '*', '_': '_', '~': '~', '$': '$', '<': '>' };
      const veClosingChars = [')', ']', '}', '"', "'", '`'];

      // 1. Overtyping: se premo un carattere di chiusura ed il cursore si trova proprio prima di quel carattere, avanza
      if (!e.metaKey && !e.ctrlKey && !e.altKey && veClosingChars.includes(e.key)) {
        const sel = window.getSelection();
        if (sel && sel.isCollapsed && sel.anchorNode) {
          const lineEl = getLineFromNode(sel.anchorNode);
          if (lineEl) {
            const caretOffset = getCaretOffsetInLine(lineEl);
            const rawText = getLineRawText(lineEl);
            if (caretOffset < rawText.length && rawText.charAt(caretOffset) === e.key) {
              e.preventDefault();
              e.stopPropagation();
              setCaretOffsetInLine(lineEl, caretOffset + 1);
              return;
            }
          }
        }
      }

      // 2. Selection wrapping con parentesi o simboli markdown (quando c'è testo selezionato)
      if (!e.metaKey && !e.ctrlKey && !e.altKey && veWrapPairs[e.key]) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.anchorNode) {
          const lineEl = getLineFromNode(sel.anchorNode);
          if (lineEl) {
            e.preventDefault();
            e.stopPropagation();
            applyFormattingToActiveVisualBlock(e.key, veWrapPairs[e.key], '');
            return;
          }
        }
      }

      // 3. Auto-close apertura quando non c'è selezione
      if (!e.metaKey && !e.ctrlKey && !e.altKey && Object.keys(vePairs).includes(e.key)) {
        const sel = window.getSelection();
        if (sel && sel.isCollapsed && sel.anchorNode) {
          const lineEl = getLineFromNode(sel.anchorNode);
          if (lineEl) {
            const caretOffset = getCaretOffsetInLine(lineEl);
            const rawText = getLineRawText(lineEl);
            if (!shouldAutoClosePair(rawText.charAt(caretOffset - 1), rawText.charAt(caretOffset))) {
              // Adiacente a una parola: lascia digitare il singolo carattere senza chiuderlo
            } else {
              e.preventDefault();
              e.stopPropagation();
              const pair = vePairs[e.key];
              const left = rawText.slice(0, caretOffset);
              const right = rawText.slice(caretOffset);
              const newRaw = left + e.key + pair + right;
              const newCaret = caretOffset + 1;

              const insideBlock = lineEl.closest('.ve-block.ve-active');
              if (insideBlock || lineEl.classList.contains('ve-code-line') || lineEl.classList.contains('ve-math-line') || lineEl.classList.contains('ve-table-line')) {
                lineEl.textContent = newRaw;
                setCaretOffsetInLine(lineEl, newCaret);
              } else {
                renderVeLine(lineEl, newRaw, true, newCaret);
                setCaretOffsetInLine(lineEl, newCaret);
                if (typeof debouncedCheckAndFormatCompletedBlocks === 'function') {
                  debouncedCheckAndFormatCompletedBlocks(visualEditor);
                }
              }
              syncVisualModeToEditor();
              recordVisualChange(true);
              return;
            }
          }
        }
      }

      // Navigation with ArrowUp / ArrowDown inside active block editor
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const sel = window.getSelection();
        const lineEl = sel?.anchorNode ? getLineFromNode(sel.anchorNode) : null;
        const insideBlock = lineEl?.closest('.ve-block.ve-active');
        if (insideBlock) {
          const lines = Array.from(insideBlock.querySelectorAll('.ve-line'));
          if (e.key === 'ArrowDown' && lines.length > 0 && lines[lines.length - 1] === lineEl) {
            e.preventDefault();
            deactivateBlockEditor(insideBlock);
            let next = insideBlock.nextElementSibling;
            if (!next || !next.classList.contains('ve-line')) {
              next = document.createElement('div');
              next.className = 've-line';
              next.setAttribute('data-ve-line', 'true');
              next.innerHTML = '<br>';
              insideBlock.after(next);
            }
            lastActiveLineEl = next;
            setCaretOffsetInLine(next, 0);
            return;
          }
          if (e.key === 'ArrowUp' && lines.length > 0 && lines[0] === lineEl) {
            e.preventDefault();
            deactivateBlockEditor(insideBlock);
            let prev = insideBlock.previousElementSibling;
            if (!prev || !prev.classList.contains('ve-line')) {
              prev = document.createElement('div');
              prev.className = 've-line';
              prev.setAttribute('data-ve-line', 'true');
              prev.innerHTML = '<br>';
              insideBlock.before(prev);
            }
            lastActiveLineEl = prev;
            setCaretOffsetInLine(prev, 0);
            return;
          }
        }
      }

      if (e.key === 'Enter') {
        const sel = window.getSelection();
        if (!sel || !sel.anchorNode) return;
        const lineEl = getLineFromNode(sel.anchorNode);
        if (!lineEl) return;

        // 1. Inside active multi-line block editor (code block, table, math block)
        const insideBlock = lineEl.closest('.ve-block');
        if (insideBlock && insideBlock.classList.contains('ve-active')) {
          const blockType = insideBlock.getAttribute('data-ve-block');
          const rawText = getLineRawText(lineEl);

          // Gestione Enter dentro editor tabella: crea riga automatica con cursore nella prima colonna
          if (blockType === 'table') {
            const tableLines = Array.from(insideBlock.querySelectorAll('.ve-table-line, .ve-line'));
            const lineIdx = tableLines.indexOf(lineEl);
            const isRowEmpty = rawText.replace(/[|\s]/g, '') === '';

            // Se l'utente preme Invio su una riga vuota di dati (almeno dopo le prime 2 righe), esce dalla tabella
            if (isRowEmpty && lineIdx >= 2) {
              e.preventDefault();
              lineEl.remove();
              deactivateBlockEditor(insideBlock);
              let newLineEl = insideBlock.nextElementSibling;
              if (!newLineEl || !newLineEl.classList.contains('ve-line')) {
                newLineEl = document.createElement('div');
                newLineEl.className = 've-line';
                newLineEl.setAttribute('data-ve-line', 'true');
                newLineEl.innerHTML = '<br>';
                insideBlock.after(newLineEl);
              }
              lastActiveLineEl = newLineEl;
              setCaretOffsetInLine(newLineEl, 0);
              newLineEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
              syncVisualModeToEditor();
              saveVisualSnapshotImmediate();
              return;
            }

            // Altrimenti, crea una nuova riga sotto e posiziona il cursore nella prima cella
            e.preventDefault();
            const headerText = tableLines[0] ? getLineRawText(tableLines[0]) : rawText;
            const cols = headerText.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
            const colCount = Math.max(1, cols.length);
            const newRowText = '| ' + Array(colCount).fill(' ').join(' | ') + ' |';

            const newRowEl = document.createElement('div');
            newRowEl.className = 've-line ve-table-line';
            newRowEl.setAttribute('data-ve-line', 'true');
            newRowEl.textContent = newRowText;
            lineEl.after(newRowEl);

            setCaretOffsetInLine(newRowEl, 2);
            newRowEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
            syncVisualModeToEditor();
            saveVisualSnapshotImmediate();
            return;
          }

          const isClosingFence = (blockType === 'code' && rawText.trim().match(/^(```|~~~)/)) ||
                                 (blockType === 'math' && rawText.trim() === '$$');
          const isLastLine = !lineEl.nextElementSibling ||
            lineEl.nextElementSibling.classList.contains('ve-math-live') ||
            lineEl.nextElementSibling.classList.contains('ve-html-live');
          const isHtmlExit = blockType === 'html' && rawText.trim() === '' && isLastLine;

          if ((isClosingFence || isHtmlExit) && isLastLine) {
            e.preventDefault();
            if (isHtmlExit && lineEl.previousElementSibling) lineEl.remove();
            deactivateBlockEditor(insideBlock);
            let newLineEl = insideBlock.nextElementSibling;
            if (!newLineEl || !newLineEl.classList.contains('ve-line')) {
              newLineEl = document.createElement('div');
              newLineEl.className = 've-line';
              newLineEl.setAttribute('data-ve-line', 'true');
              newLineEl.innerHTML = '<br>';
              insideBlock.after(newLineEl);
            }
            lastActiveLineEl = newLineEl;
            setCaretOffsetInLine(newLineEl, 0);
            newLineEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
            syncVisualModeToEditor();
            saveVisualSnapshotImmediate();
            return;
          }

          e.preventDefault();
          const caretOffset = getCaretOffsetInLine(lineEl);
          const beforeCaret = rawText.slice(0, caretOffset);
          const afterCaret = rawText.slice(caretOffset);

          lineEl.textContent = beforeCaret;
          const newLineEl = document.createElement('div');
          newLineEl.className = lineEl.className;
          newLineEl.setAttribute('data-ve-line', 'true');
          newLineEl.textContent = afterCaret;
          lineEl.after(newLineEl);
          setCaretOffsetInLine(newLineEl, 0);
          const codeEditor = newLineEl.closest('.ve-code-editor');
          if (codeEditor) codeEditor.scrollLeft = 0;
          syncVisualModeToEditor();
          saveVisualSnapshotImmediate();
          return;
        }

        // 2. Inside Blockquote container (continue inside or exit on double enter)
        const insideBlockquote = lineEl.closest('blockquote.ve-blockquote-block');
        if (insideBlockquote) {
          e.preventDefault();
          const caretOffset = getCaretOffsetInLine(lineEl);
          const rawText = getLineRawText(lineEl);
          const quoteMatch = rawText.match(/^(\s*> ?)(.*)$/);
          const content = quoteMatch ? quoteMatch[2] : rawText;

          // If current quote line is empty (double enter): exit blockquote!
          if (!content || content.trim() === '') {
            if (insideBlockquote.children.length > 1) {
              lineEl.remove();
            } else {
              insideBlockquote.remove();
            }
            let newLineEl = insideBlockquote.nextElementSibling;
            if (!newLineEl || !newLineEl.classList.contains('ve-line')) {
              newLineEl = document.createElement('div');
              newLineEl.className = 've-line';
              newLineEl.setAttribute('data-ve-line', 'true');
              newLineEl.innerHTML = '<br>';
              insideBlockquote.after(newLineEl);
            }
            lastActiveLineEl = newLineEl;
            setCaretOffsetInLine(newLineEl, 0);
            newLineEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
            syncVisualModeToEditor();
            saveVisualSnapshotImmediate();
            return;
          }

          // Continue inside same blockquote
          const marker = quoteMatch ? quoteMatch[1] : '> ';
          const markerLen = marker.length;
          const textAfterMarker = rawText.slice(markerLen);
          const splitPos = Math.max(0, caretOffset - markerLen);
          const beforeText = textAfterMarker.slice(0, splitPos);
          const afterText = textAfterMarker.slice(splitPos);

          const parsedCurr = parseVeLine(marker + beforeText, false, -1);
          lineEl.className = parsedCurr.className + ' ve-quote-line';
          lineEl.innerHTML = parsedCurr.html;

          const newLineEl = document.createElement('div');
          newLineEl.setAttribute('data-ve-line', 'true');
          const nextRaw = '> ' + afterText;
          const parsedNext = parseVeLine(nextRaw, true, 2);
          newLineEl.className = parsedNext.className + ' ve-quote-line';
          newLineEl.innerHTML = parsedNext.html;

          lineEl.after(newLineEl);
          lastActiveLineEl = newLineEl;
          setCaretOffsetInLine(newLineEl, 2);
          newLineEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
          syncVisualModeToEditor();
          saveVisualSnapshotImmediate();
          return;
        }

        e.preventDefault();
        const caretOffset = getCaretOffsetInLine(lineEl);
        const rawText = getLineRawText(lineEl);
        const beforeCaret = rawText.slice(0, caretOffset);
        const afterCaret = rawText.slice(caretOffset);

        // ":::columns" + Invio: crea subito le due colonne
        if (lineEl.parentElement === visualEditor && COLUMNS_OPEN_RE.test(rawText)) {
          let next = lineEl.nextElementSibling;
          while (next && !(next.classList.contains('ve-line') && COLUMNS_CLOSE_RE.test(getLineRawText(next)))) next = next.nextElementSibling;
          if (!next) {
            insertColumnsInVisualMode(lineEl);
            return;
          }
        }

        // Check if completing a table definition (Header row + Separator row |-|-|)
        const prevLineEl = lineEl.previousElementSibling;
        if (prevLineEl && prevLineEl.classList.contains('ve-line')) {
          const prevText = getLineRawText(prevLineEl).trim();
          const currText = rawText.trim();
          if (prevText.startsWith('|') && prevText.endsWith('|') && prevText.length > 2 &&
              currText.startsWith('|') && /^\|?(\s*:?-+:?\s*\|?)+$/.test(currText)) {
            const cols = prevText.replace(/^\|/, '').replace(/\|$/, '').split('|');
            const colCount = Math.max(1, cols.length);
            const newRowText = '| ' + Array(colCount).fill(' ').join(' | ') + ' |';

            const tableBlock = createTableBlockElement({
              type: 'table',
              raw: [prevText, currText, newRowText].join('\n'),
              lines: [prevText, currText, newRowText]
            });
            prevLineEl.replaceWith(tableBlock);
            lineEl.remove();
            tableBlock.dataset.veDirty = '1';

            // Template pronto da riempire: cursore nella prima cella della prima riga
            const firstBodyCell = tableBlock.querySelector('tbody .ve-cell');
            focusVeLineAt(firstBodyCell || tableBlock.querySelector('.ve-cell'), 0);
            syncVisualModeToEditor();
            saveVisualSnapshotImmediate();
            return;
          }
        }

        // Check if closing a code block or math block on this line
        const isClosingCode = beforeCaret.trim().match(/^(```|~~~)/);
        const isClosingMath = beforeCaret.trim() === '$$';

        if (isClosingCode || isClosingMath) {
          const parsedCurr = parseVeLine(beforeCaret, false, -1);
          lineEl.className = parsedCurr.className;
          lineEl.innerHTML = parsedCurr.html;

          const newLineEl = document.createElement('div');
          newLineEl.className = 've-line';
          newLineEl.setAttribute('data-ve-line', 'true');
          newLineEl.innerHTML = '<br>';
          lineEl.after(newLineEl);

          checkAndFormatCompletedBlocks(visualEditor);
          lastActiveLineEl = newLineEl;
          setCaretOffsetInLine(newLineEl, 0);
          newLineEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
          syncVisualModeToEditor();
          saveVisualSnapshotImmediate();
          return;
        }

        // Check if starting a blockquote on normal line
        const quoteStartMatch = beforeCaret.match(/^(\s*> ?)(.*)$/);
        if (quoteStartMatch) {
          const marker = quoteStartMatch[1];
          const content = quoteStartMatch[2];
          if (content.trim() === '' && afterCaret.trim() === '') {
            lineEl.innerHTML = '<br>';
            lineEl.className = 've-line';
            setCaretOffsetInLine(lineEl, 0);
            syncVisualModeToEditor();
            saveVisualSnapshotImmediate();
            return;
          }

          const bq = document.createElement('blockquote');
          bq.className = 've-blockquote-block';
          bq.setAttribute('data-ve-block', 'quote');

          const parsedCurr = parseVeLine(beforeCaret, false, -1);
          lineEl.className = parsedCurr.className + ' ve-quote-line';
          lineEl.innerHTML = parsedCurr.html;

          lineEl.after(bq);
          bq.appendChild(lineEl);

          const newLineEl = document.createElement('div');
          newLineEl.setAttribute('data-ve-line', 'true');
          const nextRaw = '> ' + afterCaret;
          const parsedNext = parseVeLine(nextRaw, true, 2);
          newLineEl.className = parsedNext.className + ' ve-quote-line';
          newLineEl.innerHTML = parsedNext.html;
          bq.appendChild(newLineEl);

          lastActiveLineEl = newLineEl;
          setCaretOffsetInLine(newLineEl, 2);
          newLineEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
          syncVisualModeToEditor();
          saveVisualSnapshotImmediate();
          return;
        }

        let nextLineText = '';
        let currLineText = beforeCaret;
        let newCaretOffset = 0;

        // Checkbox list puntata / numerata
        const taskMatch = beforeCaret.match(/^(\s*)([-*+]\s+\[([ xX])\]\s*)(.*)$/);
        if (taskMatch) {
          const indent = taskMatch[1];
          const marker = taskMatch[2];
          const content = taskMatch[4];
          if (content.trim() === '' && afterCaret.trim() === '') {
            if (indent.length >= 2) {
              const newIndent = indent.slice(2);
              const newRaw = newIndent + marker.trimStart();
              const parsedCurr = parseVeLine(newRaw, true, newRaw.length);
              lineEl.className = parsedCurr.className;
              lineEl.innerHTML = parsedCurr.html;
              setCaretOffsetInLine(lineEl, newRaw.length);
              syncVisualModeToEditor();
              saveVisualSnapshotImmediate();
              return;
            } else {
              currLineText = '';
              const parsedCurr = parseVeLine('', true, 0);
              lineEl.className = parsedCurr.className;
              lineEl.innerHTML = parsedCurr.html;
              setCaretOffsetInLine(lineEl, 0);
              syncVisualModeToEditor();
              saveVisualSnapshotImmediate();
              return;
            }
          } else {
            nextLineText = indent + '- [ ] ' + afterCaret;
            newCaretOffset = (indent + '- [ ] ').length;
          }
        } else {
          const bulletMatch = beforeCaret.match(/^(\s*)([-*+]\s+)(.*)$/);
          if (bulletMatch) {
            const indent = bulletMatch[1];
            const marker = bulletMatch[2];
            const content = bulletMatch[3];
            if (content.trim() === '' && afterCaret.trim() === '') {
              if (indent.length >= 2) {
                const newIndent = indent.slice(2);
                const newRaw = newIndent + marker;
                const parsedCurr = parseVeLine(newRaw, true, newRaw.length);
                lineEl.className = parsedCurr.className;
                lineEl.innerHTML = parsedCurr.html;
                setCaretOffsetInLine(lineEl, newRaw.length);
                syncVisualModeToEditor();
                saveVisualSnapshotImmediate();
                return;
              } else {
                currLineText = '';
                const parsedCurr = parseVeLine('', true, 0);
                lineEl.className = parsedCurr.className;
                lineEl.innerHTML = parsedCurr.html;
                setCaretOffsetInLine(lineEl, 0);
                syncVisualModeToEditor();
                saveVisualSnapshotImmediate();
                return;
              }
            } else {
              nextLineText = indent + marker + afterCaret;
              newCaretOffset = (indent + marker).length;
            }
          } else {
            const numMatch = beforeCaret.match(/^(\s*)(\d+)\.\s+(.*)$/);
            if (numMatch) {
              const indent = numMatch[1];
              const num = numMatch[2];
              const content = numMatch[3];
              if (content.trim() === '' && afterCaret.trim() === '') {
                if (indent.length >= 2) {
                  const newIndent = indent.slice(2);
                  const newRaw = newIndent + '1. ';
                  const parsedCurr = parseVeLine(newRaw, true, newRaw.length);
                  lineEl.className = parsedCurr.className;
                  lineEl.innerHTML = parsedCurr.html;
                  setCaretOffsetInLine(lineEl, newRaw.length);
                  syncVisualModeToEditor();
                  saveVisualSnapshotImmediate();
                  return;
                } else {
                  currLineText = '';
                  const parsedCurr = parseVeLine('', true, 0);
                  lineEl.className = parsedCurr.className;
                  lineEl.innerHTML = parsedCurr.html;
                  setCaretOffsetInLine(lineEl, 0);
                  syncVisualModeToEditor();
                  saveVisualSnapshotImmediate();
                  return;
                }
              } else {
                const nextNum = parseInt(num, 10) + 1;
                const prefix = indent + nextNum + '. ';
                nextLineText = prefix + afterCaret;
                newCaretOffset = prefix.length;
              }
            } else {
              nextLineText = afterCaret;
              newCaretOffset = 0;
            }
          }
        }

        const parsedCurr = parseVeLine(currLineText, false, -1);
        lineEl.className = parsedCurr.className;
        lineEl.innerHTML = parsedCurr.html;

        const newLineEl = document.createElement('div');
        newLineEl.setAttribute('data-ve-line', 'true');
        const parsedNext = parseVeLine(nextLineText, true, newCaretOffset);
        newLineEl.className = parsedNext.className;
        newLineEl.innerHTML = parsedNext.html;

        lineEl.after(newLineEl);
        lastActiveLineEl = newLineEl;
        setCaretOffsetInLine(newLineEl, newCaretOffset);
        newLineEl.scrollIntoView({ behavior: 'auto', block: 'nearest' });
        checkAndFormatCompletedBlocks(visualEditor);
        syncVisualModeToEditor();
        saveVisualSnapshotImmediate();
        return;
      }

      if (e.key === 'Backspace') {
        const sel = window.getSelection();
        if (!sel || !sel.isCollapsed || !sel.anchorNode) return;

        // Auto-delete pair se il cursore è direttamente tra parentesi o simboli accoppiati
        if (!e.metaKey && !e.ctrlKey && !e.altKey) {
          const lineEl = getLineFromNode(sel.anchorNode);
          if (lineEl) {
            const caretOffset = getCaretOffsetInLine(lineEl);
            const rawText = getLineRawText(lineEl);
            if (caretOffset > 0 && caretOffset < rawText.length) {
              const prevChar = rawText.charAt(caretOffset - 1);
              const nextChar = rawText.charAt(caretOffset);
              if (vePairs[prevChar] && vePairs[prevChar] === nextChar) {
                e.preventDefault();
                e.stopPropagation();
                const left = rawText.slice(0, caretOffset - 1);
                const right = rawText.slice(caretOffset + 1);
                const newRaw = left + right;
                const newCaret = caretOffset - 1;

                const insideBlock = lineEl.closest('.ve-block.ve-active');
                if (insideBlock || lineEl.classList.contains('ve-code-line') || lineEl.classList.contains('ve-math-line') || lineEl.classList.contains('ve-table-line')) {
                  lineEl.textContent = newRaw;
                  setCaretOffsetInLine(lineEl, newCaret);
                } else {
                  const parsed = parseVeLine(newRaw, true, newCaret);
                  lineEl.className = parsed.className;
                  lineEl.innerHTML = parsed.html;
                  setCaretOffsetInLine(lineEl, newCaret);
                }
                syncVisualModeToEditor();
                recordVisualChange(true);
                return;
              }
            }
          }
        }

        // Check if an inactive block itself or its preview is selected/focused
        let focusedBlock = sel.anchorNode.nodeType === 1 && sel.anchorNode.classList.contains('ve-block')
          ? sel.anchorNode
          : (sel.anchorNode.nodeType === 1 ? sel.anchorNode.closest('.ve-block:not(.ve-active)') : sel.anchorNode.parentElement?.closest('.ve-block:not(.ve-active)'));

        if (focusedBlock && focusedBlock.classList.contains('ve-table-block')) {
          e.preventDefault();
          activateBlockEditor(focusedBlock);
          return;
        }
        if (focusedBlock) {
          e.preventDefault();
          if (isBlockEmpty(focusedBlock)) {
            focusedBlock.remove();
            syncVisualModeToEditor();
            saveVisualSnapshotImmediate();
            return;
          }
          activateBlockEditor(focusedBlock);
          const innerLines = Array.from(focusedBlock.querySelectorAll('.ve-line'));
          if (innerLines.length > 0) {
            const lastLine = innerLines[innerLines.length - 1];
            const raw = getLineRawText(lastLine);
            if (raw.length > 0) {
              const newRaw = raw.slice(0, -1);
              lastLine.textContent = newRaw;
              setCaretOffsetInLine(lastLine, newRaw.length);
            } else {
              setCaretOffsetInLine(lastLine, 0);
            }
          }
          syncVisualModeToEditor();
          saveVisualSnapshotImmediate();
          return;
        }

        const lineEl = getLineFromNode(sel.anchorNode);
        if (!lineEl) return;

        const insideBlock = lineEl.closest('.ve-block.ve-active');
        const caretOffset = getCaretOffsetInLine(lineEl);
        if (caretOffset === 0) {
          const prevElem = lineEl.previousElementSibling;
          if (prevElem) {
            if (prevElem.classList.contains('ve-line')) {
              e.preventDefault();
              const prevRaw = getLineRawText(prevElem);
              const currRaw = getLineRawText(lineEl);
              const joinOffset = prevRaw.length;
              const combinedText = prevRaw + currRaw;

              if (insideBlock) {
                prevElem.textContent = combinedText;
                lineEl.remove();
                setCaretOffsetInLine(prevElem, joinOffset);
                const type = insideBlock.getAttribute('data-ve-block');
                const lineEls = Array.from(insideBlock.querySelectorAll('.ve-line'));
                const innerLines = lineEls.map(l => getLineRawText(l));

                if (!isBlockValid(type, innerLines)) {
                  const targetLineIdx = lineEls.indexOf(prevElem);
                  unwrapBlockToLines(insideBlock, Math.max(0, targetLineIdx), joinOffset);
                  return;
                }

                if (type === 'math') {
                  const mathLive = insideBlock.querySelector('.ve-math-live');
                  if (mathLive) {
                    const mathBody = innerLines.length > 2
                      ? innerLines.slice(1, innerLines.length - 1).join('\n')
                      : (innerLines[0] || '').replace(/^\$\$/, '').replace(/\$\$/, '');
                    mathLive.innerHTML = renderKatexDisplay(mathBody);
                  }
                }
                if (type === 'html') {
                  const htmlLive = insideBlock.querySelector('.ve-html-live');
                  if (htmlLive) htmlLive.innerHTML = buildVeHtmlPreviewInner(innerLines.join('\n'));
                }
                syncVisualModeToEditor();
                saveVisualSnapshotImmediate();
                return;
              }

              const parsed = parseVeLine(combinedText, true, joinOffset);
              prevElem.className = parsed.className;
              prevElem.innerHTML = parsed.html;
              lineEl.remove();

              lastActiveLineEl = prevElem;
              setCaretOffsetInLine(prevElem, joinOffset);
              syncVisualModeToEditor();
              saveVisualSnapshotImmediate();
              return;
            } else if (prevElem.classList.contains('ve-columns')) {
              e.preventDefault();
              if (getLineRawText(lineEl).trim() === '' && lineEl.nextElementSibling) {
                lineEl.remove();
                syncVisualModeToEditor();
                saveVisualSnapshotImmediate();
              }
              focusVeColumnEdge(prevElem.lastElementChild, 'end');
              return;
            } else if (prevElem.classList.contains('ve-table-block')) {
              e.preventDefault();
              if (getLineRawText(lineEl).trim() === '' && visualEditor.children.length > 1) {
                lineEl.remove();
                syncVisualModeToEditor();
                saveVisualSnapshotImmediate();
              }
              const cells = prevElem.querySelectorAll('.ve-cell');
              focusVeLineAt(cells[cells.length - 1], Infinity);
              return;
            } else if (prevElem.classList.contains('ve-block')) {
              e.preventDefault();
              const isCurrEmpty = getLineRawText(lineEl).trim() === '';
              if (isBlockEmpty(prevElem)) {
                prevElem.remove();
                if (isCurrEmpty && visualEditor.children.length > 1) {
                  lineEl.remove();
                }
                syncVisualModeToEditor();
                saveVisualSnapshotImmediate();
                return;
              }
              activateBlockEditor(prevElem);
              const innerLines = Array.from(prevElem.querySelectorAll('.ve-line'));
              if (innerLines.length > 0) {
                const lastLine = innerLines[innerLines.length - 1];
                const raw = getLineRawText(lastLine);
                if (raw.length > 0) {
                  const newRaw = raw.slice(0, -1);
                  lastLine.textContent = newRaw;
                  setCaretOffsetInLine(lastLine, newRaw.length);
                } else {
                  setCaretOffsetInLine(lastLine, 0);
                }
              }
              if (isCurrEmpty && visualEditor.children.length > 1) {
                lineEl.remove();
              }
              syncVisualModeToEditor();
              saveVisualSnapshotImmediate();
              return;
            }
          } else if (insideBlock) {
            // Caret is at offset 0 of the first line of an active block
            e.preventDefault();
            const prevBeforeBlock = insideBlock.previousElementSibling;
            const lineEls = unwrapBlockToLines(insideBlock, 0, 0);
            if (prevBeforeBlock && lineEls && lineEls.length > 0) {
              const firstUnwrappedLine = lineEls[0];
              const prevRaw = getLineRawText(prevBeforeBlock);
              const firstRaw = getLineRawText(firstUnwrappedLine);
              const joinOffset = prevRaw.length;
              prevBeforeBlock.textContent = prevRaw + firstRaw;
              firstUnwrappedLine.remove();
              setCaretOffsetInLine(prevBeforeBlock, joinOffset);
              syncVisualModeToEditor();
              saveVisualSnapshotImmediate();
            }
            return;
          }
        }
      }

      if (e.key === 'Delete') {
        const sel = window.getSelection();
        if (!sel || !sel.isCollapsed || !sel.anchorNode) return;

        let focusedBlock = sel.anchorNode.nodeType === 1 && sel.anchorNode.classList.contains('ve-block')
          ? sel.anchorNode
          : (sel.anchorNode.nodeType === 1 ? sel.anchorNode.closest('.ve-block:not(.ve-active)') : sel.anchorNode.parentElement?.closest('.ve-block:not(.ve-active)'));

        if (focusedBlock && focusedBlock.classList.contains('ve-table-block')) {
          e.preventDefault();
          activateBlockEditor(focusedBlock);
          return;
        }
        if (focusedBlock) {
          e.preventDefault();
          if (isBlockEmpty(focusedBlock)) {
            focusedBlock.remove();
            syncVisualModeToEditor();
            saveVisualSnapshotImmediate();
            return;
          }
          activateBlockEditor(focusedBlock);
          const innerLines = Array.from(focusedBlock.querySelectorAll('.ve-line'));
          if (innerLines.length > 0) {
            const firstLine = innerLines[0];
            const raw = getLineRawText(firstLine);
            if (raw.length > 0) {
              const newRaw = raw.slice(1);
              firstLine.textContent = newRaw;
              setCaretOffsetInLine(firstLine, 0);
            } else {
              setCaretOffsetInLine(firstLine, 0);
            }
          }
          syncVisualModeToEditor();
          saveVisualSnapshotImmediate();
          return;
        }

        const lineEl = getLineFromNode(sel.anchorNode);
        if (!lineEl) return;

        const insideBlock = lineEl.closest('.ve-block.ve-active');
        const caretOffset = getCaretOffsetInLine(lineEl);
        const currRaw = getLineRawText(lineEl);
        if (caretOffset >= currRaw.length) {
          const nextElem = lineEl.nextElementSibling;
          if (nextElem && nextElem.classList.contains('ve-columns')) {
            e.preventDefault();
            focusVeColumnEdge(nextElem.firstElementChild, 'start');
            return;
          }
          if (nextElem && nextElem.classList.contains('ve-table-block')) {
            e.preventDefault();
            focusVeLineAt(nextElem.querySelector('.ve-cell'), 0);
            return;
          }
          if (nextElem && nextElem.classList.contains('ve-block')) {
            e.preventDefault();
            const isCurrEmpty = currRaw.trim() === '';
            if (isBlockEmpty(nextElem)) {
              nextElem.remove();
              syncVisualModeToEditor();
              saveVisualSnapshotImmediate();
              return;
            }
            activateBlockEditor(nextElem);
            const innerLines = Array.from(nextElem.querySelectorAll('.ve-line'));
            if (innerLines.length > 0) {
              const firstLine = innerLines[0];
              const raw = getLineRawText(firstLine);
              if (raw.length > 0) {
                const newRaw = raw.slice(1);
                firstLine.textContent = newRaw;
                setCaretOffsetInLine(firstLine, 0);
              } else {
                setCaretOffsetInLine(firstLine, 0);
              }
            }
            if (isCurrEmpty && visualEditor.children.length > 1) {
              lineEl.remove();
            }
            syncVisualModeToEditor();
            saveVisualSnapshotImmediate();
            return;
          } else if (insideBlock && !nextElem) {
            // Delete at the very end of the last line of an active block
            e.preventDefault();
            const nextAfterBlock = insideBlock.nextElementSibling;
            const lineEls = unwrapBlockToLines(insideBlock, -1, -1);
            if (nextAfterBlock && lineEls && lineEls.length > 0) {
              const lastUnwrappedLine = lineEls[lineEls.length - 1];
              const lastRaw = getLineRawText(lastUnwrappedLine);
              const nextRaw = getLineRawText(nextAfterBlock);
              lastUnwrappedLine.textContent = lastRaw + nextRaw;
              nextAfterBlock.remove();
              setCaretOffsetInLine(lastUnwrappedLine, lastRaw.length);
              syncVisualModeToEditor();
              saveVisualSnapshotImmediate();
            }
            return;
          }
        }
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        const sel = window.getSelection();
        if (!sel || !sel.anchorNode) return;
        const lineEl = getLineFromNode(sel.anchorNode);
        if (!lineEl) return;
        const caretOffset = getCaretOffsetInLine(lineEl);
        const rawText = getLineRawText(lineEl);

        // Navigazione celle tabella con Tab / Shift+Tab
        const insideTable = lineEl.closest('.ve-table-block') || lineEl.classList.contains('ve-table-line') || (rawText.trim().startsWith('|') && rawText.trim().endsWith('|'));
        if (insideTable) {
          e.stopPropagation();
          const pipes = [];
          for (let p = 0; p < rawText.length; p++) {
            if (rawText[p] === '|') pipes.push(p);
          }

          if (pipes.length >= 2) {
            const cells = [];
            for (let c = 0; c < pipes.length - 1; c++) {
              const pStart = pipes[c];
              const pEnd = pipes[c + 1];
              let cStart = pStart + 1;
              if (cStart < pEnd && rawText[cStart] === ' ') cStart++;
              let cEnd = pEnd;
              if (cEnd > cStart && rawText[cEnd - 1] === ' ') cEnd--;
              cells.push({
                index: c,
                pipeStart: pStart,
                pipeEnd: pEnd,
                contentStart: cStart,
                contentEnd: Math.max(cStart, cEnd)
              });
            }

            let activeCellIdx = 0;
            for (let c = 0; c < cells.length; c++) {
              if (caretOffset >= cells[c].pipeStart && caretOffset <= cells[c].pipeEnd) {
                activeCellIdx = c;
                break;
              }
            }
            if (caretOffset > cells[cells.length - 1].pipeEnd) {
              activeCellIdx = cells.length - 1;
            }

            if (!e.shiftKey) {
              if (activeCellIdx < cells.length - 1) {
                const nextCell = cells[activeCellIdx + 1];
                setSelectionRangeInLine(lineEl, nextCell.contentStart, nextCell.contentEnd);
              } else {
                // Ultima cella della riga: passa alla prima cella della riga successiva o creane una nuova
                const nextLineEl = lineEl.nextElementSibling;
                if (nextLineEl && (nextLineEl.classList.contains('ve-table-line') || getLineRawText(nextLineEl).trim().startsWith('|'))) {
                  const nextRaw = getLineRawText(nextLineEl);
                  const nextPipes = [];
                  for (let np = 0; np < nextRaw.length; np++) {
                    if (nextRaw[np] === '|') nextPipes.push(np);
                  }
                  if (nextPipes.length >= 2) {
                    let nextCStart = nextPipes[0] + 1;
                    if (nextCStart < nextPipes[1] && nextRaw[nextCStart] === ' ') nextCStart++;
                    let nextCEnd = nextPipes[1];
                    if (nextCEnd > nextCStart && nextRaw[nextCEnd - 1] === ' ') nextCEnd--;
                    setSelectionRangeInLine(nextLineEl, nextCStart, Math.max(nextCStart, nextCEnd));
                  } else {
                    setCaretOffsetInLine(nextLineEl, 2);
                  }
                } else {
                  // Nuova riga con lo stesso numero di colonne
                  const colCount = cells.length;
                  const newRowText = '| ' + Array(colCount).fill(' ').join(' | ') + ' |';
                  const newRowEl = document.createElement('div');
                  newRowEl.className = lineEl.className;
                  newRowEl.setAttribute('data-ve-line', 'true');
                  newRowEl.textContent = newRowText;
                  lineEl.after(newRowEl);
                  setCaretOffsetInLine(newRowEl, 2);
                  syncVisualModeToEditor();
                  saveVisualSnapshotImmediate();
                }
              }
            } else {
              // Shift+Tab -> Cella precedente
              if (activeCellIdx > 0) {
                const prevCell = cells[activeCellIdx - 1];
                setSelectionRangeInLine(lineEl, prevCell.contentStart, prevCell.contentEnd);
              } else {
                const prevLineEl = lineEl.previousElementSibling;
                if (prevLineEl && (prevLineEl.classList.contains('ve-table-line') || getLineRawText(prevLineEl).trim().startsWith('|'))) {
                  const prevRaw = getLineRawText(prevLineEl);
                  const prevPipes = [];
                  for (let pp = 0; pp < prevRaw.length; pp++) {
                    if (prevRaw[pp] === '|') prevPipes.push(pp);
                  }
                  if (prevPipes.length >= 2) {
                    const lastP1 = prevPipes[prevPipes.length - 2];
                    const lastP2 = prevPipes[prevPipes.length - 1];
                    let prevCStart = lastP1 + 1;
                    if (prevCStart < lastP2 && prevRaw[prevCStart] === ' ') prevCStart++;
                    let prevCEnd = lastP2;
                    if (prevCEnd > prevCStart && prevRaw[prevCEnd - 1] === ' ') prevCEnd--;
                    setSelectionRangeInLine(prevLineEl, prevCStart, Math.max(prevCStart, prevCEnd));
                  }
                }
              }
            }
            return;
          }
        }

        // Se il cursore si trova proprio prima di un carattere di chiusura (e non stiamo usando Shift+Tab), avanza oltre
        if (!e.shiftKey && sel.isCollapsed && caretOffset < rawText.length && veClosingChars.includes(rawText.charAt(caretOffset))) {
          e.stopPropagation();
          setCaretOffsetInLine(lineEl, caretOffset + 1);
          return;
        }

        // Controllo se la riga è un elemento di lista (trattino, numerata, checkbox)
        const isBulletList = rawText.match(/^(\s*)([-*+])\s*(.*)$/);
        const isTaskList = rawText.match(/^(\s*)([-*+]\s+\[[ xX\-]\])\s*(.*)$/);
        const isNumList = rawText.match(/^(\s*)(\d+\.)\s*(.*)$/);

        if (isBulletList || isTaskList || isNumList) {
          if (e.shiftKey) {
            // Unindent: rimuove 2 spazi dall'inizio riga
            if (rawText.startsWith('  ')) {
              const newRaw = rawText.slice(2);
              const newOffset = Math.max(0, caretOffset - 2);
              const parsed = parseVeLine(newRaw, true, newOffset);
              lineEl.className = parsed.className;
              lineEl.innerHTML = parsed.html;
              setCaretOffsetInLine(lineEl, newOffset);
              syncVisualModeToEditor();
              saveVisualSnapshotImmediate();
            } else if (rawText.startsWith(' ')) {
              const newRaw = rawText.slice(1);
              const newOffset = Math.max(0, caretOffset - 1);
              const parsed = parseVeLine(newRaw, true, newOffset);
              lineEl.className = parsed.className;
              lineEl.innerHTML = parsed.html;
              setCaretOffsetInLine(lineEl, newOffset);
              syncVisualModeToEditor();
              saveVisualSnapshotImmediate();
            }
          } else {
            // Indent: aggiunge 2 spazi ALL'INIZIO della riga per creare la sottolista
            const newRaw = '  ' + rawText;
            const newOffset = caretOffset + 2;
            const parsed = parseVeLine(newRaw, true, newOffset);
            lineEl.className = parsed.className;
            lineEl.innerHTML = parsed.html;
            setCaretOffsetInLine(lineEl, newOffset);
            syncVisualModeToEditor();
            saveVisualSnapshotImmediate();
          }
          return;
        }

        // Riga non di lista: inserimento tab standard
        if (e.shiftKey) {
          if (rawText.startsWith('  ')) {
            const newRaw = rawText.slice(2);
            const newOffset = Math.max(0, caretOffset - 2);
            const parsed = parseVeLine(newRaw, true, newOffset);
            lineEl.className = parsed.className;
            lineEl.innerHTML = parsed.html;
            setCaretOffsetInLine(lineEl, newOffset);
            syncVisualModeToEditor();
            saveVisualSnapshotImmediate();
          }
        } else {
          const newRaw = rawText.slice(0, caretOffset) + '  ' + rawText.slice(caretOffset);
          const newOffset = caretOffset + 2;
          const parsed = parseVeLine(newRaw, true, newOffset);
          lineEl.className = parsed.className;
          lineEl.innerHTML = parsed.html;
          setCaretOffsetInLine(lineEl, newOffset);
          syncVisualModeToEditor();
          saveVisualSnapshotImmediate();
        }
        return;
      }

      if (e.key === 'Escape') {
        if (currentActiveBlockEl) {
          deactivateBlockEditor(currentActiveBlockEl);
        }
      }
    });

    visualEditor.addEventListener('click', (e) => {
      // Se l'utente ha selezionato del testo (al termine di una selezione col mouse), non alterare blocchi o selezione
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;

      // Se c'è un blocco attivo e il click è fuori da esso, disattivalo subito
      if (currentActiveBlockEl && !currentActiveBlockEl.contains(e.target)) {
        deactivateBlockEditor(currentActiveBlockEl);
      }

      // Click nell'area vuota dell'editor (o nel padding inferiore)
      if (e.target === visualEditor || e.target === visualEditorContainer) {
        if (currentActiveBlockEl) {
          deactivateBlockEditor(currentActiveBlockEl);
        }
        // Click a lato di una riga (padding/margini): resta sulla riga cliccata
        if (placeVisualCaretNearPoint(e.clientX, e.clientY)) return;
        const topLines = Array.from(visualEditor.children).filter(el => el.classList.contains('ve-line'));
        if (topLines.length === 0 || visualEditor.lastElementChild?.matches('.ve-block, .ve-columns')) {
          const newLine = document.createElement('div');
          newLine.className = 've-line';
          newLine.setAttribute('data-ve-line', 'true');
          newLine.innerHTML = '<br>';
          visualEditor.appendChild(newLine);
          lastActiveLineEl = newLine;
          setCaretOffsetInLine(newLine, 0);
        } else {
          const lastLine = topLines[topLines.length - 1];
          const raw = getLineRawText(lastLine);
          lastActiveLineEl = lastLine;
          setCaretOffsetInLine(lastLine, raw.length);
        }
        return;
      }

      // 0. Immagini: il clic seleziona
      const imageFrame = e.target.closest('.ve-img-frame');
      if (imageFrame && !imageFrame.closest('.ve-html-live')) {
        e.preventDefault();
        if (!e.target.closest('.ve-img-handle')) selectVeImage(imageFrame);
        return;
      }

      // 1. Copy code button
      const copyBtn = e.target.closest('.code-copy-btn');
      if (copyBtn) {
        e.stopPropagation();
        const blockEl = copyBtn.closest('.ve-code-block');
        const raw = blockEl ? blockEl.getAttribute('data-ve-raw') : '';
        const lines = raw.split('\n');
        const codeText = lines.slice(1, lines.length - 1).join('\n');
        navigator.clipboard.writeText(codeText).then(() => {
          copyBtn.innerHTML = CODE_CHECK_ICON;
          copyBtn.classList.add('copied');
          setTimeout(() => {
            copyBtn.innerHTML = CODE_COPY_ICON;
            copyBtn.classList.remove('copied');
          }, 2000);
        });
        return;
      }

      // 2. Click on Code Block Preview to edit
      const codePreview = e.target.closest('.ve-code-preview');
      if (codePreview) {
        const blockEl = codePreview.closest('.ve-code-block');
        if (blockEl && !blockEl.classList.contains('ve-active')) {
          openVeCodeAtPoint(blockEl, e.clientX, e.clientY);
        }
        return;
      }

      // 3. Click on Math Block Preview to edit
      const mathPreview = e.target.closest('.ve-math-preview');
      if (mathPreview) {
        const blockEl = mathPreview.closest('.ve-math-block');
        if (blockEl && !blockEl.classList.contains('ve-active')) {
          activateBlockEditor(blockEl);
        }
        return;
      }

      // 3a. Click on HTML Block Preview to edit
      const htmlPreview = e.target.closest('.ve-html-preview');
      if (htmlPreview) {
        e.preventDefault();
        const blockEl = htmlPreview.closest('.ve-html-block');
        // Blocco di sole immagini: non apre il codice
        if (htmlPreview.querySelector('.ve-img-frame') && !htmlPreview.textContent.trim()) return;
        if (blockEl && !blockEl.classList.contains('ve-active')) {
          activateBlockEditor(blockEl);
        }
        return;
      }

      // 3a-bis. Click on inline HTML preview (<img>, <br>) to edit its source
      const inlineHtmlPreview = e.target.closest('.ve-html-inline-preview');
      if (inlineHtmlPreview) {
        const tokenEl = inlineHtmlPreview.closest('.ve-token-html');
        const rawEl = tokenEl?.querySelector('.ve-html-raw');
        if (tokenEl && rawEl) {
          rawEl.classList.remove('ve-hidden');
          inlineHtmlPreview.classList.add('ve-hidden');
          setCaretOffsetInLine(rawEl, rawEl.textContent.length);
        }
        return;
      }

      // 3b. Click on Inline KaTeX formula to edit
      const inlineMathPreview = e.target.closest('.katex-inline-container');
      if (inlineMathPreview) {
        const tokenEl = inlineMathPreview.closest('.ve-token-math');
        const rawEl = tokenEl?.querySelector('.ve-math-raw');
        if (tokenEl && rawEl) {
          tokenEl.querySelectorAll('.ve-delim').forEach(d => d.classList.remove('ve-hidden'));
          rawEl.classList.remove('ve-hidden');
          inlineMathPreview.classList.add('ve-hidden');
          setCaretOffsetInLine(rawEl, rawEl.textContent.length);
        }
        return;
      }

      // 4. Click on Table: SOLO cliccando direttamente sulla tabella, NON sullo spazio sopra o sotto!
      const tableEl = e.target.closest('table.ve-table, .ve-table-preview table');
      if (tableEl) {
        if (!e.target.closest('.ve-cell')) {
          const blockEl = tableEl.closest('.ve-table-block');
          const td = e.target.closest('th, td');
          const cellEl = td ? td.querySelector('.ve-cell') : null;
          if (cellEl) focusVeLineAt(cellEl, Infinity);
          else if (blockEl) activateBlockEditor(blockEl);
        }
        return;
      }



      // 6. Task list checkbox
      if (e.target && e.target.classList.contains('ve-task-checkbox')) {
        const lineEl = getLineFromNode(e.target);
        if (!lineEl) return;
        const isChecked = e.target.checked;
        const rawText = getLineRawText(lineEl);
        let newRaw = rawText;
        if (isChecked) {
          newRaw = rawText.replace(/^(\s*[-*+]\s+\[) \]/, '$1x]');
        } else {
          newRaw = rawText.replace(/^(\s*[-*+]\s+\[)[xX]\]/, '$1 ]');
        }
        const parsed = parseVeLine(newRaw, false, -1);
        lineEl.className = parsed.className;
        lineEl.innerHTML = parsed.html;
        syncVisualModeToEditor();
        saveVisualSnapshotImmediate();
        return;
      }

      // 7. Links & Concept Map Tags
      const tagLinkEl = e.target.closest('.concept-tag-link');
      if (tagLinkEl) {
        if (e.metaKey || e.ctrlKey || !isLineActive) {
          e.preventDefault();
          const tag = tagLinkEl.dataset.tag || tagLinkEl.textContent.trim();
          if (typeof openConceptMap === 'function') {
            openConceptMap(tag);
          }
          return;
        }
      }

      const linkTextEl = e.target.closest('.ve-link-text');
      if (linkTextEl) {
        const tokenEl = linkTextEl.closest('.ve-token-link');
        const urlEl = tokenEl?.querySelector('.ve-link-url');
        const url = urlEl ? urlEl.textContent : '';
        if (url && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          try {
            const { shell } = require('electron');
            shell.openExternal(url);
          } catch (_) {}
        }
      }
    });
  }

  let isPointerDownInVisualEditor = false;
  if (visualEditor) {
    visualEditor.addEventListener('mousedown', () => {
      isPointerDownInVisualEditor = true;
    });
    window.addEventListener('mouseup', () => {
      if (isPointerDownInVisualEditor) {
        isPointerDownInVisualEditor = false;
        const sel = window.getSelection();
        if (sel && sel.isCollapsed) {
          updateVisualDelimitersVisibility();
        }
      }
    });
  }

  let rafDelimUpdate = null;
  document.addEventListener('selectionchange', () => {
    if (!isVisualModeActive) return;
    const sel = window.getSelection();
    if (isPointerDownInVisualEditor || (sel && !sel.isCollapsed)) return;
    if (rafDelimUpdate) cancelAnimationFrame(rafDelimUpdate);
    rafDelimUpdate = requestAnimationFrame(() => {
      updateVisualDelimitersVisibility();
    });
  });

  // ===== COPIA / TAGLIA IN VISUAL MODE: markdown completo =====
  // La selezione viene convertita nel sorgente markdown, includendo i delimitatori nascosti
  // (**, $, #, - ...) e il sorgente dei blocchi renderizzati (KaTeX, codice, tabelle, HTML).

  function veRawLength(node) {
    if (!node) return 0;
    if (node.nodeType === 3) return node.nodeValue.length;
    if (node.nodeType !== 1 || isVeUiNode(node)) return 0;
    let len = 0;
    for (let c = node.firstChild; c; c = c.nextSibling) len += veRawLength(c);
    return len;
  }

  // Converte un punto (container, offset) della selezione in offset raw nella riga
  function veBoundaryRawOffset(lineEl, container, offset, isEnd) {
    if (!lineEl.contains(container)) return isEnd ? getLineRawText(lineEl).length : 0;
    // Punto dentro un nodo di sola UI (KaTeX, immagine...): spostalo prima/dopo il nodo
    let outermostUi = null;
    for (let c = container.nodeType === 3 ? container.parentElement : container; c && c !== lineEl; c = c.parentElement) {
      if (isVeUiNode(c)) outermostUi = c;
    }
    if (outermostUi) {
      container = outermostUi.parentNode;
      offset = Array.prototype.indexOf.call(container.childNodes, outermostUi) + (isEnd ? 1 : 0);
    }
    let raw = getRangeOffsetInLine(lineEl, container, offset);

    // Allarga ai delimitatori dei token inline che racchiudono il punto
    let tokenEl = container.nodeType === 3 ? container.parentElement : container;
    if (container.nodeType === 1 && container.childNodes[offset] && container.childNodes[offset].nodeType === 1) {
      // punto tra due figli: considera anche il token che inizia/finisce qui
      const adj = isEnd ? container.childNodes[offset - 1] : container.childNodes[offset];
      if (adj && adj.nodeType === 1 && adj.classList.contains('ve-token')) tokenEl = adj;
    }
    for (let t = tokenEl; t && t !== lineEl; t = t.parentElement) {
      if (!t.classList || !t.classList.contains('ve-token')) continue;
      const start = parseInt(t.getAttribute('data-ve-start'), 10);
      const end = parseInt(t.getAttribute('data-ve-end'), 10);
      if (isNaN(start) || isNaN(end) || raw < start || raw > end) continue;
      const atomic = !!t.querySelector('[data-ve-ui]');
      const first = t.firstElementChild;
      const last = t.lastElementChild;
      const openLen = first && first.classList.contains('ve-delim') ? veRawLength(first) : 0;
      const closeLen = last && last !== first && last.classList.contains('ve-delim') ? veRawLength(last) : 0;
      if (isEnd) {
        if (atomic ? raw > start : raw >= end - closeLen) raw = end;
      } else {
        if (atomic ? raw < end : raw <= start + openLen) raw = start;
      }
    }

    // Marcatori di riga nascosti (#, -, >, [ ], immagini...)
    let leadLen = 0;
    for (const child of Array.from(lineEl.childNodes)) {
      if (child.nodeType === 1 && isVeUiNode(child)) continue;
      if (child.nodeType === 1 && child.classList.contains('ve-delim')) { leadLen += veRawLength(child); continue; }
      break;
    }
    const total = getLineRawText(lineEl).length;
    if (leadLen >= total) return isEnd ? total : 0; // riga composta solo da sorgente nascosto
    if (!isEnd && raw <= leadLen) raw = 0;
    return Math.max(0, Math.min(total, raw));
  }

  function getVeSelectionMarkdown(range) {
    if (!visualEditor || !range) return null;
    // Selezione parziale dentro un blocco di codice renderizzato: il testo è già il sorgente
    const elOf = (n) => (n && n.nodeType === 3 ? n.parentElement : n);
    const codeA = elOf(range.startContainer)?.closest?.('.ve-code-block:not(.ve-active)');
    const codeB = elOf(range.endContainer)?.closest?.('.ve-code-block:not(.ve-active)');
    if (codeA && codeA === codeB) return null;

    const onRoot = range.startContainer === visualEditor || range.endContainer === visualEditor;
    const startLine = onRoot ? null : getLineFromNode(range.startContainer);
    const endLine = onRoot ? null : getLineFromNode(range.endContainer);

    // Selezione dentro una sola riga
    if (startLine && startLine === endLine && visualEditor.contains(startLine)) {
      const text = getLineRawText(startLine);
      const a = veBoundaryRawOffset(startLine, range.startContainer, range.startOffset, false);
      const b = veBoundaryRawOffset(startLine, range.endContainer, range.endOffset, true);
      return text.slice(Math.min(a, b), Math.max(a, b));
    }

    // Unità in ordine di documento: righe editabili o blocchi atomici
    const units = [];
    // Colonne: selezione al loro interno riga per riga, altrimenti il costrutto intero
    const tops = Array.from(visualEditor.children).flatMap(top => {
      if (!top.classList.contains('ve-columns')) return [top];
      if (!top.contains(range.startContainer) && !top.contains(range.endContainer)) return [top];
      return Array.from(top.querySelectorAll(':scope > .ve-column > *'));
    });
    for (const top of tops) {
      if (top.classList.contains('ve-columns')) {
        units.push({ el: top, top, isBlock: true, line: false, text: getVeColumnsRaw(top) });
        continue;
      }
      const isBlock = top.classList.contains('ve-block') || top.classList.contains('ve-blockquote-block') || top.tagName === 'BLOCKQUOTE';
      if (top.classList.contains('ve-line')) {
        units.push({ el: top, top, isBlock: false, line: true });
      } else if (top.classList.contains('ve-table-block')) {
        units.push({ el: top, top, isBlock: true, line: false, text: getVeTableRaw(top) });
      } else if (top.tagName === 'BLOCKQUOTE' || top.classList.contains('ve-blockquote-block') || top.classList.contains('ve-active')) {
        const inner = Array.from(top.querySelectorAll('.ve-line'));
        if (inner.length === 0) units.push({ el: top, top, isBlock, line: false, text: top.getAttribute('data-ve-raw') || '' });
        inner.forEach(l => units.push({ el: l, top, isBlock, line: true }));
      } else if (top.hasAttribute('data-ve-raw')) {
        units.push({ el: top, top, isBlock: true, line: false, text: top.getAttribute('data-ve-raw') || '' });
      } else {
        units.push({ el: top, top, isBlock: false, line: true });
      }
    }

    const picked = [];
    for (const u of units) {
      if (!range.intersectsNode(u.el)) continue;
      let text;
      if (u.line) {
        const full = getLineRawText(u.el);
        const a = u.el.contains(range.startContainer) ? veBoundaryRawOffset(u.el, range.startContainer, range.startOffset, false) : 0;
        const b = u.el.contains(range.endContainer) ? veBoundaryRawOffset(u.el, range.endContainer, range.endOffset, true) : full.length;
        text = full.slice(a, Math.max(a, b));
        // La selezione finisce all'inizio di questa riga: non includerla
        if (text === '' && u.el.contains(range.endContainer) && b === 0 && picked.length > 0) continue;
      } else {
        text = u.text;
      }
      picked.push({ text, top: u.top, isBlock: u.isBlock });
    }
    if (picked.length === 0) return null;

    let out = '';
    picked.forEach((p, i) => {
      if (i > 0) {
        const prev = picked[i - 1];
        out += (prev.top === p.top || (!prev.isBlock && !p.isBlock)) ? '\n' : '\n\n';
      }
      out += p.text;
    });
    return out;
  }

  // ===== CANCELLAZIONE DI SELEZIONI SU PIÙ RIGHE =====
  // Il browser unirebbe il DOM renderizzato, perdendo i delimitatori nascosti (**, $, URL dei link...):
  // qui si taglia il markdown grezzo delle due righe agli estremi e si toglie ciò che sta in mezzo.

  function veLeadLength(lineEl) {
    let len = 0;
    for (const child of Array.from(lineEl.childNodes)) {
      if (child.nodeType === 1 && isVeUiNode(child)) continue;
      if (child.nodeType !== 1 || !child.classList.contains('ve-delim')) break;
      len += veRawLength(child);
    }
    return len;
  }

  // Taglia una riga in un estremo della selezione. Ritorna il markdown che resta (prima o dopo il
  // punto) e i delimitatori da richiudere/riaprire se il taglio cade dentro grassetto, link, ecc.
  function cutVeLine(lineEl, container, offset, isEnd) {
    const text = getLineRawText(lineEl);
    const lead = veLeadLength(lineEl);
    if (lead > 0 && lead >= text.length && lineEl.querySelector('img')) {
      // Immagine: o è tutta selezionata o non lo è
      const untouched = isEnd ? (container === lineEl && offset === 0) : (container === lineEl && offset >= lineEl.childNodes.length);
      const keep = untouched ? text : '';
      return { text, lead: 0, at: untouched === isEnd ? 0 : text.length, keep, delims: [] };
    }
    for (let c = container.nodeType === 3 ? container.parentElement : container; c && c !== lineEl; c = c.parentElement) {
      if (!isVeUiNode(c)) continue;
      container = c.parentNode;
      offset = Array.prototype.indexOf.call(container.childNodes, c) + (isEnd ? 1 : 0);
    }
    let at = getRangeOffsetInLine(lineEl, container, offset);
    const tokens = Array.from(lineEl.querySelectorAll('.ve-token')).map(t => {
      const start = parseInt(t.getAttribute('data-ve-start'), 10);
      const end = parseInt(t.getAttribute('data-ve-end'), 10);
      const first = t.firstElementChild;
      const last = t.lastElementChild;
      const open = first && first.classList.contains('ve-delim') ? veRawLength(first) : 0;
      const close = last && last !== first && last.classList.contains('ve-delim') ? veRawLength(last) : 0;
      return { start, end, open, close, atomic: !!t.querySelector(':scope > [data-ve-ui]') };
    }).filter(t => !isNaN(t.start) && !isNaN(t.end));
    // Dall'interno verso l'esterno: mai tagliare dentro una formula o un delimitatore
    for (const t of tokens.slice().reverse()) {
      if (at <= t.start || at >= t.end) continue;
      if (t.atomic) at = isEnd ? t.end : t.start;
      else if (at <= t.start + t.open) at = t.start;
      else if (at >= t.end - t.close) at = t.end;
    }
    const delims = tokens.filter(t => at > t.start && at < t.end)
      .map(t => isEnd ? text.slice(t.start, t.start + t.open) : text.slice(t.end - t.close, t.end));
    return { text, lead, at, keep: isEnd ? text.slice(at) : text.slice(0, at), delims };
  }

  // Righe e blocchi in ordine di documento, comprese le righe delle citazioni e il contenuto delle colonne
  function collectVeUnits(container, columns = null) {
    return Array.from(container.children).flatMap(el => {
      if (el.classList.contains('ve-columns')) {
        return Array.from(el.querySelectorAll(':scope > .ve-column')).flatMap(col => collectVeUnits(col, el));
      }
      if (el.classList.contains('ve-line')) return [{ kind: 'line', el, container, columns, top: el }];
      if (el.tagName === 'BLOCKQUOTE') {
        return Array.from(el.querySelectorAll('.ve-line')).map(l => ({ kind: 'line', el: l, container, columns, top: el }));
      }
      const kind = el.classList.contains('ve-table-block') ? 'table' : (el.classList.contains('ve-code-block') ? 'code' : 'atom');
      return [{ kind, el, container, columns, top: el }];
    });
  }

  // Quanto di un elemento è selezionato: 'none', 'part' o 'all'
  function veSelectedPart(el, range) {
    const hasStart = el.contains(range.startContainer);
    const hasEnd = el.contains(range.endContainer);
    if (!hasStart && !hasEnd) return range.intersectsNode(el) ? 'all' : 'none';
    const measure = (r) => {
      const frag = r.cloneContents();
      return frag.textContent.length + frag.querySelectorAll('img, svg').length;
    };
    const inner = document.createRange();
    inner.selectNodeContents(el);
    const total = measure(inner);
    if (hasStart) inner.setStart(range.startContainer, range.startOffset);
    if (hasEnd) inner.setEnd(range.endContainer, range.endOffset);
    const selected = measure(inner);
    if (selected === 0) return 'none';
    return selected >= total ? 'all' : 'part';
  }

  // Toglie dal blocco di codice solo il testo selezionato. Ritorna false se non è possibile.
  function cutVeCodeBlock(el, range) {
    let body;
    let from = 0;
    let to;
    if (el.classList.contains('ve-active')) {
      const lines = Array.from(el.querySelectorAll('.ve-code-line'));
      const texts = lines.map(l => getLineRawText(l));
      body = texts.join('\n');
      to = body.length;
      const position = (node, offset) => {
        const idx = lines.findIndex(l => l.contains(node));
        if (idx < 0) return el.querySelector('.ve-code-fence')?.contains(node) ? 0 : body.length;
        return texts.slice(0, idx).reduce((n, t) => n + t.length + 1, 0) + getRangeOffsetInLine(lines[idx], node, offset);
      };
      if (el.contains(range.startContainer)) from = position(range.startContainer, range.startOffset);
      if (el.contains(range.endContainer)) to = position(range.endContainer, range.endOffset);
    } else {
      const code = el.querySelector('code');
      if (!code) return false;
      body = code.textContent;
      to = body.length;
      const position = (node, offset) => {
        const r = document.createRange();
        r.selectNodeContents(code);
        r.setEnd(node, offset);
        return r.toString().length;
      };
      if (code.contains(range.startContainer)) from = position(range.startContainer, range.startOffset);
      if (code.contains(range.endContainer)) to = position(range.endContainer, range.endOffset);
      if ((el.getAttribute('data-ve-raw') || '').split('\n').slice(1, -1).join('\n') !== body) return false;
    }
    const rawLines = (el.getAttribute('data-ve-raw') || '').split('\n');
    const newBody = body.slice(0, from) + body.slice(to);
    const lines = [rawLines[0], ...newBody.split('\n'), rawLines[rawLines.length - 1]];
    const lang = (rawLines[0].match(/^\s*(?:```|~~~)(.*)$/)?.[1] || '').trim();
    if (currentActiveBlockEl === el) currentActiveBlockEl = null;
    el.replaceWith(createCodeBlockElement({ type: 'code', lang, raw: lines.join('\n'), lines }));
    return true;
  }

  // Cancella la selezione corrente se tocca più righe o blocchi. Ritorna false quando può pensarci
  // il browser (selezione dentro una sola riga, cella o blocco). Con typing il testo sta per essere
  // sostituito: si conserva il marcatore della riga (#, -, 1.) e l'undo resta un passo unico.
  function deleteVeSelection({ typing = false } = {}) {
    const sel = window.getSelection();
    if (!visualEditor || !sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    const range = sel.getRangeAt(0).cloneRange();
    if (!visualEditor.contains(range.startContainer) || !visualEditor.contains(range.endContainer)) return false;
    const closest = (node, css) => (node.nodeType === 3 ? node.parentElement : node).closest(css);
    for (const css of ['.ve-line', '.ve-block']) {
      const a = closest(range.startContainer, css);
      if (a && a === closest(range.endContainer, css) && !(css === '.ve-block' && a.classList.contains('ve-table-block'))) return false;
    }

    const all = collectVeUnits(visualEditor);
    const isLineWith = (u, node) => u.kind === 'line' && u.el.contains(node);
    const first = all.find(u => isLineWith(u, range.startContainer)) || null;
    const last = all.find(u => isLineWith(u, range.endContainer)) || null;
    const touched = all.map(u => ({ ...u, part: u === first || u === last ? 'edge' : veSelectedPart(u.el, range) })).filter(u => u.part !== 'none');
    if (touched.length === 0) return false;

    finalizeVisualTypingBurst();
    const head = first ? cutVeLine(first.el, range.startContainer, range.startOffset, false) : null;
    const tail = last ? cutVeLine(last.el, range.endContainer, range.endOffset, true) : null;
    const headAtStart = !!head && head.at <= head.lead;
    const tailAtStart = !!tail && tail.at <= tail.lead;
    const tailEmpty = !!tail && tail.at >= tail.text.length;
    const everything = touched.length === all.length && (!head || headAtStart) && (!tail || tailEmpty);
    // Colonne selezionate per intero: si toglie il costrutto, non solo il contenuto
    const wholeColumns = new Set(touched.map(u => u.columns).filter(Boolean));
    for (const cols of Array.from(wholeColumns)) {
      const covered = all.filter(u => u.columns === cols).every(u => {
        if (u === first) return headAtStart;
        if (u === last) return tailEmpty;
        return touched.some(t => t.el === u.el && t.part === 'all');
      });
      if (!covered) wholeColumns.delete(cols);
    }

    const anchorTop = touched[0].columns && wholeColumns.has(touched[0].columns) ? touched[0].columns : touched[0].top;
    const anchor = document.createComment('');
    anchorTop.before(anchor);

    for (const u of touched) {
      if (u.part === 'edge') continue;
      if (u.part === 'part' && u.kind === 'table') {
        // Come in un foglio di calcolo: si svuotano le celle selezionate, la tabella resta
        const cells = Array.from(u.el.querySelectorAll('.ve-cell'));
        const picked = cells.filter(c => veSelectedPart(c, range) !== 'none');
        if (picked.length < cells.length) {
          picked.forEach(c => renderVeLine(c, '', false, -1));
          continue;
        }
      }
      if (u.part === 'part' && u.kind === 'code' && cutVeCodeBlock(u.el, range)) continue;
      if (currentActiveBlockEl === u.el) currentActiveBlockEl = null;
      u.el.remove();
    }

    // Sposta gli spazi fuori dai delimitatori aggiunti: "**testo **" non è grassetto in markdown
    const closeHead = (keep, delims) => {
      if (!delims.length) return keep;
      const body = keep.trimEnd();
      return body + delims.slice().reverse().join('') + keep.slice(body.length);
    };
    const openTail = (keep, delims) => {
      if (!delims.length) return keep;
      const body = keep.trimStart();
      return keep.slice(0, keep.length - body.length) + delims.join('') + body;
    };
    const tailText = () => openTail(tailAtStart ? tail.text.slice(tail.lead) : tail.keep, tail.delims);

    let caretLine = null;
    let caretAt = 0;
    const joined = !!first && !!last && first.container === last.container;
    if (head) {
      let raw = headAtStart ? head.text.slice(0, head.lead) : head.keep;
      caretLine = first.el;
      if (headAtStart && (!joined || tailAtStart || tailEmpty)) {
        // Riga selezionata dall'inizio alla fine (anche con triplo clic): resta vuota
        if (!typing || everything) raw = '';
        caretAt = raw.length;
        if (joined && !tailAtStart) last.el.remove();
      } else if (joined) {
        // Stesso delimitatore ai due lati del taglio: si fondono in un unico tratto
        while (head.delims.length && tail.delims.length && head.delims[0] === tail.delims[0]) {
          head.delims.shift();
          tail.delims.shift();
        }
        raw = closeHead(raw, head.delims);
        caretAt = raw.length;
        raw += tailText();
        last.el.remove();
      } else {
        raw = closeHead(raw, head.delims);
        caretAt = raw.length;
      }
      renderVeLine(first.el, raw, true, caretAt);
    }
    if (tail && !joined) {
      const marker = tail.text.slice(0, tail.lead);
      const raw = tailEmpty ? '' : marker + tailText();
      renderVeLine(last.el, raw, !head, raw ? marker.length : 0);
      if (!caretLine) {
        caretLine = last.el;
        caretAt = raw ? marker.length : 0;
      }
    }
    wholeColumns.forEach(cols => {
      if (caretLine && cols.contains(caretLine)) {
        // Le colonne spariscono: la riga col cursore esce e prende il loro posto
        cols.before(caretLine);
      }
      cols.remove();
    });
    visualEditor.querySelectorAll('blockquote.ve-blockquote-block').forEach(bq => {
      if (!bq.querySelector('.ve-line')) bq.remove();
    });
    ensureVeColumnLines();
    if (!caretLine || !caretLine.isConnected) {
      const survivor = anchor.nextElementSibling;
      const reuse = survivor && survivor.classList.contains('ve-line') && getLineRawText(survivor) === '';
      caretLine = reuse ? survivor : createEmptyVeLine();
      caretAt = 0;
      if (!reuse) {
        if (anchorTop.isConnected) anchorTop.after(caretLine);
        else anchor.after(caretLine);
      }
    }
    anchor.remove();

    focusVeLineAt(caretLine, caretAt);
    if (!typing) checkAndFormatCompletedBlocks(visualEditor);
    syncVisualModeToEditor();
    if (!typing) saveVisualSnapshotImmediate();
    return true;
  }

  // Svuota la selezione prima di inserire altro (Invio, incolla)
  function clearVeSelection() {
    if (deleteVeSelection({ typing: true })) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) document.execCommand('delete');
  }

  function handleVisualCopy(e, isCut) {
    if (!isVisualModeActive || !visualEditor) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    if (!visualEditor.contains(range.commonAncestorContainer) && range.commonAncestorContainer !== visualEditor) return;
    let md = null;
    try {
      md = getVeSelectionMarkdown(range);
    } catch (err) {
      console.warn('Visual copy fallback:', err);
      return;
    }
    if (md === null) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', md);
    if (isCut && !deleteVeSelection()) {
      document.execCommand('delete');
    }
  }

  if (visualEditor) {
    visualEditor.addEventListener('copy', (e) => handleVisualCopy(e, false));
    visualEditor.addEventListener('cut', (e) => handleVisualCopy(e, true));
  }

  // ===== MENU TASTO DESTRO SULLE CELLE DELLE TABELLE (visual mode) =====
  function veTableCommit(blockEl, focusCell, offset = 0) {
    blockEl.dataset.veDirty = '1';
    syncVisualModeToEditor();
    if (typeof saveVisualSnapshotImmediate === 'function') saveVisualSnapshotImmediate();
    if (focusCell) focusVeLineAt(focusCell, offset);
  }

  function removeVeTableBlock(blockEl) {
    const line = createEmptyVeLine();
    blockEl.replaceWith(line);
    syncVisualModeToEditor();
    if (typeof saveVisualSnapshotImmediate === 'function') saveVisualSnapshotImmediate();
    focusVeLineAt(line, 0);
  }

  function deleteVeTableRow(blockEl, table, rowIdx, colIdx) {
    const rows = Array.from(table.rows);
    if (rows.length <= 1) { removeVeTableBlock(blockEl); return; }
    if (rowIdx === 0) {
      // Elimina l'intestazione: la prima riga di dati diventa la nuova intestazione
      const next = rows[1];
      const newHeader = document.createElement('tr');
      newHeader.innerHTML = Array.from(rows[0].cells).map((th, c) => {
        const cell = next.cells[c]?.querySelector('.ve-cell');
        return buildVeTableCellHtml('th', cell ? getLineRawText(cell) : '', th.getAttribute('data-align') || '');
      }).join('');
      rows[0].replaceWith(newHeader);
      next.remove();
      veTableCommit(blockEl, newHeader.cells[Math.min(colIdx, newHeader.cells.length - 1)]?.querySelector('.ve-cell'));
      return;
    }
    const target = rows[rowIdx + 1] || rows[rowIdx - 1];
    rows[rowIdx].remove();
    veTableCommit(blockEl, target?.cells[Math.min(colIdx, target.cells.length - 1)]?.querySelector('.ve-cell'));
  }

  function deleteVeTableColumn(blockEl, table, rowIdx, colIdx) {
    const cols = table.rows[0] ? table.rows[0].cells.length : 0;
    if (cols <= 1) { removeVeTableBlock(blockEl); return; }
    Array.from(table.rows).forEach(tr => { if (tr.cells[colIdx]) tr.cells[colIdx].remove(); });
    const row = table.rows[Math.min(rowIdx, table.rows.length - 1)];
    veTableCommit(blockEl, row?.cells[Math.min(colIdx, row.cells.length - 1)]?.querySelector('.ve-cell'));
  }

  function insertVeTableRow(blockEl, table, rowIdx, colIdx, where) {
    const rows = Array.from(table.rows);
    let newRow;
    if (rowIdx === 0 && where === 'above') {
      // Sopra l'intestazione: la nuova riga diventa l'intestazione e quella attuale scende tra i dati
      const header = rows[0];
      newRow = document.createElement('tr');
      newRow.innerHTML = Array.from(header.cells).map(th => buildVeTableCellHtml('th', '', th.getAttribute('data-align') || '')).join('');
      const oldRow = document.createElement('tr');
      oldRow.innerHTML = Array.from(header.cells).map(th => {
        const cell = th.querySelector('.ve-cell');
        return buildVeTableCellHtml('td', cell ? getLineRawText(cell) : '', th.getAttribute('data-align') || '');
      }).join('');
      header.replaceWith(newRow);
      const tbody = getVeTableBody(table);
      tbody.insertBefore(oldRow, tbody.firstChild);
    } else {
      newRow = createVeTableRow(table);
      if (rowIdx === 0) {
        const tbody = getVeTableBody(table);
        tbody.insertBefore(newRow, tbody.firstChild);
      } else if (where === 'above') {
        rows[rowIdx].before(newRow);
      } else {
        rows[rowIdx].after(newRow);
      }
    }
    veTableCommit(blockEl, newRow.cells[Math.min(colIdx, newRow.cells.length - 1)]?.querySelector('.ve-cell'));
  }

  function insertVeTableColumn(blockEl, table, rowIdx, colIdx, where) {
    Array.from(table.rows).forEach((tr, r) => {
      const ref = tr.cells[Math.min(colIdx, tr.cells.length - 1)];
      ref.insertAdjacentHTML(where === 'left' ? 'beforebegin' : 'afterend', buildVeTableCellHtml(r === 0 ? 'th' : 'td', '', ''));
    });
    veTableCommit(blockEl, table.rows[rowIdx]?.cells[where === 'left' ? colIdx : colIdx + 1]?.querySelector('.ve-cell'));
  }

  function alignVeTableColumn(blockEl, table, colIdx, align, focusCell) {
    Array.from(table.rows).forEach(tr => {
      const cell = tr.cells[colIdx];
      if (!cell) return;
      if (align) {
        cell.setAttribute('align', align);
        cell.setAttribute('data-align', align);
      } else {
        cell.removeAttribute('align');
        cell.removeAttribute('data-align');
      }
    });
    veTableCommit(blockEl, focusCell, focusCell ? getLineRawText(focusCell).length : 0);
  }

  // ===== PULSANTE + SUI BORDI DELLE TABELLE (visual mode) =====
  // Un solo pulsante, spostato sul bordo di riga o colonna sotto il mouse.
  const VE_TABLE_EDGE = 5; // distanza massima dal bordo, in px
  let veTableAddTarget = null;
  const veTableAddBtn = document.createElement('button');
  veTableAddBtn.type = 'button';
  veTableAddBtn.className = 've-table-add';
  veTableAddBtn.tabIndex = -1;
  veTableAddBtn.hidden = true;
  veTableAddBtn.innerHTML = '<svg width="8" height="8" viewBox="0 0 8 8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M4 1v6M1 4h6"/></svg>';
  document.body.appendChild(veTableAddBtn);

  function hideVeTableAdd() {
    veTableAddTarget = null;
    veTableAddBtn.hidden = true;
  }

  // Bordo di riga o colonna più vicino al punto, con la cella a cui appartiene
  function findVeTableEdge(x, y) {
    for (const table of visualEditor.querySelectorAll('.ve-table-block table')) {
      const box = table.getBoundingClientRect();
      if (x < box.left - VE_TABLE_EDGE || x > box.right + VE_TABLE_EDGE || y < box.top - VE_TABLE_EDGE || y > box.bottom + VE_TABLE_EDGE) continue;
      const px = Math.min(Math.max(x, box.left), box.right - 1);
      const py = Math.min(Math.max(y, box.top), box.bottom - 1);
      const row = Array.from(table.rows).find(tr => py < tr.getBoundingClientRect().bottom);
      const cell = row && Array.from(row.cells).find(td => px < td.getBoundingClientRect().right);
      if (!cell) return null;
      const r = cell.getBoundingClientRect();
      const edges = [
        { axis: 'col', where: 'left', dist: Math.abs(x - r.left), x: r.left, y: r.top + r.height / 2 },
        { axis: 'col', where: 'right', dist: Math.abs(x - r.right), x: r.right, y: r.top + r.height / 2 },
        { axis: 'row', where: 'above', dist: Math.abs(y - r.top), x: r.left + r.width / 2, y: r.top },
        { axis: 'row', where: 'below', dist: Math.abs(y - r.bottom), x: r.left + r.width / 2, y: r.bottom }
      ];
      const edge = edges.reduce((a, b) => (b.dist < a.dist ? b : a));
      if (edge.dist > VE_TABLE_EDGE) return null;
      return { ...edge, table, rowIdx: row.rowIndex, colIdx: cell.cellIndex };
    }
    return null;
  }

  if (visualEditor && visualEditorContainer) {
    visualEditorContainer.addEventListener('mousemove', (e) => {
      const edge = isVisualModeActive && e.buttons === 0 ? findVeTableEdge(e.clientX, e.clientY) : null;
      const view = visualEditorContainer.getBoundingClientRect();
      if (!edge || edge.y < view.top || edge.y > view.bottom) {
        hideVeTableAdd();
        return;
      }
      veTableAddTarget = edge;
      const label = i18n.t(`table_insert_${edge.axis === 'row' ? 'row' : 'column'}_${edge.where}`);
      veTableAddBtn.title = label;
      veTableAddBtn.setAttribute('aria-label', label);
      veTableAddBtn.style.left = `${edge.x}px`;
      veTableAddBtn.style.top = `${edge.y}px`;
      veTableAddBtn.hidden = false;
    });
    visualEditorContainer.addEventListener('mouseleave', (e) => {
      if (!veTableAddBtn.contains(e.relatedTarget)) hideVeTableAdd();
    });
    visualEditorContainer.addEventListener('scroll', hideVeTableAdd, { passive: true });
    document.addEventListener('keydown', hideVeTableAdd, true);
    window.addEventListener('blur', hideVeTableAdd);
    window.addEventListener('resize', hideVeTableAdd);
    veTableAddBtn.addEventListener('mouseleave', hideVeTableAdd);
    // La rotella sopra il pulsante deve continuare a scorrere il documento
    veTableAddBtn.addEventListener('wheel', (e) => visualEditorContainer.scrollBy(0, e.deltaY), { passive: true });
    veTableAddBtn.addEventListener('mousedown', (e) => e.preventDefault());
    veTableAddBtn.addEventListener('click', () => {
      const target = veTableAddTarget;
      hideVeTableAdd();
      const blockEl = target && target.table.closest('.ve-table-block');
      if (!blockEl || !visualEditor.contains(blockEl)) return;
      const insert = target.axis === 'row' ? insertVeTableRow : insertVeTableColumn;
      insert(blockEl, target.table, target.rowIdx, target.colIdx, target.where);
    });
  }

  if (visualEditor) {
    visualEditor.addEventListener('contextmenu', (e) => {
      if (!isVisualModeActive) return;
      if (e.target.closest && e.target.closest('.ve-img-frame')) return;
      const tableCell = e.target.closest && e.target.closest('td, th');
      const blockEl = tableCell && tableCell.closest('.ve-table-block');
      if (!tableCell || !blockEl || !visualEditor.contains(blockEl)) return;
      const cellLine = tableCell.querySelector('.ve-cell');
      const table = tableCell.closest('table');
      if (!cellLine || !table) return;

      e.preventDefault();
      const rowIdx = tableCell.parentElement.rowIndex;
      const colIdx = tableCell.cellIndex;
      const currentAlign = tableCell.getAttribute('data-align') || '';
      const t = (k, fb) => (i18n.t(k) && i18n.t(k) !== k ? i18n.t(k) : fb);

      const { Menu, MenuItem, getCurrentWindow } = require('@electron/remote');
      const menu = new Menu();
      menu.append(new MenuItem({ label: t('table_insert_row_above', 'Insert Row Above'), click: () => insertVeTableRow(blockEl, table, rowIdx, colIdx, 'above') }));
      menu.append(new MenuItem({ label: t('table_insert_row_below', 'Insert Row Below'), click: () => insertVeTableRow(blockEl, table, rowIdx, colIdx, 'below') }));
      menu.append(new MenuItem({ label: t('table_insert_column_left', 'Insert Column Left'), click: () => insertVeTableColumn(blockEl, table, rowIdx, colIdx, 'left') }));
      menu.append(new MenuItem({ label: t('table_insert_column_right', 'Insert Column Right'), click: () => insertVeTableColumn(blockEl, table, rowIdx, colIdx, 'right') }));
      menu.append(new MenuItem({ type: 'separator' }));
      menu.append(new MenuItem({ label: t('table_delete_row', 'Delete Row'), click: () => deleteVeTableRow(blockEl, table, rowIdx, colIdx) }));
      menu.append(new MenuItem({ label: t('table_delete_column', 'Delete Column'), click: () => deleteVeTableColumn(blockEl, table, rowIdx, colIdx) }));
      menu.append(new MenuItem({ type: 'separator' }));
      const alignItem = (key, fb, value) => new MenuItem({
        label: t(key, fb),
        type: 'radio',
        checked: currentAlign === value,
        click: () => alignVeTableColumn(blockEl, table, colIdx, value, cellLine)
      });
      menu.append(new MenuItem({
        label: t('table_align_column', 'Align Column'),
        submenu: [
          alignItem('table_align_left', 'Left', 'left'),
          alignItem('table_align_center', 'Center', 'center'),
          alignItem('table_align_right', 'Right', 'right'),
          { type: 'separator' },
          alignItem('table_align_none', 'Default', '')
        ]
      }));
      menu.append(new MenuItem({ type: 'separator' }));
      menu.append(new MenuItem({ label: t('context_cut', 'Cut'), role: 'cut' }));
      menu.append(new MenuItem({ label: t('context_copy', 'Copy'), role: 'copy' }));
      menu.append(new MenuItem({ label: t('context_paste', 'Paste'), role: 'paste' }));
      menu.popup({ window: getCurrentWindow() });
    });

    // Menu tasto destro sulle immagini
    visualEditor.addEventListener('contextmenu', (e) => {
      if (!isVisualModeActive || !e.target.closest) return;
      const frame = e.target.closest('.ve-img-frame');
      const at = frame && !frame.closest('.ve-html-live') && locateVeImage(frame);
      if (!at) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      selectVeImage(frame);
      const { Menu, getCurrentWindow } = require('@electron/remote');
      const radio = (key, checked, apply) => ({
        label: i18n.t(key), type: 'radio', checked, click: () => selectVeImage(apply())
      });
      const template = [];
      const align = getVeImageAlign(frame);
      if (align) {
        ['left', 'center', 'right'].forEach(value => {
          template.push(radio(`image_align_${value}`, align === value, () => setVeImageAlign(frame, value)));
        });
        template.push({ type: 'separator' });
      }
      if (!frame.classList.contains('ve-img-badge')) {
        const img = veImageFromSource(at.source);
        const width = img.style.width || img.getAttribute('width') || '';
        [['small', 25], ['medium', 50], ['large', 75], ['full', 100]].forEach(([name, percent]) => {
          template.push(radio(`image_size_${name}`, width === `${percent}%`, () => setVeImageSize(frame, { name, percent })));
        });
        template.push(radio('image_size_original', width === '', () => setVeImageSize(frame, null)), { type: 'separator' });
      }
      template.push({ label: i18n.t('image_delete'), click: () => deleteVeImage(frame) });
      Menu.buildFromTemplate(template).popup({ window: getCurrentWindow() });
    });
  }

  function canUseVisualMode() {
    const activeTab = typeof getActiveTab === 'function' ? getActiveTab() : null;
    return !!(activeTab && !activeTab.isPdf && !activeTab.isGraph && tabs.length > 0 && !isReadingMode);
  }

  // Toggle da menu / scorciatoia: la scelta viene salvata come preferenza
  function toggleVisualModeByUser() {
    if (!canUseVisualMode()) return;
    setVisualMode(!isVisualModeActive);
    setPreferredViewMode(isVisualModeActive ? 'visual' : 'split');
  }

  // Impostazioni: Modalità di visualizzazione (Visual / Doppia vista)
  document.querySelectorAll('#view-mode-segmented .collab-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.viewMode === 'split' ? 'split' : 'visual';
      setPreferredViewMode(mode);
      if (!canUseVisualMode()) return;
      if (mode === 'visual' && !isVisualModeActive) setVisualMode(true);
      else if (mode === 'split' && isVisualModeActive) setVisualMode(false);
    });
  });
  setPreferredViewMode(getPreferredViewMode());

  if (visualEditorContainer) {
    visualEditorContainer.addEventListener('scroll', () => {
      const vtp = document.getElementById('visual-typewriter-placeholder');
      if (vtp && typeof isTypewriterActive !== 'undefined' && isTypewriterActive) {
        vtp.scrollTop = visualEditorContainer.scrollTop;
      }
    });

    visualEditorContainer.addEventListener('click', (e) => {
      if (e.target === visualEditorContainer) {
        if (!visualEditor) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        if (currentActiveBlockEl) {
          deactivateBlockEditor(currentActiveBlockEl);
        }
        if (placeVisualCaretNearPoint(e.clientX, e.clientY)) return;
        const topLines = Array.from(visualEditor.children).filter(el => el.classList.contains('ve-line'));
        if (topLines.length === 0 || visualEditor.lastElementChild?.matches('.ve-block, .ve-columns')) {
          const newLine = document.createElement('div');
          newLine.className = 've-line';
          newLine.setAttribute('data-ve-line', 'true');
          newLine.innerHTML = '<br>';
          visualEditor.appendChild(newLine);
          lastActiveLineEl = newLine;
          setCaretOffsetInLine(newLine, 0);
        } else {
          const lastLine = topLines[topLines.length - 1];
          const raw = getLineRawText(lastLine);
          lastActiveLineEl = lastLine;
          setCaretOffsetInLine(lastLine, raw.length);
        }
      }
    });
  }

  // Keyboard shortcut Ctrl+Alt+V (or Cmd+Alt+V) to toggle Visual Mode
  document.addEventListener('keydown', (e) => {
    const isCmdOrCtrl = isMac ? e.metaKey : e.ctrlKey;
    if (isCmdOrCtrl && e.altKey && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      toggleVisualModeByUser();
    }
  });


  initTitlebar();
  initPdfViewerControls();

  // Re-render quando cambiamo cartella (per risolvere include relativi)
  const observer = new MutationObserver(() => { /* noop, ma potresti forzare update se serve */ });
  observer.observe(document.getElementById('file-tree') || document.body, { childList: true, subtree: true });

  // Espone updatePreview per eventi esterni se necessario
  window.__forcePreview = updatePreview;
});

// ===== LANGUAGE INITIALIZATION =====
// La lingua è ora gestita globalmente con i18n e sincronizzata nelle impostazioni e nel footer.

// ====== THEME HANDLING FOR HIGHLIGHT.JS ======
window.addEventListener('DOMContentLoaded', () => {
  // Theme handling for highlight.js
  function updateHighlightTheme() {
    const link = document.getElementById('highlight-theme');
    if (link) {
      if (document.body.classList.contains('dark')) {
        link.href = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css';
      } else {
        link.href = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github.min.css';
      }
    }
  }

  // Monitor theme changes using MutationObserver on body class
  const observer = new MutationObserver(updateHighlightTheme);
  observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  
  // Set initial theme
  updateHighlightTheme();
});
