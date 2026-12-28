import { useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { getCsrf, getPrivateAccess, getPrivateAccessExpires } from "../api";
import { getFileKind } from "../files";
import { useEscapeSelection } from "../escape-selection";
import { ConfirmDialog, Icon, toast, type IconName } from "../ui";
import { platform } from "./native";

export const FILE_TYPES = { image: "图片", video: "视频", audio: "音频", document: "文档", text: "文本与代码", archive: "压缩包", other: "其他" };
export const TRANSFER_TYPES = { folder: "文件夹", ...FILE_TYPES };

export function taskType(name: string, mime?: string | null) {
  const kind = getFileKind(mime, name);
  if (kind === "pdf" || kind === "spreadsheet" || kind === "presentation") return "document";
  return kind === "code" ? "text" : kind;
}

export function TaskTypeFilter({ value, onChange, options = FILE_TYPES, label = "文件类型" }: {
  value: string; onChange: (value: string) => void; options?: Record<string, string>; label?: string;
}) {
  return <label className={`dk-task-type${value ? " is-active" : ""}`}>
    <Icon name="filter" size={14} /><span>{value ? options[value] : label}</span><Icon name="chevronDown" size={12} />
    <select aria-label={label} value={value} onChange={event => onChange(event.target.value)}>
      <option value="">{label === "文件类型" ? "全部类型" : `全部${label}`}</option>
      {Object.entries(options).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </select>
  </label>;
}

type Action = { label: string; icon: IconName; confirm?: string };
export type BatchAction = Action & {
  accepts: (key: string) => boolean;
  run: (keys: string[], valid: (key: string) => boolean) => Promise<{ done: number; skipped: number; failed: string[]; reason?: string }>;
};
type Operation<T> = Action & {
  accepts: (task: T) => boolean;
  // 单项接口串行执行，原生批量接口分组提交，避免瞬间发出数千条 IPC。
  limit?: number;
  apply: (items: T[]) => Promise<void | { done: number; skipped: number }>;
};

export function batchActions<T>(items: T[], key: (task: T) => string, operations: Operation<T>[]): BatchAction[] {
  const byKey = new Map(items.map(item => [key(item), item]));
  return operations.map(({ accepts, apply, limit = 1, ...action }) => ({
    ...action,
    accepts: id => {
      const item = byKey.get(id);
      return item !== undefined && accepts(item);
    },
    async run(ids, valid) {
      let done = 0, skipped = 0, reason = "";
      const failed: string[] = [];
      for (let start = 0; start < ids.length; start += limit) {
        const batch = ids.slice(start, start + limit);
        const ready = batch.filter(valid);
        skipped += batch.length - ready.length;
        if (!ready.length) continue;
        try {
          const result = await apply(ready.map(id => byKey.get(id)!));
          done += result?.done ?? ready.length;
          skipped += result?.skipped ?? 0;
        } catch (error) {
          failed.push(...ready);
          if (!reason && error instanceof Error) reason = error.message;
        }
      }
      return { done, skipped, failed, reason };
    },
  }));
}

type BatchRequest = { label: string; keys: string[] };

export function useTaskBatch(rows: { key: string }[], actions: BatchAction[], scope: string) {
  const [selected, setSelected] = useState(new Set<string>());
  const [request, setRequest] = useState<BatchRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const latest = useRef(actions);
  const selectable = (key: string) => actions.some(action => action.accepts(key));
  const keys = useMemo(() => rows.filter(row => selectable(row.key)).map(row => row.key), [rows, actions]);
  const picked = useMemo(() => selected.size ? keys.filter(key => selected.has(key)) : [], [keys, selected]);
  const active = useRef(false);
  const generation = useRef(0);
  const anchor = useRef<string | null>(null);
  const previousScope = useRef(scope);
  const access = getPrivateAccess();
  const previousAccess = useRef(access);
  useLayoutEffect(() => {
    active.current = true;
    latest.current = actions;
    return () => { active.current = false; };
  });
  useLayoutEffect(() => {
    if (previousScope.current !== scope || previousAccess.current !== access) {
      previousAccess.current = access;
      previousScope.current = scope;
      generation.current++;
      anchor.current = null;
      setSelected(new Set());
      setRequest(null);
    } else if (picked.length !== selected.size) {
      setSelected(new Set(picked));
      setRequest(null);
    }
  }, [scope, access, picked, selected.size]);
  const clear = () => { anchor.current = null; setSelected(new Set()); setRequest(null); };
  // 任务表、智能索引与知识库文件表共用：Esc 取消选择，正在批量处理时不响应。
  useEscapeSelection(picked.length > 0 && !busy, clear);
  const selectAll = (checked: boolean) => {
    if (busy) return;
    if (checked) setSelected(new Set(keys)); else clear();
  };
  const toggle = (id: string, checked: boolean) => {
    if (busy) return;
    anchor.current = id;
    setSelected(current => {
      const next = new Set(current);
      if (checked) next.add(id); else next.delete(id);
      return next;
    });
  };
  /** 点行按系统习惯选择：单击只选这一行，⌘（Windows 为 Ctrl）单击追加或取消，Shift 单击从锚点选一段；不能批量处理的行只清除选择。 */
  const pick = (id: string, event: MouseEvent) => {
    if (busy) return;
    if (platform === "mac" ? event.metaKey : event.ctrlKey) { if (selectable(id)) toggle(id, !selected.has(id)); return; }
    const from = anchor.current === null ? -1 : keys.indexOf(anchor.current), to = keys.indexOf(id);
    if (event.shiftKey && from >= 0 && to >= 0) { setSelected(new Set(keys.slice(Math.min(from, to), Math.max(from, to) + 1))); return; }
    anchor.current = id;
    setSelected(to >= 0 ? new Set([id]) : new Set());
  };
  async function execute(action: BatchAction, targets: string[]) {
    if (running.current) return;
    const csrf = getCsrf(), initial = generation.current;
    const current = () => active.current && generation.current === initial && getCsrf() === csrf && getPrivateAccess() === access
      && (!access || Date.now() < getPrivateAccessExpires());
    const valid = (id: string) => current() && Boolean(latest.current.find(item => item.label === action.label)?.accepts(id));
    running.current = true;
    setBusy(true);
    setRequest(null);
    try {
      const result = await action.run(targets, valid);
      if (!current()) {
        if (active.current && getCsrf() === csrf && getPrivateAccess() === access)
          toast.info(`列表已切换，批量操作已停止。已处理 ${result.done} 项，跳过 ${result.skipped} 项，失败 ${result.failed.length} 项`);
        return;
      }
      const { done, skipped, failed, reason } = result;
      const message = [`${action.label} · 已处理 ${done} 项`, skipped && `跳过 ${skipped} 项`, failed.length && `失败 ${failed.length} 项`].filter(Boolean).join("，");
      if (failed.length) toast.error(reason ? `${message}。${reason}` : message);
      else if (skipped) toast.info(message);
      else toast.success(message);
      const completed = new Set(targets);
      failed.forEach(key => completed.delete(key));
      setSelected(current => new Set([...current].filter(key => !completed.has(key))));
    } finally {
      running.current = false;
      if (active.current) setBusy(false);
    }
  }
  const pending = request && actions.find(action => action.label === request.label);
  const targets = pending && request ? request.keys.filter(key => selected.has(key) && pending.accepts(key)) : [];
  const applicable = useMemo(() => actions.map(action => ({ action, ids: picked.filter(action.accepts) })), [actions, picked]);
  const toolbar = picked.length > 0 && <div className="dk-task-bulk" role="toolbar" aria-label="批量操作">
    <strong aria-live="polite">{busy ? "正在处理…" : `已选 ${picked.length} 项`}</strong>
    {applicable.map(({ action, ids }) => {
      if (!ids.length) return null;
      return <button type="button" key={action.label} disabled={busy} className={`dk-button is-sm is-ghost${action.confirm ? " is-danger" : ""}`}
        onClick={() => action.confirm ? setRequest({ label: action.label, keys: ids }) : void execute(action, ids)}>
        <Icon name={action.icon} size={14} />{action.label}{ids.length !== picked.length && ` (${ids.length})`}
      </button>;
    })}
    <button type="button" disabled={busy} className="dk-button is-sm is-ghost dk-clear-selection" title="取消选择" onClick={clear}>取消选择</button>
  </div>;
  useLayoutEffect(() => { if (request && !targets.length) setRequest(null); }, [request, targets.length]);
  const dialog = pending && targets.length > 0 && <ConfirmDialog title={`${pending.label}（${targets.length} 项）`}
    description={pending.confirm} confirmLabel={pending.label} onClose={() => setRequest(null)}
    onConfirm={() => execute(pending, targets)} />;
  return { selected, selectable, busy, toggle, pick, toolbar, dialog, all: keys.length > 0 && picked.length === keys.length,
    some: picked.length > 0, any: keys.length > 0, selectAll };
}
