import { useEffect, useRef, useState } from "react";
import * as api from "./api";
import { BRAND } from "./brand";
import { ShareBar } from "./share";
import { Button, Icon, IconButton, Notice, Progress, SkeletonRows, formatBytes, formatDateTime, useDocumentTitle } from "./ui";

type Entry = { id: string; file: File; state: "queued" | "sending" | "sent" | "failed"; progress: number; error?: string };
type UploadRun = { stopped: boolean; abort?: () => void };
const unavailable = (reason: unknown) => reason instanceof api.ApiError && reason.code === "drop_unavailable";
const lockedDrop = (reason: unknown) => reason instanceof api.ApiError && reason.code === "drop_locked";
const MEDIA_ACCEPT: Partial<Record<api.KindName, string>> = { image: "image/*,.avif,.heic,.heif", video: "video/*,.mkv", audio: "audio/*,.flac,.opus" };

function pickerAccept(kinds: api.KindName[]) {
  // 文档、文本和压缩包能对应很多 MIME 和扩展名，保留系统选择器的完整列表。
  return kinds.length && kinds.every(kind => MEDIA_ACCEPT[kind]) ? kinds.map(kind => MEDIA_ACCEPT[kind]).join(",") : undefined;
}

function newEntry(file: File): Entry {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, "0")).join("");
  return { id, file, state: "queued", progress: 0 };
}

