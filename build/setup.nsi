Unicode true
RequestExecutionLevel user
Name "Видеорегистратор"
OutFile "${SETUP_FILE}"
InstallDir "$LOCALAPPDATA\Programs\Camera Recorder"
InstallDirRegKey HKCU "Software\Camera Recorder" "InstallLocation"
ShowInstDetails show

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "WinVer.nsh"
!include "x64.nsh"
!addplugindir /x86-unicode "${PLUGINS}"
!define CAMERA_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder"

Var BuildUrl
Var BuildHash
Var MediaUrl
Var MediaHash
Var MediaDir
Var InstallKiB
Var TemporaryKiB
Var TemporaryMiB
Var FullInstallKiB
Var FullTemporaryKiB
Var FastMode
Var FastKind
Var FastURL
Var FastHash
Var FastInstallKiB
Var FastTemporaryKiB
Var FastResult
Var UpdateStage

!define MUI_ICON "..\desktop\icons\app.ico"
!define MUI_UNICON "..\desktop\icons\app.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\CameraRecorder.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Запустить видеорегистратор"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!define MUI_DIRECTORYPAGE_TEXT_TOP "Выберите папку для установки. Для скачивания и распаковки понадобится ещё около $TemporaryMiB МБ во временной папке Windows."
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE CheckDiskSpace
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=${LANG_RUSSIAN} "ProductName" "Видеорегистратор"
VIAddVersionKey /LANG=${LANG_RUSSIAN} "FileDescription" "Установщик видеорегистратора"
VIAddVersionKey /LANG=${LANG_RUSSIAN} "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=${LANG_RUSSIAN} "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=${LANG_RUSSIAN} "LegalCopyright" "Camera Recorder"

!macro CheckHash FILE HASH FAILURE
  IfFileExists "${FILE}" 0 ${FAILURE}
  Push "SHA2-256"
  Push "${FILE}"
  StdUtils::HashFile /NOUNLOAD
  Pop $0
  StrCmp $0 "${HASH}" 0 ${FAILURE}
!macroend

!macro DownloadArchive URL HASH FILE LABEL FALLBACK
  DetailPrint "Скачивание: ${LABEL}…"
  INetC::get /USERAGENT "CameraRecorder-Setup" /CAPTION "Скачивание: ${LABEL}" /CANCELTEXT "Отмена" \
    /TRANSLATE "Скачивание: %s" "Подключение…" "с" "мин" "ч" "" \
    "%d КБ (%d%%) из %d КБ, %d.%01d КБ/с" " (осталось %d %s%s)" "${URL}" "${FILE}" /END
  Pop $0
  ${If} $0 == "Cancelled"
    Abort
  ${EndIf}
  ${If} $0 != "OK"
    !if "${FALLBACK}" != ""
      Goto ${FALLBACK}
    !endif
    MessageBox MB_OK|MB_ICONSTOP "Не удалось скачать ${LABEL}. Проверьте подключение к интернету. Для Windows 7 нужны TLS 1.2 и актуальные корневые сертификаты."
    SetErrorLevel 1
    Abort
  ${EndIf}
  Push "SHA2-256"
  Push "${FILE}"
  StdUtils::HashFile /NOUNLOAD
  Pop $0
  ${If} $0 != "${HASH}"
    !if "${FALLBACK}" != ""
      Goto ${FALLBACK}
    !endif
    MessageBox MB_OK|MB_ICONSTOP "Контрольная сумма SHA-256 файла ${LABEL} не совпала. Скачайте установщик заново."
    SetErrorLevel 1
    Abort
  ${EndIf}
!macroend

!include "fast-update.nsh"

Section "Видеорегистратор" RecorderSection
  IfFileExists "$INSTDIR\CameraRecorder.exe" 0 download
  ClearErrors
  FileOpen $0 "$INSTDIR\CameraRecorder.exe" a
  IfErrors locked
  FileClose $0
download:
  IfSilent 0 packageSelected
  Call SelectPackage
