; The installer of the Windows app, for the user who runs it. Tauri's bundler fills in the names in double braces and
; puts utils.nsh beside this file; the parts that are the same as in its own template (tauri-cli 2.12.6) are marked so.
; What this one is for, and Tauri's own is not:
;  - an older version is never put over a newer one, which may have written what the older can't read;
;  - an update goes over the version that is here: nothing is uninstalled first, and nothing is asked about the record;
;  - the record is deleted only by the uninstaller, only if that is ticked, and only after one more question.
; It downloads nothing and starts nothing but the app. scripts/desktop/release-check.ts holds it to that, and
; scripts/desktop/installer-check.ts installs, updates and uninstalls an invented app with it.

Unicode true
ManifestDPIAware true
ManifestDPIAwareness PerMonitorV2
RequestExecutionLevel user
SetCompressor /SOLID lzma
; a file that can't be written ends the installation: never "ignore", which would leave the old app under the new number
AllowSkipFiles off

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define BUNDLEID "{{bundle_id}}"
!define INSTALLMODE "currentUser"
!define ARCH "x64"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"

!define MUI_ICON "{{installer_icon}}"
!define MUI_UNICON "{{installer_icon}}"

!include MUI2.nsh
!include FileFunc.nsh
!include x64.nsh
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"
!include "utils.nsh"
!addplugindir "{{additional_plugins_path}}"

Name "${PRODUCTNAME}"
BrandingText "${PRODUCTNAME} ${VERSION}"
OutFile "{{out_file}}"
InstallDir "$LOCALAPPDATA\${PRODUCTNAME}"
InstallDirRegKey HKCU "${MANUPRODUCTKEY}" ""

VIProductVersion "{{version_with_build}}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME}"
VIAddVersionKey "LegalCopyright" ""
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

; read by utils.nsh: nothing here is passive
Var PassiveMode
; the version that is here already, or nothing
Var Installed
Var Welcome
Var DeleteBox
Var DeleteRecord

!define MUI_WELCOMEPAGE_TITLE "${PRODUCTNAME} ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "$Welcome"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION RunApp
; the "read me" box, used for the desktop shortcut, as in Tauri's template
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(desktopShortcut)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION DesktopShortcut
!insertmacro MUI_PAGE_FINISH

UninstPage custom un.Ask un.AskLeave
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
LangString welcomeNew ${LANG_ENGLISH} "This puts ${PRODUCTNAME} on this PC, for you alone. It needs no administrator, and nothing is downloaded."
LangString welcomeUpdate ${LANG_ENGLISH} "Version $Installed is here now. This updates it.$\r$\n$\r$\nYour record stays exactly as it is."
LangString welcomeAgain ${LANG_ENGLISH} "This version is here already. It can be put back in place, in case something is wrong with it.$\r$\n$\r$\nYour record stays exactly as it is."
LangString newerIsHere ${LANG_ENGLISH} "A newer version of ${PRODUCTNAME} is on this PC: $Installed. This is ${VERSION}, which may not be able to read what the newer one has written, so nothing was changed."
LangString desktopShortcut ${LANG_ENGLISH} "Put a shortcut on the desktop"
LangString unTitle ${LANG_ENGLISH} "Uninstall ${PRODUCTNAME}"
LangString unSub ${LANG_ENGLISH} "The app goes. What you wrote stays, unless you say otherwise."
LangString unKept ${LANG_ENGLISH} "Your record stays on this PC, locked as it is now. If ${PRODUCTNAME} is installed again, your passphrase opens it."
LangString unDelete ${LANG_ENGLISH} "Also delete my record and its copies from this PC"
LangString unSure ${LANG_ENGLISH} "Everything written in ${PRODUCTNAME} on this PC will be deleted, with every copy the app keeps here. Nobody can bring it back, unless another device or a backup file of yours has it.$\r$\n$\r$\nDelete it?"
; the words utils.nsh asks for: closed by Windows' own way, the app saves and locks first (src/lockwatch.rs)
LangString appRunning ${LANG_ENGLISH} "${PRODUCTNAME} is still open. Close it, then try again."
LangString appRunningOkKill ${LANG_ENGLISH} "${PRODUCTNAME} is open. OK saves what you wrote, closes it and goes on."
LangString failedToKillApp ${LANG_ENGLISH} "${PRODUCTNAME} couldn't be closed. Close it, then try again."
LangString noPermissionToCloseApp ${LANG_ENGLISH} "${PRODUCTNAME} is open with other rights than this installer has. Close it, then try again."

Function .onInit
  !insertmacro SetContext
  StrCpy $PassiveMode 0
  StrCpy $Welcome "$(welcomeNew)"
  ReadRegStr $Installed SHCTX "${UNINSTKEY}" "DisplayVersion"
  ${If} $Installed != ""
    nsis_tauri_utils::SemverCompare "${VERSION}" "$Installed"
    Pop $0
    ${If} $0 = -1
      MessageBox MB_OK|MB_ICONSTOP "$(newerIsHere)" /SD IDOK
      SetErrorLevel 3
      Quit
    ${ElseIf} $0 = 0
      StrCpy $Welcome "$(welcomeAgain)"
    ${Else}
      StrCpy $Welcome "$(welcomeUpdate)"
    ${EndIf}
  ${EndIf}
FunctionEnd

Section "Install"
  SetOutPath $INSTDIR
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  File "/oname=${MAINBINARYNAME}.exe" "{{main_binary_path}}"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; the same entries as Tauri's template writes
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" $INSTDIR
  WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "{{estimated_size}}"

  CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
SectionEnd

Function RunApp
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
FunctionEnd

Function DesktopShortcut
  CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
FunctionEnd

Function un.onInit
  !insertmacro SetContext
  StrCpy $PassiveMode 0
FunctionEnd

Function un.Ask
  !insertmacro MUI_HEADER_TEXT "$(unTitle)" "$(unSub)"
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 36u "$(unKept)"
  Pop $0
  ${NSD_CreateCheckbox} 0 48u 100% 12u "$(unDelete)"
  Pop $DeleteBox
  nsDialogs::Show
FunctionEnd

Function un.AskLeave
  ${NSD_GetState} $DeleteBox $DeleteRecord
  ${If} $DeleteRecord = ${BST_CHECKED}
    MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$(unSure)" /SD IDNO IDYES sure
    StrCpy $DeleteRecord 0
    Abort
    sure:
  ${EndIf}
FunctionEnd

; Removes a shortcut that is the app's own, as Tauri's template does
!macro RemoveShortcut path
  !insertmacro IsShortcutTarget "${path}" "$INSTDIR\${MAINBINARYNAME}.exe"
  Pop $0
  ${If} $0 = 1
    !insertmacro UnpinShortcut "${path}"
    Delete "${path}"
  ${EndIf}
!macroend

Section "Uninstall"
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro DeleteAppUserModelId
  !insertmacro RemoveShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  !insertmacro RemoveShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTKEY}"
  DeleteRegKey HKCU "${MANUPRODUCTKEY}"
  DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ${If} $DeleteRecord = ${BST_CHECKED}
    RMDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}
SectionEnd
