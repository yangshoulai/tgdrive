/**
 * 个人知识库（docs/smart-index-design.md §18）：选几个普通文件夹组成一个知识库，自己查找，或在文件助手里选用。
 * 定义与索引都在这台电脑上（主进程的 smart-index:request，knowledge* 操作），这里只有界面与「本次选用了哪些知识库」。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../api";
import type { Focus } from "./knowledge-runs";
import type { KnowledgePicker } from "../user/assistant-knowledge";
import { type Place } from "../user/source-link";
import { onIndexReset, onIndexUpdated, smartIndex } from "./native";
import { explain, type ModelState } from "./smart-index";


export type Access = "always" | "ask" | "off";
type Origin = "local" | "fetch" | "keep";
export type Draft = { id?: string; name: string; folders: string[]; exclude: string[]; access: Access; origin: Origin; /** 自动下载的单个文件上限（MB），beta.81 起。 */ limit?: number };
export type Base = Draft & { id: string; created: number; revision?:string; coverage?:{readable:number;partial:number;nameOnly:number;semantic:number}; counts: Record<string, number>; /** 等待本机内容、又超过自动下载上限的文件数，beta.81 起。 */ over?: number; /** 最近更新的几个文件，旧外壳没有。 */ recent?: { key: string; etag: string; kind: string; modified?: number }[]; uncovered: string[] };
export type List = { versionedRedo?:boolean; /** 每个知识库可以选择的自动下载上限（MB），beta.81 起。 */ fetchLimits?:number[]; /** 旧外壳固定的自动下载上限（字节）；更早的没有这一项，是 32 MB。 */ downloadLimit?:number; bases: Base[]; kinds?: string[]; busy: boolean; paused?: boolean; message: string; meaning?: ModelState; /** 精排模型，beta.79 起。 */ rerank?: ModelState; /** 还有多少份内容没有计算含义。 */ meaningLeft?: number };
export type Passage = Place & { revision:string; key: string; etag: string; kind: string; size: number; state: string; text: string; named?: boolean; /** 没有出现查询的词，只按意思匹配。 */ near?: boolean };

export const access: Record<Access, { label: string; short: string; hint: string }> = {
  always: { label: "选用后直接查找", short: "直接查找", hint: "在助手里选用这个知识库就算同意，不再逐次询问。" },
  ask: { label: "每个对话确认一次", short: "每个对话确认", hint: "每个对话第一次查找时询问，同意后该对话不再询问。" },
  off: { label: "不允许助手使用", short: "不允许", hint: "只能在这里自己查找。" },
};
export const count = (base: Base) => Object.values(base.counts).reduce((a, n) => a + n, 0);
export const covered = (base: Base) => base.coverage ? base.coverage.readable+base.coverage.partial : (base.counts.ready ?? 0) + (base.counts.partial ?? 0);

type Chosen = { items: { id: string; scope: string }[]; only: boolean };
const scopeOf = (base: Pick<Base, "folders" | "exclude" | "access">) => JSON.stringify([base.folders, base.exclude, base.access]);
/**
 * 上次选用的知识库。只恢复范围和授权方式都没有变过的：文件夹被移动、改过范围或改过授权后要重新选用，
 * 不能让旧的选择自动扩大到新的内容。
 */
export function restoreChoice(raw: string | null, bases: Pick<Base, "id" | "folders" | "exclude" | "access">[]): { ids: string[]; only: boolean } {
  try {
    const saved = JSON.parse(raw ?? "null") as Chosen | null;
    const ids = (saved?.items ?? []).filter(item => bases.some(base => base.id === item.id && base.access !== "off" && scopeOf(base) === item.scope)).map(item => item.id);
    return { ids, only: !!ids.length && saved?.only === true };
  } catch { return { ids: [], only: false }; }
}
export const choiceText = (ids: string[], only: boolean, bases: Pick<Base, "id" | "folders" | "exclude" | "access">[]) =>
  JSON.stringify({ items: bases.filter(base => ids.includes(base.id)).map(base => ({ id: base.id, scope: scopeOf(base) })), only } satisfies Chosen);

