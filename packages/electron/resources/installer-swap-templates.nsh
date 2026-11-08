# Replaces four electron-builder macros (templates/nsis/include), which run
# the old uninstaller first and unpack the new version afterwards. An undefined
# name stops the build, so an electron-builder update that renames one of them
# cannot silently bring that order back.
!macroundef uninstallOldVersion
!macroundef handleUninstallResult
!macroundef extractUsing7za
!macroundef installApplicationFiles

# installSection normally writes the icon directly into the old installation.
# Extract it only in staging and restore the define for registryAddInstallInfo.
!define STAGED_UNINSTALLER_ICON "${UNINSTALLER_ICON}"
!undef UNINSTALLER_ICON

!macro uninstallOldVersion ROOT_KEY
  !if "${ROOT_KEY}" == "SHELL_CONTEXT"
    StrCpy $ownsInstallDir "0"
    ReadRegStr $R0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${if} $R0 == $INSTDIR
      StrCpy $ownsInstallDir "1"
    ${endIf}
  !endif
!macroend

!macro uninstallOtherFolder ROOT_KEY
  ReadRegStr $R0 ${ROOT_KEY} "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $R0 != $INSTDIR
    Push "${ROOT_KEY}"
    Call uninstallOldVersion
    Push "${ROOT_KEY}"
    Call handleUninstallResult
  ${endIf}
!macroend

!macro handleUninstallResult ROOT_KEY
!macroend

!macro extractUsing7za FILE
  Nsis7z::Extract "${FILE}"
  Delete "${FILE}"
!macroend

!ifdef APP_ARM64_UNPACKED_SIZE
  !define UNPACKED_SIZE ${APP_ARM64_UNPACKED_SIZE}
!else
  !define UNPACKED_SIZE ${APP_64_UNPACKED_SIZE}
!endif

!macro installApplicationFiles
  # Left by an interrupted install.
  RMDir /r "${STAGED_DIR}"
  RMDir /r "${RETIRED_DIR}"

  ${DriveSpace} "$INSTDIR" "/D=F /S=M" $R0
  IntOp $R1 ${UNPACKED_SIZE} / 1024
  IntOp $R1 $R1 + 64
  ${if} $R0 < $R1
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(decompressionFailed)" /SD IDOK
    Call abandonInstall
  ${endIf}

  SetOutPath "${STAGED_DIR}"
  !insertmacro extractEmbeddedAppPackage

  # 7-Zip reports no error for a full disk or a file it could not write. The
  # size is rounded up at build time and down here.
  ${GetSize} "${STAGED_DIR}" "/S=0K" $R0 $R1 $R2
  IntOp $R1 ${UNPACKED_SIZE} - $R0
  ${if} $R1 < 0
  ${orIf} $R1 > 1
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(decompressionFailed)" /SD IDOK
    Call abandonInstall
  ${endIf}

  File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"
  !define UNINSTALLER_ICON "${STAGED_UNINSTALLER_ICON}"
  File /oname=uninstallerIcon.ico "${UNINSTALLER_ICON}"
  !insertmacro linkProcessNames "${STAGED_DIR}"
  # Windows refuses to move a folder that is some process's current one.
  SetOutPath $TEMP
  Call flushStagedVersion

  StrCpy $R9 0
  trySwap:
    IntOp $R9 $R9 + 1
    # The old version stayed usable while the new one was unpacked, so it may
    # be open again.
    !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
    ${if} $R0 == 0
      ${if} ${isUpdated}
        Call abandonInstall
      ${endIf}
    ${else}
      Call swapVersions
      ${if} $swapError == 0
        Goto swapped
      ${endIf}
      ${if} $swapError >= ${ERROR_TRANSACTIONAL_CONFLICT}
      ${andIf} $swapError <= ${LAST_TRANSACTION_ERROR}
        MessageBox MB_OK|MB_ICONEXCLAMATION "Windows could not replace OpenChamber in a file transaction. The previous installation is unchanged. Check that the installation drive supports NTFS transactions." /SD IDOK
        Call abandonInstall
      ${endIf}
      ${if} $R9 < 5
        Sleep 1000
        Goto trySwap
      ${endIf}
    ${endIf}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY trySwap
    Call abandonInstall
  swapped:
  RMDir "${STAGED_DIR}"
  # electron-builder tests $appExe to choose --keep-shortcuts. The newly
  # placed executable must not preserve links pointing at a different folder.
  StrCpy $appExe ""
  !insertmacro uninstallOtherFolder SHELL_CONTEXT
  ${if} $installMode == "all"
    !insertmacro uninstallOtherFolder HKEY_CURRENT_USER
  ${endIf}
  StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  SetOutPath $INSTDIR

  # The next update downloads only what differs from this file.
  !insertmacro copyFile "$EXEPATH" "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
!macroend
