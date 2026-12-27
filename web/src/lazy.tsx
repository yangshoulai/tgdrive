/** 按需加载的页面：构建器把 import() 的目标打成独立分块（build-apps.mjs），这里统一处理加载中与加载失败。 */
import { Component, Suspense, useState, type ComponentType, type ReactNode } from "react";
import { Button, EmptyState, toast } from "./ui";

/**
 * 重新加载到服务器当前的版本。桌面外壳会复用留在内存里的入口页（播放、图片、设置等小窗），服务器更新后仍指向旧分块：
 * 先不带参数向服务器取一次入口，外壳随之换掉那一份，再重新加载。
 */
export async function reloadLatest() {
  try { await fetch(window.location.pathname, { cache: "no-store" }); } catch { /* 连不上服务器时照常重新加载 */ }
  window.location.reload();
}

const RECOVERED = "tessera:window-reloaded", RECOVER_GAP = 30_000;
/**
 * 窗口自己的界面用的加载：这时窗口里还没有任何内容，分块取不到（通常是服务器刚更新，旧分块已不在）就直接换到最新版本。
 * 短时间内只换一次，仍然失败则交给加载失败的提示，不反复刷新。
 */
export function windowChunk<M>(load: () => Promise<M>): () => Promise<M> {
  return () => load().catch(reason => {
    try {
      if (Date.now() - Number(sessionStorage.getItem(RECOVERED) ?? 0) < RECOVER_GAP) throw reason;
      sessionStorage.setItem(RECOVERED, String(Date.now()));
    } catch { throw reason; }
    void reloadLatest();
    return new Promise<M>(() => undefined);
  });
}

export type LazyView<P> = ComponentType<P> & { preload: () => Promise<void> };

/** 把另一个分块里的组件包装成按需加载：分块已经就绪时直接渲染，不经过加载态；fallback 为 null 时加载失败只弹一条提示。 */
export function lazyView<M, P extends object>(load: () => Promise<M>, pick: (module: M) => ComponentType<P>, fallback: ReactNode = null): LazyView<P> {
  let Ready: ComponentType<P> | null = null;
  let pending: Promise<void> | null = null;
  let failure: unknown = null;
  const start = () => pending ??= load().then(module => { Ready = pick(module); failure = null; }, reason => { failure = reason; pending = null; });
  function Content(props: P) {
    if (Ready) return <Ready {...props} />;
    // 失败原因要一直留着：React 出错后会立刻重试渲染，这时若已清掉就会重新加载、再失败，无限循环，永远到不了加载失败的提示。
    if (failure) throw failure;
    throw start();
  }
  function View(props: P) {
    // 用哪种写法在挂载时定下来：加载完成后若改成直接渲染，元素类型变了，React 会卸载重建，丢掉已输入的内容和正在进行的加载。
    // 重新打开（重新挂载）时再试一次上次没有加载成功的分块。
    const [Direct] = useState(() => { failure = null; return Ready; });
    return Direct ? <Direct {...props} />
      // 弹窗没有加载成功时通知打开它的一方关闭：否则状态一直停在「已打开」，再点菜单也不会重试。
      : <Loadable fallback={fallback} onFail={() => (props as { onClose?: () => void }).onClose?.()}><Content {...props} /></Loadable>;
  }
  return Object.assign(View, { preload: () => start() });
}

/**
 * 空闲时逐个下载分块（不执行组件），点开时不用再等网络。桌面应用常连续开着几天，服务器更新后旧分块就取不到了，
 * 所以工作区里能打开的页面和弹窗都要列进来；开启省流量模式时不预先下载。
 */
export function preloadWhenIdle(views: { preload: () => Promise<void> }[]) {
  if ((navigator as { connection?: { saveData?: boolean } }).connection?.saveData) return () => undefined;
  let active = true;
  const next = (index: number) => {
    if (!active || index >= views.length) return;
    const run = () => { if (active) void views[index].preload().finally(() => next(index + 1)); };
    if ("requestIdleCallback" in window) window.requestIdleCallback(run, { timeout: 4000 });
    else setTimeout(run, 300);
  };
  next(0);
  return () => { active = false; };
}

type BoundaryState = { failed: boolean };

/** 分块下载失败（网络中断、部署后旧分块已删除）时给出重新加载，而不是让整个应用白屏。 */
class LoadBoundary extends Component<{ children: ReactNode; quiet?: boolean; onFail?: () => void }, BoundaryState> {
  state: BoundaryState = { failed: false };
  static getDerivedStateFromError(): BoundaryState { return { failed: true }; }
  componentDidCatch() {
    if (!this.props.quiet) return;
    toast.error("没有打开成功，可能是网络中断或服务器刚刚更新。重新加载后再试。", { label: "重新加载", onClick: () => void reloadLatest() });
    this.props.onFail?.();
  }
  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.quiet) return null;
    return <EmptyState icon="alert" title="页面组件没有加载成功" description="可能是网络中断，或者服务刚刚更新。重新加载页面即可。"
      action={<Button variant="primary" icon="refresh" onClick={() => void reloadLatest()}>重新加载</Button>} />;
  }
}

/** fallback 为 null 时（如抽屉、弹窗）加载失败不在页面上插入内容，只弹一条提示。 */
export function Loadable({ children, fallback, onFail }: { children: ReactNode; fallback: ReactNode; onFail?: () => void }) {
  return <LoadBoundary quiet={fallback === null} onFail={onFail}><Suspense fallback={fallback}>{children}</Suspense></LoadBoundary>;
}
