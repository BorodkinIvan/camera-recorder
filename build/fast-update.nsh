!macro CopyFastFile SOURCE INDEX
  StrCpy $0 "${SOURCE}"
  StrCpy $1 "$UpdateStage\new-${INDEX}"
  System::Call 'kernel32::CopyFileW(w r0, w r1, i 1) i.r2'
  StrCmp $2 0 failed
!macroend

!macro WriteFastBlock INDEX MEMBER OFFSET LENGTH
  StrCpy $0 "$UpdateStage\new-${INDEX}"
  StrCpy $1 ${OFFSET}
  StrCpy $2 "$PLUGINSDIR\update\${MEMBER}"
  StrCpy $3 ${LENGTH}
  Call PatchFastBlock
  StrCmp $0 0 failed
!macroend

!macro ReplaceFastFile INDEX FILE
  StrCpy $0 "$INSTDIR\${FILE}"
  StrCpy $1 "$UpdateStage\new-${INDEX}"
  StrCpy $2 "$UpdateStage\old-${INDEX}"
  System::Call 'kernel32::ReplaceFileW(w r0, w r1, w r2, i 0, p 0, p 0) i.r3'
  StrCmp $3 0 failed
!macroend

!macro RestoreFastFile INDEX FILE
  ${If} ${FileExists} "$UpdateStage\old-${INDEX}"
    StrCpy $0 "$UpdateStage\old-${INDEX}"
    StrCpy $1 "$INSTDIR\${FILE}"
    ; Same-volume move with replace and write-through.
    System::Call 'kernel32::MoveFileExW(w r0, w r1, i 9) i.r2'
    ${If} $2 == 0
      StrCpy $FastResult -1
    ${EndIf}
  ${EndIf}
!macroend

!ifdef FAST_CATALOG_INCLUDE
  !include "${FAST_CATALOG_INCLUDE}"
!endif

Function EstimatePackage
  StrCpy $FastMode 0
  !ifdef FAST_CATALOG_INCLUDE
    Call ChooseFastVariant
    StrCmp $FastURL "" full
    StrCpy $FastMode 1
full:
  !endif
  Call SetPackageSize
FunctionEnd

Function SelectPackage
  StrCpy $FastMode 0
  ; Confirm every file once before choosing the download. The welcome estimate uses the registry only.
  !ifdef FAST_CATALOG_INCLUDE
    Call ChooseFastVariant
    Call CheckSelectedFast
  !endif
  Call SetPackageSize
FunctionEnd

Function ApplyFastUpdate
  StrCpy $FastResult 0
  ; Stage each replacement and backup on the same volume as the installation.
  ClearErrors
  GetTempFileName $UpdateStage "$INSTDIR"
  IfErrors done
  Delete "$UpdateStage"
  IfErrors done
  CreateDirectory "$UpdateStage"
  IfErrors done
  !ifdef FAST_CATALOG_INCLUDE
    Call ApplySelectedFast
  !endif
done:
FunctionEnd

; $0 = staged file, $1 = offset, $2 = block file, $3 = length. Returns 1 or 0 in $0.
Function PatchFastBlock
  ClearErrors
  FileOpen $4 "$0" a
  IfErrors failed
  FileOpen $5 "$2" r
  IfErrors closeTarget
  FileSeek $4 $1 SET
  IfErrors closeBoth
  System::Alloc $3
  Pop $6
  StrCmp $6 0 closeBoth
  System::Call 'kernel32::ReadFile(p r5, p r6, i r3, *i .r7, p 0) i.r8'
  StrCmp $8 0 freeFailed
  StrCmp $7 $3 0 freeFailed
  System::Call 'kernel32::WriteFile(p r4, p r6, i r3, *i .r7, p 0) i.r8'
  StrCmp $8 0 freeFailed
  StrCmp $7 $3 0 freeFailed
  System::Free $6
  FileClose $5
  FileClose $4
  StrCpy $0 1
  Return
freeFailed:
  System::Free $6
closeBoth:
  FileClose $5
closeTarget:
  FileClose $4
failed:
  StrCpy $0 0
FunctionEnd
