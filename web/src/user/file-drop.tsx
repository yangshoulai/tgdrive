import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import * as api from "../api";
import { qrDataUrl } from "../qr-code";
import { Button, ConfirmDialog, CopyField, Field, Icon, Modal, Notice, SkeletonRows, formatDateTime } from "../ui";

const MAX_TTL = 7 * 86400;
const TIME_UNITS = [[60, "分钟"], [3600, "小时"], [86400, "天"]] as const;
const expiryLabel = (expiry: number | null) => expiry === null ? "长期有效" : formatDateTime(expiry);
const kindsLabel = (kinds: api.KindName[]) => kinds.length ? api.kindFilterLabel(kinds.join(",")) : "全部类型";

function DropCode({ url }: { url: string }) {
  const [result, setResult] = useState<{ src?: string } | null>(null);
  useEffect(() => {
    let current = true;
    void qrDataUrl(url).then(src => { if (current) setResult({ src }); }, () => { if (current) setResult({}); });
    return () => { current = false; };
  }, [url]);
  return <div className={`file-drop-code${result?.src ? " has-code" : ""}`}>
    {result?.src ? <img src={result.src} width={160} height={160} alt="手机扫码打开投递页" />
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
  const [validity, setValidity] = useState(String(MAX_TTL));
  const [duration, setDuration] = useState("7");
  const [timeUnit, setTimeUnit] = useState(86400);
  const [kindFilter, setKindFilter] = useState<api.KindFilter>("");
  const kinds = api.kindValues(kindFilter);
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
  function resetSettings() {
    setValidity(String(MAX_TTL));
    setDuration("7");
    setTimeUnit(86400);
    setKindFilter("");
  }

  function openCreate() {
    resetSettings();
    setCreating(true);
    setError("");
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const ttl = validity === "forever" ? null : validity === "custom" ? Number(duration) * timeUnit : Number(validity);
    if (ttl !== null && (!Number.isInteger(ttl) || ttl < 60 || ttl > MAX_TTL)) { setError("有效期需在 1 分钟至 7 天之间"); return; }
    setBusy(true); setError("");
    try {
      const link = await api.createFileDrop(path, ttl, kinds);
      latest.current.set(link.id, link.file_count);
      setItems(current => [link, ...(current ?? [])]);
      setSelected(link.id);
      setCreating(false);
      resetSettings();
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
  return <Modal title="扫码投递" icon="upload" className="file-drop-dialog" initialFocus="dialog" onClose={onClose} dismissible={!busy} closable={!busy}
    footer={showCreate ? <>
      <Button disabled={busy} onClick={() => { if (active) { setCreating(false); setError(""); } else onClose(); }}>取消</Button>
      <Button variant="primary" type="submit" form={form} loading={busy}>生成投递链接</Button>
    </> : <>
      {active && <>
        <Button className="file-drop-revoke" variant="ghost" disabled={busy} onClick={() => setRevoke(active.id)}>关闭链接</Button>
        <Button icon="plus" disabled={busy} onClick={openCreate}>新建链接</Button>
      </>}
      <Button variant="primary" onClick={onClose} disabled={busy}>完成</Button>
    </>}>
    {error && <Notice tone="danger">{error}</Notice>}
    {loadError && <Notice tone="danger">{loadError}</Notice>}
    {items === null ? loadError
      ? <Button icon="refresh" onClick={() => { setLoadError(""); setReload(value => value + 1); }}>重新读取</Button>
      : <SkeletonRows rows={2} />
      : <div className="file-drop-dialog-body">
        <div className="file-drop-destination">
          <span className="file-drop-folder-icon"><Icon name="folder" size={18} /></span>
          <dl><dt>保存到</dt><dd>/{path}</dd></dl>
        </div>
        {showCreate ? <form id={form} className="form" onSubmit={create}>
          <fieldset className="file-drop-fields" aria-label="投递设置" disabled={busy}>
            <Field label="有效期" htmlFor={`${form}-validity`}>
              <select id={`${form}-validity`} className="input" value={validity} onChange={event => { setValidity(event.target.value); setError(""); }}>
                <option value={MAX_TTL}>7 天</option>
                <option value={86400}>1 天</option>
                <option value={3600}>1 小时</option>
                <option value="forever">长期有效</option>
                <option value="custom">自定义…</option>
              </select>
            </Field>
            {validity === "custom" && <Field label="自定义时长" htmlFor={`${form}-duration`}>
              <div className="input-affix file-drop-duration">
                <input id={`${form}-duration`} aria-describedby={`${form}-duration-hint`} className="input" type="number" inputMode="numeric" required min={1} max={MAX_TTL / timeUnit} step={1} value={duration} onChange={event => setDuration(event.target.value)} />
                <select className="input" aria-label="有效期单位" value={timeUnit} onChange={event => { setTimeUnit(Number(event.target.value)); setError(""); }}>
                  {TIME_UNITS.map(([seconds, label]) => <option key={seconds} value={seconds}>{label}</option>)}
                </select>
              </div>
              <p id={`${form}-duration-hint`} className="field-hint">1 分钟至 7 天</p>
            </Field>}
            <fieldset className="file-drop-kinds">
              <legend className="field-label">可接收的文件类型</legend>
              <div className="filter-chips file-drop-kind-options">
                <button type="button" className={`filter-chip is-multi${!kinds.length ? " is-active" : ""}`} aria-pressed={!kinds.length} onClick={() => setKindFilter("")}>
                  {!kinds.length && <Icon name="check" size={12} />}全部
                </button>
                {api.KIND_FILTERS.map(option => {
                  const checked = kinds.includes(option.value);
                  return <button key={option.value} type="button" className={`filter-chip is-multi${checked ? " is-active" : ""}`} aria-pressed={checked}
                    onClick={() => setKindFilter(current => api.toggleKind(current, option.value))}>{checked && <Icon name="check" size={12} />}{option.label}</button>;
                })}
              </div>
            </fieldset>
          </fieldset>
          <p className="file-drop-note"><Icon name="info" size={14} /><span>持有链接的人无需登录即可上传。服务锁定期间暂停接收，解锁后恢复。</span></p>
        </form> : active && <>
          {items.length > 1 && <Field label="投递链接">
            <select className="input" aria-label="选择投递链接" value={active.id} onChange={event => { setSelected(event.target.value); setError(""); }}>
              {items.map(item => <option key={item.id} value={item.id}>{expiryLabel(item.expires_at)}{item.expires_at !== null ? " 到期" : ""} · {kindsLabel(item.kinds)}</option>)}
            </select>
          </Field>}
          <div className="file-drop-summary">
            <DropCode key={url} url={url} />
            <dl className="file-drop-usage">
              <div><dt>有效期</dt><dd>{expiryLabel(active.expires_at)}</dd></div>
              <div><dt>可接收的类型</dt><dd>{kindsLabel(active.kinds)}</dd></div>
              <div><dt>已收文件</dt><dd>{active.file_count} 个</dd></div>
            </dl>
          </div>
          <CopyField label="投递链接" value={url} copyMessage="已复制投递链接" />
        </>}
      </div>}
    {revoke && <ConfirmDialog title="关闭投递链接？" description="二维码和链接将立即失效，已经收到的文件会保留。" confirmLabel="关闭链接" onClose={() => setRevoke(null)} onConfirm={() => closeLink(revoke)} />}
  </Modal>;
}
