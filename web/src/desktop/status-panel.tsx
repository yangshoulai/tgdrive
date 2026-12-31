/** 状态栏入口向上展开的浮层：右边与入口对齐，点外面或按 Esc 关闭，焦点回到入口。查看状态不离开当前页面，进入完整页面由底部写明去处的按钮触发。 */
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "../ui";
import { useFadeOutRef } from "../overlay-leave";

export function StatusPanel({ title, trigger, close, footer, className, children }: {
  title: string; trigger: RefObject<HTMLElement>; close: () => void; footer?: ReactNode; className?: string; children: ReactNode;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement | null>(null);
  const panelRef = useFadeOutRef(panel);
  const [right, setRight] = useState(12);
  const closing = useRef(close);
  closing.current = close;
  useLayoutEffect(() => {
    const place = () => {
      const box = trigger.current?.getBoundingClientRect();
      // 入口在窄窗口靠左时，浮层仍完整留在窗口里。
      if (box) setRight(Math.max(8, Math.min(window.innerWidth - box.right - 8, window.innerWidth - (panel.current?.offsetWidth ?? 320) - 8)));
    };
    place();
    panel.current?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !trigger.current?.contains(target)) closing.current();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation();
      closing.current();
      trigger.current?.focus({ preventScroll: true });
    };
    window.addEventListener("resize", place);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("resize", place);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, []);
  return createPortal(<div ref={panelRef} id={id} role="dialog" aria-labelledby={`${id}-title`} tabIndex={-1} className={`dk-net-panel${className ? ` ${className}` : ""}`} style={{ right }}>
    <header>
      <h3 id={`${id}-title`}>{title}</h3>
      <IconButton size="sm" icon="x" label={`关闭${title}`} onClick={() => { close(); trigger.current?.focus({ preventScroll: true }); }} />
    </header>
    {children}
    {footer && <footer>{footer}</footer>}
  </div>, document.fullscreenElement ?? document.body);
}
