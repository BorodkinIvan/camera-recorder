Unicode true
RequestExecutionLevel user
Name "Camera Recorder"
OutFile "${SETUP_FILE}"
InstallDir "$LOCALAPPDATA\Programs\Camera Recorder"
InstallDirRegKey HKCU "Software\Camera Recorder" "InstallLocation"
ShowInstDetails show
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Camera Recorder"
VIAddVersionKey "FileDescription" "Camera Recorder Web Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Camera Recorder"

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "WinVer.nsh"
!include "x64.nsh"
!addplugindir /x86-unicode "${PLUGINS}"

!define MUI_ICON "..\desktop\icons\app.ico"
!define MUI_UNICON "..\desktop\icons\app.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\CameraRecorder.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Open Camera Recorder"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var BuildUrl
Var BuildHash
Var MediaUrl
Var MediaHash
Var MediaDir

Function .onInit
  ${IfNot} ${IsNativeAMD64}
    MessageBox MB_OK|MB_ICONSTOP "Camera Recorder requires 64-bit Windows on an x64 processor."
    SetErrorLevel 1
    Abort
  ${EndIf}
  ${IfNot} ${AtLeastWin7}
    Goto unsupported
  ${EndIf}
  ${If} ${IsWin7}
  ${AndIfNot} ${AtLeastServicePack} 1
unsupported:
    MessageBox MB_OK|MB_ICONSTOP "Windows 7 Service Pack 1 or later is required."
    SetErrorLevel 1
    Abort
  ${EndIf}
  ${If} ${AtLeastWin10}
    StrCpy $BuildUrl "${MODERN_URL}"
    StrCpy $BuildHash "${MODERN_HASH}"
    StrCpy $MediaUrl "${MODERN_MEDIA_URL}"
    StrCpy $MediaHash "${MODERN_MEDIA_HASH}"
    StrCpy $MediaDir "${MODERN_MEDIA_DIR}"
  ${Else}
    StrCpy $BuildUrl "${LEGACY_URL}"
    StrCpy $BuildHash "${LEGACY_HASH}"
    StrCpy $MediaUrl "${LEGACY_MEDIA_URL}"
    StrCpy $MediaHash "${LEGACY_MEDIA_HASH}"
    StrCpy $MediaDir "${LEGACY_MEDIA_DIR}"
  ${EndIf}
FunctionEnd

!macro DownloadArchive URL HASH FILE LABEL
  DetailPrint "Downloading ${LABEL}..."
  INetC::get /USERAGENT "CameraRecorder-Setup" /CAPTION "Downloading ${LABEL}" "${URL}" "${FILE}" /END
  Pop $0
  ${If} $0 != "OK"
    MessageBox MB_OK|MB_ICONSTOP "Could not download ${LABEL} ($0). Check your internet connection. On Windows 7, enable TLS 1.2 and install current trusted root certificates."
    SetErrorLevel 1
    Abort
  ${EndIf}
  Push "SHA2-256"
  Push "${FILE}"
  StdUtils::HashFile /NOUNLOAD
  Pop $0
  ${If} $0 != "${HASH}"
    MessageBox MB_OK|MB_ICONSTOP "The ${LABEL} download failed its SHA-256 integrity check. Try downloading the installer again."
    SetErrorLevel 1
    Abort
  ${EndIf}
!macroend

Section "Camera Recorder"
  IfFileExists "$INSTDIR\CameraRecorder.exe" 0 download
  ClearErrors
  FileOpen $0 "$INSTDIR\CameraRecorder.exe" a
  IfErrors locked
  FileClose $0
download:
  InitPluginsDir
  !insertmacro DownloadArchive "$BuildUrl" "$BuildHash" "$PLUGINSDIR\app.7z" "Camera Recorder"
  !insertmacro DownloadArchive "$MediaUrl" "$MediaHash" "$PLUGINSDIR\ffmpeg.7z" "FFmpeg"

  SetOutPath "$PLUGINSDIR\app"
  Nsis7z::Extract "$PLUGINSDIR\app.7z"
  IfFileExists "$PLUGINSDIR\app\CameraRecorder.exe" 0 failed
  IfFileExists "$PLUGINSDIR\app\resources\app.asar" appExtracted
  IfFileExists "$PLUGINSDIR\app\resources\app\server.mjs" 0 failed
appExtracted:
  SetOutPath "$PLUGINSDIR\media"
  Nsis7z::Extract "$PLUGINSDIR\ffmpeg.7z"
  IfFileExists "$PLUGINSDIR\media\$MediaDir\bin\ffmpeg.exe" 0 failed
  IfFileExists "$PLUGINSDIR\media\$MediaDir\bin\ffprobe.exe" 0 failed

  ClearErrors
  SetOutPath "$INSTDIR"
  CopyFiles /SILENT "$PLUGINSDIR\app\*" "$INSTDIR"
  IfErrors failed
  SetOutPath "$INSTDIR\resources\ffmpeg"
  CopyFiles /SILENT "$PLUGINSDIR\media\$MediaDir\bin\ffmpeg.exe" "$OUTDIR"
  CopyFiles /SILENT "$PLUGINSDIR\media\$MediaDir\bin\ffprobe.exe" "$OUTDIR"
  CopyFiles /SILENT "$PLUGINSDIR\media\$MediaDir\LICENSE" "$OUTDIR"
  IfErrors failed

  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\Camera Recorder.lnk" "$INSTDIR\CameraRecorder.exe"
  WriteRegStr HKCU "Software\Camera Recorder" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder" "DisplayName" "Camera Recorder"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder" "DisplayIcon" "$INSTDIR\CameraRecorder.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
  Goto done
locked:
  MessageBox MB_OK|MB_ICONSTOP "Exit Camera Recorder from the system tray, then run Setup again."
  SetErrorLevel 1
  Abort
failed:
  MessageBox MB_OK|MB_ICONSTOP "Could not install Camera Recorder. Check available disk space and folder permissions."
  SetErrorLevel 1
  Abort
done:
SectionEnd

Section "Uninstall"
  IfFileExists "$INSTDIR\CameraRecorder.exe" 0 remove
  ClearErrors
  FileOpen $0 "$INSTDIR\CameraRecorder.exe" a
  IfErrors uninstallLocked
  FileClose $0
remove:
  SetOutPath "$TEMP"
  !include "${REMOVE_RUNTIME}"
  Delete "$INSTDIR\Uninstall.exe"
  Delete "$SMPROGRAMS\Camera Recorder.lnk"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder"
  DeleteRegKey HKCU "Software\Camera Recorder"
  RMDir "$INSTDIR"
  Goto uninstallDone
uninstallLocked:
  MessageBox MB_OK|MB_ICONSTOP "Exit Camera Recorder from the system tray, then run the uninstaller again."
  SetErrorLevel 1
  Abort
uninstallDone:
SectionEnd
