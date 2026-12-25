; 学伴答疑 · NSIS 自定义卸载页（规格 6.3.3）
; 卸载时由用户选择是否同时删除本机用户数据；默认不删；静默卸载 (/S) 不进入本页、不删数据。

!ifndef SB_USER_DATA_DIR
  !define SB_USER_DATA_DIR "$LOCALAPPDATA\study-buddy"
!endif

!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "MUI2.nsh"
!include "WinMessages.nsh"

Var SbDeleteUserData
Var SbDataCheckbox
Var SbDataDir

!macro customUnWelcomePage
  !insertmacro MUI_UNPAGE_INIT
  UninstPage custom un.sbDataPageShow un.sbDataPageLeave
!macroend

Function un.sbDataPageShow
  !insertmacro MUI_HEADER_TEXT "卸载学伴答疑" "选择是否同时删除本机的用户数据"
  StrCpy $SbDataDir "${SB_USER_DATA_DIR}"
  StrCpy $SbDeleteUserData "0"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 24u "卸载后，是否删除本机的课程资料、模型配置和缓存？"
  Pop $0
  ${NSD_CreateCheckbox} 0 34u 100% 14u "同时删除本机的用户数据"
  Pop $SbDataCheckbox
  ${NSD_SetState} $SbDataCheckbox ${BST_UNCHECKED}
  nsDialogs::Show
FunctionEnd

Function un.sbDataPageLeave
  ${NSD_GetState} $SbDataCheckbox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $SbDeleteUserData "1"
  ${Else}
    StrCpy $SbDeleteUserData "0"
  ${EndIf}
FunctionEnd

Function un.sbRemoveUserData
  Exch $R0
  ${If} $R0 == ""
    DetailPrint "[userdata] 路径为空，跳过删除"
    Goto done
  ${EndIf}
  ${If} $R0 != "${SB_USER_DATA_DIR}"
    DetailPrint "[userdata] 路径不符合预期（$R0），跳过删除"
    Goto done
  ${EndIf}
  RMDir /r "$R0"
  ${If} ${FileExists} "$R0\*.*"
    DetailPrint "[userdata] 未能完全删除 $R0"
    MessageBox MB_ICONEXCLAMATION|MB_OK "用户数据未能完全删除：$\r$\n$R0$\r$\n$\r$\n可能是应用仍在运行。请关闭「学伴答疑」后手动删除该文件夹。"
  ${Else}
    DetailPrint "[userdata] 已删除 $R0"
  ${EndIf}
done:
  Pop $R0
FunctionEnd

!macro customUnInstall
  ; 完整卸载：清理开机自启注册表项与更新缓存目录（安装/更新时跳过，不打断覆盖安装）
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.studybuddy.app"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "StudyBuddy"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "study-buddy"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "学伴答疑"
    RMDir /r "$LOCALAPPDATA\study-buddy-updater"
  ${EndIf}
  ${If} $SbDeleteUserData == "1"
    SetOutPath $TEMP
    ; un.sbRemoveUserData 开头是 Exch $R0（从栈取参数），调用前必须 Push 一个值；
    ; 缺 Push 会导致 NSIS 栈下溢，运行时抛「安装损毁: 无效的操作代码（invalid opcode）」。
    Push "${SB_USER_DATA_DIR}"
    Call un.sbRemoveUserData
  ${EndIf}
!macroend
