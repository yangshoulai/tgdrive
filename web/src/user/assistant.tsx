/**
 * 文件助手抽屉（docs/assistant-design.md §12.2）。挂在 MainShell：切换页面、打开预览时对话不中断。
 * 运行在服务端进行，这里通过 SSE 订阅事件；断线后按 seq 续读。写入类操作的确认卡片由服务端数据渲染。
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type DragEvent as ReactDragEvent, type ReactNode } from "react";
import type { FileKind } from "../files";
import { createPortal } from "react-dom";
import * as api from "../api";
import { generateCover } from "./thumbnail-backfill";
import * as ai from "../assistant-api";
import { sortModels } from "../assistant-models";
import { AssistantMark, Badge, Button, ConfirmDialog, ContextMenu, EmptyState, downloadFile, Icon, IconButton, Menu, Modal, Segmented, SkeletonRows, formatBytes, isShortcutControl, shortcutLabel, toast, type IconName, type MenuItem } from "../ui";
import type { PageImport } from "./page-import";
import { Thread, PlanBar, latestPlan, type HttpApproval, type LiveRun } from "./assistant-thread";
import { ReviewQueue, pendingReviews, type ReviewRequest } from "./assistant-review";
import { AttachmentTray, MAX_ATTACHMENTS, useAttachments, type Attachment } from "./assistant-attachments";
import { PathOpenContext, pathMenu, type PathActions } from "./assistant-path";
import { usePreview } from "./preview-host";
import { openSource } from "./source-link";
import { filesBridge, getPrivateSection, openPrivateSection, waitForFiles } from "./assistant-bridge";
import { usePrivateAccess } from "./private-session";
import type { AssistantDockStatus } from "./assistant-hooks";
import { assistantEnvironment } from "./assistant-environment";
import { KnowledgeBar, type KnowledgePicker } from "./assistant-knowledge";
import { AssistantClientContext, AssistantReplyContext, type AssistantClient } from "./assistant-client";
import { PRIVATE_LABEL, commonFolder, mentionLabel, useMentions } from "./assistant-mentions";
import { PrivateUnlockDialog } from "./private-unlock";
import { AssistantComposer, type ComposerHandle } from "./assistant-composer";
import { recall, recallEntries, type Recall } from "./assistant-recall";
import { lockAssistantPage, watchAssistantViewport } from "./assistant-layout";
import { FolderPicker } from "./folders";
import { playlistsChanged } from "./playlists";
import { followSubtitleJobs } from "./subtitle-jobs";
import { useCacheQueue } from "./cache";
import { cacheStats, cacheSupported, type CacheFile } from "../cache-client";
import { ShortcutsDialog } from "./dialogs";

/** 作用域选择「当前位置」：随文件页切换目录。 */
const HERE = "\u0000here";
const WIDTH_KEY = "tessera-assistant-width";
const MIN_WIDTH = 480, MAX_WIDTH = 720;
const boundWidth = (value: number, maximum = MAX_WIDTH) => Math.max(MIN_WIDTH, Math.min(maximum, value));
/** 对象键 → 显示路径：普通文件 /路径，私密空间 私密:/路径（§37.3）。 */
const display = mentionLabel;
const DRAFT_LIMIT = 8000;
const MENTION_LIMIT = 20; // 与服务端 MAX_MENTIONS 一致

/** 刷新最新一页时保留用户已经向前加载的记录，最新页中的消息以服务器为准。 */
function refreshDetail(current: ai.ConversationDetail | null, fresh: ai.ConversationDetail): ai.ConversationDetail {
  if (!current || current.conversation.id !== fresh.conversation.id) return fresh;
  const first = fresh.messages[0]?.seq ?? 0;
  const earlier = current.messages.filter(message => message.seq < first);
  return earlier.length ? { ...fresh, messages: [...earlier, ...fresh.messages], before_seq: current.before_seq } : fresh;
}

export type AssistantLocation = { view: string; prefix: string };

/** 读取助手是否可用；不可用时不显示入口。 */
/** 会改动文件列表的操作；执行完后通知文件页刷新。 */
const FILE_ACTION_KINDS = new Set(["rename", "move", "organize", "mkdir", "trash", "restore", "purge", "unshare", "share", "save_attachment", "move_out", "move_in", "media", "text", "copy", "extract", "compress"]);
const ACTIVE_ACTION = new Set(["pending", "confirmed", "running", "undoing"]);

export type AssistantNavigate = (view: "files" | "trash" | "downloads" | "shared" | "private", prefix?: string) => void;
const FULL_ACK_KEY = "tessera-assistant-full-ack-v2";
const EMPTY_LIVE: LiveRun = { reasoning: "", reasoningStartedAt: null, streaming: "", tools: [], phase: "thinking" };

/** 头部的作用域：根目录写作「全部文件」（与对话列表一致），其余显示路径。 */
const scopeText = (scope: string) => !scope || scope === "/" ? "全部文件" : scope;

/** 文件助手。client：客户端差异（桌面界面注入，见 assistant-client.ts）。 */
export function AssistantDrawer({ client, ...props }: Parameters<typeof AssistantDrawerInner>[0] & { client?: AssistantClient }) {
  return <AssistantClientContext.Provider value={client ?? null}><AssistantDrawerInner {...props} /></AssistantClientContext.Provider>;
}

