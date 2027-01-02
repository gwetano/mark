@echo off
rem Script di installazione di Mark per Windows

rem Lavora sempre dalla radice del repository, ovunque venga lanciato lo script
cd /d "%~dp0.."

rem Con Mark aperto Windows non permette di sostituire i file in uso
tasklist /fi "imagename eq Mark.exe" /nh 2>nul | "%SystemRoot%\System32\find.exe" /i "Mark.exe" >nul
if not errorlevel 1 (
    echo Errore: Mark e' aperto. Salva il lavoro, chiudilo e rilancia lo script.
    pause
    exit /b 1
)

echo Creazione directory di installazione...
if not exist "%LOCALAPPDATA%\Programs\Mark" mkdir "%LOCALAPPDATA%\Programs\Mark"

echo Installazione delle dipendenze...
rem "ci" usa le versioni esatte di package-lock.json, senza modificarlo
call npm ci
if errorlevel 1 (
    echo Errore: installazione delle dipendenze non riuscita.
    pause
    exit /b 1
)

echo Esecuzione della build...
rem Toglie la build precedente, per non installare per sbaglio una versione vecchia
if exist "dist\win-unpacked" rmdir /s /q "dist\win-unpacked"
if exist "dist\win-unpacked" (
    echo Errore: impossibile eliminare la build precedente in dist\win-unpacked
    pause
    exit /b 1
)
rem "dir" crea solo l'app, senza il programma di installazione
call npx electron-builder --win dir --x64
if errorlevel 1 (
    echo Errore: build non riuscita.
    pause
    exit /b 1
)

echo Verifica dell'esecuzione della build...
if not exist "dist\win-unpacked\Mark.exe" (
    echo Errore: file eseguibile non trovato in dist\win-unpacked\Mark.exe
    pause
    exit /b 1
)

echo Copia dell'applicazione nella directory di installazione...
xcopy /e /y /q "dist\win-unpacked\*" "%LOCALAPPDATA%\Programs\Mark\"
if errorlevel 1 (
    echo Errore: copia dei file non riuscita.
    pause
    exit /b 1
)
copy /y "build\mark.ico" "%LOCALAPPDATA%\Programs\Mark\mark.ico"

echo Verifica che l'applicazione sia stata copiata correttamente...
if not exist "%LOCALAPPDATA%\Programs\Mark\Mark.exe" (
    echo Errore: L'applicazione non è stata copiata correttamente nella directory di installazione.
    pause
    exit /b 1
)

echo Creazione del collegamento sul desktop...
powershell -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\Mark.lnk'); $s.TargetPath = '%LOCALAPPDATA%\Programs\Mark\Mark.exe'; $s.IconLocation = '%LOCALAPPDATA%\Programs\Mark\mark.ico'; $s.Save()"

echo Creazione del collegamento nel menu Start...
if not exist "%APPDATA%\Microsoft\Windows\Start Menu\Programs" mkdir "%APPDATA%\Microsoft\Windows\Start Menu\Programs"
powershell -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut([Environment]::GetFolderPath('StartMenu') + '\Programs\Mark.lnk'); $s.TargetPath = '%LOCALAPPDATA%\Programs\Mark\Mark.exe'; $s.IconLocation = '%LOCALAPPDATA%\Programs\Mark\mark.ico'; $s.Save()"

echo Associazione dell'estensione .md a Mark...
reg add "HKCU\Software\Classes\.md" /ve /d "MarkdownFile" /f
reg add "HKCU\Software\Classes\MarkdownFile" /ve /d "File Markdown" /f
reg add "HKCU\Software\Classes\MarkdownFile\DefaultIcon" /ve /d "%LOCALAPPDATA%\Programs\Mark\mark.ico" /f
reg add "HKCU\Software\Classes\MarkdownFile\shell\open\command" /ve /d "\"%LOCALAPPDATA%\Programs\Mark\Mark.exe\" \"%%1\"" /f

echo Mark è stato installato correttamente.
echo Per eseguire Mark, cerca "Mark" nel menu Start o usa il collegamento sul desktop.
pause