/** 外壳里只有一份：知识库列表、助手选用了哪些、主进程调用。enabled 为智能索引总开关。 */
export function useKnowledge(session: api.Session, enabled: boolean, active: boolean) {
  const on = enabled && !!session.unlocked;
  const { csrf_token: csrf, bucket_id: bucket } = session;
  const [list, setList] = useState<List>();
  const [error, setError] = useState("");
  // 选用了哪些知识库按账号记在这台电脑上，重启、锁定后第一次取得列表时恢复。
  const memory = `tessera:knowledge:picked:${bucket}`;
  const [picked, setPicked] = useState<string[]>([]);
  const [only,setOnlyState]=useState(false);
  const bases = useRef<Base[]>([]), restore = useRef(true);
  const remember = useCallback((ids: string[], strict: boolean) => {
    try { if (ids.length) localStorage.setItem(memory, choiceText(ids, strict, bases.current)); else localStorage.removeItem(memory); } catch { /* 只在本次有效 */ }
  }, [memory]);
  const [question,setQuestion]=useState<{nonce:number;text:string;count:number;focus:Focus[]}>();
  const prepare=(text:string,items:Passage[]=[])=>{
    const focus=items.filter(x=>x.text && x.segment!==undefined && x.segment>=0)
      .map(x=>({key:x.key,etag:x.etag,revision:x.revision,index:x.segment!,text:x.text}));
    setQuestion(text ? {nonce:Date.now(),text,count:focus.length,focus} : undefined);
  };
  const invoke = useCallback(async (op: string, value?: unknown) => {
    if (!smartIndex || !bucket) throw new Error("请先登录");
    return smartIndex({ op, value, csrf, bucket });
  }, [csrf, bucket]);
  const alive = useRef(0);
  const refresh = useCallback(async () => {
    if (!on || document.hidden) return;
    const id = ++alive.current;
    try { const value = await invoke("knowledge") as List; if (id === alive.current) {
      bases.current = value.bases; setList(value); setError("");
      if (restore.current) {
        restore.current = false;
        let raw: string | null = null;
        try { raw = localStorage.getItem(memory); } catch { /* 按没有选用处理 */ }
        const saved = restoreChoice(raw, value.bases);
        if (saved.ids.length) { setPicked(saved.ids); setOnlyState(saved.only); }
      }
    } }
    catch (reason) { if (id === alive.current) setError(explain(reason)); }
  }, [on, invoke, memory]);
  // 换账号、锁定、清除索引：先清空，重新取得列表后再按上面的规则恢复。
  useEffect(() => {
    const reset = () => { alive.current++; setList(undefined); restore.current = true; setPicked([]); setOnlyState(false); setQuestion(undefined); };
    reset();
    let timer:number|undefined;
    const off = onIndexReset?.(() => {
      reset(); window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), 300);
    });
    return () => { off?.(); window.clearTimeout(timer); reset(); };
  }, [refresh]);
  const busy = !!list?.busy || !!list?.meaning?.busy || !!list?.rerank?.busy;
  useEffect(() => {
    if (!on) return;
    void refresh();
    if (!active) return;
    const updated = onIndexUpdated?.(refresh);
    const timer = window.setInterval(() => void refresh(), busy ? 2000 : 15_000);
    document.addEventListener("visibilitychange",refresh);
    return () => { updated?.(); window.clearInterval(timer); document.removeEventListener("visibilitychange",refresh); };
  }, [on, active, busy, refresh]);
  // 只保留仍然存在且允许助手使用的。
  const selected = useMemo(() => picked.filter(id => list?.bases.some(base => base.id === id && base.access !== "off")), [picked, list]);
  useEffect(()=>{ if (list && !selected.length) { setOnlyState(false); setQuestion(undefined); } },[selected.length,list]);
  const setOnly = useCallback((strict: boolean) => { setOnlyState(strict); remember(selected, strict); }, [selected, remember]);
  const select = useCallback((ids: string[]) => {
    // 取消任何一个都立即撤销主进程里的授权，正在进行的查找也不再返回。
    if (selected.some(id => !ids.includes(id))) void invoke("revokeAssistant").catch(() => undefined);
    setQuestion(undefined);
    if (!ids.length) setOnlyState(false);
    setPicked(ids);
    remember(ids, only && !!ids.length);
  }, [selected, invoke, only, remember]);
  return { on, list, error, invoke, refresh, selected, select, only:only && !!selected.length, setOnly, question, prepare };
}
export type Knowledge = ReturnType<typeof useKnowledge>;

/** 交给文件助手的选择器数据。 */
export function knowledgePicker(knowledge: Knowledge, onManage: () => void): KnowledgePicker | undefined {
  if (!knowledge.on || !knowledge.list) return undefined;
  return { selected: knowledge.selected, only:knowledge.only,onOnly:knowledge.setOnly,question:knowledge.question,
    onClearQuestion:()=>knowledge.prepare(""),onChange: knowledge.select, onManage, items: knowledge.list.bases.map(base => ({
    id: base.id, name: base.name, readable:base.coverage ? covered(base) : undefined, total:count(base), detail: `${covered(base).toLocaleString()} / ${count(base).toLocaleString()} 个文件${base.coverage ? "有正文" : "已分析或部分完成"}${base.access === "ask" ? " · 每个对话确认一次" : ""}`,
    blocked: base.access === "off" ? "不允许助手使用，可在知识库里更改" : undefined })) };
}
