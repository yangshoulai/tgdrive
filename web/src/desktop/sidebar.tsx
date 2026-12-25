/** 侧栏：搜索入口、导航、常用文件夹、已用空间与账号菜单。通高到窗口顶部，顶部的拖动区与开关由外壳放置。 */
import { Fragment, useEffect, useRef, useState, type MouseEvent } from "react";
import * as api from "../api";
import { Avatar, Icon, toast, type IconName } from "../ui";
import { useFavorites } from "../user/favorites";
import { accountLabel, switchAccount } from "./accounts";
import { DesktopFavorites } from "./favorites";
import { NavSection, useNavCollapsed, useNavHidden } from "./nav-section";
import { accountStore, appSettings, isMac, keyHint, nativeMenu, openOnServer, openServerSettings, reconnect, type UpdateState } from "./native";
import type { Section } from "./places";
import { SpaceUsage } from "./space-usage";
import { useDropTarget } from "./workspace-toolbar";

export type NavItem = { key: Section; label: string; icon: IconName; count?: number; live?: boolean };
export type NavGroup = { label: string; items: NavItem[] };

function SideItem({ item, active, muted, onClick, onContextMenu, dropPath }: { item: NavItem; active: boolean; muted?: boolean; onClick: () => void; onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void; dropPath?: string }) {
  const drop = useDropTarget(dropPath);
  const accessibleName = item.count ? `${item.label}，${item.count} 项` : item.live ? `${item.label}，进行中` : item.label;
  return <button type="button" className={`dk-nav-item dk-side-item${active ? " is-active" : ""}${muted ? " is-muted" : ""}${drop.over ? " is-drop-target" : ""}`}
    aria-label={accessibleName} title={item.label} aria-current={active ? "page" : undefined} onClick={onClick} onContextMenu={onContextMenu} {...drop.props}>
    <Icon name={item.icon} size={16} /><span>{item.label}</span>
    {item.count ? <em className={item.live ? "is-live" : ""}>{item.count}</em> : item.live ? <i className="dk-live" aria-label="进行中" /> : null}
  </button>;
}

