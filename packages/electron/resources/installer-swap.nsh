# Swap the staged and installed versions atomically if setup is interrupted.
# packages/electron/DOCUMENTATION.md, "Why the Windows installer swaps versions
# in a transaction", has the reasons.

# Both folders are inside the install folder: the same volume, the same
# permissions, and the uninstaller removes them with everything else.
!define STAGED_DIR "$INSTDIR\.update-new"
!define RETIRED_DIR "$INSTDIR\.update-old"

!define ERROR_SHARING_VIOLATION 32
!define ERROR_TRANSACTIONAL_CONFLICT 6800
!define LAST_TRANSACTION_ERROR 6860
!define FILE_SUPPORTS_TRANSACTIONS 0x00200000

# "1" when the install folder holds a registered OpenChamber, so everything in
# it belongs to the old version. Otherwise only the names that the new version
# brings are replaced.
Var ownsInstallDir
# Handle of the transaction, 0 when files move without one.
Var swapTransaction
# Windows error code of the last swap, 0 when it succeeded.
Var swapError

# The old version is still whole here. After a manual Restart to Update the
# person expects the app to come back, so it starts again.
Function abandonInstall
  SetOutPath $TEMP
  RMDir /r "${STAGED_DIR}"
  ${if} ${isForceRun}
  ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" ""
  ${endIf}
  SetErrorLevel 2
  Quit
FunctionEnd

# Moves what is directly in $R0 to $R1. A folder moves whole, so this is one
# rename per name. With $R2 set, only names that $R2 also has.
Function moveEntries
  StrCpy $swapError 0
  FindFirst $R3 $R4 "$R0\*.*"
  ${doWhile} $R4 != ""
    ${if} $R4 != "."
    ${andIf} $R4 != ".."
    ${andIf} "$R0\$R4" != "${STAGED_DIR}"
    ${andIf} "$R0\$R4" != "${RETIRED_DIR}"
      ${if} $R2 == ""
      ${orIf} ${FileExists} "$R2\$R4"
        ${if} $swapTransaction == 0
          System::Call 'kernel32::MoveFileW(w "$R0\$R4", w "$R1\$R4") i .R5 ?e'
        ${else}
          System::Call 'kernel32::MoveFileTransactedW(w "$R0\$R4", w "$R1\$R4", p 0, p 0, i 0, p $swapTransaction) i .R5 ?e'
        ${endIf}
        Pop $R6
        ${if} $R5 == 0
          StrCpy $swapError $R6
          ${exitDo}
        ${endIf}
      ${endIf}
    ${endIf}
    FindNext $R3 $R4
  ${loop}
  FindClose $R3
FunctionEnd

Function retireOldVersion
  StrCpy $R0 "$INSTDIR"
  StrCpy $R1 "${RETIRED_DIR}"
  ${if} $ownsInstallDir == "1"
    StrCpy $R2 ""
  ${else}
    StrCpy $R2 "${STAGED_DIR}"
  ${endIf}
  Call moveEntries
FunctionEnd

Function placeNewVersion
  StrCpy $R0 "${STAGED_DIR}"
  StrCpy $R1 "$INSTDIR"
  StrCpy $R2 ""
  Call moveEntries
FunctionEnd

# TxF commits the moves together. Windows handles writeback of file contents.
Function swapInTransaction
  System::Call 'ktmw32::CreateTransaction(p 0, p 0, i 0, i 0, i 0, i 0, w "${PRODUCT_NAME}") p .R7'
  ${if} $R7 == -1
    StrCpy $swapError ${LAST_TRANSACTION_ERROR}
    Return
  ${endIf}
  StrCpy $swapTransaction $R7
  Call retireOldVersion
  ${if} $swapError == 0
    Call placeNewVersion
  ${endIf}
  ${if} $swapError == 0
    System::Call 'ktmw32::CommitTransaction(p $swapTransaction) i .R5 ?e'
    Pop $R6
    ${if} $R5 == 0
      StrCpy $swapError $R6
    ${endIf}
  ${endIf}
  # Closing a transaction that was not committed undoes it.
  System::Call 'kernel32::CloseHandle(p $swapTransaction)'
  StrCpy $swapTransaction 0
FunctionEnd

Function swapVersions
  RMDir /r "${RETIRED_DIR}"
  ${if} ${FileExists} "${RETIRED_DIR}\*.*"
    StrCpy $swapError ${ERROR_SHARING_VIOLATION}
    Return
  ${endIf}
  CreateDirectory "${RETIRED_DIR}"

  StrCpy $R6 0
  System::Call 'kernel32::GetVolumePathNameW(w "$INSTDIR", w .R5, i ${NSIS_MAX_STRLEN})'
  System::Call 'kernel32::GetVolumeInformationW(w R5, p 0, i 0, p 0, p 0, *i .R6, p 0, i 0)'
  IntOp $R6 $R6 & ${FILE_SUPPORTS_TRANSACTIONS}
  ${if} $R6 != 0
    Call swapInTransaction
    Return
  ${endIf}

  # Only a first install into an empty destination can move files without TxF.
  StrCpy $swapError ${LAST_TRANSACTION_ERROR}
  ${if} $ownsInstallDir == "1"
    Return
  ${endIf}
  FindFirst $R3 $R4 "$INSTDIR\*.*"
  ${doWhile} $R4 != ""
    ${if} $R4 != "."
    ${andIf} $R4 != ".."
    ${andIf} "$INSTDIR\$R4" != "${STAGED_DIR}"
    ${andIf} "$INSTDIR\$R4" != "${RETIRED_DIR}"
      FindClose $R3
      Return
    ${endIf}
    FindNext $R3 $R4
  ${loop}
  FindClose $R3
  StrCpy $swapTransaction 0
  Call placeNewVersion
FunctionEnd
