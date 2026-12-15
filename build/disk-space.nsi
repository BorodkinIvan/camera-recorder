Unicode true
SilentInstall silent
RequestExecutionLevel user
Name "Camera Recorder Disk Space"
OutFile "${DISK_SPACE_HELPER}"

Section
  ReadEnvStr $0 "CAMERA_DISK_QUERY_PATH"
  StrCmp $0 "" invalid
  System::Call 'kernel32::GetDiskFreeSpaceExW(w r0, *l.r1, p 0, p 0) i.r2 ?e'
  Pop $3
  StrCmp $2 0 failed

  System::Call 'kernel32::GetStdHandle(i -11) p.r2'
  StrLen $4 $1
  System::Call 'kernel32::WriteFile(p r2, m r1, i r4, *i.r5, p 0) i.r6 ?e'
  Pop $3
  StrCmp $6 0 failed
  StrCmp $5 $4 done
invalid:
  StrCpy $3 87
failed:
  SetErrorLevel $3
done:
SectionEnd
