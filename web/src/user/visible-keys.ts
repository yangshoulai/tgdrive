/** 跟踪容器内可见及附近的 [data-key] 元素，供补封面队列优先处理。
 * 结果只写进集合、不触发渲染：滚动时可见范围每帧都在变，放进 React 状态会让整个文件页跟着重绘。 */
export function trackVisibleKeys(root: HTMLElement, margin = "240px 0px") {
  const visible = new Set<string>();
  const observer = new IntersectionObserver(records => {
    for (const record of records) {
      const key = (record.target as HTMLElement).dataset.key;
      if (!key) continue;
      if (record.isIntersecting) visible.add(key); else visible.delete(key);
    }
  }, { rootMargin: margin });
  const each = (node: Node, apply: (item: HTMLElement) => void) => {
    if (!(node instanceof HTMLElement)) return;
    if (node.dataset.key) apply(node);
    node.querySelectorAll<HTMLElement>("[data-key]").forEach(apply);
  };
  each(root, item => observer.observe(item));
  // 滚动挂载、排序、切换视图和目录都只增删子节点。先处理移除，再观察新增，同一次更新里移动的行不会丢失。
  const mutations = new MutationObserver(records => {
    for (const record of records) record.removedNodes.forEach(node => each(node, item => { observer.unobserve(item); visible.delete(item.dataset.key!); }));
    for (const record of records) record.addedNodes.forEach(node => { if (root.contains(node)) each(node, item => observer.observe(item)); });
  });
  mutations.observe(root, { childList: true, subtree: true });
  return { visible: visible as ReadonlySet<string>, stop: () => { mutations.disconnect(); observer.disconnect(); visible.clear(); } };
}
