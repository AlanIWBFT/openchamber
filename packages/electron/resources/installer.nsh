# electron-builder inserts this file at the top of the NSIS installer and
# uninstaller scripts. The build.nsis.include option in package.json points
# here.
#
# An executable that declares no DPI awareness is scaled by Windows as a
# bitmap, so the installer and the uninstaller look blurred at a display scale
# factor above 100 percent. NSIS scales its own dialogs when the manifest
# declares DPI awareness.
!define USER_FOLDER_INCLUDE "${__FILEDIR__}\installer-user-folder.nsh"

!macro customHeader
  !ifmacrodef setInstallModePerUser
    !include "${USER_FOLDER_INCLUDE}"
  !endif
  ManifestDPIAware true

  # electron-builder includes this only when customCheckAppRunning, below, is
  # not defined. Its process check needs both lines.
  !include "getProcessInfo.nsh"
  Var pid

  !ifndef BUILD_UNINSTALLER
    !include "${INSTALLER_INCLUDE_DIR}\installer-swap.nsh"
  !endif
!macroend

!define INSTALLER_INCLUDE_DIR "${__FILEDIR__}"

# The check itself stays electron-builder's. This hook is the first one that
# runs after electron-builder has defined the macros that remove the old
# version and unpack the new one, and before it uses them, so the replacements
# go in here.
!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    !include "${INSTALLER_INCLUDE_DIR}\installer-swap-templates.nsh"
  !endif
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

# Task Manager names a process after its executable file. The app's long-lived
# processes start from hard links to OpenChamber.exe that carry their names
# (PROCESS_TITLES in packages/web/server/lib/process-title.ts), so each shows
# as itself instead of another OpenChamber. A hard link is the same signed
# file, so it costs no disk space and keeps the signature. They are linked in
# the unpacked new version, before it replaces the old one.
!macro linkProcessName DIR NAME
  System::Call 'kernel32::CreateHardLinkW(w "${DIR}\${NAME}.exe", w "${DIR}\${APP_EXECUTABLE_FILENAME}", p 0) i .r0'
!macroend

!macro linkProcessNames DIR
  !insertmacro linkProcessName "${DIR}" "OpenChamber Server"
  !insertmacro linkProcessName "${DIR}" "OpenCode"
  !insertmacro linkProcessName "${DIR}" "OpenChamber Git"
  !insertmacro linkProcessName "${DIR}" "OpenChamber Files"
  !insertmacro linkProcessName "${DIR}" "OpenChamber Extension"
!macroend

!macro customUnInstall
  Delete "$INSTDIR\OpenChamber Server.exe"
  Delete "$INSTDIR\OpenCode.exe"
  Delete "$INSTDIR\OpenChamber Git.exe"
  Delete "$INSTDIR\OpenChamber Files.exe"
  Delete "$INSTDIR\OpenChamber Extension.exe"
!macroend
!ifndef BUILD_UNINSTALLER
  !ifdef INSTALL_MODE_PER_ALL_USERS
    !define MIGRATION_KEY "Software\${APP_ID}\PerUserMigration"
    !define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
    Var migrationRunCommand
    Var migrationRunArguments

    # The per-user uninstaller removes INSTALL_REGISTRY_KEY. Keep only the source
    # path separately so rerunning after a failed installation can still repair
    # the original Run entry. Profile data stays in its existing location.
    !macro customInit
      StrCpy $migrationRunCommand ""
      ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${If} $0 == ""
        ReadRegStr $0 HKCU "${MIGRATION_KEY}" Source
      ${EndIf}
      ${If} $0 != ""
        ReadRegStr $1 HKCU "${RUN_KEY}" "${APP_ID}"
        StrCpy $2 '$\"$0\${APP_EXECUTABLE_FILENAME}$\"'
        StrLen $3 $2
        StrCpy $4 $1 $3
        ${If} $4 == $2
          StrCpy $migrationRunArguments $1 "" $3
          StrCpy $4 $migrationRunArguments 1
          ${If} $migrationRunArguments == ""
          ${OrIf} $4 == " "
            ClearErrors
            WriteRegStr HKCU "${MIGRATION_KEY}" Source "$0"
            ${If} ${Errors}
              Abort "Unable to preserve the OpenChamber startup entry. The previous installation has not been removed."
            ${EndIf}
            StrCpy $migrationRunCommand $1
          ${EndIf}
        ${EndIf}
      ${EndIf}
    !macroend

    !macro migratePerUserStartup
      ${If} $migrationRunCommand != ""
        ReadRegStr $0 HKCU "${RUN_KEY}" "${APP_ID}"
        ${If} $0 == $migrationRunCommand
          ClearErrors
          WriteRegStr HKCU "${RUN_KEY}" "${APP_ID}" '$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\"$migrationRunArguments'
          ${If} ${Errors}
            Abort "OpenChamber is installed, but its startup entry could not be updated. Run this installer again to finish migration."
          ${EndIf}
        ${EndIf}
      ${EndIf}
      DeleteRegKey HKCU "${MIGRATION_KEY}"
    !macroend
  !endif
!endif

!macro customInstall
  RMDir /r "${RETIRED_DIR}"
  !ifmacrodef migratePerUserStartup
    !insertmacro migratePerUserStartup
  !endif
!macroend
