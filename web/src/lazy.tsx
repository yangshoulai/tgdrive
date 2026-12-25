/** 按需加载的页面：构建器把 import() 的目标打成独立分块（build-apps.mjs），这里统一处理加载中与加载失败。 */
import { Component, Suspense, useState, type ComponentType, type ReactNode } from "react";
import { Button, EmptyState } from "./ui";

export type LazyView<P> = ComponentType<P> & { preload: () => Promise<void> };

/** 把另一个分块里的组件包装成按需加载：分块已经就绪时直接渲染，不经过加载态；fallback 为 null 时加载失败也保持安静。 */
export function lazyView<M, P extends object>(load: () => Promise<M>, pick: (module: M) => ComponentType<P>, fallback: ReactNode = null): LazyView<P> {
  let Ready: ComponentType<P> | null = null;
  let pending: Promise<void> | null = null;
  let failure: unknown = null;
  const start = () => pending ??= load().then(module => { Ready = pick(module); }, reason => { failure = reason; pending = null; });
  function Content(props: P) {
    if (Ready) return <Ready {...props} />;
    if (failure) { const reason = failure; failure = null; throw reason; }
    throw start();
  }
  function View(props: P) {
    // 用哪种写法在挂载时定下来：加载完成后若改成直接渲染，元素类型变了，React 会卸载重建，丢掉已输入的内容和正在进行的加载。
    const [Direct] = useState(() => Ready);
    return Direct ? <Direct {...props} /> : <Loadable fallback={fallback}><Content {...props} /></Loadable>;
  }
  return Object.assign(View, { preload: () => start() });
}

/** 空闲时逐个下载分块（不执行组件），点开时不用再等网络；开启省流量模式时不预先下载。 */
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
class LoadBoundary extends Component<{ children: ReactNode; quiet?: boolean }, BoundaryState> {
  state: BoundaryState = { failed: false };
  static getDerivedStateFromError(): BoundaryState { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.quiet) return null;
    return <EmptyState icon="alert" title="页面组件没有加载成功" description="可能是网络中断，或者服务刚刚更新。重新加载页面即可。"
      action={<Button variant="primary" icon="refresh" onClick={() => window.location.reload()}>重新加载</Button>} />;
  }
}

/** fallback 为 null 时（如抽屉）加载失败也保持安静，不在页面上插入提示。 */
export function Loadable({ children, fallback }: { children: ReactNode; fallback: ReactNode }) {
  return <LoadBoundary quiet={fallback === null}><Suspense fallback={fallback}>{children}</Suspense></LoadBoundary>;
}