packageSelected:
  Call CheckSelectedDiskSpace
  InitPluginsDir
  ${If} $FastMode == 1
    DetailPrint "Найдена совместимая установка. Скачиваем только изменения."
    !insertmacro DownloadArchive "$FastURL" "$FastHash" "$PLUGINSDIR\update.7z" "Изменения" fastUnavailable
    SetOutPath "$PLUGINSDIR\update"
    Nsis7z::Extract "$PLUGINSDIR\update.7z"
    ClearErrors
    FileOpen $0 "$INSTDIR\CameraRecorder.exe" a
    IfErrors locked
    FileClose $0
    Call ApplyFastUpdate
    StrCmp $FastResult 1 finishInstallation
    StrCmp $FastResult -1 rollbackFailed
fastUnavailable:
    DetailPrint "Небольшое обновление недоступно. Скачиваем полный комплект."
    StrCpy $FastMode 0
    Call SetPackageSize
    Call CheckSelectedDiskSpace
  ${EndIf}
  !insertmacro DownloadArchive "$BuildUrl" "$BuildHash" "$PLUGINSDIR\app.7z" "Видеорегистратор" ""
  !insertmacro DownloadArchive "$MediaUrl" "$MediaHash" "$PLUGINSDIR\ffmpeg.7z" "FFmpeg" ""

  DetailPrint "Распаковка файлов…"
  SetDetailsPrint none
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
  SetDetailsPrint both

  ClearErrors
  SetOutPath "$INSTDIR"
  CopyFiles /SILENT "$PLUGINSDIR\app\*" "$INSTDIR"
  IfErrors failed
  SetOutPath "$INSTDIR\resources\ffmpeg"
  CopyFiles /SILENT "$PLUGINSDIR\media\$MediaDir\bin\ffmpeg.exe" "$OUTDIR"
  CopyFiles /SILENT "$PLUGINSDIR\media\$MediaDir\bin\ffprobe.exe" "$OUTDIR"
  CopyFiles /SILENT "$PLUGINSDIR\media\$MediaDir\LICENSE" "$OUTDIR"
  IfErrors failed

finishInstallation:
  ${IfNot} ${AtLeastWin10}
    SetOutPath "$INSTDIR\resources"
    ClearErrors
    File "/oname=CameraRecorder-DiskSpace.exe" "${DISK_SPACE_HELPER}"
    IfErrors failed
  ${EndIf}
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\Camera Recorder.lnk" "$INSTDIR\CameraRecorder.exe"
  WriteRegStr HKCU "Software\Camera Recorder" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder" "DisplayName" "Видеорегистратор"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder" "DisplayIcon" "$INSTDIR\CameraRecorder.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CameraRecorder" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
  Goto done
locked:
  MessageBox MB_OK|MB_ICONSTOP "Выйдите из видеорегистратора через меню значка в трее и запустите установщик снова."
  SetErrorLevel 1
  Abort
rollbackFailed:
  MessageBox MB_OK|MB_ICONSTOP "Не удалось восстановить все файлы. Резервные копии сохранены здесь: $UpdateStage"
  SetErrorLevel 1
  Abort
failed:
  MessageBox MB_OK|MB_ICONSTOP "Не удалось установить видеорегистратор. Проверьте свободное место и права доступа к папке установки."
  SetErrorLevel 1
  Abort
done:
SectionEnd

Function .onInit
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\CameraRecorder.Setup") p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    MessageBox MB_OK|MB_ICONSTOP "Другой установщик видеорегистратора уже открыт."
    SetErrorLevel 1
    Abort
  ${EndIf}
  ${IfNot} ${IsNativeAMD64}
    MessageBox MB_OK|MB_ICONSTOP "Требуется 64-разрядная Windows на процессоре x64."
    SetErrorLevel 1
    Abort
  ${EndIf}
  ${IfNot} ${AtLeastWin7}
    Goto unsupported
  ${EndIf}
  ${If} ${IsWin7}
  ${AndIfNot} ${AtLeastServicePack} 1
