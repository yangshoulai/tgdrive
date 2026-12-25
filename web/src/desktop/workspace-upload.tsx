import { useEffect, useRef } from "react";
import * as api from "../api";
import { toast } from "../ui";
import { droppedUploadFiles, uploadFiles } from "../user/upload-selection";
import type { useUploadQueue } from "../user/uploads";
import { nativeMenu, platform } from "./native";
import { startUpload as startNativeUpload } from "./transfers";
import { useDesktopUpload } from "./upload";

/** 工作区的上传入口：文件选择、上传菜单、拖放与助手卡片走同一套流程。target 是没有指定位置时的目标文件夹。 */
export function useWorkspaceUpload(uploads: ReturnType<typeof useUploadQueue>, target: string) {
  // 上传：工具栏按钮、把文件拖进列表、拖到窗口任意位置，都先弹出网页端的上传确认（可以改目标与公开设置）。
  // 选好文件直接上传；同名时才询问（./upload.tsx）。原生上传接不住的项目（如粘贴的图片）交给网页上传队列。
  const desktopUpload = useDesktopUpload((list, destination) => void startNativeUpload(list, false, destination,
    rest => uploads.enqueue(rest.map(({ file, path }) => ({ file, path: `${destination}${path}`, isPublic: false })))));
  const fileInput = useRef<HTMLInputElement>(null), folderInput = useRef<HTMLInputElement>(null);
  const chosenUploadTarget = useRef("");
  useEffect(() => { if (folderInput.current) folderInput.current.webkitdirectory = true; }, []);
  const startUpload = (list: FileList | File[] | null) => {
    if (!list?.length) return;
    if (api.isPrivatePath(chosenUploadTarget.current) && !api.getPrivateAccess()) return;
    void desktopUpload.begin(uploadFiles(list), chosenUploadTarget.current);
  };
  const drop = async (transfer: DataTransfer, destination = target) => {
    try {
      const picked = await droppedUploadFiles(transfer);
      if (api.isPrivatePath(destination) && !api.getPrivateAccess()) return;
      void desktopUpload.begin(picked, destination);
    } catch (reason) { toast.error(api.errorMessage(reason, "无法读取拖入的文件")); }
  };
  const choose = (prefix: string, directory = false) => {
    chosenUploadTarget.current = prefix;
    (directory ? folderInput : fileInput).current?.click();
  };
  async function menu(prefix: string) {
    const choice = await nativeMenu([{ id: "files", label: "上传文件" }, { id: "folder", label: "上传文件夹" }]);
    if (api.isPrivatePath(prefix) && !api.getPrivateAccess()) return;
    if (choice === "files" || (choice === null && platform === "other")) choose(prefix);
    else if (choice === "folder") choose(prefix, true);
  }
  const elements = <>
    {desktopUpload.dialog}
    <input ref={fileInput} type="file" multiple hidden aria-label="选择上传文件" onChange={event => { startUpload(event.target.files); event.target.value = ""; }} />
    <input ref={folderInput} type="file" multiple hidden aria-label="选择上传文件夹" onChange={event => { startUpload(event.target.files); event.target.value = ""; }} />
  </>;
  return { begin: (files: FileList | File[], destination: string) => desktopUpload.begin(uploadFiles(files), destination), choose, drop, menu, elements };
}