function AssistantDrawerInner({ knowledge, indexAccess, onIndexAccess, open, config, location, onClose, onConfigChanged, mode = "drawer", initialConversation, onOpenPage, conversationRequest,
  onConversationChange, onFilesChanged, pageImport, onPageImportDone, onNavigate, onStatus, portal, compactWelcome, composerPlaceholder, fileIcon, selectedFiles, referenceRequest, onReferenceRequestDone }: {
  /** 可选用的个人知识库（桌面端提供）。 */ knowledge?: KnowledgePicker;
  indexAccess?:boolean; onIndexAccess?:(value:boolean)=>void;
  open: boolean; config: ai.AssistantConfig; location: AssistantLocation; onClose: () => void; onConfigChanged: () => void;
  /** drawer：右侧抽屉；page：全页（左侧对话列表常驻，消息流居中）。 */
  mode?: "drawer" | "page"; initialConversation?: string | null; onOpenPage?: (conversationId: string | null) => void;
  /** 每次由外部入口打开对话时传入新请求，同一 ID 可以再次打开。 */
  conversationRequest?: { id: string } | null;
  onConversationChange?: (conversationId: string | null) => void; onFilesChanged?: () => void;
  /** 抓取脚本转交的页面快照：用户点击发送时随消息上传。 */
  pageImport?: PageImport | null; onPageImportDone?: () => void;
  /** 浏览器工具 ui_navigate 等：在 Tessera 中打开页面。全页模式不提供（会离开对话页）。 */
  onNavigate?: AssistantNavigate;
  /** 向系统托盘报告运行与待处理状态（抽屉关闭时也要可见）。 */
  onStatus?: (status: AssistantDockStatus) => void;
  /** 抽屉挂载的位置，默认 document.body。桌面端把它放进窗口右侧的助手栏（docs/desktop-client-design.md §5.8）。 */
  portal?: HTMLElement | null;
  /** 侧栏上方已有助手标题时，直接显示示例指令。 */
  compactWelcome?: boolean;
  /** 文件列表当前选择，仅点击引用后加入草稿。 */
  selectedFiles?: readonly { key: string }[];
  /** 「问助手」带来的文件：直接加入本条消息的引用，处理后由外层清空。 */
  referenceRequest?: string[] | null;
  onReferenceRequestDone?: () => void;
  composerPlaceholder?: string;
  /** 宿主替换 @ 引用候选的类型图标。 */
  fileIcon?: (kind: FileKind, file?: api.FileItem) => ReactNode;
}) {
  const page = mode === "page";
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(saved) && saved > 0 ? boundWidth(saved) : MIN_WIDTH;
  });
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [portalWidth, setPortalWidth] = useState(() => portal?.clientWidth);
  // 宿主内的浮层和工作区共用根节点，不能使用网页窄屏对话框的页面锁定。
  const mobile = !portal && viewportWidth <= 760;
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const endResize = useRef<((commit: boolean) => void) | null>(null);
  const maxWidth = boundWidth(portalWidth ?? viewportWidth - 32);
  const actualWidth = Math.min(dragWidth ?? width, maxWidth);
  useEffect(() => {
    const sync = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);
  useLayoutEffect(() => {
    setPortalWidth(portal?.clientWidth);
    if (!portal) return;
    const observer = new ResizeObserver(() => setPortalWidth(portal.clientWidth));
    observer.observe(portal);
    return () => observer.disconnect();
  }, [portal]);
  useLayoutEffect(() => {
    if (!open || page || mobile) return;
    return () => endResize.current?.(false);
  }, [open, page, mobile, portal]);
  const [history, setHistory] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [httpApprovals, setHttpApprovals] = useState<HttpApproval[]>([]);
  const httpResolvers = useRef(new Map<string, { resolve: (decision: ai.HttpDecision | null) => void; expires: number }>());
  const browserCalls = useRef(new Map<string, { controller: AbortController; background: boolean }>());
  const cancelBrowserCalls = useCallback((foreground = false) => {
    for (const call of browserCalls.current.values()) if (!foreground || !call.background) call.controller.abort();
  }, []);
  // 收起面板只取消操作页面的调用；宿主声明可在后台执行的（本机存储、传输）继续。
  useEffect(() => { if (!open) cancelBrowserCalls(true); }, [open, cancelBrowserCalls]);
  useEffect(() => () => cancelBrowserCalls(), [cancelBrowserCalls]);
  const decideHttp = useCallback((callId: string, decision: ai.HttpDecision) => {
    const waiter = httpResolvers.current.get(callId);
    if (!waiter) return;
    const status = decision === "approved" && waiter.expires <= Date.now() ? "expired" : decision;
    httpResolvers.current.delete(callId);
    setHttpApprovals(items => items.map(item => item.callId === callId ? { ...item, status } : item));
    waiter.resolve(status);
  }, []);
  const [archived, setArchived] = useState(false);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [conversations, setConversations] = useState<ai.Conversation[] | null>(null);
  const [detail, setDetail] = useState<ai.ConversationDetail | null>(null);
  /** 消息流里的决定节点请求在确认坞中定位到某一项；n 递增以便重复点击同一项。 */
  const [reviewFocus, setReviewFocus] = useState<{ id: string; n: number } | null>(null);
  const focusReview = useCallback((id: string) => setReviewFocus(previous => ({ id, n: (previous?.n ?? 0) + 1 })), []);
  const [loading, setLoading] = useState(false);
  const [earlierBusy, setEarlierBusy] = useState(false);
  const earlierRequest = useRef<string | null>(null);
  const [draft, setDraft] = useState("");
  const appendSuggestion = (text:string)=>{
    setDraft(previous=>[previous,text].filter(Boolean).join("\n"));
    input.current?.focus();
  };
  const usedQuestion = useRef<number>();
  useEffect(()=>{
    const request=knowledge?.question;
    if (!open || !request || request.nonce===usedQuestion.current) return;
    usedQuestion.current=request.nonce;
    setHistory(false);
    setDraft(previous=>[previous,request.text].filter(Boolean).join("\n"));
  },[open,knowledge?.question]);
  const [references, setReferences] = useState<string[]>([]);
  /** 用户移除过的选中项：选择不变时不再建议引用。 */
  const [declined, setDeclined] = useState<string[]>([]);
  const [modelId, setModelId] = useState<number | null>(null);
  // 用户为下一条消息选定的作用域目录（对象键，"" 为全部普通文件）；null 表示沿用对话作用域，HERE 表示跟随文件页的当前位置。
  const [scopeTarget, setScopeTarget] = useState<string | null>(null);
  /** 发送后会把普通对话永久标记为涉及私密空间：先说明后果（accepted 记住已同意的对话，解锁后续发不再重复询问）。 */
  const [marking, setMarking] = useState<{ after: () => void } | null>(null);
  const markAccepted = useRef<string | null>(null);
  const [retrying, setRetrying] = useState<{ seq: number; later: number } | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const pendingCount = detail ? pendingReviews(detail, httpApprovals, runId, Date.now()).length : 0;
  const privateChat = Boolean(detail?.conversation.private);
  const statusTitle = privateChat ? null : detail?.conversation.title ?? null;
  const statusReply = privateChat ? null : firstLine([...detail?.messages ?? []].reverse().find(message => message.role === "assistant" && message.text && !message.tool_calls?.length)?.text);
  useEffect(() => { onStatus?.({ running: Boolean(runId), pending: pendingCount, private: privateChat, title: statusTitle, reply: statusReply }); },
    [Boolean(runId), pendingCount, privateChat, statusTitle, statusReply, onStatus]);
  useEffect(() => {
    const pending = httpApprovals.filter(item => item.status === "pending");
    for (const item of pending) if (!open || item.runId !== runId) decideHttp(item.callId, "cancelled");
    if (!pending.length) return;
    const timer = window.setTimeout(() => {
      for (const item of pending) if (item.expires <= Date.now()) decideHttp(item.callId, "expired");
    }, Math.max(0, Math.min(...pending.map(item => item.expires)) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [open, runId, httpApprovals, decideHttp]);
  useEffect(() => () => { for (const waiter of httpResolvers.current.values()) waiter.resolve("cancelled"); httpResolvers.current.clear(); }, []);
  const [live, setLive] = useState<LiveRun | null>(null);
  /** 运行中补充、还没有交给模型的消息（§47.1）；files 为随消息排队的附件，没有送达时放回托盘。 */
  const [queued, setQueued] = useState<QueuedMessage[]>([]);
  const queuedRef = useRef(queued);
  queuedRef.current = queued;
  const settleQueued = useCallback((ids: string[]) => {
    const done = queuedRef.current.filter(item => ids.includes(item.id));
    if (done.length) setQueued(current => current.filter(item => !ids.includes(item.id)));
    return done;
  }, []);
  const [pathMenuAt, setPathMenuAt] = useState<{ path: string; x: number; y: number; remove: () => void } | null>(null);
  const [pendingMode, setPendingMode] = useState<ai.AccessMode>("approval");
  const [fullPrompt, setFullPrompt] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [sending, setSending] = useState(false);
  const [revising, setRevising] = useState(false);
  const [revisionPrompt, setRevisionPrompt] = useState<{ conversation: string; version: number; text: string } | null>(null);
  const [capabilities, setCapabilities] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const attachments = useAttachments();
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const filePicker = useRef<HTMLInputElement>(null);
  const [unseen, setUnseen] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<ComposerHandle>(null);
  const drawer = useRef<HTMLElement>(null);
  const compactHistory = Boolean(compactWelcome && history);
  // 键盘会同时改变可视区域的尺寸与偏移；手机抽屉固定在这个区域，底层文件页不参与触摸和滚动。
  useLayoutEffect(() => {
    const node = drawer.current;
    if (!open || page || !mobile || !node) return;
    const unlock = lockAssistantPage();
    const unwatch = watchAssistantViewport(node);
    return () => { unwatch(); unlock(); };
  }, [open, page, mobile]);
  const unsubscribe = useRef<(() => void) | null>(null);
  const followedRun = useRef<string | null>(null);
  const selection = useRef(0);
  const currentId = detail?.conversation.id ?? null;
  // 私密空间（§37）：已解锁且账号可用时，私密空间页面的位置就是私密目录，在那里发起的对话涉及私密。
  const privateSession = usePrivateAccess();
  const unlocked = Boolean(privateSession.grant);
  const inPrivatePage = location.view === "private" && config.private_available && unlocked;
  const locationKey = location.view === "files" ? location.prefix : inPrivatePage ? location.prefix || api.PRIVATE_PREFIX : "";
  // 作用域只针对普通文件；私密位置不改变作用域。
  const normalLocation = api.isPrivatePath(locationKey) ? "" : locationKey;
  const chosenScope = scopeTarget === HERE ? normalLocation : scopeTarget;
  const mention = useMentions({ draft, location: locationKey, privateUnlocked: config.private_available && unlocked,
    enabled: config.notice_ack && !(config.usage.limit && config.usage.today >= config.usage.limit),
    onPick: (from, path) => input.current?.insertMention(from, path), fileIcon });
  const typedKeys = mention.mentions.map(item => item.key);
  const extraKeys = references.filter(key => !typedKeys.includes(key) && (!api.isPrivatePath(key) || (unlocked && config.private_available)));
  const draftKeys = [...typedKeys, ...extraKeys];
  const canDraw = config.tools.some(tool => tool.name === "image_generation" && tool.available);
  const willMark = config.notice_ack && !runId && !privateChat && (inPrivatePage || draftKeys.some(api.isPrivatePath));
  const canReference = (key: string) => api.isPrivatePath(key) ? inPrivatePage : !key.startsWith(".tgdrive/");
  const selectedKeys = JSON.stringify(selectedFiles?.map(item => item.key) ?? []);
  useEffect(() => setDeclined([]), [selectedKeys]);
  const offered = selectedFiles?.filter(item => !declined.includes(item.key)) ?? [];
  const selectedCount = offered.length;
  const tooMany = selectedCount > MENTION_LIMIT && (location.view !== "private" || inPrivatePage);
  const candidates = selectedCount <= MENTION_LIMIT && offered.every(item => canReference(item.key))
    ? offered.map(item => item.key).filter(key => !draftKeys.includes(key)) : [];
  const referenceSelection = () => {
    if (tooMany || draftKeys.length + candidates.length > MENTION_LIMIT) {
      toast.info(`每条消息最多引用 ${MENTION_LIMIT} 项，请减少选择`); return;
    }
    setReferences([...extraKeys, ...candidates]);
    input.current?.focus();
  };
  const dropReferences = (keys: string[]) => {
    setReferences(items => items.filter(key => !keys.includes(key)));
    setDeclined(items => [...new Set([...items, ...keys])]);
    input.current?.focus();
  };
  /** 需要解锁或确认私密说明后才能继续的操作（§37.4）；after 在解锁后执行。 */
  const [unlockPrompt, setUnlockPrompt] = useState<UnlockPrompt | null>(null);

  useEffect(() => {
    if (!config.models.some(model => model.id === modelId)) {
      setModelId([detail?.conversation.model_id, config.default_model, config.models[0]?.id].find(id => config.models.some(model => model.id === id)) ?? null);
    }
  }, [config, detail?.conversation.model_id, modelId]);
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      if (document.querySelector(".modal-backdrop:not(.is-minimized), .menu")) return;
      // 触屏打开或切换对话时先阅读消息，只有主动点击输入框才唤起软键盘。
      if (mobile || window.matchMedia("(pointer: coarse)").matches) {
        if (!drawer.current?.contains(document.activeElement)) drawer.current?.focus({ preventScroll: true });
      }
      else if (compactHistory) drawer.current?.querySelector<HTMLInputElement>(".assistant-history-search input")?.focus({ preventScroll: true });
      else input.current?.focus();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [open, currentId, mobile, compactHistory]);
  // 抽屉占用的右侧宽度（含 16px 边距）写到根元素上，上传／下载托盘与最小化预览据此居中在剩余区域，不被抽屉挡住。
  useEffect(() => {
    if (page || !open) return;
    const root = document.documentElement;
    root.style.setProperty("--assistant-occupied", `${viewportWidth > 760 ? actualWidth + 32 : 0}px`);
    return () => { root.style.removeProperty("--assistant-occupied"); };
  }, [page, open, actualWidth, viewportWidth]);
  useEffect(() => () => unsubscribe.current?.(), []);
  useEffect(() => {
    if (page || !open) return;
    const root = document.documentElement;
    root.classList.add("assistant-open");
    return () => root.classList.remove("assistant-open");
  }, [open, page]);
  // 全页地址随当前对话更新；初始对话还没加载出来时不要把地址改成「新对话」。
  const reported = useRef(!initialConversation);
  useEffect(() => {
    if (currentId) reported.current = true;
    if (reported.current) onConversationChange?.(currentId);
  }, [currentId]);
  useEffect(() => { if (initialConversation && initialConversation !== currentId) void openConversation(initialConversation); }, [initialConversation]);
  useEffect(() => {
    if (conversationRequest) void openConversation(conversationRequest.id);
  }, [conversationRequest]);
  // 抓取脚本转交的页面快照到达：开一个新对话，预填输入，由用户确认后发送。
  const importedPages = pageImport?.pages ?? null;
  useEffect(() => {
    if (!importedPages) return;
    newConversation();
    setDraft(location.view === "files" && location.prefix ? `把这个页面里的图片保存到 ${display(location.prefix)}` : "把这个页面里的图片保存到当前目录");
  }, [importedPages]);

  const loadConversations = useCallback(() => {
    setConversations(null);
    void ai.conversations(null, archived).then(result => { setConversations(result.conversations); setHistoryCursor(result.next_cursor); })
      .catch(reason => { setConversations([]); toast.error(api.errorMessage(reason, "对话列表加载失败，请稍后重试")); });
  }, [archived]);
  // 解锁或锁定后私密对话的标题随之显示或隐藏，重新读取列表。
  useEffect(() => { if (open) loadConversations(); }, [open, loadConversations, unlocked]);
  async function moreConversations() {
    if (!historyCursor || historyBusy) return;
    setHistoryBusy(true);
    try {
      const result = await ai.conversations(historyCursor, archived);
      setConversations(current => [...(current ?? []), ...result.conversations.filter(item => !current?.some(old => old.id === item.id))]);
      setHistoryCursor(result.next_cursor);
    } catch (reason) { toast.error(api.errorMessage(reason, "加载失败，请稍后重试")); }
    finally { setHistoryBusy(false); }
  }
  // 桌面允许继续操作文件；窄屏以浮层打开时约束焦点，关闭后回到入口。
  useEffect(() => {
    if (!open || page) return;
    const previous = document.activeElement as HTMLElement | null;
    const trap = (event: KeyboardEvent) => {
      if (portal || event.key !== "Tab" || !window.matchMedia("(max-width: 760px)").matches || document.querySelector(".menu, .modal-backdrop")) return;
      const nodes = Array.from(drawer.current?.querySelectorAll<HTMLElement>('button:not(:disabled), textarea:not(:disabled), [contenteditable="true"], select:not(:disabled), a[href], [tabindex="0"]') ?? [])
        .filter(node => node.getClientRects().length > 0);
      const first = nodes[0], last = nodes.at(-1);
      if (event.shiftKey && (document.activeElement === first || !drawer.current?.contains(document.activeElement))) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !drawer.current?.contains(document.activeElement))) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", trap);
    return () => { document.removeEventListener("keydown", trap); previous?.isConnected && previous.focus({ preventScroll: true }); };
  }, [open, page, portal]);

  const scrollToEnd = useCallback((force = false) => {
    const node = scroller.current;
    // 只有对话跟随最新消息，使用说明和新对话的快捷入口从顶部读起。
    if (!node || node.querySelector(".assistant-notice, .assistant-welcome")) return;
    if (force || atBottomRef.current) { node.scrollTop = node.scrollHeight; setUnseen(false); }
    else setUnseen(true);
  }, []);
  // 流式输出每个片段都会请求滚动：同一帧只滚一次。
  const scrollFrame = useRef(0);
  const followFrame = useCallback(() => {
    if (scrollFrame.current) return;
    scrollFrame.current = window.requestAnimationFrame(() => { scrollFrame.current = 0; scrollToEnd(); });
  }, [scrollToEnd]);
  const atBottomRef = useRef(true);
  atBottomRef.current = atBottom;
  // 决定后结果行和确认区会改变高度；只为原本跟随底部的阅读位置补齐滚动。
  const reviewState = `${detail?.actions.map(action => `${action.id}:${action.status}`).join(",") ?? ""}|${httpApprovals.map(item => `${item.callId}:${item.status}`).join(",")}`;
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => { if (atBottomRef.current) scrollToEnd(); });
    return () => window.cancelAnimationFrame(frame);
  }, [reviewState, scrollToEnd]);

  // 浏览器工具：在当前页面执行后回传结果。只执行仍在有效期内、尚未处理的调用（断线重放时不重复操作页面）。
  const handledCalls = useRef(new Set<string>());
  const cacheQueue = useCacheQueue();
  const client = useContext(AssistantClientContext);
  const clientContext = useRef({ location, onNavigate, page, privateUnlocked: unlocked, cacheQueue, open, client });
  clientContext.current = { location, onNavigate, page, privateUnlocked: unlocked, cacheQueue, open, client };
  /** 回复里的 `/路径`：文件夹直接打开，文件打开所在目录并选中（与浏览器工具 ui_navigate／ui_select 同一套校验，私密路径须已解锁）。
   *  手机上抽屉铺满屏幕，打开后收起抽屉才能看到文件页。 */
  const openPath = useCallback((label: string) => {
    const { privatePath, relative, key } = pathKey(label);
    const folder = !relative || relative.endsWith("/");
    const parent = key.endsWith("/") ? key : key.slice(0, key.lastIndexOf("/") + 1) || (privatePath ? api.PRIVATE_PREFIX : "");
    const task = folder ? executeClientTool("ui_navigate", { view: "files", path: key, private: privatePath }, clientContext.current)
      : executeClientTool("ui_select", { folder: parent, paths: [key] }, clientContext.current);
    if (mobile) onClose();
    void task.catch(reason => toast.error(api.errorMessage(reason, "无法打开这个位置")));
  }, [mobile, onClose]);
  /** 直接预览引用的文件，不离开当前位置；私密文件经私密空间页面打开，沿用它的授权。 */
  const { open: openPreview } = usePreview();
  const openFile = useCallback((label: string) => {
    const { privatePath, key } = pathKey(label);
    const task = privatePath ? executeClientTool("ui_preview", { path: key }, clientContext.current) : openSource({ open: openPreview }, { path: key });
    void Promise.resolve(task).catch(reason => toast.error(reason instanceof api.ApiError && reason.status === 404 ? "找不到这个文件，可能已移动、改名或删除"
      : api.errorMessage(reason, "无法打开这个文件")));
  }, [openPreview]);
  const canNavigate = !page && Boolean(onNavigate);
  const pathActions = useMemo<PathActions>(() => ({ open: openFile, locate: canNavigate ? openPath : undefined, extra: client?.pathActions }),
    [openFile, openPath, canNavigate, client]);
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const runClientCall = useCallback(async (runId: string, event: ai.RunEvent) => {
    const callId = String(event.call_id ?? "");
    const handledKey = `${runId}:${callId}`;
    if (!callId || handledCalls.current.has(handledKey) || Number(event.expires_at ?? 0) * 1000 < Date.now()) return;
    handledCalls.current.add(handledKey);
    const controller = event.name === "http_request_approval" ? null : new AbortController();
    const background = clientContext.current.client?.background?.has(String(event.name)) ?? false;
    if (controller) browserCalls.current.set(handledKey, { controller, background });
    const timer = controller ? window.setTimeout(() => controller.abort(), Math.max(0, Number(event.expires_at) * 1000 - Date.now())) : undefined;
    let outcome: { result?: Record<string, unknown>; error?: string };
    try {
      if (!clientContext.current.open && !background) throw new Error("用户收起了助手面板，未执行页面操作");
      if (event.name === "http_request_approval") {
        const decision = await new Promise<ai.HttpDecision | null>(resolve => {
          const expires = Number(event.expires_at) * 1000;
          httpResolvers.current.set(handledKey, { resolve, expires });
          setHttpApprovals(items => [...items, { callId: handledKey, toolCallId: String(event.tool_call_id ?? callId), runId, expires, requestedAt: Number(event.requested_at) || Date.now() / 1000,
            request: event.args as ai.HttpRequestPreview, status: "pending" }]);
          followFrame();
        });
        if (decision === null) return; // 断线重放时结果可能紧接确认事件到达，不再回传旧决定。
        outcome = { result: { approved: decision === "approved", decision } };
      } else {
        const name = String(event.name), args = (event.args ?? {}) as Record<string, unknown>;
        outcome = { result: await (clientContext.current.client?.execute?.(name, args, controller?.signal, runId)
          ?? executeClientTool(name, args, { ...clientContext.current, open: clientContext.current.open || background }, controller?.signal)) };
      }
    }
    catch (reason) { outcome = { error: reason instanceof Error ? reason.message : "页面操作失败" }; }
    finally { window.clearTimeout(timer); browserCalls.current.delete(handledKey); }
    if (controller?.signal.aborted) return;
    await ai.sendClientResult(runId, callId, outcome).catch(() => {
      setHttpApprovals(items => items.map(item => item.callId === handledKey ? { ...item, status: "error" } : item));
    });
  }, [followFrame]);

  const follow = useCallback((id: string) => {
    unsubscribe.current?.();
    followedRun.current = id;
    const version = selection.current;
    setReconnecting(false);
    setRunId(id); setLive({ ...EMPTY_LIVE });
    unsubscribe.current = ai.subscribeRun(id, event => {
      if (version !== selection.current || followedRun.current !== id) return;
      switch (event.type) {
        case "queued": setLive(value => ({ ...(value ?? EMPTY_LIVE), phase: "queued", queue: Number(event.position) })); break;
        case "run_started": case "thinking":
          setLive(value => ({ ...EMPTY_LIVE, tools: value?.tools ?? [] })); break;
        case "stream_reset":
          // 模型请求失败后重试：清掉这次没写完的输出，状态行说明在等待重试。
          setLive(value => ({ ...EMPTY_LIVE, tools: value?.tools ?? [], notice: typeof event.notice === "string" ? event.notice : undefined })); break;
        case "reasoning_delta":
          setLive(value => { const current = value ?? EMPTY_LIVE; return { ...current, phase: "thinking", reasoning: current.reasoning + String(event.text ?? ""), reasoningStartedAt: current.reasoningStartedAt ?? Date.now() }; });
          followFrame(); break;
        case "text_delta":
          setLive(value => { const current = value ?? EMPTY_LIVE; return { ...current, phase: "writing", streaming: current.streaming + String(event.text ?? "") }; });
          followFrame(); break;
        case "tool_started":
          setLive(value => { const current = value ?? EMPTY_LIVE; return { ...current, phase: "tool", tools: [...current.tools.filter(tool => tool.callId !== event.call_id), { callId: String(event.call_id), name: String(event.name), label: String(event.label ?? event.name),
            startedAt: Date.now() - (Number(event.age_ms) || 0), timeout: Number(event.timeout) || null, target: typeof event.target === "string" ? event.target : "" }] }; });
          followFrame(); break;
        case "tool_finished":
          setLive(value => value && { ...value, tools: value.tools.map(tool => tool.callId === event.call_id
            ? { ...tool, done: { status: String(event.status), summary: String(event.summary ?? ""), ms: Number(event.duration_ms) || 0 } } : tool) });
          break;
        case "steer_queued":
          setQueued(current => current.some(item => item.id === event.id) ? current : [...current, { id: String(event.id), text: String(event.text ?? ""), files: [] }]);
          break;
        case "steer_removed": settleQueued([String(event.id)]); break;
        case "client_call": void runClientCall(id, event); break;
        case "private_required": {
          // 工具需要访问私密空间（§37.3）：本轮已结束；解锁或确认说明后自动请助手继续。
          const reason = event.reason === "notice" ? "notice" : "locked";
          const conversation = detailRef.current?.conversation.id;
          setUnlockPrompt({ reason, notice: true, title: reason === "notice" ? "助手需要处理私密空间里的文件" : "助手需要访问私密空间", after: () => {
            markAccepted.current = conversation ?? null;
            if (conversation && version === selection.current) setRevisionPrompt({ conversation, version, text: "私密空间已可以访问，请继续刚才的任务。" });
          } });
          break;
        }
        case "message": {
          const message = event.message as ai.ChatMessage;
          if (message.role==="assistant" && typeof event.knowledge_verified==="boolean") {
            clientContext.current.client?.knowledgeOutcome?.(id,message.seq,event.knowledge_verified);
          }
          if (message.steer) settleQueued([message.steer]).forEach(item => attachments.drop(item.files));
          // 落库的消息到达后，去掉对应的实时内容（思考与文字随助手消息，工具随工具消息）。
          if (message.role === "assistant") setLive(value => value && { ...value, reasoning: "", reasoningStartedAt: null, streaming: "" });
          if (message.role === "tool") setLive(value => value && { ...value, tools: value.tools.filter(tool => tool.callId !== message.call_id) });
          if (message.event?.type === "http_request") {
            const reviewId = `${id}:${message.event.id}`;
            httpResolvers.current.get(reviewId)?.resolve(null);
            httpResolvers.current.delete(reviewId);
            setHttpApprovals(items => items.filter(item => item.callId !== reviewId));
          }
          setDetail(current => current && !current.messages.some(item => item.seq === message.seq)
            ? { ...current, messages: [...current.messages, message] } : current);
          const actionEvent = message.event;
          if (actionEvent?.type === "action" || actionEvent?.type === "scope_request") {
            void ai.action(actionEvent.action_id).then(action => {
              if (version !== selection.current) return;
              setDetail(current => current && { ...current, actions: [...current.actions.filter(item => item.id !== action.id), action] });
            }).catch(() => undefined);
          }
          if (message.event?.type !== "plan") followFrame();
          break;
        }
        case "resync":
          setLive(value => value && { ...value, streaming: "", reasoning: "" });
          setDetail(current => { if (current) void ai.conversation(current.conversation.id).then(fresh => { if (version === selection.current) setDetail(value => refreshDetail(value, fresh)); }).catch(() => undefined); return current; });
          break;
        case "title": setDetail(current => current && { ...current, conversation: { ...current.conversation, title: String(event.title) } }); loadConversations(); break;
        case "context": setDetail(current => current && { ...current, context: { used: Number(event.used) || 0, window: Number(event.window) || 32000 } }); break;
        case "run_finished": case "stream_failed":
          cancelBrowserCalls();
          followedRun.current = null;
          setRunId(null); setLive(null); unsubscribe.current = null;
          if (Array.isArray(event.undelivered)) returnQueued(settleQueued(event.undelivered.map(String)));
          onConfigChanged();
          setDetail(current => {
            if (current) void ai.conversation(current.conversation.id).then(fresh => {
              if (version !== selection.current) return;
              setDetail(value => value?.conversation.id === fresh.conversation.id ? refreshDetail(value, fresh) : value);
              if (fresh.active_run && fresh.active_run !== id && followedRun.current !== fresh.active_run) follow(fresh.active_run);
              // 标题在这一轮结束后于后台生成（不再让回复等它）：还没有标题时稍后补读一次。
              if (!fresh.conversation.title && !fresh.active_run) for (const delay of [3000, 9000]) window.setTimeout(() => {
                if (version !== selection.current) return;
                void ai.conversation(fresh.conversation.id).then(latest => {
                  if (version !== selection.current || !latest.conversation.title) return;
                  setDetail(value => value?.conversation.id === latest.conversation.id && !value.conversation.title
                    ? { ...value, conversation: { ...value.conversation, title: latest.conversation.title } } : value);
                  loadConversations();
                }).catch(() => undefined);
              }, delay);
            }).catch(() => undefined);
            return current && { ...current, active_run: null };
          });
          break;
      }
    }, value => { if (version === selection.current) setReconnecting(value); });
  }, [onConfigChanged, loadConversations, followFrame, runClientCall, cancelBrowserCalls, settleQueued]);

  /** 停止或出错时没有交给模型的补充：文字和附件放回输入框，由用户决定是否再发。 */
  function returnQueued(items: QueuedMessage[]) {
    if (!items.length) return;
    setDraft(current => [...items.map(item => item.text), current].filter(text => text.trim()).join("\n"));
    attachments.restore(items.flatMap(item => item.files));
    toast.info("补充的内容还没有交给助手，已放回输入框");
  }
  async function withdraw(item: QueuedMessage) {
    if (!runId) return;
    try {
      await ai.unsteer(runId, item.id);
      const [taken] = settleQueued([item.id]);
      const { text, files } = taken ?? item;
      setDraft(current => [text, current].filter(value => value.trim()).join("\n"));
      attachments.restore(files);
      input.current?.focus();
    } catch (reason) { toast.error(api.errorMessage(reason, "撤回失败，请稍后重试")); }
  }

  async function openConversation(id: string) {
    knowledge?.onClearQuestion?.();
    const version = ++selection.current;
    setQueued([]);
    cancelBrowserCalls();
    for (const callId of httpResolvers.current.keys()) decideHttp(callId, "cancelled");
    setHttpApprovals([]);
    unsubscribe.current?.(); unsubscribe.current = null;
    followedRun.current = null;
    setRunId(null); setLive(null); setHistory(false); setReconnecting(false); setLoading(true); setScopeTarget(null); mention.reset(); setReferences([]);
    try {
      const value = await ai.conversation(id);
      if (version !== selection.current) return;
      setDetail(value); setModelId(value.conversation.model_id);
      setQueued((value.queued ?? []).map(item => ({ ...item, files: [] })));
      if (value.active_run) follow(value.active_run);
      window.requestAnimationFrame(() => scrollToEnd(true));
    } catch (reason) {
      if (version !== selection.current) return;
      // 涉及私密空间的对话：锁定时先解锁再打开（§37.2）。
      if (ai.isPrivateLocked(reason)) setUnlockPrompt({ reason: "locked", title: "这个对话涉及私密空间", after: () => void openConversation(id) });
      else toast.error(api.errorMessage(reason, "对话加载失败，请稍后重试"));
    }
    finally { if (version === selection.current) setLoading(false); }
  }

  async function loadEarlier() {
    if (!detail?.before_seq || earlierRequest.current) return;
    const id = detail.conversation.id, version = selection.current;
    earlierRequest.current = id; setEarlierBusy(true);
    try {
      const older = await ai.conversation(id, detail.before_seq);
      if (version !== selection.current) return;
      const node = scroller.current, height = node?.scrollHeight ?? 0, top = node?.scrollTop ?? 0;
      atBottomRef.current = false; setAtBottom(false);
      setDetail(current => {
        if (current?.conversation.id !== id) return current;
        const known = new Set(current.messages.map(message => message.seq));
        const messages = [...older.messages.filter(message => !known.has(message.seq)), ...current.messages].sort((a, b) => a.seq - b.seq);
        return { ...current, messages, before_seq: older.before_seq };
      });
      window.requestAnimationFrame(() => { if (node && version === selection.current) node.scrollTop = top + node.scrollHeight - height; });
    } catch (reason) { if (version === selection.current) toast.error(api.errorMessage(reason, "更早的消息加载失败，请稍后重试")); }
    finally { earlierRequest.current = null; setEarlierBusy(false); }
  }

  // 锁定（手动、闲置、其他标签页）时，涉及私密的对话立即关闭：清空界面里的内容并收起抽屉（§37.2）。
  const wasUnlocked = useRef(unlocked);
  useEffect(() => {
    const was = wasUnlocked.current;
    wasUnlocked.current = unlocked;
    if (!was || unlocked) return;
    setReferences(current => current.filter(key => !api.isPrivatePath(key)));
    setUnlockPrompt(null);
    if (!detailRef.current?.conversation.private) return;
    newConversation();
    toast.info("私密空间已锁定，私密对话已关闭");
    if (open && !page) onClose();
  }, [unlocked]);
  // 其他请求（确认操作、重试等）遇到私密空间锁定：弹出解锁，解锁后由用户重新操作。
  useEffect(() => {
    if (!open) return;
    const handler = () => setUnlockPrompt(current => current ?? { reason: "locked", title: "需要先解锁私密空间" });
    window.addEventListener(ai.UNLOCK_EVENT, handler);
    return () => window.removeEventListener(ai.UNLOCK_EVENT, handler);
  }, [open]);

  // 关闭抽屉即放弃输入框里尚未发送的附件（§22.5）：附件只属于发出的消息，不留下没有对话的附件。
  useEffect(() => { if (!open) { attachments.clear(true); setReferences([]); setDeclined([]); } }, [open]);
  // 放在切换对话和关闭面板的清理之后，首次打开面板时引用不会被清掉。
  useEffect(() => {
    if (!open || !referenceRequest) return;
    onReferenceRequestDone?.();
    setHistory(false);
    const next = [...new Set([...extraKeys, ...referenceRequest.filter(canReference)])];
    if (new Set([...typedKeys, ...next]).size > MENTION_LIMIT) { toast.info(`每条消息最多引用 ${MENTION_LIMIT} 项，请减少选择`); return; }
    setReferences(next);
    window.setTimeout(() => input.current?.focus(), 30);
  }, [open, referenceRequest]);

  function newConversation() {
    knowledge?.onClearQuestion?.();
    selection.current += 1;
    cancelBrowserCalls();
    for (const callId of httpResolvers.current.keys()) decideHttp(callId, "cancelled");
    setHttpApprovals([]);
    setLoading(false); setReconnecting(false); setQueued([]);
    unsubscribe.current?.(); unsubscribe.current = null;
    followedRun.current = null;
    setDetail(null); setRunId(null); setLive(null); setHistory(false); setScopeTarget(null); mention.reset(); setReferences([]); setDraft(""); setPendingMode("approval"); attachments.clear(true);
    if (!mobile && !window.matchMedia("(pointer: coarse)").matches) window.setTimeout(() => input.current?.focus(), 30);
  }

  // ↑↓ 取回发过的消息：当前对话里的（含排队的）。新对话还没有消息时，用这次打开页面后在普通对话里发过的；私密对话的内容不带到别的对话。
  const recalled = useRef<Recall>(null), recentSent = useRef<string[]>([]);
  function recallMessage(direction: "up" | "down") {
    const entries = recallEntries(detail ? [...detail.messages.filter(message => message.role === "user").map(message => message.text), ...queued.map(item => item.text)] : inPrivatePage ? [] : recentSent.current);
    const next = recall(entries, recalled.current, draft, direction);
    if (!next) return false;
    recalled.current = next.state; setDraft(next.text);
    return true;
  }

  /** 普通对话将变为私密对话时先询问，返回 true 表示已弹出确认。进行中的任务不接受私密消息，由服务端说明。 */
  function askBeforeMarking(after: () => void): boolean {
    if (!detail || runId || detail.conversation.private || markAccepted.current === detail.conversation.id) return false;
    setMarking({ after });
    return true;
  }
  async function send(text = draft) {
    // 附件只随输入框里的消息发送（不随卡片上的快捷回答）；只有附件没有文字时补一句说明。
    const withFiles = text === draft && attachments.items.length > 0;
    let message = text.trim() || (withFiles ? "请查看这些附件" : "");
    if (!message || sending || revising) return;
    if (runId && knowledge?.question?.count) { toast.info("片段引用需要新的一轮，请等待当前任务完成"); return; }
    if (knowledge?.only && !privateChat && !inPrivatePage && (withFiles || pageImport || draftKeys.length)) {
      toast.info("仅依据知识库时请移除附件、网页快照和其他文件引用"); return;
    }
    if (runId && pageImport && text === draft) { toast.info("页面快照请等这一轮结束后再发送"); return; }
    if (withFiles && attachments.pending) { toast.error("附件还在上传或生成预览图，请稍候"); return; }
    if (withFiles && attachments.failed) { toast.error("有附件上传失败，请重试或移除后再发送"); return; }
    if (pageImport && !pageImport.pages) { toast.error(pageImport.error || "页面快照还在接收，请稍候"); return; }
    if (!config.notice_ack) return;
    const mentions = text === draft ? draftKeys : [];
    if (mentions.length > MENTION_LIMIT) { toast.error(`每条消息最多引用 ${MENTION_LIMIT} 项`); return; }
    if (text === draft && extraKeys.length) {
      message = extraKeys.map(key => "@" + display(key)).join(" ") + "\n" + message;
      if (message.length > DRAFT_LIMIT) { toast.error("引用路径和消息合计过长，请减少引用或缩短消息"); return; }
    }
    // 涉及私密空间的消息（私密对话、私密位置或引用私密文件）：先解锁并确认私密说明（§37.1）。
    if (detail?.conversation.private || api.isPrivatePath(locationKey) || mentions.some(api.isPrivatePath)) {
      const reason = !unlocked ? "locked" : !(config.private_notice_ack || privateAcked.current) ? "notice" : null;
      if (reason) { setUnlockPrompt({ reason, notice: true, title: "这条消息涉及私密空间", after: () => void sendRef.current(text) }); return; }
      if (askBeforeMarking(() => void sendRef.current(text))) return;
    }
    setSending(true);
    const version = selection.current;
    const sender = clientContext.current.client, bindRun = sender?.captureRun?.();
    const environment = { ...assistantEnvironment(), ...sender?.environment };
    if (privateChat || inPrivatePage) delete environment.knowledge_only;
    try {
      // 引用超出作用域时，扩大到作用域与所有引用的公共上级目录（界面已提示，属于用户发送的操作）；私密引用不影响作用域。
      const normalMentions = mentions.filter(key => !api.isPrivatePath(key));
      const baseScope = chosenScope ?? (detail ? detail.conversation.scope.replace(/^\//, "") : normalLocation);
      const target = normalMentions.some(key => !key.startsWith(baseScope)) ? commonFolder([baseScope || "/", ...normalMentions].filter(key => key !== "/")) : chosenScope;
      let current = detail;
      if (!current) {
        current = await ai.createConversation(api.isPrivatePath(locationKey) ? locationKey : target ?? normalLocation, modelId, config.full_access ? pendingMode : "approval");
        if (version !== selection.current) return;
        setDetail(current);
        loadConversations();
      }
      let snapshotId: string | undefined;
      if (importedPages && text === draft) {
        snapshotId = (await ai.uploadSnapshot(current.conversation.id, importedPages)).snapshot_id;
      }
      const result = await ai.sendMessage(current.conversation.id, { text: message, model_id: modelId ?? undefined, location: locationKey, view: location.view,
        ...(current === detail && target !== null ? { scope: "path" as const, scope_path: display(target) } : {}),
        mentions: mentions.length ? mentions.map(display) : undefined, attachments: withFiles ? attachments.ids : undefined,
        snapshot_id: snapshotId, environment,
        ...(runId ? { steer: true } : {}) });
      if (!result.queued) {
        bindRun?.(result.run_id);
        knowledge?.onClearQuestion?.();
      }
      if (!current.conversation.private && !privateChat && !inPrivatePage && !mentions.some(api.isPrivatePath)) recentSent.current = [...recentSent.current.slice(-49), message];
      if (version !== selection.current) return;
      if (result.queued) {
        // 排进正在进行的任务：当前这一步结束后交给助手，在此之前可以撤回。
        const id = result.queued;
        const files = withFiles ? attachments.take() : [];
        setQueued(current => [...current.filter(item => item.id !== id), { id, text: message, files }]);
        setDraft(""); setScopeTarget(scopeTarget === HERE ? HERE : null); mention.reset(); setReferences([]);
        return;
      }
      if (snapshotId) onPageImportDone?.();
      // 「跟随当前位置」是持续的选择（新对话默认如此），发送后保留；其他临时选择随这条消息生效后清除。
      const following = scopeTarget === HERE || (!detail && scopeTarget === null);
      setDraft(""); setScopeTarget(following ? HERE : null); mention.reset(); setReferences([]);
      if (withFiles) attachments.clear();
      const fresh = await ai.conversation(current.conversation.id).catch(() => null);
      if (version !== selection.current) return;
      if (fresh) setDetail(value => refreshDetail(value, fresh));
      follow(result.run_id);
      window.requestAnimationFrame(() => scrollToEnd(true));
    } catch (reason) {
      if (ai.isPrivateLocked(reason)) setUnlockPrompt({ reason: "locked", notice: true, title: "这条消息涉及私密空间", after: () => void sendRef.current(text) });
      else toast.error(api.errorMessage(reason, "发送失败，请稍后重试"));
    }
    finally { setSending(false); }
  }
  // 解锁后的续发要用最新的状态（已解锁、已确认说明）。
  const sendRef = useRef(send);
  sendRef.current = send;
  const privateAcked = useRef(false);

  // 停止要等正在执行的工具返回：点击后按钮显示「正在停止」，本轮结束（runId 变化）后自然恢复。
  const [stopping, setStopping] = useState<string | null>(null);
  async function stop() {
    if (!runId || stopping === runId) return;
    cancelBrowserCalls();
    setStopping(runId);
    try { await ai.stopRun(runId); } catch (reason) { setStopping(null); toast.error(api.errorMessage(reason, "停止失败，请稍后重试")); }
  }

  async function reviseRequest(request: ReviewRequest, text: string) {
    if (!detail || sending || revising || revisionPrompt) throw new Error("请等待当前请求处理完成");
    const conversation = detail.conversation.id, version = selection.current;
    const title = request.kind === "http" ? `${request.approval.request.method} ${request.approval.request.url}`
      : request.kind === "question" ? request.question : request.action.payload?.title ?? "当前操作";
    const prompt = `调整刚才的请求：\n${title}\n\n暂不执行原方案。\n${text}`;
    // 决定或停止失败时，文字仍在输入框中，用户可以继续编辑和重试。
    setDraft(prompt);
    setReferences([]);
    setRevising(true);
    try {
      let active = runId;
      if (request.kind === "action") await ai.rejectAction(request.id);
      else if (request.kind === "scope") {
        const result = await ai.decideScope(request.id, false);
        if (result.run_id) {
          active = result.run_id;
          if (version === selection.current) follow(result.run_id);
        }
      }
      // 操作结束可能刚好自动创建了后续运行；拒绝旧请求后再核对，补充要求不能与它同时执行。
      if (request.kind === "action") active = (await ai.conversation(conversation)).active_run ?? active;
      if (active) await ai.stopRun(active);
      if (request.kind === "http") decideHttp(request.id, "rejected");
      if (version !== selection.current) return;
      setRevisionPrompt({ conversation, version, text: prompt });
      reloadDetail();
    } finally {
      setRevising(false);
    }
  }

  // 等待旧运行结束后再发送补充，避免仍在执行的工具或迟到的 SSE 覆盖新运行。
  useEffect(() => {
    if (!revisionPrompt) return;
    if (!open || revisionPrompt.version !== selection.current || revisionPrompt.conversation !== currentId) { setRevisionPrompt(null); return; }
    if (runId || sending || revising) return;
    const text = revisionPrompt.text;
    setRevisionPrompt(null);
    void send(text);
  }, [revisionPrompt, runId, sending, revising, currentId, open]);

  /** 从某条用户消息重新回答：之后还有其他轮次时先确认，因为它们会被丢弃。 */
  function retryFrom(seq: number) {
    if (!detail || runId || sending) return;
    const later = detail.messages.filter(message => message.role === "user" && message.seq > seq).length;
    if (later) setRetrying({ seq, later }); else void retry(seq);
  }
  async function retry(seq: number) {
    if (!detail || runId || sending) return;
    if (inPrivatePage && askBeforeMarking(() => void retryRef.current(seq))) return;
    setSending(true);
    const version = ++selection.current, id = detail.conversation.id;
    const bindRun = clientContext.current.client?.captureRun?.();
    try {
      const environment = { ...assistantEnvironment(), ...clientContext.current.client?.environment };
      if (privateChat || inPrivatePage) delete environment.knowledge_only;
      const result = await ai.retryMessage(id, { seq, model_id: modelId ?? undefined, location: locationKey, view: location.view, environment });
      bindRun?.(result.run_id);
      if (version !== selection.current) return;
      const fresh = await ai.conversation(id).catch(() => null);
      if (version !== selection.current) return;
      if (fresh) setDetail(fresh);
      follow(result.run_id);
      window.requestAnimationFrame(() => scrollToEnd(true));
    } catch (reason) { toast.error(api.errorMessage(reason, "重新生成失败，请稍后重试")); }
    finally { setSending(false); }
  }
  const retryRef = useRef(retry);
  retryRef.current = retry;

  async function decideScope(actionId: string, approve: boolean) {
    try {
      const result = await ai.decideScope(actionId, approve);
      const fresh = await ai.conversation(detail!.conversation.id);
      setDetail(value => value?.conversation.id === fresh.conversation.id ? refreshDetail(value, fresh) : value);
      if (result.run_id) follow(result.run_id);
    } catch (reason) { toast.error(api.errorMessage(reason, "操作没有完成，请稍后重试")); }
  }

  async function acknowledge() {
    try { await ai.acknowledgeNotice(); onConfigChanged(); }
    catch (reason) { toast.error(api.errorMessage(reason, "操作没有完成，请稍后重试")); }
  }

  // 访问模式：新对话先记在本地，创建时提交；已有对话立即保存。切换到完全访问前确认一次说明。
  const accessMode: ai.AccessMode = detail ? detail.conversation.access_mode : pendingMode;
  async function chooseMode(next: ai.AccessMode, confirmed = false) {
    if (next === accessMode) return;
    if (next === "full" && !confirmed && localStorage.getItem(FULL_ACK_KEY) !== "1") { setFullPrompt(true); return; }
    if (!detail) { setPendingMode(next); return; }
    try {
      await ai.updateConversation(detail.conversation.id, { access_mode: next });
      const fresh = await ai.conversation(detail.conversation.id);
      setDetail(value => value?.conversation.id === fresh.conversation.id ? refreshDetail(value, fresh) : value);
      window.requestAnimationFrame(() => scrollToEnd(true));
    } catch (reason) { toast.error(api.errorMessage(reason, "切换访问模式失败，请稍后重试")); }
  }

  const reloadDetail = useCallback(() => {
    const version = selection.current;
    setDetail(current => {
      if (current) void ai.conversation(current.conversation.id).then(fresh => {
        if (version !== selection.current) return;
        setDetail(value => value?.conversation.id === fresh.conversation.id ? refreshDetail(value, fresh) : value);
        if (fresh.active_run && followedRun.current !== fresh.active_run) follow(fresh.active_run);
      }).catch(() => undefined);
      return current;
    });
  }, [follow]);

  // 文件操作（改名、移动、删除等）执行完后通知文件页刷新：确认后执行与完全访问下自动执行的都在这里收到终态。
  // 刚打开对话时已有的终态只记录不通知。
  const actionStates = useRef<{ conversation: string; states: Map<string, string> } | null>(null);
  useEffect(() => {
    if (!detail) return;
    const id = detail.conversation.id;
    const known = actionStates.current?.conversation === id ? actionStates.current.states : null;
    const states = new Map(detail.actions.map(action => [action.id, action.status] as const));
    actionStates.current = { conversation: id, states };
    if (!known) return;
    const changed = detail.actions.some(action => FILE_ACTION_KINDS.has(action.kind) && !ACTIVE_ACTION.has(action.status)
      && action.status !== "rejected" && action.status !== "expired" && known.get(action.id) !== action.status);
    if (changed) window.dispatchEvent(new CustomEvent("tessera:files-added", { detail: { folders: [], all: true } }));
    // 保存了歌词或字幕：已打开的播放器重新读取同名文件。
    for (const action of detail.actions) {
      if (action.kind === "save_attachment" && !ACTIVE_ACTION.has(action.status) && known.get(action.id) !== action.status && ACTIVE_ACTION.has(known.get(action.id) ?? "pending")) reloadDetail();
      if (action.kind === "subtitle" && !ACTIVE_ACTION.has(action.status) && known.get(action.id) !== action.status && action.result?.ok) followSubtitleJobs();
      if (action.kind === "playlist" && !ACTIVE_ACTION.has(action.status) && known.get(action.id) !== action.status) playlistsChanged();
      if (action.kind !== "media" || ACTIVE_ACTION.has(action.status) || known.get(action.id) === action.status || !action.result?.ok) continue;
      for (const path of new Set((action.payload?.samples ?? []).filter(item => item.want !== "cover").map(item => item.path ?? ""))) if (path) api.announceMediaAssets(path);
    }
  }, [detail]);

  // 操作独立于模型运行，确认后需要同步真实终态并接上服务端自动创建的后续运行。
  // 同时重试缺失的操作详情，避免一次网络失败让确认请求一直不可见。
  const syncingActions = Boolean(detail && (detail.actions.some(action => ["pending", "confirmed", "running", "undoing"].includes(action.status))
    || detail.messages.some(message => {
      const event = message.event;
      return (event?.type === "action" || event?.type === "scope_request") && !detail.actions.some(action => action.id === event.action_id);
    })));
  useEffect(() => {
    if (!open || !currentId || !syncingActions) return;
    let disposed = false, pending = false;
    const version = selection.current;
    const sync = async () => {
      if (disposed || pending || document.hidden) return;
      pending = true;
      try {
        const fresh = await ai.conversation(currentId);
        if (disposed || version !== selection.current) return;
        setDetail(value => value?.conversation.id === currentId ? refreshDetail(value, fresh) : value);
        if (fresh.active_run && followedRun.current !== fresh.active_run) follow(fresh.active_run);
      } catch { /* 临时网络错误由下一轮同步重试，不丢弃已有请求。 */ }
      finally { pending = false; }
    };
    const timer = window.setInterval(() => void sync(), 2000);
    void sync();
    return () => { disposed = true; window.clearInterval(timer); };
  }, [open, currentId, syncingActions, follow]);

  function focusArea(event: ReactPointerEvent<HTMLElement>) {
    const target = event.target as Element;
    if (!event.currentTarget.contains(target) || isShortcutControl(target) || target.closest("button, a, summary, [role='button'], [role='separator']")) return;
    // 点击消息或标题后让快捷键仍归助手处理，同时保留原生选中文字。
    event.currentTarget.focus({ preventScroll: true });
  }
  function onKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    const target = event.target as Element;
    if (open && !event.defaultPrevented && !event.nativeEvent.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && !isShortcutControl(target)
      && !document.querySelector(".modal-backdrop:not(.is-minimized), .menu") && (event.key === "?" || !event.shiftKey && ["/", "h"].includes(event.key.toLowerCase()))) {
      event.preventDefault(); event.stopPropagation();
      if (event.repeat) return;
      if (event.key === "?") setShortcutsOpen(true);
      else if (event.key === "/") { setHistory(false); window.setTimeout(() => input.current?.focus(), 0); }
      else {
        const side = page ? event.currentTarget.querySelector<HTMLElement>(".assistant-page-side") : null;
        if (side && getComputedStyle(side).display !== "none") side.querySelector<HTMLElement>("input, button, [tabindex='0']")?.focus();
        else { setHistory(value => !value); if (!history) loadConversations(); }
      }
      return;
    }
  }
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Esc 只隐藏抽屉，不停止运行；全页对话不绑定停止快捷键。
  // 抽屉打开时 Esc 优先交给抽屉：在 window 捕获阶段处理，先于文件页（清除选择）、预览窗口与其他弹窗的 Esc。
  // 只在这些情况下让行：焦点在某个弹窗或菜单里（由它自己关闭）、抽屉自己打开的对话框还在、@ 候选列表打开（先关闭候选）、输入法组字中。
  const mentionOpen = useRef(false);
  mentionOpen.current = mention.open;
  useEffect(() => {
    if (!open || page) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat) return;
      const target = event.target as Element | null;
      if (target?.closest?.(".menu, .modal-backdrop:not(.is-minimized) .modal, .command-palette")) return;
      if (document.querySelector(".menu, .modal-backdrop:not(.is-minimized) .assistant-dialog") || mentionOpen.current) return;
      event.preventDefault(); event.stopPropagation();
      const planToggle = target?.closest?.(".assistant-plan-bar")?.querySelector<HTMLButtonElement>('.assistant-plan-trigger[aria-expanded="true"]');
      if (planToggle) { planToggle.click(); planToggle.focus({ preventScroll: true }); return; }
      closeRef.current();
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [open, page]);
  // ⌘/Ctrl+Shift+O 新对话（输入控件中也生效，因为带修饰键）。
  useEffect(() => {
    if (!open) return;
    const handler = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && !event.isComposing && (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "o") {
        if (document.querySelector(".modal-backdrop:not(.is-minimized), .menu")) return;
        event.preventDefault();
        if (!event.repeat) newConversation();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [open]);

  function startResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (endResize.current || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault(); event.stopPropagation();
    const handle = event.currentTarget;
    const { pointerId, clientX: startX } = event;
    const startWidth = actualWidth;
    let nextWidth = startWidth;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const finish = (commit: boolean) => {
      endResize.current = null;
      controller.abort();
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      setDragWidth(null);
      if (commit && nextWidth !== startWidth) saveWidth(nextWidth);
    };
    endResize.current = finish;
    // 指针移出浮层边缘时，仍在窗口捕获阶段接收移动和松开事件。
    window.addEventListener("pointermove", next => {
      if (next.pointerId !== pointerId) return;
      if (next.pointerType === "mouse" && !(next.buttons & 1)) { finish(true); return; }
      nextWidth = boundWidth(startWidth + startX - next.clientX, boundWidth(portal?.clientWidth ?? window.innerWidth - 32));
      setDragWidth(nextWidth);
    }, options);
    window.addEventListener("pointerup", next => { if (next.pointerId === pointerId) finish(true); }, options);
    window.addEventListener("pointercancel", next => { if (next.pointerId === pointerId) finish(false); }, options);
    window.addEventListener("blur", () => finish(true), { signal: controller.signal });
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(pointerId);
    setDragWidth(startWidth);
  }
  function saveWidth(value: number) {
    const next = boundWidth(value, boundWidth(portal?.clientWidth ?? window.innerWidth - 32));
    setWidth(next); localStorage.setItem(WIDTH_KEY, String(next));
  }

  const conversationScope = detail?.conversation.scope ?? display(normalLocation);
  const currentLocation = display(normalLocation);
  const effectiveScope = chosenScope !== null ? display(chosenScope) : conversationScope;
  const scopeKey = effectiveScope.replace(/^\//, "");
  // 作用域只约束普通文件；私密引用另行要求解锁。
  const normalMentions = draftKeys.filter(key => !api.isPrivatePath(key));
  const outside = normalMentions.some(key => !key.startsWith(scopeKey));
  const expandedScope = outside ? display(commonFolder([scopeKey, ...normalMentions].filter(Boolean))) : null;
  const usage = config.usage;
  const usageRatio = usage.limit ? usage.today / usage.limit : 0;
  const context = detail?.context ?? null;
  const selectedModel = config.models.find(model => model.id === modelId);
  const contextWindow = selectedModel ? selectedModel.context_window || 32000 : context?.window || 32000;
  const contextRatio = context ? context.used / Math.max(1, contextWindow) : 0;
  const exhausted = Boolean(usage.limit && usage.today >= usage.limit);

  const canSee = selectedModel?.capabilities?.vision === true;
  // 附件保存在系统区域，与私密文件无关，任何对话都可以添加（§37.4）。
  const canAttach = config.notice_ack && !exhausted;
  const addFiles = (files: File[], pasted = false) => { if (!canAttach || !files.length) return false; attachments.add(files, pasted); return true; };
  /** 粘贴的长文超过单条消息上限：能加附件时整段转为文本附件（助手按附件读取全文），否则只插入放得下的部分并说明。 */
  const pasteOverflow = (text: string, room: number) => {
    if (canAttach && attachments.items.length < MAX_ATTACHMENTS) {
      const name = `粘贴的文字 ${attachments.items.length + 1}.txt`;
      addFiles([new File([text], name, { type: "text/plain" })]);
      toast.info(`粘贴的文字有 ${text.length.toLocaleString()} 个字符，超过单条消息的 ${DRAFT_LIMIT.toLocaleString()} 字上限，已作为附件「${name}」添加`);
      return "";
    }
    toast.error(room > 0 ? `单条消息最多 ${DRAFT_LIMIT.toLocaleString()} 个字符，只粘贴了前 ${room.toLocaleString()} 个` : `单条消息最多 ${DRAFT_LIMIT.toLocaleString()} 个字符，输入框已满`);
    return text.slice(0, room);
  };
  const hasFiles = (event: ReactDragEvent) => [...event.dataTransfer.types].includes("Files");
  const dropProps = {
    onDragEnter: (event: ReactDragEvent) => { if (!canAttach || !hasFiles(event)) return; event.preventDefault(); dragDepth.current++; setDragging(true); },
    onDragOver: (event: ReactDragEvent) => { if (!canAttach || !hasFiles(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = "copy"; },
    onDragLeave: () => { if (dragDepth.current > 0 && --dragDepth.current === 0) setDragging(false); },
    onDrop: (event: ReactDragEvent) => { if (!canAttach || !hasFiles(event)) return; event.preventDefault(); dragDepth.current = 0; setDragging(false);
      addFiles([...event.dataTransfer.files]); input.current?.focus(); },
  };
  const dropOverlay = dragging && <div className="assistant-drop" aria-hidden="true"><span><Icon name="paperclip" size={22} />松开以添加为附件</span></div>;
  // 卡片选择完成后继续对话；引用保持不变，避免每次输入都重绘消息。
  const [reply] = useState(() => (text: string) => void sendRef.current(text));
  const modelLabel = (id: number | null | undefined) => config.models.find(model => model.id === id)?.label ?? "文件助手";
  // 下载对话的明文留痕；涉及私密的对话锁定时先解锁，解锁后自动继续下载。
  async function exportConversation(item: ai.Conversation, format: ai.ExportFormat) {
    try {
      const file = await ai.exportConversation(item.id, format);
      const url = URL.createObjectURL(file);
      downloadFile(url, file.name);
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (reason) {
      if (ai.isPrivateLocked(reason)) setUnlockPrompt({ reason: "locked", title: "下载私密对话需要先解锁", after: () => void exportConversation(item, format) });
      else toast.error(api.errorMessage(reason, "对话下载失败，请稍后重试"));
    }
  }
  const historyList = <ConversationList onExport={(item, format) => void exportConversation(item, format)} archived={archived} onArchiveView={setArchived} more={historyCursor !== null} loadingMore={historyBusy} onMore={() => void moreConversations()} items={conversations} current={currentId} onOpen={id => void openConversation(id)} onChanged={(deleted) => {
    loadConversations(); if (deleted && deleted === currentId) newConversation(); else reloadDetail();
  }} />;
  const header = <header className="assistant-header">
    <IconButton className={page ? "assistant-mobile-history" : undefined} icon={compactHistory ? "arrowLeft" : "history"} label={compactHistory ? "返回对话" : "对话历史"} shortcut="H" active={history && !compactHistory} onClick={() => { setHistory(value => !value); if (!history) loadConversations(); }} />
    {/* 抽屉顶部的标识保持静止：运行状态由消息头像与输入框上的进度表现，顶部不再跟着动。 */}
    <span className="assistant-brand-mark" aria-hidden="true"><AssistantMark size={28} /></span>
    {compactHistory ? <div className="assistant-title"><strong>对话历史</strong></div> :
      <div className="assistant-title"><strong>{privateChat && <span className="assistant-private-tag" title="这个对话涉及私密空间，锁定后需要解锁才能查看"><Icon name="lock" size={11} />私密</span>}{detail?.conversation.title || (privateChat ? "私密对话" : "文件助手")}</strong>
        <small>{accessMode === "full" && <span className="assistant-full-tag"><Icon name="zap" size={11} />完全访问</span>}{detail ? (privateChat ? `私密空间 · ${conversationScope}` : scopeText(conversationScope)) : <span className="assistant-title-intro">查找、整理，让文件井井有条</span>}</small></div>}
    <IconButton icon="plus" label="新对话" shortcut="Mod+Shift+O" onClick={newConversation} />
    <IconButton className="assistant-keyboard-help" icon="keyboard" label="键盘快捷键" shortcut="?" onClick={() => setShortcutsOpen(true)} />
    {!page && onOpenPage && <IconButton icon="maximize" label="在全页打开" onClick={() => onOpenPage(currentId)} />}
    {!page && <IconButton icon="x" label="关闭" shortcut="Mod+J" onClick={onClose} />}
  </header>;
  const plan = detail && !loading && config.notice_ack ? latestPlan(detail.messages) : null;
  const body = <>
    {plan && <PlanBar key={`${currentId}:${plan.id ?? "legacy"}`} plan={plan} running={Boolean(runId)}
      onContinue={() => void send("继续当前计划，从尚未完成的步骤继续，先核对已有结果，避免重复执行。")} />}
    <div className="assistant-scroll-area"><div className="assistant-thread" ref={scroller} role="log" aria-live="polite" aria-relevant="additions" aria-busy={Boolean(live?.streaming) || undefined}
      onScroll={event => { const node = event.currentTarget; const bottom = node.scrollHeight - node.scrollTop - node.clientHeight < 40; setAtBottom(bottom); if (bottom) setUnseen(false); }}>
      <div className="assistant-thread-inner">
        {config.notice_ack && !loading && detail?.before_seq && <Button variant="ghost" loading={earlierBusy} onClick={() => void loadEarlier()}>加载更早消息</Button>}
        {!config.notice_ack ? <NoticeCard notice={config.notice} retention={config.retention_days} onAccept={() => void acknowledge()} />
          : loading ? <SkeletonRows rows={4} />
          : !detail ? <Welcome knowledge={privateChat || inPrivatePage ? undefined : knowledge} location={effectiveScope} view={location.view} privateSpace={inPrivatePage} compact={compactWelcome} onPick={text=>{
            if (knowledge?.selected.length && !inPrivatePage) appendSuggestion(text);
            else { setDraft(text); input.current?.focus(); }
          }} />
          : <PathOpenContext.Provider value={pathActions}><AssistantReplyContext.Provider value={reply}>
            <Thread detail={detail} live={live} liveModel={selectedModel?.label} modelLabel={modelLabel} runId={runId} httpApprovals={httpApprovals}
              onRetry={retryFrom} onReview={focusReview} onActionChanged={reloadDetail} onFilesChanged={onFilesChanged} />
          </AssistantReplyContext.Provider></PathOpenContext.Provider>}
        {reconnecting && <p className="ai-notice" role="status"><Icon name="refresh" size={14} /><span>重新连接中…</span></p>}
      </div>
    </div>
    {unseen && <button type="button" className="assistant-unseen" onClick={() => scrollToEnd(true)}><Icon name="chevronDown" size={14} />有新消息</button>}</div>
    <div className="assistant-composer">
      {detail && !loading && config.notice_ack && <ReviewQueue key={currentId} detail={detail} httpApprovals={httpApprovals} runId={runId} focus={reviewFocus}
        onHttpDecision={decideHttp} onAnswer={send} onFeedback={reviseRequest} onScope={(id, approve) => void decideScope(id, approve)}
        onActionChanged={reloadDetail} onFilesChanged={onFilesChanged} />}
      {pageImport && <SnapshotChip value={pageImport} onRemove={() => onPageImportDone?.()} />}
      {config.notice_ack && !loading && (extraKeys.length > 0 || candidates.length > 0 || tooMany) &&
        <div className="assistant-references" role="group" aria-label="本条消息的文件引用">
          {extraKeys.map(key => <span key={key} className="assistant-reference">
            <button type="button" title={display(key)} aria-haspopup="menu" onClick={event => { const rect = event.currentTarget.getBoundingClientRect();
              setPathMenuAt({ path: display(key), x: rect.left, y: rect.bottom + 4, remove: () => dropReferences([key]) }); }}>
              <Icon name={api.isPrivatePath(key) ? "lock" : key.endsWith("/") ? "folder" : "file"} size={13} /><span>{key.split("/").filter(Boolean).pop()}</span></button>
            <button type="button" className="is-remove" disabled={sending} aria-label={`移除引用 ${display(key)}`} title="移除引用"
              onClick={() => dropReferences([key])}><Icon name="x" size={12} /></button>
          </span>)}
          {(candidates.length > 0 || tooMany) && <span className="assistant-reference is-add"><button type="button" disabled={sending || revising || exhausted || !!revisionPrompt}
            title={tooMany ? "每条消息最多引用 20 项" : candidates.map(display).join("\n")} onClick={referenceSelection}>
            <Icon name="plus" size={13} /><span>引用所选 · {tooMany ? selectedCount : candidates.length} 项</span>
          </button>
            <button type="button" className="is-remove" aria-label="不引用所选" title="不引用所选"
              onClick={() => dropReferences(tooMany ? offered.map(item => item.key) : candidates)}><Icon name="x" size={12} /></button>
          </span>}
        </div>}
      {queued.length > 0 && <ul className="assistant-queue" aria-label="排队中的补充">{queued.map(item => <li key={item.id}>
        <Icon name="arrowUp" size={13} /><span title={item.text}>{item.text}</span>
        <small>{item.files.length ? `${item.files.length} 个附件 · ` : ""}这一步完成后处理</small>
        <button type="button" onClick={() => void withdraw(item)}>撤回</button></li>)}</ul>}
      {pathMenuAt && <ContextMenu label="引用的操作" x={pathMenuAt.x} y={pathMenuAt.y} onClose={() => setPathMenuAt(null)}
        items={[...pathMenu(pathMenuAt.path, pathActions), { label: "移除引用", icon: "x", divider: true, onSelect: pathMenuAt.remove }]} />}
      {mention.menu}

      <div className={`assistant-compose-box${runId ? " is-running" : ""}`}>
      {config.notice_ack && !privateChat && !inPrivatePage && (knowledge || indexAccess !== undefined) && <div className="assistant-sources">
        {knowledge && <KnowledgeBar {...knowledge} suggestions={detail && !runId && knowledge.selected.length
          ? knowledgeStarters(knowledge).map(({title,icon,text,description})=>({label:title,icon,description,onSelect:()=>appendSuggestion(text)}))
          : undefined}/>}
        {knowledge?.selected.length && config.knowledge_only ? <button type="button" className="assistant-local-search" aria-pressed={!!knowledge.only}
          disabled={!!runId} title="只查所选知识库，回答必须引用可核验的正文，资料不足时会说明。开着时不能画图、整理文件或上网。" onClick={()=>knowledge.onOnly?.(!knowledge.only)}>仅依据知识库</button> : null}
        {!!knowledge?.question?.count && <button className="assistant-local-search" type="button" title="取消本轮片段引用" onClick={knowledge.onClearQuestion}>{knowledge.question.count} 段引用 ×</button>}
        {!knowledge?.only && indexAccess !== undefined && <button type="button" className="assistant-local-search" aria-pressed={indexAccess} onClick={() => onIndexAccess?.(!indexAccess)}
          title={`按歌词、台词、正文、图片文字和画面查找这台电脑上已分析的文件，匹配的片段会发送给模型。\n${accessMode === "full" ? "完全访问：查询时不再询问" : "每个对话第一次查询时询问"}`}>
          <span className="assistant-local-glyph"><Icon name="searchLocal" size={16} /></span><span>查询本机内容</span></button>}
      </div>}
        <div className="assistant-context-row">
          {inPrivatePage && !detail ? <span className="assistant-scope is-private" title="在私密空间发起的对话可以处理私密文件；锁定后需要解锁才能查看">
            <span className="assistant-scope-trigger"><Icon name="lock" size={14} /><span className="assistant-scope-label">私密空间</span></span></span>
          : <ScopeChip scope={effectiveScope} conversationScope={detail ? conversationScope : null} location={currentLocation}
            privateView={location.view === "private" && !inPrivatePage} changed={scopeTarget !== null} following={scopeTarget === HERE || (!detail && scopeTarget === null)} onChoose={setScopeTarget} />}
          <ModeChip mode={accessMode} allowed={config.full_access} onChoose={next => void chooseMode(next)} />
        </div>
        {expandedScope && <p className="assistant-mention-hint"><Icon name="info" size={12} />引用的文件不在 {effectiveScope} 内，发送后助手可访问的范围会扩大到 {expandedScope}</p>}
        {willMark && <p className="assistant-mention-hint"><Icon name="lock" size={12} />{detail ? "发送后，这个对话会一直标记为私密" : "这会是一个私密对话"}{canDraw ? "，不能使用 AI 绘图" : ""}</p>}
        <AttachmentTray attachments={attachments} canSee={canSee} />
        {/* 输入框即时渲染 Markdown、@ 引用胶囊、链接与列表；内容仍是 Markdown 纯文本。 */}
        <AssistantComposer ref={input} value={draft} onChange={setDraft} onSubmit={() => void send()} maxLength={DRAFT_LIMIT}
          onMention={(path, x, y, remove) => setPathMenuAt({ path, x, y, remove })}
          placeholder={!config.notice_ack ? "请先阅读上方说明" : runId ? "补充要求，助手会在下一步处理" : exhausted ? "今日额度已用完，明天 0 点后重置" : (composerPlaceholder ?? "想找什么，或想怎样整理？输入 @ 引用文件，支持 Markdown")}
          disabled={!config.notice_ack || exhausted || revising || Boolean(revisionPrompt)} mentions={mention.known.map(item => display(item.key))}
          onToken={mention.setToken} onKey={mention.onKey} onRecall={recallMessage} onPasteFiles={files => addFiles(files, true)} onPasteOverflow={pasteOverflow} />
        <div className="assistant-controls">
          <Menu label="选择模型" align="start" className="assistant-model" items={sortModels(config.models).map(model => ({ label: model.label,
            description: [model.channel_name ?? "模型渠道", model.capabilities?.reasoning ? "推理" : "", model.capabilities?.vision ? "识图" : "",
              model.context_window ? `${Math.round(model.context_window / 1000)}K 上下文` : "", model.id === config.default_model ? "默认" : ""].filter(Boolean).join(" · "),
            icon: model.capabilities?.reasoning ? "brain" : "server", checked: model.id === modelId,
            onSelect: () => setModelId(model.id) }))}>
            <Icon name={selectedModel?.capabilities?.reasoning ? "brain" : "server"} size={14} /><span title={selectedModel?.label}>{selectedModel?.label ?? "选择模型"}</span><Icon name="chevronDown" size={12} />
          </Menu>
          <button type="button" className="assistant-capability-button" onClick={() => setCapabilities(true)} aria-label="能力" title="查看助手能力"><Icon name="sparkle" size={14} /><span aria-hidden="true">能力</span></button>
          {canAttach && <button type="button" className="assistant-attach-button" onClick={() => filePicker.current?.click()} aria-label="添加附件"
            title={`添加附件（也可以粘贴或拖入），随对话保存${canSee ? "；图片会发给模型识别" : ""}`}><Icon name="paperclip" size={15} /></button>}
          <input ref={filePicker} type="file" multiple hidden onChange={event => { addFiles([...(event.target.files ?? [])]); event.target.value = ""; input.current?.focus(); }} />
          <span className="assistant-enter-hint">@ 引用 · Enter 发送 · Shift+Enter 换行</span>
          <span className="assistant-send-group">
          {runId && <button type="button" className="assistant-send is-stop" aria-label={stopping === runId ? "正在停止" : "停止"} disabled={stopping === runId}
            title={stopping === runId ? "正在停止，等当前步骤结束" : "停止当前任务"} onClick={() => void stop()}>
            {stopping === runId ? <span className="spinner" aria-hidden="true" /> : <Icon name="stop" size={14} />}</button>}
          {(!runId || draft.trim() || attachments.items.length > 0) && <button type="button" className="assistant-send" aria-label={runId ? "补充" : "发送"} aria-keyshortcuts="Enter Meta+Enter Control+Enter" disabled={(!draft.trim() && !attachments.items.length) || attachments.pending || sending || revising || Boolean(revisionPrompt) || !config.notice_ack || exhausted || Boolean(pageImport && !pageImport.pages)}
              title={attachments.pending ? "附件处理中" : runId ? "补充给正在进行的任务（Enter）" : `发送（Enter 或 ${shortcutLabel("Mod+Enter")}）`} onClick={() => void send()}>
              {sending ? <span className="spinner" aria-hidden="true" /> : <Icon name="arrowUp" size={18} />}</button>}
          </span>
        </div>
      </div>
      <div className={`assistant-footnote${usageRatio >= 0.8 ? " tone-warning" : ""}`}>
        <span className="assistant-footnote-meters">
          <span className={usage.limit ? undefined : "is-unlimited"} title={usage.limit ? `今日所有模型请求累计 ${usage.today.toLocaleString("zh-CN")} / ${usage.limit.toLocaleString("zh-CN")} token，明天 0 点恢复；与模型上下文容量独立。` : "今日累计 token 不限额；每轮累计预算由管理员单独配置。"}>{usage.limit ? `今日额度 ${Math.min(100, Math.round(usageRatio * 100))}%` : "今日不限额"}</span>
          {context && <span className={contextRatio >= 0.8 ? "tone-warning" : undefined}
            title={`最近一次请求约 ${context.used.toLocaleString("zh-CN")} / ${contextWindow.toLocaleString("zh-CN")} token（所选模型）。包含提示词、工具和历史内容，接近上限时自动压缩历史；与每日额度、每轮累计预算独立。`}>
            模型上下文 {Math.min(100, Math.round(contextRatio * 100))}%{contextRatio >= 0.8 ? " · 接近容量上限" : ""}</span>}
          {/* 接近上限时给出下一步：较早的内容会被自动压缩成摘要，换个话题时新开对话更省额度也更准确。 */}
          {context && contextRatio >= 0.8 && !runId && <button type="button" className="assistant-footnote-action" onClick={newConversation}
            title="较早的内容会被自动压缩成摘要；换个话题时新开对话更准确">新对话</button>}
        </span>
        <span className="assistant-footnote-mode">{accessMode === "full" ? <><Icon name="zap" size={11} />普通修改自动执行，结果记入对话</> : <><Icon name="shield" size={11} />修改文件前会请你确认</>}</span>
      </div>
    </div>
  </>;
  const dialogs = <>
    {capabilities && <CapabilitiesDialog config={config} environment={client?.environment} privateSpace={inPrivatePage} onClose={() => setCapabilities(false)} onPick={text => { setCapabilities(false); setDraft(text); input.current?.focus(); }} />}
    {marking && <ConfirmDialog className="assistant-dialog" title="把这个对话变为私密对话？" confirmLabel="仍然发送" danger={false}
      description={`你正在私密空间页面，或引用了私密文件。发送后，这个对话会一直标记为涉及私密空间，不能取消：私密空间锁定后需要解锁才能查看${canDraw ? "，也不能再使用 AI 绘图" : ""}。如果内容与私密文件无关，请先离开私密空间页面再发送。`}
      onClose={() => setMarking(null)} onConfirm={() => { const after = marking.after; markAccepted.current = currentId; setMarking(null); after(); }} />}
    {retrying && <ConfirmDialog className="assistant-dialog" title="从这条消息重新回答？" confirmLabel="重新回答"
      description={`之后的 ${retrying.later} 轮对话会从记录中删除，无法恢复；其中已经执行的文件操作不会撤销，待确认的操作会失效。`}
      onClose={() => setRetrying(null)} onConfirm={() => { const seq = retrying.seq; setRetrying(null); void retry(seq); }} />}
    {fullPrompt && <Modal className="assistant-dialog" title="切换到完全访问？" icon="zap" onClose={() => setFullPrompt(false)}
      footer={<><Button onClick={() => setFullPrompt(false)}>取消</Button><Button variant="primary" onClick={() => { localStorage.setItem(FULL_ACK_KEY, "1"); setFullPrompt(false); void chooseMode("full", true); }}>切换</Button></>}>
      <ul className="assistant-mode-points">
        <li><Icon name="zap" size={15} /><span><strong>常规操作自动执行</strong>改名、移动、整理、移入回收站、下载任务与常规 HTTP 请求不再逐项询问，读取文件或网页后仍保持此模式。{indexAccess !== undefined && "打开「查询本机内容」时，查询也不再询问。"}</span></li>
        <li><Icon name="checkCircle" size={15} /><span><strong>保留执行结果</strong>操作结果记录在对话中，可查看明细；需要调整时请告诉助手，重新生成方案。第三方 HTTP 请求的结果以接口为准。</span></li>
        <li><Icon name="shield" size={15} /><span><strong>这些仍需你确认</strong>彻底删除、公开分享、跨私密空间移动和 HTTP DELETE；打开新标签、下载到本机和复制仍可能需要浏览器要求的点击。</span></li>
      </ul>
    </Modal>}
    {unlockPrompt && <UnlockDialog prompt={unlockPrompt} config={config} unlocked={unlocked} acknowledged={privateAcked}
      onConfigChanged={onConfigChanged} onClose={() => setUnlockPrompt(null)} />}
  </>;

  if (page) return (
    <section className="assistant-page" aria-label="文件助手" tabIndex={-1} onPointerDown={focusArea} onKeyDown={onKeyDown} {...dropProps}>
      <aside className="assistant-page-side" aria-label="对话列表">
        <div className="assistant-page-side-head"><strong>对话</strong><Button size="sm" icon="plus" shortcut="Mod+Shift+O" onClick={newConversation}>新对话</Button></div>
        {historyList}
      </aside>
      <div className="assistant-page-main">{header}{history ? historyList : body}{dropOverlay}</div>
      {dialogs}
      {shortcutsOpen && <ShortcutsDialog area="assistant" onClose={() => setShortcutsOpen(false)} />}
    </section>
  );
  return createPortal(<>
    {open && <div className="assistant-backdrop" aria-hidden="true" />}
    <aside ref={drawer} className={`assistant-drawer${open ? " is-open" : ""}${privateChat ? " is-private" : ""}${dragWidth !== null ? " is-resizing" : ""}`} style={{ "--assistant-width": `${actualWidth}px` } as CSSProperties}
      role={mobile ? "dialog" : "complementary"} aria-modal={open && mobile ? true : undefined}
      aria-label={privateChat ? "文件助手（私密对话）" : "文件助手"} aria-hidden={!open} tabIndex={-1}
      onPointerDown={event => { event.stopPropagation(); focusArea(event); }} onClick={event => event.stopPropagation()}
      onKeyDown={onKeyDown} {...dropProps} {...(!open ? { inert: "" } as object : {})}>
      <div className="assistant-resize" onPointerDown={startResize} onDoubleClick={() => saveWidth(MIN_WIDTH)}
        role="separator" tabIndex={open ? 0 : -1} aria-label="调整助手宽度" aria-orientation="vertical"
        title={`左右拖动调整宽度（${MIN_WIDTH}–${maxWidth} 像素），双击还原`}
        aria-valuemin={MIN_WIDTH} aria-valuemax={maxWidth} aria-valuenow={actualWidth} aria-valuetext={`${actualWidth} 像素`}
        onKeyDown={event => { if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return; event.preventDefault();
          saveWidth(event.key === "Home" ? MIN_WIDTH : event.key === "End" ? maxWidth : actualWidth + (event.key === "ArrowLeft" ? 20 : -20)); }} />
      {header}
      {history ? historyList : body}
      {dropOverlay}
      {dialogs}
      {shortcutsOpen && <ShortcutsDialog area="assistant" onClose={() => setShortcutsOpen(false)} />}
    </aside>
  </>, portal ?? document.body);
}

type QueuedMessage = { id: string; text: string; files: Attachment[] };

/** 显示路径 → 对象键。 */
function pathKey(label: string) {
  const privatePath = label.startsWith(PRIVATE_LABEL);
  const relative = (privatePath ? label.slice(PRIVATE_LABEL.length) : label).replace(/^\//, "");
  return { privatePath, relative, key: privatePath ? api.PRIVATE_PREFIX + relative : relative };
}

/** 在用户当前页面执行浏览器工具（docs/assistant-design.md §19.7）。参数已经过服务端校验，这里只做页面操作。
 * 私密空间（§37.3）：带私密前缀的路径在私密空间页面执行，要求已解锁；服务端会再次校验。 */
/** 回复的第一行纯文本（去掉 Markdown 标记，最多 80 字），用于系统通知。 */
function firstLine(text: string | undefined) {
  const line = text?.split("\n").map(part => part.replace(/`?kb:[0-9a-f]{8}`?/g, "").replace(/[`*_#>|]/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim()).find(Boolean);
  return line ? (line.length > 80 ? line.slice(0, 79) + "…" : line) : null;
}

export async function executeClientTool(name: string, args: Record<string, unknown>,
  context: { location: AssistantLocation; onNavigate?: AssistantNavigate; page: boolean; privateUnlocked: boolean; cacheQueue: ReturnType<typeof useCacheQueue>; open: boolean }, signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (!context.open) throw new Error("对话已关闭，未执行页面操作");
  signal?.throwIfAborted();
  const { location, onNavigate, page } = context;
  if (name === "ui_cache_status") return cacheStatus(args, context.cacheQueue);
  if (["ui_cache_files", "ui_clear_cache", "ui_generate_thumbnails"].includes(name)) {
    signal?.throwIfAborted();
    const items = (Array.isArray(args.items) ? args.items : []) as { path: string; etag: string; size: number; content_type: string | null }[];
    if (items.some(item => api.isPrivatePath(item.path) !== Boolean(args.private))) throw new Error("文件不属于这次操作的文件区域");
    if (args.private && !context.privateUnlocked) throw new Error("私密空间已锁定，请先解锁");
    if (name === "ui_generate_thumbnails") {
      let ok = 0, failed = 0, note = "";
      let skipped = 0;
      for (const item of items) {
        if (signal?.aborted) break;
        try {
          const saved = await generateCover({ key: item.path, etag: item.etag, size: item.size, content_type: item.content_type }, args.force === true || args.regenerate === true, signal);
          if (saved === "busy") skipped++; else if (saved === "failed") { failed++; note = "浏览器无法读取这种格式的封面"; } else ok++;
        } catch (reason) { failed++; note = api.errorMessage(reason, "封面生成失败"); }
      }
      if (ok) window.dispatchEvent(new CustomEvent("tessera:files-added", { detail: { folders: [...new Set(items.map(item => item.path.slice(0, item.path.lastIndexOf("/") + 1)))] } }));
      return { ok, failed, skipped, note: note || "已在当前页面生成并保存" };
    }
    const queue = context.cacheQueue;
    if (!cacheSupported() || !queue?.available) throw new Error("这台设备不能使用本机缓存，请在设置中启用");
    const files = items.map(item => ({ key: item.path, etag: item.etag, size: item.size, content_type: item.content_type }));
    const usable = files.filter(queue.canCache);
    if (name === "ui_cache_files") queue.enqueueMany(usable);
    else await queue.forget(usable);
    return { ok: usable.length, skipped: files.length - usable.length, note: name === "ui_cache_files" ? "已加入缓存队列，进度见本机缓存托盘" : "只清除此设备的副本，云端文件不受影响" };
  }
  const bridge = filesBridge();
  if (name === "ui_get_view") {
    if (location.view === "private") {
      // 未解锁时页面上没有私密内容，只报告所在页面。
      const section = getPrivateSection();
      if (!context.privateUnlocked || section === "trash" || !bridge || !api.isPrivatePath(bridge.prefix)) return { view: "private", section };
      return { view: "private", section: "files", path: bridge.prefix, selected: bridge.selected(),
        visible: bridge.visible().map(item => ({ path: item.key, ...(item.size !== undefined ? { size: item.size } : {}) })), total: bridge.total() };
    }
    if (location.view !== "files" || !bridge) return { view: page ? "assistant" : location.view };
    return { view: "files", path: "/" + bridge.prefix, selected: bridge.selected().map(key => "/" + key),
      visible: bridge.visible().map(item => ({ path: "/" + item.key, ...(item.size !== undefined ? { size: item.size } : {}) })), total: bridge.total() };
  }
  if (page || !onNavigate) throw new Error("当前在助手全页，无法操作文件页；请在文件页打开助手抽屉后再试");
  const open = async (folder: string) => {
    const privateFolder = api.isPrivatePath(folder);
    if (privateFolder && !context.privateUnlocked) throw new Error("私密空间已锁定，请先解锁");
    if (privateFolder) {
      if (location.view !== "private" || getPrivateSection() !== "files" || bridge?.prefix !== folder) { onNavigate("private", folder); openPrivateSection("files"); }
    } else if (location.view !== "files" || bridge?.prefix !== folder) onNavigate("files", folder);
    const session = api.getCsrf();
    const ready = await waitForFiles(folder);
    signal?.throwIfAborted();
    if (session !== api.getCsrf()) throw new Error("账号已切换，请重新发起操作");
    if (!ready) throw new Error("目录没有在页面上打开");
    return ready;
  };
  if (name === "ui_navigate") {
    const view = String(args.view ?? "files") as Parameters<AssistantNavigate>[0];
    if (args.private) {
      if (!context.privateUnlocked) throw new Error("私密空间已锁定，请先解锁");
      if (view !== "files" && view !== "trash") throw new Error("私密空间只有私密目录与私密回收站");
      if (location.view !== "private" || view === "files") onNavigate("private", view === "files" ? String(args.path ?? api.PRIVATE_PREFIX) : api.PRIVATE_PREFIX);
      openPrivateSection(view === "trash" ? "trash" : "files");
      return { ok: true };
    }
    onNavigate(view, view === "files" ? String(args.path ?? "") : "");
    return { ok: true };
  }
  if (name === "ui_select") {
    const target = await open(String(args.folder ?? ""));
    const keys = (args.paths as string[] | undefined) ?? [];
    const count = target.select(keys);
    return { selected: count, missing: keys.length - count };
  }
  if (name === "ui_preview") {
    const key = String(args.path ?? "");
    const folder = key.includes("/") ? key.slice(0, key.lastIndexOf("/") + 1) : "";
    const target = await open(folder);
    if (!target.preview(key)) throw new Error("当前页没有找到这个文件（可能在其他分页）");
    return { ok: true };
  }
  throw new Error("这个浏览器工具不受支持");
}

/** 本机缓存查询（§26）：只回答服务端发来的文件；缓存索引在这台设备的浏览器里，服务端看不到。 */
async function cacheStatus(args: Record<string, unknown>, queue: ReturnType<typeof useCacheQueue>): Promise<Record<string, unknown>> {
  if (!cacheSupported()) return { available: false, reason: "这个浏览器不能使用本机缓存：需要通过 https:// 地址访问并使用较新的浏览器，无痕模式下不可用" };
  if (queue?.stalled) return { available: false, reason: "这台设备的本机缓存暂时无法读取（浏览器存储没有响应），稍后重试；一直如此时请完全退出并重新打开浏览器" };
  if (!queue?.available) return { available: false, reason: "这台设备的本机缓存已关闭（可在「设置 → 缓存设置」开启），或管理员不允许使用" };
  const stats = await cacheStats();
  const items = (Array.isArray(args.items) ? args.items : []) as (CacheFile & { path: string })[];
  const files = items.map(item => ({ key: item.path, etag: item.etag, size: item.size, content_type: item.content_type }));
  const reports = files.length ? await queue.report(files) : [];
  const blocked = reports.find(report => report.blocked)?.blocked;
  return { available: true,
    device: { normal_bytes: stats.normal.bytes, normal_limit_bytes: stats.settings.maxMiB * 1048576, private_bytes: stats.private.bytes,
      private_enabled: stats.settings.private },
    items: files.map((file, index) => ({ path: file.key, state: reports[index].state, ...(reports[index].percent !== undefined ? { percent: reports[index].percent } : {}) })),
    ...(blocked ? { private_note: blocked } : {}) };
}

function SnapshotChip({ value, onRemove }: { value: PageImport; onRemove: () => void }) {
  const host = value.request.origin.replace(/^https?:\/\//, "");
  return <div className={`assistant-attachment${value.error ? " is-error" : ""}`} role="status">
    <Icon name={value.error ? "alert" : value.pages ? "globe" : "download"} size={16} />
    <span className="name-stack"><strong>{value.error ? "页面快照接收失败" : value.pages ? `来自 ${host} 的页面快照` : `正在接收 ${host} 的页面快照…`}</strong>
      <small>{value.error || (value.pages ? `${value.pages.length} 页 · ${value.images.toLocaleString("zh-CN")} 个图片候选 · 发送消息时一起提交` : "请保持来源页面打开")}</small></span>
    <IconButton icon="x" label="移除快照" size="sm" onClick={onRemove} />
  </div>;
}


/* ---------- 输入区 ---------- */

function ScopeChip({ scope, conversationScope, location, privateView, changed, following, onChoose }: {
  scope: string; conversationScope: string | null; location: string; privateView: boolean;
  /** changed：为下一条消息另选了作用域；following：作用域跟随文件页的当前位置。 */
  changed: boolean; following: boolean; onChoose: (target: string | null) => void;
}) {
  const [browsing, setBrowsing] = useState(false);
  const key = (path: string) => path.replace(/^\//, "");
  const differs = conversationScope !== null && conversationScope !== location && !changed;
  const items: MenuItem[] = [
    ...(conversationScope !== null ? [{ label: "助手可访问的范围", description: conversationScope, icon: "folder" as IconName, heading: "助手可以访问的范围", checked: !changed, onSelect: () => onChoose(null) }] : []),
    { label: "当前位置", description: `跟随文件页 · ${location}`, icon: "folder", heading: conversationScope === null ? "助手可以访问的范围" : undefined,
      checked: following, onSelect: () => onChoose(conversationScope === null ? null : HERE) },
    { label: "全部普通文件", description: "/ · 不包含私密空间", icon: "home", checked: scope === "/" && !following, onSelect: () => onChoose("") },
    { label: "浏览目录", description: "在目录树中选择", icon: "move", divider: true, onSelect: () => setBrowsing(true) },
  ];
  return <span className={`assistant-scope${differs ? " has-hint" : ""}${following ? " is-following" : ""}`} title={privateView ? "私密空间未解锁：助手只能访问普通文件，解锁后可以处理私密文件"
    : differs ? `当前位置 ${location} 不在这个对话的访问范围内` : following ? `跟随当前位置：助手只处理 ${scope} 内的普通文件` : `助手只处理 ${scope} 内的普通文件`}>
    <Menu label="更改访问范围" align="start" className="assistant-scope-trigger" items={items}>
      <Icon name={privateView ? "shield" : "folder"} size={14} /><span className="assistant-scope-label">{privateView ? "普通文件" : following ? "当前位置" : "作用于"}</span><span className="assistant-scope-text" title={scope}>{scope}</span><Icon name="chevronDown" size={12} />
    </Menu>
    {browsing && <ScopeDialog initial={key(scope)} onClose={() => setBrowsing(false)} onChoose={target => { setBrowsing(false); onChoose(target === key(conversationScope ?? "") && conversationScope !== null ? null : target); }} />}
  </span>;
}

/** 目录树选择作用域：复用上传与移动的位置浏览器，私密空间与系统区域不在其中。 */
function ScopeDialog({ initial, onClose, onChoose }: { initial: string; onClose: () => void; onChoose: (target: string) => void }) {
  const [value, setValue] = useState(initial);
  const [ready, setReady] = useState(false);
  return <Modal title="选择访问范围" description="助手只会查看和整理这个目录中的普通文件。" icon="folder" onClose={onClose} className="assistant-dialog assistant-scope-dialog"
    footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" disabled={!ready} onClick={() => onChoose(value)}>作用于 {display(value)}</Button></>}>
    <FolderPicker value={value} onChange={setValue} onReady={setReady} creatable={false} />
  </Modal>;
}

function ModeChip({ mode, allowed, onChoose }: { mode: ai.AccessMode; allowed: boolean; onChoose: (mode: ai.AccessMode) => void }) {
  const items: MenuItem[] = [
    { label: "审批模式", description: "每次修改都由你在卡片上确认", icon: "shield", heading: "修改文件时", checked: mode === "approval", onSelect: () => onChoose("approval") },
    { label: "完全访问", description: allowed ? "普通修改自动执行，保留结果" : "管理员未开启", icon: "zap", checked: mode === "full", disabled: !allowed,
      onSelect: () => onChoose("full") },
  ];
  return <Menu label="访问模式" align="start" className={`assistant-mode${mode === "full" ? " is-full" : ""}`} items={items}>
    <Icon name={mode === "full" ? "zap" : "shield"} size={14} /><span>{mode === "full" ? "完全访问" : "审批"}</span><Icon name="chevronDown" size={12} />
  </Menu>;
}

function CapabilitiesDialog({ config, environment, privateSpace, onClose, onPick }: { config: ai.AssistantConfig; environment?: AssistantClient["environment"];
  privateSpace?: boolean; onClose: () => void; onPick: (text: string) => void }) {
  const terminal = environment?.client ?? "web";
  const groups = new Map<string, ai.UserTool[]>();
  for (const tool of config.tools) {
    if (tool.clients && !tool.clients.includes(terminal) || tool.requires && !environment?.capabilities?.includes(tool.requires)) continue;
    groups.set(tool.group_label, [...(groups.get(tool.group_label) ?? []), tool]);
  }
  const examples = privateSpace ? ["统计私密空间的空间占用，按类型分组", "私密空间里最大的 10 个文件是什么？", "找出私密空间里的重复文件", "私密回收站里有什么？"]
    : ["统计当前目录的空间占用，按类型分组", "找出最大的 10 个文件", "找出重复文件，看看能省多少空间", "最近 7 天新增了哪些文件？", "回收站里有什么，什么时候会被清除？", "读一下 README.md，帮我总结要点"];
  return (
    <Modal title="助手能做什么" description={`你的账号权限：${config.max_level === "read" ? "只读" : config.max_level === "danger" ? "可提议包括不可恢复的操作" : "可提议普通写入"}。审批模式下，修改需要你确认。${config.full_access ? "完全访问模式下，普通操作可自动执行。" : ""}${config.private_available ? "私密空间解锁后，助手也能处理私密文件（路径以「私密:/」开头）。" : ""}`}
      icon="sparkle" className="assistant-dialog" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
      <div className="assistant-capabilities">
        {[...groups.entries()].map(([group, tools]) => <section key={group}>
          <h3>{group}</h3>
          <ul>{tools.map(tool => <li key={tool.name} className={tool.available ? "" : "is-off"}>
            <span className="name-stack"><strong>{tool.label}</strong><small>{tool.description}{tool.note ? ` ${tool.note}` : ""}</small></span>
            {tool.available ? (tool.level === "scope" ? <Badge tone="accent">需确认</Badge> : tool.warning ? <Badge tone="warning">{tool.warning}</Badge> : null)
              : <Badge>{tool.reason}</Badge>}
          </li>)}</ul>
        </section>)}
        <section><h3>试试这样问</h3><div className="assistant-examples">{examples.map(text => <button type="button" key={text} onClick={() => onPick(text)}>{text}</button>)}</div></section>
      </div>
    </Modal>
  );
}

/* ---------- 空状态 ---------- */

function NoticeCard({ notice, retention, onAccept }: { notice: string; retention: number; onAccept: () => void }) {
  return (
    <div className="assistant-notice">
      <span className="assistant-notice-icon"><Icon name="shield" size={20} /></span>
      <h3>使用前请了解</h3>
      {/* 说明较长，按句分条左对齐，比居中的一大段好读；管理员写的换行同样分条。 */}
      <ul>{notice.split(/(?<=。)\s*|\n+/).map(line => line.trim()).filter(Boolean).map(line => <li key={line}>{line.replace(/。$/, "")}</li>)}</ul>
      <p className="muted">{`对话保留 ${retention} 天；你可以随时删除对话，删除后对你不再可见，并在保留期满后彻底清除。`}</p>
      <Button variant="primary" onClick={onAccept}>我知道了</Button>
    </div>
  );
}

/** 按所在页面给出的建议：回收站、公开分享、下载任务各有更贴切的问题，其他页面用通用的四个。 */
const PAGE_STARTERS: Record<string, { title: string; description: string; text: string; icon: IconName }[]> = {
  trash: [
    { title: "回收站里有什么", description: "按类型和大小汇总", text: "回收站里有哪些内容？按类型汇总大小", icon: "trash" },
    { title: "最占空间的", description: "找出可以彻底删除的", text: "回收站里最大的 10 个项目是什么？先不要删除", icon: "search" },
    { title: "找回文件", description: "按名称在回收站里查找", text: "我误删了一个文件，帮我在回收站里找找", icon: "refresh" },
    { title: "即将清除的", description: "看看哪些快到期了", text: "回收站里哪些项目放得最久？", icon: "chart" },
  ],
  shared: [
    { title: "检查公开内容", description: "列出所有分享与有效期", text: "列出我公开分享的全部内容，标出有效期和是否设置了密码", icon: "globe" },
    { title: "收回旧分享", description: "找出很久以前的分享", text: "哪些分享已经公开超过 30 天？先不要取消", icon: "chart" },
    { title: "无密码的分享", description: "看看哪些任何人都能打开", text: "哪些分享没有设置访问密码？", icon: "lock" },
    { title: "分享一个文件", description: "生成链接并设置有效期", text: "帮我公开分享一个文件，有效期 7 天", icon: "link" },
  ],
  downloads: [
    { title: "下载进度", description: "正在进行与排队的任务", text: "现在有哪些下载任务在进行？", icon: "download" },
    { title: "失败的任务", description: "原因与处理建议", text: "列出失败的下载任务，并说明原因", icon: "alert" },
    { title: "下载网页里的文件", description: "粘贴链接即可", text: "帮我下载这个链接里的文件：", icon: "link" },
    { title: "整理下载的文件", description: "按类型归档", text: "看看最近下载完成的文件，再帮我按类型整理", icon: "folder" },
  ],
};

function welcomeGreeting() {
  const hour = new Date().getHours();
  if (hour < 5) return "你好";
  if (hour < 11) return "早上好";
  if (hour < 14) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

function knowledgeStarters(knowledge:KnowledgePicker):typeof PAGE_STARTERS[string] {
  const chosen = knowledge.items.filter(item=>!item.blocked && knowledge.selected.includes(item.id));
  const scope = chosen.length<=3 ? chosen.map(item=>"「"+item.name+"」").join("、") : "所选的 "+chosen.length+" 个知识库";
  const snippets = knowledge.question?.count ?? 0;
  const target = snippets ? "指定的 "+snippets+" 段原文" : scope;
  const contracts = chosen.some(item=>/合同|协议|条款|租赁/.test(item.name));
  const projects = chosen.some(item=>/项目|会议|纪要|周报/.test(item.name));
  if (!snippets && chosen.length && chosen.every(item=>item.readable===0)) return [
    {title:"检查收录情况",description:"暂无可查找的正文",icon:"info",text:`请检查${scope}的文件收录状态，说明哪些资料还没有可读正文。不要根据文件名推测内容。`},
  ];
  return [
    {title:snippets ? "解读选段" : chosen.length>1 ? "跨库对比" : "提炼要点",description:snippets ? `聚焦 ${snippets} 段原文` : "逐份标明依据",
      icon:"graduation",text:snippets ? `请解释${target}的要点和适用条件，逐段标明出处。` : chosen.length>1 ? `请对比${scope}中同一主题的资料，标明每个库的依据、差异和缺失信息。` : `请按主题整理${scope}中的主要结论，逐条标明文件和原文位置。`},
    contracts ? {title:"核对违约责任",description:"条件、金额与例外",icon:"fileText",text:`请在${target}中查找违约条款，逐份列出触发条件、金额计算方式和例外，附原文位置。`}
      : projects ? {title:"梳理待办",description:"决定、负责人和期限",icon:"clock",text:`请从${target}提取已确认的决定和待办，列出负责人、期限和出处，缺失的字段标为未说明。`}
      : {title:"整理时间线",description:"按事件和日期列出出处",icon:"clock",text:`请从${target}梳理关键事件和日期，按时间排列并标注出处。`},
    {title:"核对说法",description:"找出支持和矛盾的原文",icon:"search",text:`请依据${target}核对下面的说法，列出支持和矛盾的原文及位置。\n`},
    {title:"查找分歧",description:"区分结论与待确认事项",icon:"copy",text:`请找出${target}中表述不一致或尚未确定的地方，逐项引用依据。`},
  ];
}

function Welcome({ location, view, privateSpace, compact, onPick, knowledge }: { knowledge?:KnowledgePicker; location: string; view?: string; privateSpace?: boolean; compact?: boolean; onPick: (text: string) => void }) {
  if (compact) {
    const scope = privateSpace ? "当前私密目录" : location === "/" ? "当前文件空间" : location;
    const contextual = !privateSpace && view ? PAGE_STARTERS[view] : undefined;
    const chosen = knowledge?.items.filter(item=>!item.blocked && knowledge.selected.includes(item.id)) ?? [];
    const examples: typeof PAGE_STARTERS[string] = chosen.length && knowledge && !privateSpace ? knowledgeStarters(knowledge) : [
      ...(contextual ?? [
        { title: "空间占用", description: "按类型统计数量和占用", icon: "chart", text: `按文件类型统计「${scope}」中的文件数量、占用空间和占比，按占用从大到小排列。` },
        { title: "查找大文件", description: "查看最大的 10 个文件及路径", icon: "search", text: `列出「${scope}」中最大的 10 个文件，按大小降序显示文件名、大小和完整路径。` },
        { title: "整理文件", description: "按类型分组，预览归档目录", icon: "folder", text: `按类型整理「${scope}」中的文件，先列出建议的文件夹结构和每组文件数，暂不移动文件。` },
        { title: "查找重复文件", description: "对比文件位置和可节省空间", icon: "copy", text: `找出「${scope}」中内容相同的文件，按组列出路径、大小和每组保留一份可节省的空间，不要删除文件。` },
      ]),
      { title: "最近更新", description: "按时间查看最近修改的文件", icon: "clock", text: `列出「${scope}」中最近修改的 10 个文件，按时间倒序显示修改时间和路径。` },
      { title: "批量改名", description: "预览新旧文件名对照", icon: "edit", text: `查看「${scope}」中的文件，建议一种统一的命名规则，列出新旧文件名对照并标注重名冲突。保留扩展名，暂不执行改名。` },
    ];
    return <div className={`assistant-welcome${privateSpace ? " is-private" : ""}`}>
      <div className={`assistant-start-intro${privateSpace || chosen.length ? " has-context" : ""}`}>
        <AssistantMark size={40} />
        <h3>{welcomeGreeting()}，有什么可以帮你？</h3>
        <p>{privateSpace ? <><Icon name="lock" size={14} />私密对话，空间锁定后需解锁才能继续。</> : chosen.length ? chosen.length===1
          ? `已选「${chosen[0].name}」 · ${chosen[0].detail}` : `已选 ${chosen.length} 个知识库，可对比资料并核对出处`
          : "查找、理解、整理你的文件"}</p>
      </div>
      <div className="assistant-starters" role="group" aria-label="常用操作">{examples.map(example =>
        <button type="button" key={example.title} onClick={() => onPick(example.text)}>
          <Icon name={example.icon} size={18} /><strong>{example.title}</strong><small>{example.description}</small>
        </button>)}</div>
    </div>;
  }
  const space = { title: "看懂空间", description: "用量与文件分布" };
  const large = { title: "找到大文件", description: "发现空间占用大户" };
  const duplicates = { title: "发现重复", description: "看看能节省多少空间" };
  if (privateSpace) return <div className="assistant-welcome is-private">
    <span className="assistant-welcome-icon"><AssistantMark size={48} /></span>
    <span className="assistant-eyebrow"><Icon name="lock" size={12} />私密对话</span>
    <h3>处理私密空间里的文件。</h3>
    <p className="muted">在这里发起的对话会标记为私密，保存在对话历史中；<br />私密空间锁定后，需要解锁才能查看或继续。</p>
    <div className="assistant-starters">{[
      { ...space, text: "统计私密空间的空间占用，按类型分组", icon: "pulse" as IconName },
      { ...large, text: "私密空间里最大的 10 个文件是什么？", icon: "search" as IconName },
      { title: "整理文件", description: "按类型自动归类", text: "先看看当前目录的文件，再帮我按类型整理", icon: "folder" as IconName },
      { ...duplicates, text: "找出私密空间里的重复文件，先不要修改", icon: "copy" as IconName },
    ].map(example => <button type="button" key={example.title} onClick={() => onPick(example.text)}>
      <Icon name={example.icon} size={18} /><strong>{example.title}</strong><small>{example.description}</small><Icon name="chevronRight" size={13} />
    </button>)}</div>
  </div>;
  const examples: { title: string; description: string; text: string; icon: IconName }[] = (view && PAGE_STARTERS[view]) || [
    { ...space, text: location === "/" ? "按文件类型统计全部普通文件的空间占用" : `统计 ${location} 的空间占用，按类型分组`, icon: "pulse" },
    { ...large, text: "这里最大的 10 个文件是什么？", icon: "search" },
    { title: "整理文件", description: "按类型自动归类", text: "先看看当前目录的文件，再帮我按类型整理", icon: "folder" },
    { ...duplicates, text: "找出这里的重复文件，先不要修改", icon: "copy" },
  ];
  return <div className="assistant-welcome">
    <span className="assistant-welcome-icon"><AssistantMark size={48} /></span>
    <span className="assistant-eyebrow">你的文件，有了新帮手</span>
    <h3>让文件，井井有条。</h3>
    <p className="muted">查找、理解、整理，一句话就开始。<span className="assistant-welcome-reminder"><br />每一步修改，都由你来决定。</span></p>
    <div className="assistant-starters">{examples.map(example => <button type="button" key={example.title} onClick={() => onPick(example.text)}>
      <Icon name={example.icon} size={18} /><strong>{example.title}</strong><small>{example.description}</small><Icon name="chevronRight" size={13} />
    </button>)}</div>
    <div className="assistant-welcome-scope"><Icon name="folder" size={13} /><span>从 <code title={location}>{location}</code> 开始</span></div>
  </div>;
}

/* ---------- 私密空间解锁（§37.4） ---------- */

/** 涉及私密空间时的解锁与说明确认：已解锁且已确认时自动继续，不打扰用户。 */
/** notice：继续前还需要确认私密说明（处理私密文件时）；只是查看历史对话不需要。 */
type UnlockPrompt = { reason: "locked" | "notice"; title: string; notice?: boolean; after?: () => void };

function UnlockDialog({ prompt, config, unlocked, acknowledged, onConfigChanged, onClose }: {
  prompt: UnlockPrompt; config: ai.AssistantConfig; unlocked: boolean;
  acknowledged: { current: boolean }; onConfigChanged: () => void; onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [noticeAck, setNoticeAck] = useState(config.private_notice_ack || acknowledged.current);
  const ready = unlocked && (!prompt.notice || noticeAck);
  const done = useRef(false);
  useEffect(() => {
    if (!ready || done.current) return;
    done.current = true;
    onClose();
    prompt.after?.();
  }, [ready]);
  async function accept() {
    setBusy(true);
    try { await ai.acknowledgeNotice(true); acknowledged.current = true; setNoticeAck(true); onConfigChanged(); }
    catch (reason) { toast.error(api.errorMessage(reason, "操作没有完成，请稍后重试")); }
    finally { setBusy(false); }
  }
  if (ready) return null;
  // 锁定时使用统一的私密空间解锁弹窗；已解锁但还没确认私密说明时才显示下面的说明框。
  if (!unlocked) return <PrivateUnlockDialog className="assistant-dialog assistant-unlock-dialog" title={prompt.title}
    description="私密空间已锁定。解锁后继续；锁定后需要重新解锁。" onClose={onClose} />;
  return <Modal className="assistant-dialog assistant-unlock-dialog" size="sm" icon="lock" title={prompt.title}
    description="第一次让助手处理私密文件前，请阅读以下说明。"
    onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" loading={busy} onClick={() => void accept()}>我知道了，继续</Button></>}>
    <div className="assistant-unlock-notice"><p>{config.private_notice}</p></div>
  </Modal>;
}

/* ---------- 对话历史 ---------- */

function ConversationList({ items, current, onOpen, onChanged, onExport, archived, onArchiveView, more, loadingMore, onMore }: {
  items: ai.Conversation[] | null; current: string | null; onOpen: (id: string) => void; onChanged: (deleted?: string) => void;
  onExport: (item: ai.Conversation, format: ai.ExportFormat) => void;
  archived: boolean; onArchiveView: (value: boolean) => void; more: boolean; loadingMore: boolean; onMore: () => void;
}) {
  const [renaming, setRenaming] = useState<ai.Conversation | null>(null);
  const [deleting, setDeleting] = useState<ai.Conversation | null>(null);
  const [title, setTitle] = useState("");
  const [search, setSearch] = useState("");
  const terms = search.trim().toLowerCase();
  // 锁定的私密对话标题已隐藏（§37.2），只按「私密」匹配。
  const titleOf = (item: ai.Conversation) => item.locked ? "私密对话" : item.title || "新对话";
  const shown = (items ?? []).filter(item => !terms || titleOf(item).toLowerCase().includes(terms) || !item.locked && item.scope.toLowerCase().includes(terms));
  const groups = groupByDate(shown);
  return <div className="assistant-history">
    <div className="assistant-history-filter">
      <label className="assistant-history-search"><Icon name="search" size={14} />
        <input type="search" placeholder="搜索对话" aria-label="搜索对话" value={search} spellCheck={false} onChange={event => setSearch(event.target.value)} /></label>
      <Segmented label="对话分类" showLabels value={archived ? "archived" : "recent"} onChange={value => onArchiveView(value === "archived")}
        options={[{ value: "recent", label: "最近" }, { value: "archived", label: "已归档" }]} />
    </div>
    {items === null ? <SkeletonRows rows={5} /> : items.length === 0 ? <EmptyState icon="list" title={archived ? "还没有归档的对话" : "还没有对话"} description="对话会保留在这里，随时可以继续。" />
      : !shown.length ? <p className="assistant-history-empty" role="status">没有匹配的对话。试试其他标题或文件夹名。</p> : null}
    {groups.map(([label, list]) => <section key={label}>
      <h4>{label}</h4>
      <ul>{list.map(item => <li key={item.id} className={`assistant-history-row${item.id === current ? " is-active" : ""}`}>
        <button type="button" className="assistant-history-item" onClick={() => onOpen(item.id)} aria-current={item.id === current ? "true" : undefined}>
          <span className={`assistant-history-icon${item.private ? " is-private" : ""}`} aria-hidden="true"><Icon name={item.active_run ? "pulse" : item.private ? "lock" : "chat"} size={15} />{item.active_run && <i className="assistant-pulse" />}</span>
          <span className="name-stack"><strong title={item.locked ? undefined : titleOf(item)} className={item.locked ? "assistant-history-locked" : undefined}>{item.locked ? "私密对话 · 解锁后查看" : item.title || "新对话"}</strong>
            <small>{!item.locked && <span className="assistant-history-scope" title={item.scope}>{item.private ? "私密空间" : !item.scope || item.scope === "/" ? "全部文件" : item.scope.replace(/^\/|\/$/g, "")}</span>}<span>{relativeTime(item.updated_at)}</span>{!item.locked && <span>{item.messages} 条消息</span>}</small></span>
        </button>
        <Menu label={`${titleOf(item)} 的操作`} items={[
          // 锁定的私密对话只能下载（先解锁）与删除：改名与归档需要先解锁。
          { label: "下载为 Markdown", icon: "download" as IconName, onSelect: () => onExport(item, "markdown") },
          { label: "下载为 JSON", icon: "download" as IconName, onSelect: () => onExport(item, "json") },
          ...(item.locked ? [] : [
            { label: "重命名", icon: "edit" as IconName, divider: true, onSelect: () => { setRenaming(item); setTitle(item.title ?? ""); } },
            { label: archived ? "移回最近对话" : "归档", icon: "archive" as IconName, onSelect: () => void ai.updateConversation(item.id, { archived: !archived }).then(() => { toast.success(archived ? "已移回最近对话" : "已归档"); onChanged(); }).catch(reason => toast.error(api.errorMessage(reason, "操作没有完成，请稍后重试"))) },
          ]),
          { label: "删除", icon: "trash", danger: true, divider: true, onSelect: () => setDeleting(item) },
        ]} />
      </li>)}</ul>
    </section>)}
    {more && <Button size="sm" variant="ghost" className="assistant-history-more" loading={loadingMore} onClick={onMore}>加载更多对话</Button>}
    {deleting && <DeleteConversationDialog item={deleting} onClose={() => setDeleting(null)} onDeleted={() => { setDeleting(null); onChanged(deleting.id); }} />}
    {renaming && <Modal className="assistant-dialog" title="重命名对话" size="sm" onClose={() => setRenaming(null)}
      footer={<><Button onClick={() => setRenaming(null)}>取消</Button><Button variant="primary" type="submit" form="rename-conversation">保存</Button></>}>
      <form id="rename-conversation" className="form" onSubmit={event => {
        event.preventDefault();
        if (!title.trim()) return;
        void ai.updateConversation(renaming.id, { title: title.trim() }).then(() => { setRenaming(null); onChanged(); }).catch(reason => toast.error(api.errorMessage(reason, "保存失败，请稍后重试")));
      }}><input className="input" value={title} maxLength={60} onChange={event => setTitle(event.target.value)} autoFocus aria-label="对话标题" /></form>
    </Modal>}
  </div>;
}

/** 删除对话会同时删除它的附件（附件属于对话），确认框写明数量与大小。 */
function DeleteConversationDialog({ item, onClose, onDeleted }: { item: ai.Conversation; onClose: () => void; onDeleted: () => void }) {
  const [files, setFiles] = useState<{ count: number; size: number } | null>(null);
  useEffect(() => {
    let alive = true;
    void ai.attachmentStats().then(stats => {
      const found = stats.conversations.find(entry => entry.conversation_id === item.id);
      if (alive) setFiles({ count: found?.count ?? 0, size: found?.size ?? 0 });
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [item.id]);
  return <ConfirmDialog className="assistant-dialog" title="删除这个对话？" confirmLabel="删除"
    description={<>「{item.locked ? "私密对话" : item.title || "新对话"}」删除后不再可见。{files?.count
      ? <>其中的 <strong>{files.count} 个附件（{formatBytes(files.size)}）</strong>会一起删除并释放空间；需要保留的附件请先在消息里「保存到我的文件」。</> : null}</>}
    onClose={onClose}
    onConfirm={async () => {
      try { await ai.deleteConversation(item.id); toast.success("对话已删除"); onDeleted(); }
      catch (reason) { toast.error(api.errorMessage(reason, "删除失败，请稍后重试")); }
    }} />;
}

/** 对话列表里的更新时间：刚刚、N 分钟前、N 小时前、昨天、N 天前，再早显示日期。 */
function relativeTime(seconds: number) {
  const diff = Date.now() / 1000 - seconds;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  const date = new Date(seconds * 1000), today = new Date();
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / 86400000);
  if (days === 0) return `${Math.floor(diff / 3600)} 小时前`;
  if (days === 1) return "昨天";
  if (days < 7) return `${days} 天前`;
  return date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function groupByDate(items: ai.Conversation[]): [string, ai.Conversation[]][] {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
  const groups: Record<string, ai.Conversation[]> = { 今天: [], "7 天内": [], 更早: [] };
  for (const item of items) groups[item.updated_at >= today ? "今天" : item.updated_at >= today - 6 * 86400 ? "7 天内" : "更早"].push(item);
  return Object.entries(groups).filter(([, list]) => list.length > 0);
}

/** ⌘/Ctrl+J 开关抽屉；文件页的快捷键在输入控件中让行，这个组合键带修饰键所以全局生效。 */
