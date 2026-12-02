; Inno Setup Script — Exness Confluence Terminal (Windows x64)
; Bundles Electron desktop shell, Node.js runtime, standalone Express server.cjs,
; React UI dist, and standalone mt5_bridge.exe (zero manual Python or Node installation required).

#define MyAppName "Exness Confluence Terminal"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "Exness Confluence Desktop"
#define MyAppExeName "ExnessConfluenceTerminal.exe"

[Setup]
AppId={{8D4F6A9C-3B7B-41E2-9157-83F5B9E704A1}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\Programs\ExnessConfluenceTerminal
ArchitecturesInstallIn64BitMode=x64compatible
DisableProgramGroupPage=yes
OutputDir=..\release
OutputBaseFilename=ExnessConfluenceTerminal-Setup-{#MyAppVersion}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "..\dist-electron\ExnessConfluenceTerminal-win32-x64\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\dist-bridge\mt5_bridge\*"; DestDir: "{app}\resources\bridge"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\dist-runtime\node.exe"; DestDir: "{app}\resources\runtime"; Flags: ignoreversion
Source: "..\dist-server\*"; DestDir: "{app}\resources\server"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
