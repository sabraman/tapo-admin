; Single-file bootstrapper for the Tapo Admin Windows desktop app.
;
; Electrobun ships its Windows installer as a ZIP containing "Tapo Admin-Setup.exe"
; plus a hidden ".installer" payload folder. This NSIS wrapper embeds that package
; and hands off to Electrobun's own installer, so installation, shortcuts, the
; Windows uninstall entry, and in-app auto-updates keep working unchanged.
;
; Build with:
;   makensis /DSTAGE_DIR=<extracted zip dir> /DOUT_FILE=<output.exe> \
;            /DAPP_ICON=<icon.ico> /DAPP_VERSION=<x.x.x.x> \
;            /DAPP_VERSION_TEXT=<x.x.x> scripts/electrobun/windows-installer.nsi
; (see scripts/electrobun/package-windows.ps1)

Unicode true

!ifndef STAGE_DIR
  !error "STAGE_DIR must be defined"
!endif
!ifndef OUT_FILE
  !error "OUT_FILE must be defined"
!endif
!ifndef APP_ICON
  !error "APP_ICON must be defined"
!endif
!ifndef APP_VERSION
  !error "APP_VERSION must be defined"
!endif
!ifndef APP_VERSION_TEXT
  !error "APP_VERSION_TEXT must be defined"
!endif

Name "Tapo Admin"
Caption "Tapo Admin Setup"
OutFile "${OUT_FILE}"
Icon "${APP_ICON}"
RequestExecutionLevel user

; The wrapper only unpacks the Electrobun package and launches its installer UI.
; Staying silent avoids showing two consecutive progress windows.
SilentInstall silent
AutoCloseWindow true
ShowInstDetails nevershow

; The Electrobun payload (.tar.zst) and its setup executable are already compressed.
SetCompress off

VIProductVersion "${APP_VERSION}"
VIAddVersionKey /LANG=1033 "ProductName" "Tapo Admin"
VIAddVersionKey /LANG=1033 "FileDescription" "Tapo Admin Setup"
VIAddVersionKey /LANG=1033 "FileVersion" "${APP_VERSION_TEXT}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${APP_VERSION_TEXT}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "MIT License"

Section "Install"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\package"
  File /r "${STAGE_DIR}\*.*"

  IfFileExists "$PLUGINSDIR\package\Tapo Admin-Setup.exe" 0 missing

  ; Run Electrobun's installer (it installs per-user, creates shortcuts, registers
  ; the uninstaller, and launches the app) and forward its exit code.
  ExecWait '"$PLUGINSDIR\package\Tapo Admin-Setup.exe"' $0
  SetErrorLevel $0
  Goto done

  missing:
    SetErrorLevel 2

  done:
SectionEnd
