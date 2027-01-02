<div align="center">

<img src="assets/images/logo_dark.png" alt="Mark" width="140" />

### Write. Preview. Export. All offline.

A fast, minimal Markdown editor for notes, docs and studying<br/>
No account. No cloud. No bloat.

[![Release](https://img.shields.io/github/v/release/gwetano/mark?style=flat-square&color=1e2327&label=release)](https://github.com/gwetano/mark/releases/latest)
[![License](https://img.shields.io/github/license/gwetano/mark?style=flat-square&color=1e2327)](LICENSE)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20·%20macOS%20·%20Linux-1e2327?style=flat-square)](https://github.com/gwetano/mark/releases/latest)

[![Download for Windows](https://img.shields.io/badge/Windows-Download-0078D6?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/gwetano/mark/releases/latest)
[![Download for macOS](https://img.shields.io/badge/macOS-Download-000000?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/gwetano/mark/releases/latest)
[![Download for Linux](https://img.shields.io/badge/Linux-Download-FCC624?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/gwetano/mark/releases/latest)

[**Website**](https://gwetano.vercel.app/mark/) · [**Releases**](https://github.com/gwetano/mark/releases)
<br/>

<img src="docs/preview.gif" alt="Writing a note in visual mode, then switching between light and dark theme" width="800" />

[![XERJ Corpus Hub contributor](https://hub.xerj.org/contributors/gwetano/badge.svg)](https://hub.xerj.org/contributors/gwetano)

</div>

<br/>

## Why Mark

Most editors are too heavy and want your data in their cloud. Mark opens folders, edits `.md` files and saves them. That's it.

## See how your notes connect

Open a folder and Mark draws a map of it, using your `[[links]]` and the words your headings have in common. Hover a note to see what it is linked to, or search inside the text of every note.

<div align="center">
<img src="docs/concept-map.gif" alt="Concept map: nodes settle into place, connections light up on hover, search highlights matching notes" width="800" />
</div>

## Features

**Writing**
- **Visual mode**: a single editable view where Markdown is rendered as you type. Default view, can be switched to the classic split view in Settings
- **Split view**: editor and live preview side by side, or editor-only / preview-only
- **Reading mode**: hides toolbar, tabs and footer. Move the pointer to the top or bottom edge to bring them back. The concept map and visual mode stay editable
- **Markdown extras**: tables you can edit in place, callouts (`> [!NOTE]`), task lists, math with KaTeX, Mermaid diagrams, syntax highlighting for code blocks
- **Two columns**: text, images, tables or code side by side, from the `+` menu or by typing `:::columns`. The two sides are separated by `|||` and closed by `:::`
- **Spellcheck** with a custom dictionary, find in document, autosave

**Notes and folders**
- **Folder explorer** with tabs: open a folder and move between notes
- **Concept map**: a graph of the notes in a folder, linked by shared tags (`[[tag]]`) and headings. Search tags, headings and note text, filter by depth, hide nodes, add or remove links by hand
- **PDF viewer**: open PDF files in a tab next to your notes
- **Import**: convert PDF, Word, PowerPoint and HTML files to Markdown

**Export**
- **PDF**: page size, margins, font, alignment, page numbers and a clickable table of contents, with a live preview before saving
- **HTML**: a single self-contained page with fonts and math embedded

**Other**
- **Real-time collaboration (Beta)**: peer-to-peer live editing over WebRTC, no account required
- **Light and dark theme**, English and Italian interface
- **Local files only**: no account, no tracking, your notes stay on disk. Editing, preview, math, export and the concept map work offline. Mermaid, code highlighting, collaboration and update checks need a connection; hover the Online/Offline label in the footer to see what is available
- **Updates**: when a new version is out, a button appears in the top bar. Windows and Linux (AppImage) restart into it, macOS opens the download page

## Quick start

1. Download the build for your system from the [latest release](https://github.com/gwetano/mark/releases/latest)
2. Open a folder (`Ctrl/Cmd + Shift + O`)
3. Write. Export when done.

> [!NOTE]
> **macOS Note**: Because Mark is an open-source application distributed without a paid Apple Developer certificate, macOS Gatekeeper may show an alert saying *"Mark is damaged and can’t be opened. You should move it to the Trash."*  
> To fix this, move `Mark.app` to your `/Applications` folder and run this one-line command in your Terminal:
> ```bash
> xattr -cr /Applications/Mark.app
> ```

### Build from source

```bash
git clone https://github.com/gwetano/mark.git
cd mark
```

```bash
bash scripts/lin-install.sh     # Linux
bash scripts/mac-install.sh     # macOS
scripts\win-install.bat         # Windows
```

To run it in development:

```bash
npm install
npm start
```

## Tips

**Image size in PDF**: add a tag to the alt text.

```md
![Diagram[small]](img.png)    <!-- 25% -->
![Diagram[medium]](img.png)   <!-- 50% -->
![Diagram[large]](img.png)    <!-- 75% -->
![Diagram[full]](img.png)     <!-- 100% -->
```

**Linking notes in the concept map**: notes that share a tag are connected. The first time you open the map in a folder, Mark asks to create a `.mark/` directory where it keeps the graph.

```md
# Thermodynamics
[[physics]] [[energy]]
```

## Shortcuts

| Action | Shortcut |
|---|---|
| Save | `Ctrl/Cmd + S` |
| New file | `Ctrl/Cmd + N` |
| Open file / folder | `Ctrl/Cmd + O` / `Shift + O` |
| Close tab | `Ctrl/Cmd + W` |
| Import document | `Ctrl/Cmd + Alt + I` |
| Export PDF / HTML | `Ctrl/Cmd + Alt + E` / `Ctrl/Cmd + Shift + E` |
| Find | `Ctrl/Cmd + F` |
| Bold / Italic / Underline / Link | `Ctrl/Cmd + B` / `I` / `U` / `L` |
| Insert image / paste image | `Ctrl/Cmd + Shift + I` / `Shift + V` |
| Visual mode | `Ctrl/Cmd + Alt + V` |
| Editor only / preview only | `Ctrl/Cmd + Shift + L` / `Shift + P` |
| Reading mode | `F11` (exit with `Esc`) |
| Toggle explorer | `Ctrl/Cmd + R` |
| Toggle theme | `Ctrl/Cmd + M` |

More in the [Documentation & Syntax Guide](https://gwetano.vercel.app/mark/docs/).

## Project structure

```
src/
  main/        Electron main process (window, menus, file dialogs, PDF printing, updates)
  renderer/    UI: index.html, renderer.js, styles, concept map, collaboration, HTML export
  shared/      code used by both processes (translations)
assets/        fonts and images
vendor/        bundled third-party libraries (KaTeX, marked, pdf.js)
build/         app icons used by electron-builder
scripts/       install scripts for Linux, macOS and Windows
docs/          images used in this README
```

## Contributing

Wanna help out? Here’s what still needs love:

* **Custom styling**  
The UI is intentionally minimal, but if you’ve got specific style needs, feel free to tweak it. Themes, fonts, or whatever makes it yours.

* **Real-time Collaboration & Shared Documents (Beta)**  
Collaboration via P2P WebRTC is in active beta. We are continually refining how shared documents sync, state persistence on session files, and multi-user edge cases when participants connect or edit concurrently. Testing collaborative sessions, reporting sync quirks, or opening pull requests to improve the sharing flow is super welcome!

## License 

Do whatever you want with it. If you improve it, fork it. If it helps you, let me know.