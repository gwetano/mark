#!/bin/bash

# Lavora sempre dalla radice del repository, ovunque venga lanciato lo script
cd "$(dirname "$0")/.." || exit 1

# Funzione barra di avanzamento testuale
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

# Interrompe l'installazione mostrando il motivo
fail() {
  echo ""
  echo "Errore: $1" >&2
  exit 1
}

APP_DEST="/Applications/Mark.app"

steps=("Controllo Node.js" "Installazione dipendenze" "Build app" "Copia in Applicazioni" "Configurazione comando mark")
total=${#steps[@]}

clear
for i in "${!steps[@]}"; do
  step=${steps[$i]}
  echo "$step..."
  progress_bar $((i+1)) $total
  echo ""
  case $step in
    "Controllo Node.js")
      if ! command -v npm &> /dev/null; then
        command -v brew &> /dev/null || fail "Node.js non trovato. Installalo da https://nodejs.org e riprova."
        brew install node || fail "installazione di Node.js non riuscita."
      fi
      ;;
    "Installazione dipendenze")
      # "ci" usa le versioni esatte di package-lock.json, senza modificarlo
      npm ci || fail "installazione delle dipendenze non riuscita."
      ;;
    "Build app")
      # Toglie le build precedenti, per non installare per sbaglio una versione vecchia
      rm -rf dist/mac dist/mac-arm64
      # "dir" crea solo l'app, senza il DMG. Firma ad-hoc come nella release:
      # non dipende dai certificati presenti nel portachiavi
      npx electron-builder --mac dir -c.mac.identity=- -c.mac.hardenedRuntime=false || fail "build non riuscita."
      ;;
    "Copia in Applicazioni")
      # La cartella cambia con il processore: mac-arm64 su Apple Silicon, mac su Intel
      app_source=$(find dist/mac-arm64 dist/mac -maxdepth 1 -iname "mark.app" 2>/dev/null | head -n 1)
      [ -n "$app_source" ] || fail "Mark.app non trovata in dist."

      # Chiude Mark e aspetta, così si possono salvare le modifiche in sospeso
      if pgrep -f "$APP_DEST/Contents/MacOS/" > /dev/null; then
        osascript -e 'quit app "Mark"' > /dev/null 2>&1
        for ((n=0; n<30; n++)); do
          pgrep -f "$APP_DEST/Contents/MacOS/" > /dev/null || break
          sleep 1
        done
        pgrep -f "$APP_DEST/Contents/MacOS/" > /dev/null && fail "Mark è ancora aperto. Chiudilo e rilancia lo script."
      fi

      # Copia accanto alla versione attuale e la sostituisce solo se la copia riesce
      app_temp="$APP_DEST.new"
      rm -rf "$app_temp"
      if ! ditto "$app_source" "$app_temp"; then
        rm -rf "$app_temp"
        fail "copia in Applicazioni non riuscita."
      fi
      rm -rf "$APP_DEST" && mv "$app_temp" "$APP_DEST" || fail "impossibile sostituire $APP_DEST."
      ;;
    "Configurazione comando mark")
      echo "Serve la password di amministratore per creare il comando 'mark'."
      if sudo mkdir -p /usr/local/bin && sudo tee /usr/local/bin/mark > /dev/null << 'EOF'
#!/bin/bash
open -a "/Applications/Mark.app" "$@"
EOF
      then
        sudo chmod +x /usr/local/bin/mark
      else
        echo "Avviso: comando 'mark' non creato. L'app è comunque installata."
      fi
      ;;
  esac
  echo ""
done

echo "Mark è stato installato in $APP_DEST."
