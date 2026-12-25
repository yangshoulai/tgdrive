/**
 * 桌面侧栏的「常用文件夹」：与网页端共用收藏数据（user/favorites.tsx，按账号保存在服务端，多台设备同步）。
 * - 文件夹右键「固定到侧栏」，或把文件夹从文件列表拖到这一组的空白处／末尾的放置区固定；
 * - 拖到某个常用文件夹上是把文件移进去（与其他侧栏项一致）；常用文件夹之间拖动排序；
 * - 右键（原生菜单）：打开、更改图标、上移、下移、从侧栏移除。
 * 私密文件夹锁定时也显示，点开后进入私密空间并请求解锁；已不存在的显示为灰色，点击时提示移除。
 */
import { useEffect, useState, type DragEvent } from "react";
import * as api from "../api";
import { Icon, toast } from "../ui";
import {
  FavoriteIconDialog, UNLOCK_REQUEST_EVENT, favoriteIcon, favoritesLoaded, folderName, pinFolders, privateIcon, reorderFavorites, unpinFolder, useFavorites,
  type Favorite,
} from "../user/favorites";
import { DRAG_TYPE, draggedKeys, requestMove } from "./file-entries";
import { nativeMenu } from "./native";
import { NavSection } from "./nav-section";

const FAVORITE_DRAG = "application/x-tessera-favorite";

