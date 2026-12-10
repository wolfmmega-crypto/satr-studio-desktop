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
// The updater starts this setup from inside the running app. [InstallDelete] removes {app}\_internal before the
// files are copied, and Inno does not undo that delete if the copy later fails on a locked file: the result is
// SatrStudio.exe without _internal\python312.dll ("Failed to load Python DLL"). So wait for every process running
// from {app} to exit first, and stop before anything is deleted if one is still there.
function StringChange2(S, Find, Repl: String): String;
begin
  Result := S;
  StringChangeEx(Result, Find, Repl, True);
end;

function AppProcs(Kill: Boolean): Boolean;
var
  Locator, Svc, Procs: Variant;
  Dir: String;
  I: Integer;
begin
  Result := False;
  Dir := AddBackslash(ExpandConstant('{app}'));
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Svc := Locator.ConnectServer('.', 'root\CIMV2');
    Procs := Svc.ExecQuery('SELECT ProcessId FROM Win32_Process WHERE ExecutablePath LIKE ''' +
      StringChange2(StringChange2(Dir, '\', '\\'), '''', '\''') + '%''');
    Result := Procs.Count > 0;
    if Kill then
      for I := 0 to Procs.Count - 1 do
        try
          Procs.ItemIndex(I).Terminate();
        except
        end;
  except
    Result := False;  // no WMI: fall back to Restart Manager (CloseApplications=force)
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  I: Integer;
begin
  Result := '';
  for I := 1 to 60 do
  begin
    if not AppProcs(False) then
      Exit;
    Sleep(500);
  end;
  // still running after 30 s (a stuck window, or FFmpeg / RIFE started by the app): end them, then go on
  AppProcs(True);
  for I := 1 to 20 do
  begin
    Sleep(500);
    if not AppProcs(False) then
      Exit;
  end;
  Result := 'Satr Studio is still running. Close it, then run the setup again.';
end;

function Relaunch(): Boolean;
begin
  Result := WizardSilent() and (ExpandConstant('{param:relaunch|0}') = '1');
end;
