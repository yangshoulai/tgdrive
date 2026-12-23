; 卸载时询问是否删除本机数据（docs/desktop-client-design.md §8）。electron-builder 自动包含 build/installer.nsh。
; 更新时旧版卸载程序以 --updated 静默运行：不询问，也不删除。静默卸载（/S）同样保留数据。
!macro customUnInstall
  ${ifNot} ${isUpdated}
  ${andIfNot} ${Silent}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除这台电脑上的 Tessera 数据？$\r$\n$\r$\n包括智能索引、已下载的模型、本机副本、登录状态、传输记录和设置。尚未上传的本机修改和加密草稿也会被删除，无法恢复。$\r$\n$\r$\n云端文件和已下载到其他文件夹的文件不受影响。如果更改过本机存储位置，那里的「Tessera Storage」文件夹需要手动删除。$\r$\n$\r$\n选择「否」会保留这些数据，重新安装后可以继续使用。" /SD IDNO IDNO keepTesseraData
      ; 应用数据始终在当前用户下，即使是为所有用户安装。
      ${if} $installMode == "all"
        SetShellVarContext current
      ${endif}
      RMDir /r "$APPDATA\Tessera"
      RMDir /r "$LOCALAPPDATA\tessera-desktop-updater"
      ${if} $installMode == "all"
        SetShellVarContext all
      ${endif}
    keepTesseraData:
  ${endIf}
!macroend