export function FileDropPage() {
  const [token, setToken] = useState(() => window.location.hash.slice(1));
  useDocumentTitle(`投递文件 · ${BRAND}`);
  useEffect(() => {
    const update = () => setToken(window.location.hash.slice(1));
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return <div className="share-page has-stage">
    <div className="share-stage" aria-hidden="true" />
    <ShareBar icon="upload" label="扫码投递" />
    <main className="share-main file-drop-main"><DropForm key={token} token={token} /></main>
  </div>;
}

function DropForm({ token }: { token: string }) {
  const valid = /^[A-Za-z0-9_-]{24,128}$/.test(token);
  const [status, setStatus] = useState<api.FileDropStatus | null>(null);
  const [expired, setExpired] = useState(!valid);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState("");
  const [selectionError, setSelectionError] = useState("");
  const [reload, setReload] = useState(0);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const current = useRef<UploadRun | null>(null);
  const queued = entries.filter(item => item.state === "queued");
  const sent = entries.filter(item => item.state === "sent").length;
  const canSend = Boolean(status && !expired && !locked);

  useEffect(() => {
    if (!valid) return;
    const controller = new AbortController();
    void api.getFileDrop(token, controller.signal).then(next => {
      if (!controller.signal.aborted) { setStatus(next); setLocked(false); setError(""); }
    }, reason => {
      if (controller.signal.aborted) return;
      if (unavailable(reason)) setExpired(true);
      else {
        if (lockedDrop(reason)) setLocked(true);
        setError(api.errorMessage(reason, "无法打开投递链接"));
      }
    });
    return () => controller.abort();
  }, [token, valid, reload]);

  const expiresAt = status?.expires_at;
  useEffect(() => {
    if (!expiresAt) return;
    const wait = expiresAt * 1000 - Date.now();
    const timer = window.setTimeout(() => setReload(value => value + 1), Math.max(0, wait));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);

  useEffect(() => () => {
    const run = current.current;
    current.current = null;
    run?.abort?.();
  }, []);

  useEffect(() => {
    if (!sending) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [sending]);

  function add(files: FileList) {
    if (!canSend || sending) return;
    const candidates = Array.from(files);
    const accepted = candidates.filter(file => file.size > 0);
    setSelectionError(accepted.length === candidates.length ? "" : `跳过了 ${candidates.length - accepted.length} 个空文件。`);
    setEntries(list => [...list, ...accepted.map(newEntry)]);
  }

  function patch(id: string, update: Partial<Entry>) {
    setEntries(list => list.map(item => item.id === id ? { ...item, ...update } : item));
  }

  async function upload(items: Entry[]) {
    if (current.current || !canSend || !items.length) return;
    const run: UploadRun = { stopped: false };
    current.current = run;
    setSending(true); setError(""); setSelectionError("");
    try {
      for (const item of items) {
        if (run.stopped || current.current !== run) break;
        patch(item.id, { state: "sending", progress: 0, error: undefined });
        try {
          const attempt = api.uploadToFileDrop(token, item.id, item.file, ({ percent }) => {
            if (current.current === run && !run.stopped) patch(item.id, { progress: percent });
          });
          run.abort = attempt.abort;
          await attempt.promise;
          if (current.current === run) patch(item.id, { state: "sent", progress: 100 });
        } catch (reason) {
          if (current.current !== run) break;
          const message = unavailable(reason) ? "投递链接已失效" : api.errorMessage(reason, "上传失败，请重试");
          patch(item.id, { state: "failed", error: message });
          if (unavailable(reason)) { setExpired(true); break; }
          if (lockedDrop(reason)) { setLocked(true); setError(message); break; }
          if (reason instanceof api.ApiError && (reason.code === "transfer_busy" || reason.code === "drop_storage_full")) break;
        } finally { run.abort = undefined; }
      }
    } finally {
      if (current.current === run) {
        current.current = null;
        setSending(false);
        setReload(value => value + 1);
      }
    }
  }

  return <section className="share-card file-drop-card" aria-labelledby="file-drop-title">
    <div className="file-drop-heading">
      <span className="empty-icon"><Icon name="upload" size={24} /></span>
      <div><h1 id="file-drop-title">投递文件</h1><p>选择照片、视频或其他文件，直接发给接收方。</p></div>
    </div>
    {expired ? <Notice tone="warning" role="status">投递链接已失效，请让接收方重新发送链接。</Notice>
      : error && <div className="file-drop-status">
        <Notice tone={locked ? "warning" : "danger"} role={locked ? "status" : undefined}>{error}</Notice>
        <Button size="sm" icon="refresh" onClick={() => { setError(""); setReload(value => value + 1); }}>重新读取</Button>
      </div>}
    {!status && !expired && !error && <SkeletonRows rows={2} />}
    {status && !expired && <>
      <div className="file-drop-available">
        <span>{status.kinds.length ? `可接收 ${api.kindFilterLabel(status.kinds.join(","))}` : "可接收全部文件类型"}</span>
        <span>{status.expires_at === null ? "长期有效" : `${formatDateTime(status.expires_at)} 到期`}</span>
      </div>
      {canSend && <input ref={input} type="file" accept={pickerAccept(status.kinds)} multiple hidden
        onChange={event => { if (event.target.files) add(event.target.files); event.target.value = ""; }} />}
      {selectionError && <Notice tone="warning" role="status">{selectionError}</Notice>}
    </>}
    {entries.length > 0 && <>
      {sent > 0 && <Notice tone="success" role="status">已成功投递 {sent} 个文件</Notice>}
      <ul className="file-drop-queue" aria-label="投递文件列表">
        {entries.map(item => <li key={item.id}>
          <Icon name={item.state === "sent" ? "checkCircle" : "file"} size={18} />
          <div className="file-drop-item">
            <strong title={item.file.name}>{item.file.name}</strong>
            <span>{formatBytes(item.file.size)} · {item.state === "sent" ? "已收取" : item.state === "failed" ? item.error : item.state === "sending" ? (item.progress >= 100 ? "正在保存" : `上传中 ${Math.floor(item.progress)}%`) : "待上传"}</span>
            {item.state === "sending" && <Progress value={item.progress} label={`${item.file.name}的上传进度`} />}
          </div>
          {!sending && canSend && item.state === "failed" && <Button size="sm" onClick={() => void upload([item])}>重试</Button>}
          {!sending && item.state !== "sent" && <IconButton icon="x" size="sm" label={`移除 ${item.file.name}`} onClick={() => setEntries(list => list.filter(entry => entry.id !== item.id))} />}
        </li>)}
      </ul>
    </>}
    {sending ? <Button size="lg" block onClick={() => { const run = current.current; if (run) { run.stopped = true; run.abort?.(); } }}>停止上传</Button>
      : canSend && <div className="file-drop-actions">
        <Button size="lg" variant={queued.length ? "secondary" : "primary"} icon="plus" onClick={() => input.current?.click()}>
          {entries.length ? "添加文件" : "选择文件"}
        </Button>
        {queued.length > 0 && <Button size="lg" variant="primary" icon="upload" onClick={() => void upload(queued)}>投递 {queued.length} 个文件</Button>}
      </div>}
  </section>;
}
