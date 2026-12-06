; Satr Studio installer (Inno Setup 6). Built by GitHub Actions after PyInstaller:
;   iscc /DAppVer=2.0.N installer\SatrStudio.iss   ->  dist\SatrStudio-Setup.exe
; Per-user install (no admin prompt), so the app can update itself silently:
;   SatrStudio-Setup.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS [/relaunch=1]

#ifndef AppVer
  #define AppVer "2.0.0"
#endif

[Setup]
AppId={{5C3A7E91-2B44-4F0D-9A61-7D2E5B8C4F10}
AppName=Satr Studio
AppVerName=Satr Studio {#AppVer}
AppVersion={#AppVer}
AppPublisher=Satr
DefaultDirName={localappdata}\Programs\Satr Studio
DefaultGroupName=Satr Studio
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=SatrStudio-Setup
SetupIconFile=..\icon.ico
UninstallDisplayIcon={app}\SatrStudio.exe
UninstallDisplayName=Satr Studio
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=force
RestartApplications=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[InstallDelete]
; a new version replaces the whole runtime folder, so no stale library from an old build is left behind
Type: filesandordirs; Name: "{app}\_internal"

[Files]
Source: "..\dist\SatrStudio\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Satr Studio"; Filename: "{app}\SatrStudio.exe"
Name: "{autodesktop}\Satr Studio"; Filename: "{app}\SatrStudio.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\SatrStudio.exe"; Description: "{cm:LaunchProgram,Satr Studio}"; Flags: nowait postinstall skipifsilent
Filename: "{app}\SatrStudio.exe"; Flags: nowait; Check: Relaunch

[Code]
function Relaunch(): Boolean;
begin
  Result := WizardSilent() and (ExpandConstant('{param:relaunch|0}') = '1');
end;