unsupported:
    MessageBox MB_OK|MB_ICONSTOP "Требуется Windows 7 с пакетом обновления SP1 или более новая версия Windows."
    SetErrorLevel 1
    Abort
  ${EndIf}
  ${If} ${AtLeastWin10}
    StrCpy $BuildUrl "${MODERN_URL}"
    StrCpy $BuildHash "${MODERN_HASH}"
    StrCpy $MediaUrl "${MODERN_MEDIA_URL}"
    StrCpy $MediaHash "${MODERN_MEDIA_HASH}"
    StrCpy $MediaDir "${MODERN_MEDIA_DIR}"
    StrCpy $FullInstallKiB ${MODERN_INSTALL_KIB}
    StrCpy $FullTemporaryKiB ${MODERN_TEMP_KIB}
  ${Else}
    StrCpy $BuildUrl "${LEGACY_URL}"
    StrCpy $BuildHash "${LEGACY_HASH}"
    StrCpy $MediaUrl "${LEGACY_MEDIA_URL}"
    StrCpy $MediaHash "${LEGACY_MEDIA_HASH}"
    StrCpy $MediaDir "${LEGACY_MEDIA_DIR}"
    StrCpy $FullInstallKiB ${LEGACY_INSTALL_KIB}
    StrCpy $FullTemporaryKiB ${LEGACY_TEMP_KIB}
  ${EndIf}
  Call EstimatePackage
FunctionEnd

Function SetPackageSize
  ${If} $FastMode == 1
    StrCpy $InstallKiB $FastInstallKiB
    StrCpy $TemporaryKiB $FastTemporaryKiB
  ${Else}
    StrCpy $InstallKiB $FullInstallKiB
    StrCpy $TemporaryKiB $FullTemporaryKiB
  ${EndIf}
  SectionSetSize ${RecorderSection} $InstallKiB
  IntOp $TemporaryMiB $TemporaryKiB / 1024
FunctionEnd

; Input: directory in $0. Outputs: volume path in $1, free bytes in $2, success in $3.
Function ReadDiskSpace
  ${Do}
    System::Call 'kernel32::GetFileAttributesW(w r0) i.r3'
    IntOp $4 $3 & 0x10
    ${If} $3 != -1
    ${AndIf} $4 <> 0
      ${ExitDo}
    ${EndIf}
    ${GetParent} "$0" $4
    ${If} $4 == ""
    ${OrIf} $4 == $0
      StrCpy $3 0
      Return
    ${EndIf}
    GetFullPathName $0 "$4\"
  ${Loop}
  System::Call 'kernel32::GetVolumePathNameW(w r0, w.r1, i ${NSIS_MAX_STRLEN}) i.r3'
  ${If} $3 <> 0
    System::Call 'kernel32::GetDiskFreeSpaceExW(w r0, *l.r2, p 0, p 0) i.r3'
  ${EndIf}
FunctionEnd

Function CheckDiskSpace
  Call SelectPackage
  Call CheckSelectedDiskSpace
FunctionEnd

Function CheckSelectedDiskSpace
  StrCpy $0 "$INSTDIR"
  Call ReadDiskSpace
  ${If} $3 == 0
    Goto unknownDisk
  ${EndIf}
  StrCpy $R0 $1
  StrCpy $R1 $2
  StrCpy $0 "$TEMP"
  Call ReadDiskSpace
  ${If} $3 == 0
    Goto unknownDisk
  ${EndIf}

  System::Int64Op $TemporaryKiB * 1024
  Pop $4
  System::Int64Op $2 < $4
  Pop $5
  ${If} $5 <> 0
    MessageBox MB_OK|MB_ICONSTOP "Во временной папке Windows недостаточно места для скачивания и распаковки. Требуется около $TemporaryMiB МБ."
    SetErrorLevel 1
    Abort
  ${EndIf}

  StrCpy $4 $InstallKiB
  ${If} $1 == $R0
    IntOp $4 $4 + $TemporaryKiB
  ${EndIf}
  System::Int64Op $4 * 1024
  Pop $5
  System::Int64Op $R1 < $5
  Pop $5
  ${If} $5 <> 0
    IntOp $4 $4 / 1024
    MessageBox MB_OK|MB_ICONSTOP "На выбранном диске недостаточно места. Требуется около $4 МБ с учётом временных файлов, если они находятся на этом же диске."
    SetErrorLevel 1
    Abort
  ${EndIf}
  SetErrorLevel 0
  Return
unknownDisk:
  MessageBox MB_OK|MB_ICONSTOP "Не удалось определить свободное место в папке установки или во временной папке Windows."
  SetErrorLevel 1
  Abort
FunctionEnd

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
  MessageBox MB_OK|MB_ICONSTOP "Выйдите из видеорегистратора через меню значка в трее и запустите удаление снова."
  SetErrorLevel 1
  Abort
uninstallDone:
SectionEnd
