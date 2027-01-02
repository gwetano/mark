#!/usr/bin/env bash

# Lavora sempre dalla radice del repository, ovunque venga lanciato lo script
cd "$(dirname "$0")/.." || exit 1

# Imposta variabili per i percorsi
INSTALL_DIR="/opt/mark"
# Il nome deve coincidere con "desktopName" in package.json, altrimenti la barra non trova l'icona
DESKTOP_FILE="$HOME/.local/share/applications/mark.desktop"
BIN_DIR="/usr/local/bin"

# Copia l'icona nella directory delle icone locali
ICON_SOURCE="$PWD/build/mark.png"
ICON_DEST="$HOME/.local/share/icons/mark.png"
mkdir -p "$(dirname "$ICON_DEST")"
cp "$ICON_SOURCE" "$ICON_DEST"

# Funzione per barra di avanzamento testuale
progress_bar() {
  local progress=$1
  local total=$2
  local width=40
  local percent=$((progress * 100 / total))
  local filled=$((progress * width / total))
  local empty=$((width - filled))
  printf "["
  for ((i=0; i<filled; i++)); do printf "#"; done
  for ((i=0; i<empty; i++)); do printf "-"; done
  printf "] %d%%\r" "$percent"
}

steps=("Installazione dipendenze" "Build progetto" "Copia file" "Compilazione mark.c" "Installazione completata")
total=${#steps[@]}

clear

# Richiedi credenziali sudo all'inizio
sudo -v || { echo "Permessi sudo richiesti."; exit 1; }

for i in "${!steps[@]}"; do
  step=${steps[$i]}
  echo "$step..."
  progress_bar $((i+1)) $total
  case $step in
    "Installazione dipendenze")
      # "ci" usa le versioni esatte di package-lock.json, senza modificarlo
      if ! npm ci; then
        echo "Errore durante l'installazione delle dipendenze (npm ci)!"
        exit 1
      fi
      ;;
    "Build progetto")
      # La cartella dist potrebbe appartenere a root per via di vecchie installazioni
      if [ -d dist ]; then
        sudo chown -R "$(id -u):$(id -g)" dist
      fi
      # Toglie le build precedenti, per non installare per sbaglio una versione vecchia
      rm -rf dist/linux*-unpacked
      # "dir" crea solo l'app, senza l'AppImage
      if ! npx electron-builder --linux dir; then
        echo "Errore critico durante la build del progetto!"
        exit 1
      fi
      ;;
    "Copia file")
      # La cartella cambia con il processore: linux-unpacked su x64, linux-arm64-unpacked su ARM
      DIST_DIR=$(find dist -maxdepth 1 -type d -name "linux*-unpacked" 2>/dev/null | head -n 1)
      if [ -z "$DIST_DIR" ] || [ ! -f "$DIST_DIR/mark" ]; then
        echo "Errore: applicazione non trovata in dist dopo la build!"
        exit 1
      fi
      # Prepara la nuova versione a parte e sostituisce la vecchia solo se la copia riesce
      NEW_DIR="$INSTALL_DIR.new"
      sudo rm -rf "$NEW_DIR"
      if ! { sudo mkdir -p "$NEW_DIR" &&
             sudo cp -r "$DIST_DIR"/. "$NEW_DIR/" &&
             sudo chown -R root:root "$NEW_DIR" &&
             sudo chmod 4755 "$NEW_DIR/chrome-sandbox" &&
             sudo chmod +x "$NEW_DIR/mark"; }; then
        sudo rm -rf "$NEW_DIR"
        echo "Errore durante la copia in $INSTALL_DIR!"
        exit 1
      fi
      if ! { sudo rm -rf "$INSTALL_DIR" && sudo mv "$NEW_DIR" "$INSTALL_DIR"; }; then
        echo "Errore: impossibile sostituire $INSTALL_DIR!"
        exit 1
      fi
      ;;
    "Compilazione mark.c")
      if gcc -O2 -o mark scripts/mark.c; then
        sudo cp mark "$BIN_DIR/mark"
        sudo chmod +x "$BIN_DIR/mark"
      else
        echo "Avviso: compilazione mark.c fallita. Creazione script wrapper di avvio..."
        sudo tee "$BIN_DIR/mark" > /dev/null << 'EOF'
#!/usr/bin/env bash
nohup /opt/mark/mark "$@" >/dev/null 2>&1 &
EOF
        sudo chmod +x "$BIN_DIR/mark"
      fi
      ;;
    "Installazione completata")
      echo "Mark è stato installato correttamente!"
      ;;
  esac
  sleep 0.5
  echo ""
done

# Rimuove la voce creata dalle versioni precedenti dello script
rm -f "$HOME/.local/share/applications/Mark.desktop"

cat <<EOF > "$DESKTOP_FILE"
[Desktop Entry]
Version=1.0
Name=Mark
Comment=App Mark
Exec=$INSTALL_DIR/mark
Icon=mark
Terminal=false
Type=Application
Categories=Utility;
StartupWMClass=mark
EOF
chmod +x "$DESKTOP_FILE"
update-desktop-database ~/.local/share/applications/

echo "Puoi trovare Mark nel menu applicazioni o eseguirlo da terminale con 'mark' o 'mark nomefile.md'"
