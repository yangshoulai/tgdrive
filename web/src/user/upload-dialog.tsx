/** 上传确认：选择保存位置并处理同名文件。 */
import { useEffect, useMemo, useState } from "react";
import * as api from "../api";
import { LoadingState, Notice, Button, Modal, Switch, formatBytes } from "../ui";
import { DestinationPicker } from "./folders";
import { UploadSelection, type UploadFile } from "./upload-selection";



/* ---------- 上传 ---------- */

export function UploadDialog({ files, destination: initialDestination, onClose, onStart }: { files: UploadFile[]; destination: string; onClose: () => void; onStart: (files: UploadFile[], isPublic: boolean, destination: string) => void }) {
  const [selected, setSelected] = useState(() => new Set(files.map(item => item.path)));
  const list = useMemo(() => files.filter(item => selected.has(item.path)), [files, selected]);
  const [destination, setDestination] = useState(initialDestination);
  // 目标可以在弹窗里换到私密空间（未解锁时先解锁）；私密样式与公开开关跟随当前选择的位置。
  const privateSpace = api.isPrivatePath(destination);
  const [ready, setReady] = useState(true);
  const [existing, setExisting] = useState<Set<string>>(new Set());
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState("");
  const [checkVersion, setCheckVersion] = useState(0);
  const [publicChoice, setIsPublic] = useState(() => localStorage.getItem("tgdrive:upload-public") === "1");
  const isPublic = publicChoice && !privateSpace;
  const hasFolders = files.some(item => item.path.includes("/"));
  const hasLooseFiles = files.some(item => !item.path.includes("/"));
  const total = list.reduce((sum, item) => sum + item.file.size, 0);
  const conflicts = list.filter(item => existing.has(item.path)).length;
  useEffect(() => {
    let active = true;
    setChecking(true); setExisting(new Set()); setError("");
    const check = async () => {
      // 根目录的保留名称不能让路径自动路由把普通上传误送进私密接口。
      if (!privateSpace && list.some(item => {
        const path = `${destination}${item.path}`;
        return path === ".tgdrive" || path.startsWith(".tgdrive/");
      })) throw new Error("“.tgdrive”在此位置不可用，请更改目标位置或取消勾选该项");
      const found = new Set<string>();
      for (let index = 0; index < list.length; index += 200) {
        if (!active) return;
        const result = await api.checkFiles(list.slice(index, index + 200).map(item => `${destination}${item.path}`));
        if (!active) return;
        result.paths.forEach(path => found.add(path.slice(destination.length)));
      }
      if (active) setExisting(found);
    };
    void check().catch(reason => { if (active) setError(api.errorMessage(reason, "无法检查目标位置，请重试")); })
      .finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, [destination, list, checkVersion, privateSpace]);
  return (
    <Modal title="确认上传" description={<>已选 {list.length} / {files.length} 个文件，共 {formatBytes(total)}</>} icon="upload" onClose={onClose} size="lg" className={`upload-dialog${privateSpace ? " private-dialog" : ""}`}
      footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" icon="upload" disabled={!ready || checking || Boolean(error) || !list.length} onClick={() => { if (!privateSpace) localStorage.setItem("tgdrive:upload-public", publicChoice ? "1" : "0"); onStart(list, isPublic, destination); }}>开始上传</Button></>}>
      <DestinationPicker value={destination} allowPrivate onChange={next => { setReady(false); setDestination(next); setChecking(true); }} onReady={setReady} />
      <UploadSelection files={files} selected={selected} onChange={setSelected} existing={existing} />
      {checking && <Notice icon={false}><LoadingState inline label="正在检查目标位置的同名文件…" /></Notice>}
      {error && <Notice tone="danger"><span>{error}</span><Button size="sm" onClick={() => setCheckVersion(current => current + 1)}>重试</Button></Notice>}
      {conflicts > 0 && <Notice tone="warning">{conflicts} 个文件与现有文件同名，上传后将替换原文件，已有的公开链接保持不变。</Notice>}
      {!privateSpace && <div className={`share-status${isPublic ? " is-public" : ""}`}>
        <Switch checked={isPublic} onChange={setIsPublic} label={hasFolders ? hasLooseFiles ? "上传后公开所选项目" : "上传后公开文件夹" : "上传后公开访问"}
          description={hasFolders ? isPublic
            ? `${hasLooseFiles ? "文件夹生成目录分享链接，单独选择的文件分别生成文件链接。" : "全部所选文件上传成功后，为顶层文件夹生成分享链接，可浏览其中的文件与子文件夹。"}同名文件夹中的已有内容也会一并公开。`
            : "上传后可以在文件或文件夹菜单中管理公开分享。"
            : isPublic ? "每个文件都会生成独立的公开链接，任何拥有链接的人都可以查看和下载。" : "文件仅自己可见，之后可以随时单独分享。"} />
      </div>}
    </Modal>
  );
}
