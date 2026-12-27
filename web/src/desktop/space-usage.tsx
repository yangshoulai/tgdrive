import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useFadeOutRef } from "../overlay-leave";
import * as api from "../api";
import { Icon, IconButton, formatBytes, usageTone } from "../ui";
import { CloudUsageBreakdown } from "../user/storage-usage";
import type { StoreUsage } from "./native";

type Summary = { used_bytes: number; quota_bytes: number | null };

export function SpaceUsage({ summary, local, unlocked, collapsed, online, onManage }: {
  summary: Summary | null; local?: StoreUsage | null; unlocked: boolean; collapsed: boolean; online: boolean; onManage: () => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const panelRef = useFadeOutRef(panel);
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const [snapshot, setSnapshot] = useState<{ source: Summary | null; detail: api.StorageUsage } | null>(null);
  const [failed, setFailed] = useState(false);
  const detail = snapshot?.source === summary ? snapshot.detail : null;
  const used = detail?.total ?? summary?.used_bytes;
  const quota = detail ? detail.quota_bytes : summary?.quota_bytes;
  const percent = quota && used != null ? Math.min(100, used / quota * 100) : 0;
  const amount = used == null ? "—" : formatBytes(used);
  const close = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setFailed(false);
    void api.storageUsage(controller.signal).then(value => {
      if (!controller.signal.aborted) setSnapshot({ source: summary, detail: value });
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [open, summary, retry, online]);

  useLayoutEffect(() => {
    if (!open) return;
    panel.current?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);

  return <>
    <button ref={trigger} type="button" className="dk-capacity" title={collapsed ? `已用空间 · ${amount}` : "查看空间明细"}
      aria-label={`已用空间 ${amount}`} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(value => !value)}>
      <Icon name="cloud" size={16} />
      {!collapsed && <>
        <span>已用</span><strong>{amount}</strong><Icon name="chevronRight" size={13} />
        {quota != null && <span className="dk-capacity-limit">
          {quota > 0 && <span className="dk-capacity-track"><i className={`is-${usageTone(percent)}`} style={{ width: `${percent}%` }} /></span>}
          {quota > 0 ? `共 ${formatBytes(quota)}` : "没有可用空间"}
        </span>}
      </>}
    </button>
    {open && createPortal(
      <div ref={panelRef} id={id} role="dialog" aria-labelledby={`${id}-title`} tabIndex={-1}
        className={`dk-space-panel${collapsed ? " is-rail" : ""}`}>
        <header>
          <h3 id={`${id}-title`}>已用空间</h3>
          <IconButton size="sm" icon="x" label="关闭空间明细" onClick={close} />
        </header>
        <div className="dk-space-total">
          <strong>{amount}</strong>
          {quota != null ? <span> / {formatBytes(quota)}</span> : used != null && <span>空间不限</span>}
          {quota != null && quota > 0 && <span className="dk-space-percent">{Math.round(percent)}%</span>}
          {!online && <span>离线</span>}
        </div>
        <div className="storage-meter-detail">
          {detail && <CloudUsageBreakdown detail={detail} showFree />}
          {failed ? <div role="alert" className="dk-space-message">{detail ? "明细更新失败" : "暂时无法获取云端明细"}
            <button type="button" className="link-button" onClick={() => setRetry(value => value + 1)}>重试</button></div>
            : !detail && <div role="status" className="dk-space-message">正在统计云端空间…</div>}
          {local !== undefined && <LocalBreakdown usage={local} unlocked={unlocked} onManage={() => { close(); onManage(); }} />}
        </div>
      </div>, document.fullscreenElement ?? document.body)}
  </>;
}

function LocalBreakdown({ usage, unlocked, onManage }: { usage: StoreUsage | null; unlocked: boolean; onManage: () => void }) {
  // 引擎的 bytes 包含已打开的私密层和普通层的封面、目录。锁定时立即剔除上次读取的私密占用。
  const available = usage && !usage.signedOut && usage.bytes != null;
  const extra = usage?.extraBytes ?? 0;
  const normal = Math.max(0, (usage?.bytes ?? 0) - (usage?.privateBytes ?? 0) - extra);
  const secret = unlocked && usage?.settings.privateCopies ? usage.privateBytes : null;
  return <section className="storage-group storage-local">
    <h4><Icon name="monitor" size={14} /><span>本机存储</span><strong>{available ? formatBytes(normal + extra + (secret ?? 0)) : "—"}</strong></h4>
    {available && <ul>
      <li><Icon name="folder" size={14} /><span>普通文件</span><strong>{formatBytes(normal)}</strong></li>
      {usage.settings.privateCopies && <li><Icon name="lock" size={14} /><span>私密副本</span>
        <strong>{secret != null ? formatBytes(secret) : unlocked ? "暂不可用" : "已锁定"}</strong></li>}
      <li><Icon name="image" size={14} /><span>封面与目录</span><strong>{formatBytes(extra)}</strong></li>
    </ul>}
    <div className="dk-space-message">不占用云端配额<button type="button" className="link-button" onClick={onManage}>管理本机存储</button></div>
  </section>;
}
