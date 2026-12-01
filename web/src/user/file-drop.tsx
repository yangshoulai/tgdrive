import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import * as api from "../api";
import { qrDataUrl } from "../qr-code";
import { Button, ByteSizeInput, ConfirmDialog, CopyField, Field, KeyValue, Modal, Notice, SkeletonRows, formatBytes, formatDateTime } from "../ui";

const MIN_BYTES = 1024 ** 2;
const MAX_BYTES = 20 * 1024 ** 3;
const MAX_TTL = 7 * 86400;
const MAX_FILES = 1000;
const TIME_UNITS = [[60, "分钟"], [3600, "小时"], [86400, "天"]] as const;

function DropCode({ url }: { url: string }) {
  const [result, setResult] = useState<{ src?: string } | null>(null);
  useEffect(() => {
    let current = true;
    void qrDataUrl(url).then(src => { if (current) setResult({ src }); }, () => { if (current) setResult({}); });
    return () => { current = false; };
  }, [url]);
  return <div className="file-drop-code">
    {result?.src ? <img src={result.src} width={192} height={192} alt="手机扫码打开投递页" />
      : <p role="status">{result ? "二维码暂时无法生成，可以复制链接。" : "正在生成二维码…"}</p>}
  </div>;
}

export function FileDropDialog({ path, onClose, onReceived }: { path: string; onClose: () => void; onReceived: () => void }) {
  const form = useId();
  const [items, setItems] = useState<api.FileDrop[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revoke, setRevoke] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [duration, setDuration] = useState("1");
  const [timeUnit, setTimeUnit] = useState(3600);
  const [capacity, setCapacity] = useState(String(1024 ** 3));
  const [fileLimit, setFileLimit] = useState("200");
  const latest = useRef(new Map<string, number>());
  const received = useRef(onReceived);
  received.current = onReceived;

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: number | undefined;
    async function refresh(initial: boolean) {
      try {
        const { items: fresh } = await api.listFileDrops(path, controller.signal);
        if (controller.signal.aborted) return;
        const changed = fresh.some(item => item.file_count > (latest.current.get(item.id) ?? item.file_count));
        latest.current = new Map(fresh.map(item => [item.id, item.file_count]));
        setLoadError("");
        setItems(fresh);
        if (changed) received.current();
      } catch (reason) {
        if (initial && !controller.signal.aborted) setLoadError(api.errorMessage(reason, "无法读取投递链接"));
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(() => void refresh(false), 5000);
      }
    }
    void refresh(true);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [path, reload, busy]);

  const active = items?.find(item => item.id === selected) ?? items?.[0];
  const showCreate = creating || (items !== null && !active);
  async function create(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const ttl = Number(duration) * timeUnit;
    const bytes = Number(capacity);
    const maxFiles = Number(fileLimit);
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > MAX_TTL) { setError("有效期需在 1 分钟至 7 天之间"); return; }
    if (!Number.isInteger(bytes) || bytes < MIN_BYTES || bytes > MAX_BYTES) { setError("总容量需在 1 MB 至 20 GB 之间"); return; }
    if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > MAX_FILES) { setError("文件数量上限需为 1 至 1000 的整数"); return; }
    setBusy(true); setError("");
    try {
      const link = await api.createFileDrop(path, ttl, bytes, maxFiles);
      latest.current.set(link.id, link.file_count);
      setItems(current => [link, ...(current ?? [])]);
      setSelected(link.id);
      setCreating(false);
    } catch (reason) { setError(api.errorMessage(reason, "无法创建投递链接")); }
    finally { setBusy(false); }
  }

  async function closeLink(id: string) {
    setBusy(true); setError("");
    try { await api.revokeFileDrop(id); setItems(current => current?.filter(item => item.id !== id) ?? []); }
    catch (reason) { setError(api.errorMessage(reason, "无法关闭投递链接")); }
    finally { setRevoke(null); setBusy(false); }
  }

  const url = active ? api.fileDropLink(active.token) : "";
  return <Modal title="扫码投递" icon="upload" onClose={onClose} dismissible={!busy} closable={!busy}
    footer={showCreate ? <>
      <Button disabled={busy} onClick={() => { if (active) { setCreating(false); setError(""); } else onClose(); }}>取消</Button>
      <Button variant="primary" type="submit" form={form} loading={busy}>生成投递链接</Button>
    </> : <>
      <Button onClick={onClose} disabled={busy}>完成</Button>
      {active && <Button icon="plus" disabled={busy} onClick={() => { setCreating(true); setError(""); }}>新建链接</Button>}
    </>}>
    {error && <Notice tone="danger">{error}</Notice>}
    {loadError && <Notice tone="danger">{loadError}</Notice>}
    {items === null ? loadError
      ? <Button icon="refresh" onClick={() => { setLoadError(""); setReload(value => value + 1); }}>重新读取</Button>
      : <SkeletonRows rows={2} />
      : <div className="file-drop-dialog-body">
        <KeyValue items={[["保存到", `/${path}`]]} />
        {showCreate ? <form id={form} className="form" onSubmit={create}>
          <Notice>任何拿到链接的人都可以投递。服务重启或锁定后，链接会失效。</Notice>
          <fieldset className="file-drop-fields" disabled={busy}>
            <Field label="有效期" htmlFor={`${form}-duration`} hint="1 分钟至 7 天">
              <div className="file-drop-duration">
                <input id={`${form}-duration`} className="input" type="number" inputMode="numeric" required min={1} max={MAX_TTL / timeUnit} step={1} value={duration} onChange={event => setDuration(event.target.value)} />
                <select className="input" aria-label="有效期单位" value={timeUnit} onChange={event => setTimeUnit(Number(event.target.value))}>
                  {TIME_UNITS.map(([seconds, label]) => <option key={seconds} value={seconds}>{label}</option>)}
                </select>
              </div>
            </Field>
            <Field label="总容量" hint="1 MB 至 20 GB">
              <ByteSizeInput label="总容量" min={MIN_BYTES} max={MAX_BYTES} value={capacity} onChange={setCapacity} />
            </Field>
            <Field label="最多接收文件数" hint="1 至 1000 个非空文件">
              <input className="input" type="number" inputMode="numeric" required min={1} max={MAX_FILES} step={1} value={fileLimit} onChange={event => setFileLimit(event.target.value)} />
            </Field>
          </fieldset>
        </form> : active && <>
          {items.length > 1 && <Field label="投递链接">
            <select className="input" aria-label="选择投递链接" value={active.id} onChange={event => { setSelected(event.target.value); setError(""); }}>
              {items.map(item => <option key={item.id} value={item.id}>{formatDateTime(item.expires_at)} 到期 · {formatBytes(item.max_bytes)}</option>)}
            </select>
          </Field>}
          <DropCode key={url} url={url} />
          <CopyField label="投递链接" value={url} copyMessage="已复制投递链接" />
          <KeyValue items={[["到期时间", formatDateTime(active.expires_at)], ["已收文件", `${active.file_count} / ${active.max_files} 个`], ["已用容量", `${formatBytes(active.used_bytes)} / ${formatBytes(active.max_bytes)}`]]} />
          <Button className="file-drop-revoke" variant="danger" disabled={busy} onClick={() => setRevoke(active.id)}>关闭链接</Button>
        </>}
      </div>}
    {revoke && <ConfirmDialog title="关闭投递链接？" description="二维码和链接将立即失效，已经收到的文件会保留。" confirmLabel="关闭链接" onClose={() => setRevoke(null)} onConfirm={() => closeLink(revoke)} />}
  </Modal>;
}
