; ---------------------------------------------------------------------------
; ATELIER · instalador para Windows (Inno Setup 6)
;
; Entrada: release\win-unpacked, que genera `npm run pack:dir`.
; No se empaqueta el proyecto: se empaqueta lo que produjo electron-builder.
;
; Compilar:  "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" build\installer.iss
; Salida:    release\ATELIER-<version>-setup.exe
;
; Si cambia la versión de la app, cambiala también en package.json y acá.
; ---------------------------------------------------------------------------

#define MyAppName "ATELIER"
#define MyAppVersion "1.3.0"
#define MyAppPublisher "ATELIER"
#define MyAppExeName "ATELIER.exe"
#define MyAppId "{{8C4B1E2A-7D31-4C6E-9F1B-6A2E5C0D9A11}"
#define AppSource AddBackslash(SourcePath) + "..\release\win-unpacked"

; Falla temprano y con un mensaje claro si falta el paquete, en vez de generar
; un instalador vacío que parece correcto.
#if !FileExists(AddBackslash(AppSource) + MyAppExeName)
  #error "Falta release\win-unpacked\ATELIER.exe: corré 'npm run pack:dir' antes de compilar el instalador."
#endif

[Setup]
AppId={#MyAppId}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
; Por usuario por defecto: no pide administrador y no hace falta para escribir
; datos (config en %APPDATA%, grabaciones en Videos).
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
WizardStyle=modern
; `ultra64` con varios hilos se queda sin memoria con este tamaño (Electron +
; ffmpeg). `max` con 2 hilos comprime casi igual y entra en cualquier equipo.
Compression=lzma2/max
SolidCompression=yes
OutputDir=..\release
OutputBaseFilename={#MyAppName}-{#MyAppVersion}-setup
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName}
CloseApplications=yes
RestartApplications=no
; Electron y ffmpeg son binarios grandes: sin esto el instalador tarda mucho
; más en comprimirse sin ganar casi nada.
LZMANumBlockThreads=2

[Languages]
Name: "spanish"; MessagesFile: "compiler:Languages\Spanish.isl"

[Tasks]
Name: "desktopicon"; Description: "Crear un acceso directo en el escritorio"; GroupDescription: "Accesos directos:"; Flags: unchecked

[Files]
Source: "{#AppSource}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion
; Aviso de licencia de Electron/Chromium que ya viene en el paquete.
Source: "{#AppSource}\LICENSE.electron.txt"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "Abrir ATELIER"; Flags: nowait postinstall skipifsilent

; Nota: a propósito NO se borran los datos del usuario al desinstalar.
; La configuración (%APPDATA%\ATELIER), las grabaciones (Videos\ATELIER) y el
; registro de emisión quedan en el equipo: son material de producción, no
; archivos del programa. Se borran a mano si el operador quiere.