export function Sidebar({ id, groups, section, prefix, collapsed, session, origin, online, usage, local, privateUnlocked, onNavigate, onSearch, onLogout }: {
  id: string; groups: NavGroup[]; section: Section; prefix: string; collapsed: boolean; session: api.Session; origin?: string | null;
  online: boolean; usage: Parameters<typeof SpaceUsage>[0]["summary"]; local?: Parameters<typeof SpaceUsage>[0]["local"]; privateUnlocked: boolean;
  onNavigate: (section: Section, prefix?: string) => void; onSearch: () => void; onLogout: () => void;
}) {
  const favorites = useFavorites();
  // 新版本：头像旁显示提示点，账号菜单第一项可直接更新（系统通知只出现一次）。
  const [update, setUpdate] = useState<UpdateState | null>(null);
  useEffect(() => {
    const updates = appSettings?.updates;
    if (!updates) return;
    let alive = true;
    void updates.state().then(value => { if (alive) setUpdate(value); }).catch(() => undefined);
    const stop = updates.subscribe(setUpdate);
    return () => { alive = false; stop(); };
  }, []);
  const install = update?.available && update.install?.version === update.available.version ? update.install : null;
  const updateItem = update?.available ? install?.phase === "ready" ? { id: "update", label: `重启并更新到 ${update.available.version}` }
    : install?.phase === "downloading" ? { id: "update", label: `正在下载新版本 ${update.available.version}（${install.percent}%）`, enabled: false }
    : { id: "update", label: `下载新版本 ${update.available.version}` } : null;
  const navHidden = useNavHidden();
  /** 侧栏条目的右键菜单：隐藏这一项，或恢复隐藏的项目（「全部文件」始终保留）。 */
  async function sideMenu(event: MouseEvent<HTMLButtonElement>, item: NavItem) {
    const hiddenItems = groups.flatMap(group => group.items).filter(entry => navHidden.hidden.includes(entry.key) && entry.key !== item.key);
    const menu = nativeMenu([
      { id: "hide", label: `从侧栏隐藏「${item.label}」`, enabled: item.key !== "files" },
      ...(hiddenItems.length ? [{ separator: true } as const, { id: "restore", label: "显示隐藏的项目", submenu: [
        ...hiddenItems.map(entry => ({ id: `show:${entry.key}`, label: entry.label })),
        ...(hiddenItems.length > 1 ? [{ separator: true } as const, { id: "show-all", label: "全部显示" }] : []),
      ] }] : []),
    ]);
    if (!menu) return;
    event.preventDefault();
    const choice = await menu;
    if (choice === "hide") { navHidden.hide(item.key); toast.info(`已从侧栏隐藏「${item.label}」，可在命令面板或菜单栏「前往」中打开`); }
    else if (choice === "show-all") navHidden.showAll();
    else if (choice?.startsWith("show:")) navHidden.show(choice.slice(5));
  }
  async function accountMenu(event: MouseEvent<HTMLButtonElement>) {
    const button = event.currentTarget;
    const avatar = (button.querySelector(".avatar") ?? button).getBoundingClientRect();
    const x = Math.max(event.detail ? event.clientX : 0, avatar.right + 6);
    const saved = await accountStore?.list().catch(() => []) ?? [];
    const choice = await nativeMenu([
      ...(updateItem ? [updateItem, { separator: true } as const] : []),
      // 有多个账号时，打勾的那一项就是当前账号；只有一个时用一行文字说明登录的是谁。
      ...(saved.length > 1 ? saved.map(item => ({ id: `account:${item.id}`, label: accountLabel(item), checked: item.active }))
        : [{ id: "profile", label: accountLabel({ name: api.displayName(session), username: session.username, signedIn: true }), enabled: false }]),
      ...(accountStore ? [{ id: "add-account", label: "添加账号" }] : []), { separator: true },
      ...(appSettings ? [{ id: "settings", label: "设置", accelerator: "CommandOrControl+," }, { separator: true } as const] : []),
      { id: "docs", label: "浏览文档" }, { id: "web", label: "打开网页版" },
      ...(session.role === "admin" ? [{ id: "admin", label: "打开管理后台" }] : []),
      { separator: true }, { id: "server", label: "更换服务器" }, { id: "logout", label: "退出登录" },
    ], { x, bottom: avatar.bottom });
    const account = saved.find(item => choice === `account:${item.id}`);
    if (account) { if (!account.active) void switchAccount(account, origin ?? null); }
    else if (choice === "add-account") void switchAccount(null, origin ?? null);
    else if (choice === "docs") openOnServer("/docs");
    else if (choice === "web") openOnServer("/");
    else if (choice === "admin") openOnServer("/admin/");
    else if (choice === "server") openServerSettings();
    else if (choice === "settings") void appSettings?.open();
    else if (choice === "update") {
      const updates = appSettings?.updates;
      if (install?.phase === "ready" && updates?.install) void updates.install().catch(reason => toast.error(api.errorMessage(reason, "无法安装更新")));
      else void appSettings?.open("advanced");
    }
    else if (choice === "logout") onLogout();
  }

  const favoriteActive = (section === "files" || section === "private") && favorites.some(item => item.path === prefix);
  // 进入某个页面时展开它所在的分组：当前页总是看得见（与网页端一致）。
  const navFold = useNavCollapsed();
  const activeGroup = groups.find(group => group.items.some(item => item.key === section))?.label;
  const nav = useRef<HTMLElement>(null);
  const currentGroup = favoriteActive ? "常用文件夹" : activeGroup;
  useEffect(() => { if (currentGroup) navFold.expand(currentGroup); }, [section, currentGroup, favoriteActive ? prefix : null]);
  useEffect(() => {
    if (!currentGroup) return;
    // 从命令面板或系统菜单跳转时，当前项可能在侧栏可见区域之外。只滚动侧栏，保留工作区位置。
    const panel = nav.current;
    if (!panel) return;
    const reveal = (item: HTMLElement | null) => {
      if (!item || item.closest(".is-collapsed")) return;
      const bounds = panel.getBoundingClientRect(), row = item.getBoundingClientRect();
      const inset = parseFloat(getComputedStyle(panel).scrollPaddingTop) || 0;
      if (row.top < bounds.top + inset) panel.scrollTop += row.top - bounds.top - inset;
      else if (row.bottom > bounds.bottom - inset) panel.scrollTop += row.bottom - bounds.bottom + inset;
    };
    const revealCurrent = () => reveal(panel.querySelector<HTMLElement>('[aria-current="page"]'));
    // 只为键盘移入的焦点滚动，且滚到获得焦点的那一项。鼠标按下侧栏下方的条目时它也会获得焦点，
    // 这时若退回去滚到当前页（如顶部的「全部文件」），条目会在松开鼠标前移走，点击落空、页面不切换。
    const revealFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target.matches(":focus-visible")) reveal(event.target);
    };
    const observer = new ResizeObserver(revealCurrent);
    observer.observe(panel);
    panel.addEventListener("focusin", revealFocus);
    const group = panel.querySelector('[aria-current="page"]')?.closest(".dk-nav-items");
    if (group?.closest(".is-collapsed")) group.addEventListener("transitionend", revealCurrent, { once: true });
    return () => {
      observer.disconnect();
      panel.removeEventListener("focusin", revealFocus);
      group?.removeEventListener("transitionend", revealCurrent);
    };
  }, [section, currentGroup, favoriteActive ? prefix : null, collapsed]);

  return <aside id={id} className="dk-sidebar" aria-label="导航">
    <button type="button" className="dk-toolbar-search" title={`搜索文件与命令（${keyHint("K")}）`} aria-label="搜索文件与命令"
      aria-haspopup="dialog" aria-keyshortcuts={isMac ? "Meta+K" : "Control+K"} onClick={onSearch}>
      <Icon name="search" size={15} /><span>搜索</span><kbd aria-hidden="true">{keyHint("K")}</kbd>
    </button>
    {!online && <div className="dk-offline" role="status">
      <Icon name="cloudOff" size={14} /><span><strong>离线</strong>显示本机保存的内容</span>
      <button type="button" onClick={reconnect}>重试</button>
    </div>}
    <nav className="dk-nav" ref={nav}>
      {groups.map(group => ({ ...group, items: group.items.filter(item => !navHidden.hidden.includes(item.key) || item.key === section || item.count || item.live) }))
        .filter(group => group.items.length).map((group, index) => <Fragment key={group.label}><NavSection label={group.label} closed={!collapsed && navFold.isCollapsed(group.label)}
        holdsActive={!favoriteActive && group.items.some(item => item.key === section)} onToggle={() => navFold.toggle(group.label)}>
        {group.items.map(item => <SideItem key={item.key} item={item} active={section === item.key && !favoriteActive}
          onClick={() => onNavigate(item.key)} onContextMenu={event => void sideMenu(event, item)}
          dropPath={item.key === "files" && section === "files" ? "" : undefined} />)}
      </NavSection>
      {index === 0 && <DesktopFavorites current={section === "files" || section === "private" ? prefix : null}
        closed={!collapsed && navFold.isCollapsed("常用文件夹")} onToggle={() => navFold.toggle("常用文件夹")}
        canMoveInto={item => item.private ? section === "private" : section === "files"}
        onOpen={item => onNavigate(item.private ? "private" : "files", item.path)} />}</Fragment>)}
    </nav>
    <SpaceUsage summary={usage} local={local} unlocked={privateUnlocked}
      collapsed={collapsed} online={online} onManage={() => onNavigate("storage")} />
    <button type="button" className="dk-account" onClick={event => void accountMenu(event)} aria-label="账号菜单"
      aria-description={updateItem ? `有新版本 ${update!.available!.version}` : undefined} title={updateItem ? `账号菜单 · 有新版本 ${update!.available!.version}` : "账号菜单"} aria-haspopup="menu">
      <span className="dk-account-avatar"><Avatar name={api.displayName(session)} src={api.avatarUrl(session.avatar_version)} size={26} />
        {updateItem && <i className="dk-update-dot" aria-hidden="true" />}</span>
      <strong className="dk-account-text">{api.displayName(session)}</strong>
      <Icon name="more" size={15} />
    </button>
  </aside>;
}
