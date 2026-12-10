/**
 * 桌面端的上传入口：选好文件（或拖入）就直接上传到当前位置，不再弹出网页的「确认上传」对话框，与访达拷贝文件一致。
 * 只有目标位置已有同名文件时才询问一次：替换、跳过同名或取消。公开分享在上传后从文件菜单管理。
 */
import { useEffect, useRef, useState } from "react";
import * as api from "../api";
import { Button, Modal, toast } from "../ui";
import type { UploadFile } from "../user/upload-selection";

type Pending = { files: UploadFile[]; destination: string; conflicts: Set<string> };
const RESERVED = (path: string) => path === ".tgdrive" || path.startsWith(".tgdrive/");

export function useDesktopUpload(start: (files: UploadFile[], destination: string) => void) {
  const [pending, setPending] = useState<Pending | null>(null);
  const checking = useRef(0);
  // 私密空间锁定时，放弃上传到私密位置的询问与检查。
  useEffect(() => {
    const locked = () => { checking.current++; setPending(current => current && api.isPrivatePath(current.destination) ? null : current); };
    window.addEventListener("tessera:private-locked", locked);
    return () => window.removeEventListener("tessera:private-locked", locked);
  }, []);

  async function begin(files: UploadFile[], destination: string) {
    if (!files.length) { toast.info("没有可上传的文件，空文件夹不会上传"); return; }
    if (!api.isPrivatePath(destination) && files.some(item => RESERVED(`${destination}${item.path}`))) {
      toast.error("“.tgdrive”在此位置不可用，请换一个位置上传");
      return;
    }
    const run = ++checking.current;
    const conflicts = new Set<string>();
    try {
      for (let index = 0; index < files.length; index += 200) {
        const result = await api.checkFiles(files.slice(index, index + 200).map(item => `${destination}${item.path}`));
        if (run !== checking.current) return;
        result.paths.forEach(path => conflicts.add(path.slice(destination.length)));
      }
    } catch (reason) {
      if (run === checking.current) toast.error(api.errorMessage(reason, "无法检查目标位置，请重试"));
      return;
    }
    if (run !== checking.current) return;
    if (!conflicts.size) start(files, destination);
    else setPending({ files, destination, conflicts });
  }

  const finish = (mode: "replace" | "skip") => {
    if (!pending) return;
    const files = mode === "replace" ? pending.files : pending.files.filter(item => !pending.conflicts.has(item.path));
    setPending(null);
    if (files.length) start(files, pending.destination);
    else toast.info("所选文件在目标位置都已存在，没有上传");
  };

  const count = pending?.conflicts.size ?? 0, all = pending ? count === pending.files.length : false;
  const names = pending ? [...pending.conflicts].slice(0, 3).map(path => path.split("/").pop()).join("、") : "";
  const dialog = pending && <Modal title={all ? (count === 1 ? "这个文件已存在" : `这 ${count} 个文件都已存在`) : `${count} 个文件已存在`}
    description={<>「{api.privatePathLabel(pending.destination) || "我的文件"}」中已有同名的「{names}」{count > 3 ? `等 ${count} 个文件` : ""}。替换后原文件的公开链接保持不变。</>}
    icon="upload" size="sm" className="dk-upload-conflict" onClose={() => setPending(null)}
    footer={<>
      <Button onClick={() => setPending(null)}>取消</Button>
      {!all && <Button onClick={() => finish("skip")}>跳过同名，上传其余 {pending.files.length - count} 个</Button>}
      <Button variant="primary" onClick={() => finish("replace")}>替换</Button>
    </>} />;

  return { begin, dialog };
}