export function DesktopFavorites({ current, canMoveInto, onOpen, closed, onToggle }: {
  /** 分组收起（nav-section.tsx）。 */
  closed: boolean; onToggle: () => void;
  /** 当前打开的文件夹（文件或私密空间页），用于高亮；其他页为 null。 */
  current: string | null;
  /** 当前页面能否接收「移进这个文件夹」：文件列表在场时才能执行移动。 */
  canMoveInto: (item: Favorite) => boolean;
  onOpen: (item: Favorite) => void;
}) {
  const list = useFavorites();
  const [drop, setDrop] = useState<number | null>(null);
  const [moveOver, setMoveOver] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [armed, setArmed] = useState(false);
  const [choosing, setChoosing] = useState<string | null>(null);
  // 文件列表开始拖动时显示末尾的放置区，松开在这里即固定。
  useEffect(() => {
    const start = (event: globalThis.DragEvent) => { if (event.dataTransfer?.types.includes(DRAG_TYPE)) setArmed(true); };
    const stop = () => { setArmed(false); setDrop(null); setMoveOver(null); };
    window.addEventListener("dragstart", start); window.addEventListener("dragend", stop); window.addEventListener("drop", stop);
    return () => { window.removeEventListener("dragstart", start); window.removeEventListener("dragend", stop); window.removeEventListener("drop", stop); };
  }, []);

  const paths = list.map(item => item.path);
  const isReorder = (event: DragEvent) => event.dataTransfer.types.includes(FAVORITE_DRAG);
  const isFiles = (event: DragEvent) => event.dataTransfer.types.includes(DRAG_TYPE);

  /** 拖到组内空白处或末尾的放置区：排序移到最后，或把文件夹固定到最后。 */
  const overEnd = (event: DragEvent) => {
    if (!isReorder(event) && !isFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = isReorder(event) ? "move" : "link";
    setMoveOver(null); setDrop(list.length);
  };
  const dropAt = (event: DragEvent, target: number) => {
    event.preventDefault(); event.stopPropagation();
    setDrop(null); setDragging(null); setArmed(false);
    const moving = event.dataTransfer.getData(FAVORITE_DRAG);
    if (moving) {
      const from = paths.indexOf(moving);
      if (from < 0) return;
      const next = [...paths]; next.splice(from, 1); next.splice(target > from ? target - 1 : target, 0, moving);
      if (next.join("\n") !== paths.join("\n")) void reorderFavorites(next);
      return;
    }
    const keys = draggedKeys(event.dataTransfer);
    if (keys) void pinFolders(keys, target);
  };

  const open = (item: Favorite) => {
    if (item.missing) {
      toast.info(`“${folderName(item.path)}”已不存在`, { label: "从侧栏移除", onClick: () => void unpinFolder(item.path) });
      return;
    }
    onOpen(item);
    if (item.locked) window.dispatchEvent(new CustomEvent(UNLOCK_REQUEST_EVENT));
  };
  const menu = async (item: Favorite) => {
    const index = paths.indexOf(item.path);
    const shift = (offset: number) => { const next = [...paths]; next.splice(index, 1); next.splice(index + offset, 0, item.path); void reorderFavorites(next); };
    const choice = await nativeMenu([
      { id: "open", label: "打开" },
      { separator: true },
      { id: "icon", label: "更改图标" },
      { separator: true },
      { id: "up", label: "上移", enabled: index > 0 },
      { id: "down", label: "下移", enabled: index >= 0 && index < list.length - 1 },
      { separator: true },
      { id: "remove", label: "从侧栏移除" },
    ]);
    if (choice === "open") open(item);
    else if (choice === "icon") setChoosing(item.path);
    else if (choice === "up") shift(-1);
    else if (choice === "down") shift(1);
    else if (choice === "remove") void unpinFolder(item.path);
  };

  if (!list.length && !favoritesLoaded()) return null;
  const chosen = choosing ? list.find(item => item.path === choosing) : undefined;
  return <NavSection label="常用文件夹" closed={closed} onToggle={onToggle} holdsActive={current !== null && paths.includes(current)}
    className={`dk-favorites${drop !== null ? " is-dropping" : ""}`}
    onDragOver={overEnd} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) { setDrop(null); setMoveOver(null); } }}
    onDrop={event => { if (isReorder(event) || isFiles(event)) dropAt(event, drop ?? list.length); }}>
    {list.map((item, index) => {
      const name = folderName(item.path), active = current === item.path, icon = favoriteIcon(item);
      const movable = !item.missing && canMoveInto(item);
      return <button key={item.path} type="button" draggable
        className={`dk-nav-item dk-side-item${active ? " is-active" : ""}${item.missing ? " is-muted" : ""}${moveOver === item.path ? " is-drop-target" : ""}${dragging === item.path ? " is-dragging" : ""}${drop === index ? " drop-before" : ""}${drop === index + 1 && index === list.length - 1 ? " drop-after" : ""}`}
        aria-current={active ? "page" : undefined}
        title={item.missing ? `${name}（已不存在）` : item.locked ? `${api.privatePathLabel(item.path)}（已锁定，点击后解锁）` : api.privatePathLabel(item.path)}
        onClick={() => open(item)}
        onContextMenu={event => { event.preventDefault(); void menu(item); }}
        onDragStart={event => { event.dataTransfer.setData(FAVORITE_DRAG, item.path); event.dataTransfer.effectAllowed = "move"; setDragging(item.path); }}
        onDragEnd={() => { setDragging(null); setDrop(null); }}
        onDragOver={event => {
          if (isReorder(event)) {
            event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = "move";
            const rect = event.currentTarget.getBoundingClientRect();
            setDrop(event.clientY > rect.top + rect.height / 2 ? index + 1 : index);
          } else if (isFiles(event)) {
            // 文件拖到常用文件夹上：移进去（页面不能执行移动时不接收，交给组的放置区）。
            event.stopPropagation();
            if (!movable) { overEnd(event); return; }
            event.preventDefault(); event.dataTransfer.dropEffect = "move"; setDrop(null); setMoveOver(item.path);
          }
        }}
        onDragLeave={() => setMoveOver(value => value === item.path ? null : value)}
        onDrop={event => {
          if (isReorder(event)) { dropAt(event, drop ?? index); return; }
          if (!isFiles(event) || !movable) return;
          event.preventDefault(); event.stopPropagation(); setMoveOver(null); setArmed(false);
          const keys = draggedKeys(event.dataTransfer);
          if (keys) requestMove(keys, item.path);
        }}>
        <Icon name={icon} size={16} /><span>{name}</span>
        {item.private && icon !== privateIcon(item) && <Icon name={privateIcon(item)} size={12} className="dk-favorite-lock" />}
      </button>;
    })}
    {!list.length && <p className={`dk-favorites-empty${armed ? " is-armed" : ""}${drop !== null ? " is-over" : ""}`}>
      {armed || drop !== null ? "松开即可固定到侧栏" : "拖入文件夹或右键固定"}</p>}
    {list.length > 0 && (armed || dragging) && <div className={`dk-favorites-drop${drop === list.length ? " is-over" : ""}`}>
      {dragging ? "移到最后" : "松开即可固定到侧栏"}</div>}
    {chosen && <FavoriteIconDialog item={chosen} onClose={() => setChoosing(null)} />}
  </NavSection>;
}
