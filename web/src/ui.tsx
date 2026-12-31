/** Tessera 设计系统基元：所有页面只通过这里的组件表达按钮、表单、浮层和反馈。 */
import { Children, Fragment, cloneElement, createContext, isValidElement, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type AnchorHTMLAttributes, type ButtonHTMLAttributes, type CSSProperties, type KeyboardEventHandler, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { BRAND, TAGLINE } from "./brand";
import { base as markBase, fold, markUrl, plane, tiles as markTiles, wing } from "./brand-mark.js";
import { FILE_PAGE_SIZES } from "./pagination";
import { fadeOut } from "./overlay-leave";

/* ---------- 图标 ---------- */

const ICONS = {
  folder: "M3 7.2A2.2 2.2 0 0 1 5.2 5h3.6l2 2.2h8A2.2 2.2 0 0 1 21 9.4v8.4a2.2 2.2 0 0 1-2.2 2.2H5.2A2.2 2.2 0 0 1 3 17.8z",
  folderPlus: "M3 7.2A2.2 2.2 0 0 1 5.2 5h3.6l2 2.2h8A2.2 2.2 0 0 1 21 9.4v8.4a2.2 2.2 0 0 1-2.2 2.2H5.2A2.2 2.2 0 0 1 3 17.8zM12 11v6m-3-3h6",
  file: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zm0 0v5h5",
  /** 新标签页：带标题栏的窗口加号（不用文件夹轮廓，与「新建文件夹」区分）。 */
  newTab: "M5.2 4h13.6A2.2 2.2 0 0 1 21 6.2v11.6a2.2 2.2 0 0 1-2.2 2.2H5.2A2.2 2.2 0 0 1 3 17.8V6.2A2.2 2.2 0 0 1 5.2 4zM3 8.5h18M12 11.5v5m-2.5-2.5h5",
  fileText: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zm0 0v5h5M9 13h6m-6 4h4",
  image: "M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm-1 12 4.5-4.5 4 4 2.5-2.5L20 17M15.5 9.5h.01",
  video: "M4 6h11a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Zm12 4.5 5-3v9l-5-3",
  audio: "M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm11-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  archive: "M4 4h16v4H4zm1 4v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4",
  code: "m8 8-4 4 4 4m8-8 4 4-4 4M14 5l-4 14",
  home: "m3 11 9-7 9 7v8a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
  at: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm0 0v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1",
  wrap: "M4 6h16M4 12h12.5a3.5 3.5 0 0 1 0 7H13m0 0 2-2m-2 2 2 2M4 18h5",
  key: "M20 8.5A4.5 4.5 0 1 1 15.5 4 4.5 4.5 0 0 1 20 8.5Zm-7.7 3.2L4 20v1h3.5v-2.5H10V16h2.3l1.4-3.2",
  book: "M4 5a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2zm0 15a2 2 0 0 0 2 2h13v-4",
  users: "M16 20v-1.5A3.5 3.5 0 0 0 12.5 15h-5A3.5 3.5 0 0 0 4 18.5V20m6-8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm6-5a2.5 2.5 0 0 1 0 5m4 8v-1.5a3.5 3.5 0 0 0-2.5-3.35",
  send: "M21 3 3 10.5l7 2.5m11-10-8 18-3-8m11-10L10 13",
  box: "M4 7.5 12 3l8 4.5v9L12 21l-8-4.5zm0 0 8 4.5 8-4.5M12 12v9",
  chat: "M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9l-4 3.5V16H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z",
  pulse: "M3 12h4l2-6 4 12 2-6h6",
  chart: "M4 20V10m6 10V4m6 16v-7m4 7H3",
  search: "m20 20-4.2-4.2M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14Z",
  upload: "M12 15V4m0 0L7.5 8.5M12 4l4.5 4.5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3",
  download: "M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3",
  plus: "M12 5v14M5 12h14",
  more: "M12 6h.01M12 12h.01M12 18h.01",
  eye: "M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12Zm9.5 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
  trash: "M4 7h16m-10 4v6m4-6v6M9 7V4h6v3M6 7l1 13h10l1-13",
  copy: "M9 9h10v11H9zM5 15V5a1 1 0 0 1 1-1h9",
  share: "M12 15V3.5M8 7.5l4-4 4 4M5 12.5V19a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6.5",
  link: "M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.2 1.2M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-9-9h18M12 3c2.5 2.6 3.7 5.6 3.7 9s-1.2 6.4-3.7 9c-2.5-2.6-3.7-5.6-3.7-9S9.5 5.6 12 3Z",
  lock: "M7 11V8a5 5 0 0 1 10 0v3M6 11h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1Z",
  unlock: "M7 11V8a5 5 0 0 1 9.6-2M6 11h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1Z",
  check: "m5 12.5 4.5 4.5L19 7.5",
  filter: "M4 6.5h16M7 12h10m-6.5 5.5h3",
  /** 排序：一上一下两个箭头（filter 的三条横线只表示筛选）。 */
  sort: "M7.5 5v14m0 0L4 15.5M7.5 19l3.5-3.5M16.5 19V5m0 0L13 8.5M16.5 5 20 8.5",
  fingerprint: "M5.5 17.2c.9-1.6 1.3-3.4 1.3-5.2a5.2 5.2 0 0 1 8.6-3.9M17 11c.1 3.1-.4 6.2-1.7 9M3.8 13.5V12a8.2 8.2 0 0 1 13.5-6.3M19.5 8.7c.5 1 .7 2.1.7 3.3 0 1.9-.2 3.7-.6 5.5M8 20c1.5-2.4 2.3-5.2 2.3-8a1.7 1.7 0 0 1 3.4 0c0 3.2-.8 6.3-2.4 9",
  bell: "M12 3.5a5.5 5.5 0 0 0-5.5 5.5v3.2L4.8 15.6a.9.9 0 0 0 .8 1.4h12.8a.9.9 0 0 0 .8-1.4l-1.7-3.4V9A5.5 5.5 0 0 0 12 3.5ZM9.8 20a2.4 2.4 0 0 0 4.4 0",
  gauge: "M4.2 18a9 9 0 1 1 15.6 0H4.2ZM12 14l4-5M6 12h1m5-6v1m5 5h1",
  aspectRatio: "M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm2 6V9h3m7 4v2h-3",
  captions: "M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm2 6h2m3 0h5M7 15h6m3 0h1",
  adjustments: "M3 7.5h3m5 0h10M3 16.5h10m5 0h3M11 7.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm7 9a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z",
  checkCircle: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-4-9 2.8 2.8L16 9.6",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-14v5l3 2",
  history: "M3.5 12a8.5 8.5 0 1 0 2.5-6l-2.5 2.5M3.5 4v4.5H8M12 7.5V12l3 2",
  alert: "M12 3.5 2.5 20h19zM12 10v4.5m0 2.5h.01",
  info: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-10v5m0-8h.01",
  x: "M6 6l12 12M18 6 6 18",
  paperclip: "M20.5 11.5 12 20a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.4 8.4a1.7 1.7 0 0 1-2.4-2.4L15 7.5",
  pin: "m8 3 8 0-1 5 4 5H5l4-5-1-5M12 13v8",
  minimize: "M5 16h14",
  miniPlayer: "M21 9V5H3v14h7m3-7h8v7h-8z",
  menuBar: "M4 3.5h16a1 1 0 0 1 1 1v3H3v-3a1 1 0 0 1 1-1ZM12 21V11m-4 4 4-4 4 4",
  maximize: "M5 5h14v14H5z",
  restore: "M8 8h12v12H8zM4 16V4h12",
  fullscreen: "M8 3H3v5m13-5h5v5M3 16v5h5m8 0h5v-5",
  exitFullscreen: "M3 8h5V3m8 0v5h5M8 21v-5H3m18 0h-5v5",
  chevronRight: "m9 6 6 6-6 6",
  chevronDown: "m6 9 6 6 6-6",
  chevronUp: "m6 15 6-6 6 6",
  /* 侧栏收藏可选的文件夹图标（user/favorites.tsx 的 FAVORITE_ICONS）。 */
  star: "m12 3.5 2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z",
  heart: "M12 20s-7.5-4.4-8.6-9.6A4.6 4.6 0 0 1 12 7.2a4.6 4.6 0 0 1 8.6 3.2C19.5 15.6 12 20 12 20z",
  film: "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm3 0v16m10-16v16M3 8h4m10 0h4M3 12h18M3 16h4m10 0h4",
  camera: "M9.5 5h5l1.5 2h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h3zM8.5 12.5a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0",
  briefcase: "M4 7h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1zm5 0V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M3 13h18",
  graduation: "m2.5 9.5 9.5-4.5 9.5 4.5-9.5 4.5zM6.5 11.5V16c3 2.2 8 2.2 11 0v-4.5M21.5 9.5v5",
  gamepad: "M7 7h10a4 4 0 0 1 4 4v2a4 4 0 0 1-7 2.6h-4A4 4 0 0 1 3 13v-2a4 4 0 0 1 4-4zm0 3v4m-2-2h4m6.5-.8h.01M17.5 13h.01",
  bookmark: "M7 3.5h10a1 1 0 0 1 1 1v16l-6-3.6-6 3.6v-16a1 1 0 0 1 1-1z",
  cloud: "M7.5 18.5a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18.4 9.6a4.5 4.5 0 0 1-.9 8.9z",
  cloudOff: "M3.5 3.5l17 17M7.5 18.5a4.5 4.5 0 0 1-.6-8.96 6 6 0 0 1 1.5-3.1M11 3.7a6 6 0 0 1 7.4 5.9 4.5 4.5 0 0 1 2.5 7.6M17 18.5H7.5",
  flag: "M5 21V4.5m0 0h12.5l-2.5 4 2.5 4H5",
  palette: "M12 3.5a8.5 8.5 0 1 0 0 17c1.1 0 1.6-.8 1.3-1.7l-.5-1.3a1.5 1.5 0 0 1 1.4-2h2.1A4.2 4.2 0 0 0 20.5 11 8.2 8.2 0 0 0 12 3.5zM7.5 11.5h.01m3-4h.01m4.5 1.5h.01",
  music: "M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm12-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
  playlist: "M4 6h11M4 11h11M4 16h6m10-9v8.5m0 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zm0-8.5 2-1",
  tv: "M4 7h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1zm4 15h8M8 3l4 4 4-4",
  headphones: "M3 18v-6a9 9 0 0 1 18 0v6M3 18a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3zm18 0a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3z",
  coffee: "M17 8h1a4 4 0 0 1 0 8h-1M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4zM6 2v3m4-3v3m4-3v3",
  gift: "M3 8h18v4H3zm2 4h14v9H5zm7-4v13m0-13S9.5 3 7.5 4.5 9 8 12 8zm0 0s2.5-5 4.5-3.5S15 8 12 8z",
  plane: "M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z",
  car: "M5 17H3v-5l2-5h14l2 5v5h-2M3 12h18M5 17a2 2 0 1 0 4 0 2 2 0 0 0-4 0zm10 0a2 2 0 1 0 4 0 2 2 0 0 0-4 0zm-6 0h6",
  map: "M9 4 3 6v14l6-2 6 2 6-2V4l-6 2zm0 0v14m6-12v14",
  calendar: "M5 5h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM4 10h16M8 3v4m8-4v4",
  cart: "M3 4h2l2.4 11h11.2L21 7H6.2M9 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2zm9 0a1 1 0 1 0 0-2 1 1 0 0 0 0 2z",
  wallet: "M4 6h15a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2h12v3m-1 7h.01",
  trophy: "M8 21h8m-4-4v4M7 4h10v5a5 5 0 0 1-10 0zm0 2H4a3 3 0 0 0 3 3m10-3h3a3 3 0 0 1-3 3",
  rocket: "M4.5 16.5c-1.5 1.3-2 5-2 5s3.7-.5 5-2c.7-.8.7-2.1-.1-2.9a2.2 2.2 0 0 0-2.9-.1zM12 15l-3-3a22 22 0 0 1 2-3.9A12.9 12.9 0 0 1 22 2c0 2.7-.8 7.5-6 11a22.4 22.4 0 0 1-4 2zm-3-3H4s.6-3 2-4c1.6-1.1 5 0 5 0m1 7v5s3-.6 4-2c1.1-1.6 0-5 0-5",
  leaf: "M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.5 19 2c1 2 2 4.2 2 8 0 5.5-4.8 10-10 10zM2 21c0-3 1.9-5.4 5.1-6C9.5 14.5 12 13 13 12",
  smile: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zm-4-7s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01",
  utensils: "M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2M7 2v20m14-7V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3zm0 0v7",
  tag: "M12.6 2.6A2 2 0 0 0 11.2 2H4a2 2 0 0 0-2 2v7.2c0 .5.2 1 .6 1.4l8.7 8.7a2.4 2.4 0 0 0 3.4 0l6.6-6.6a2.4 2.4 0 0 0 0-3.4zM7.5 7.5h.01",
  building: "M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18zm0-10H4a2 2 0 0 0-2 2v8h4m12-13h2a2 2 0 0 1 2 2v11h-4M10 6h4m-4 4h4m-4 4h4m-4 4h4",
  baby: "M9 12h.01M15 12h.01M10 16c.5.3 1.2.5 2 .5s1.5-.2 2-.5M19 6.3a9 9 0 0 1 1.8 3.9 2 2 0 0 1 0 3.6 9 9 0 0 1-17.6 0 2 2 0 0 1 0-3.6A9 9 0 0 1 12 3c2 0 3.5 1.1 3.5 2.5s-.9 2.5-2 2.5c-.8 0-1.5-.4-1.5-1",
  paw: "M11 5a2 2 0 1 0 -4 0 2 2 0 0 0 4 0zm7 3a2 2 0 1 0-4 0 2 2 0 0 0 4 0zm2 6a2 2 0 1 0-4 0 2 2 0 0 0 4 0zM9 10a5 5 0 0 0-5 5c0 2.2 1.8 4 4 4 1 0 1.5-.5 2.5-.5s1.5.5 2.5.5a3 3 0 0 0 3-3c0-3.3-3.1-6-7-6zM6 8a2 2 0 1 0-4 0 2 2 0 0 0 4 0z",
  dumbbell: "M6.5 6.5v11m11-11v11M3 9v6m18-6v6M6.5 12h11M3 9h3.5M3 15h3.5m11-6H21m-3.5 6H21",
  sprout: "M7 20h10m-5 0v-9m0 0c0-3-2-5-6-5 0 3 2 5 6 5zm0-2c0-3 2-5 6-5 0 3-2 5-6 5z",
  arrowLeft: "M19 12H5m6-6-6 6 6 6",
  arrowRight: "M5 12h14m-6-6 6 6-6 6",
  arrowBoth: "M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4",
  external: "M14 4h6v6m0-6-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  logout: "M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 16l-4-4 4-4m-4 4h10",
  menu: "M4 6h16M4 12h16M4 18h16",
  list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
  compare: "M4 5h6v14H4zm10 0h6v14h-6z",
  gridView: "M4 4h7v7H4zm9 0h7v7h-7zM4 13h7v7H4zm9 0h7v7h-7z",
  edit: "M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16zm9.5-13.5 4 4",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 8a7 7 0 0 1 14 0",
  mail: "M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5zm.5-.5 7.5 6 7.5-6",
  move: "M3 7.2A2.2 2.2 0 0 1 5.2 5h3.6l2 2.2h8A2.2 2.2 0 0 1 21 9.4v8.4a2.2 2.2 0 0 1-2.2 2.2H5.2A2.2 2.2 0 0 1 3 17.8zM9 13.5h6m-2.5-2.5 2.5 2.5-2.5 2.5",
  shield: "M12 3 4.5 6v6c0 4.4 3.2 7.8 7.5 9 4.3-1.2 7.5-4.6 7.5-9V6z",
  server: "M4 4h16v6H4zm0 10h16v6H4zm3-7h.01M7 17h.01",
  monitor: "M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm4 15h8m-4-3v3",
  // 电脑屏幕里的放大镜：查询本机内容。
  searchLocal: "M4.5 4h15A1.5 1.5 0 0 1 21 5.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 15.5v-10A1.5 1.5 0 0 1 4.5 4ZM8 20.5h8M11.4 7.2a2.7 2.7 0 1 1 0 5.4a2.7 2.7 0 0 1 0-5.4Zm2 4.7 2 2",
  hardDrive: "M6 5h12l3 10v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-4zm-3 10h18M7 17.5h.01M10 17.5h.01",
  play: "M7 4.8v14.4a.8.8 0 0 0 1.2.7l11.3-7.2a.8.8 0 0 0 0-1.4L8.2 4.1a.8.8 0 0 0-1.2.7Z",
  pause: "M8 5v14M16 5v14",
  previous: "M5 5v14m13-14L8 12l10 7V5Z",
  next: "M19 5v14M6 5l10 7-10 7V5Z",
  sun: "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0-13v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4",
  moon: "M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z",
  refresh: "M20 11a8 8 0 0 0-14.6-4.5L4 8m0-4v4h4m-4 5a8 8 0 0 0 14.6 4.5L20 16m0 4v-4h-4",
  shuffle: "M16 4h4v4M4 20 20 4M20 16v4h-4m-1-5 5 5M4 4l5 5",
  repeat: "m17 2 3 3-3 3M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3m16-3v2a4 4 0 0 1-4 4H4",
  repeatOne: "m17 2 3 3-3 3M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3m16-3v2a4 4 0 0 1-4 4H4m7-9.5 1.5-1v5.5",
  sequence: "M4 6h11M4 12h11M4 18h7m8-9v9m0 0-2.5-2.5M19 18l2.5-2.5",
  volume: "M11 5 6 9H3v6h3l5 4zm4.5 3.5a5 5 0 0 1 0 7m3-10a9 9 0 0 1 0 13",
  volumeLow: "M11 5 6 9H3v6h3l5 4zm4.5 3.5a5 5 0 0 1 0 7",
  volumeMute: "M11 5 6 9H3v6h3l5 4zm11 4-6 6m0-6 6 6",
  zoomIn: "m20 20-4.2-4.2M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14Zm0-10v6m-3-3h6",
  zoomOut: "m20 20-4.2-4.2M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14Zm-3-7h6",
  rotate: "M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5",
  crop: "M6 2v14a2 2 0 0 0 2 2h14M2 6h14a2 2 0 0 1 2 2v14",
  chevronLeft: "m15 6-6 6 6 6",
  fitScreen: "M4 9V5a1 1 0 0 1 1-1h4m6 0h4a1 1 0 0 1 1 1v4m0 6v4a1 1 0 0 1-1 1h-4m-6 0H5a1 1 0 0 1-1-1v-4",
  keyboard: "M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Zm3 4h.01M11 10h.01M15 10h.01M7 14h.01M17 14h.01M10 14h4",
  sparkle: "M12 4.5 13.6 9a2 2 0 0 0 1.4 1.4l4.5 1.6-4.5 1.6a2 2 0 0 0-1.4 1.4L12 19.5l-1.6-4.5A2 2 0 0 0 9 13.6L4.5 12 9 10.4A2 2 0 0 0 10.4 9zM18.5 3v3.5M16.75 4.75h3.5",
  stop: "M7 7h10v10H7z",
  arrowUp: "M12 19V5m-6 6 6-6 6 6",
  arrowDown: "M12 5v14m6-6-6 6-6-6",
  zap: "M13 3 5 13.5h6L10 21l8-10.5h-6z",
  brain: "M9.5 4.5A2.5 2.5 0 0 0 7 7v.2A3 3 0 0 0 5 10a3 3 0 0 0 1 2.2A3 3 0 0 0 7.5 17a2.5 2.5 0 0 0 4.5 1.5V6a1.5 1.5 0 0 0-2.5-1.5ZM14.5 4.5A2.5 2.5 0 0 1 17 7v.2A3 3 0 0 1 19 10a3 3 0 0 1-1 2.2 3 3 0 0 1-1.5 4.8 2.5 2.5 0 0 1-4.5 1.5",
  cursor: "m5 4 13 5.5-5.5 2-2 5.5zm8 8 5 5",
  wrench: "M14.7 6.3a4 4 0 0 0-5.2 5.2L4 17v3h3l5.5-5.5a4 4 0 0 0 5.2-5.2l-2.5 2.5-2.7-.3-.3-2.7z",
  sidebar: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm4 0v16",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3a7.4 7.4 0 0 0-.1-1.3l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-2.2-1.3L14.3 3h-4l-.4 2.4a7.4 7.4 0 0 0-2.2 1.3l-2.4-1-2 3.4 2 1.6a7.4 7.4 0 0 0 0 2.6l-2 1.6 2 3.4 2.4-1a7.4 7.4 0 0 0 2.2 1.3l.4 2.4h4l.4-2.4a7.4 7.4 0 0 0 2.2-1.3l2.4 1 2-3.4-2-1.6c.1-.4.1-.9.1-1.3Z",
} as const;
export type IconName = keyof typeof ICONS;

/** 实心版本：外形描边 + 用奇偶规则挖空细节的填充，镂空处透出背景，不依赖底色。缓存状态（手动实心、自动空心）与星标用到。 */
const FILLED: Partial<Record<IconName, { shape: string; holes: string }>> = {
  hardDrive: { shape: "M6 5h12l3 10v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-4z", holes: "M3 14.4h18v1.2H3zM6.2 17.5a.8.8 0 1 0 1.6 0a.8.8 0 1 0-1.6 0zM9.2 17.5a.8.8 0 1 0 1.6 0a.8.8 0 1 0-1.6 0z" },
  // 文件星标：已加星标时实心。
  star: { shape: "m12 3.5 2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z", holes: "" },
};

/** 给第三方组件（视频播放器）用的图标标记字符串，与 Icon 同一套线性图标。 */
export function iconMarkup(name: IconName, size = 22) {
  return `<svg class="tessera-icon" aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${ICONS[name]}"/></svg>`;
}

export function Icon({ name, size = 18, className, filled = false }: { name: IconName; size?: number; className?: string; filled?: boolean }) {
  const solid = filled ? FILLED[name] : undefined;
  return (
    <svg className={className} aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      {name === "more" ? [5, 12, 19].map(cy => <circle key={cy} cx="12" cy={cy} r="1.65" fill="currentColor" stroke="none" />)
        : solid ? <><path d={solid.shape} /><path d={solid.shape + solid.holes} fill="currentColor" fillRule="evenodd" stroke="none" /></>
        : <path d={ICONS[name]} />}
    </svg>
  );
}

/* ---------- 品牌 ---------- */

/** 使用和站点图标相同的内嵌 SVG，渐变的标识符隔离在每张图片内。 */
export function LogoMark({ size = 24 }: { size?: number }) {
  return <img className="logo-mark" src={markUrl} width={size} height={size} alt="" draggable={false} />;
}

export type AssistantMarkState = "idle" | "thinking" | "tool" | "writing";

/** 文件助手标识：与品牌 LogoMark 同一套造型——三块圆角拼片，右上角用四芒星区分文件助手。
 * 自身就是完整的徽标，外层容器不再加底色或描边。运行状态只在消息头像与右下角入口里有动效（抽屉顶部保持静止）：
 * thinking 瓦片依次明暗、星芒旋转闪烁；tool 瓦片依次向内咬合；writing 星芒轻柔闪烁；idle 静止。 */
export function AssistantMark({ size = 20, state = "idle" }: { size?: number; state?: AssistantMarkState }) {
  return (
    <svg className={`assistant-mark is-${state}`} viewBox="0 0 100 100" width={size} height={size} aria-hidden="true">
      <path className="assistant-mark-bg" d={markBase} />
      <path className="assistant-mark-tile is-a" d={markTiles[0]} />
      <path className="assistant-mark-tile is-d" d={markTiles[1]} />
      <path className="assistant-mark-tile is-c" d={markTiles[2]} />
      <path className="assistant-mark-spark" d="M69 12C72 25 74 27 87 30Q88 31 87 32C74 35 72 37 69 50Q68 51 67 50C64 37 62 35 49 32Q48 31 49 30C62 27 64 25 67 12Q68 11 69 12Z" />
    </svg>
  );
}

export function Brand({ href = "/", suffix, tagline = false }: { href?: string; suffix?: string; /** 在名称下方显示品牌标语 */ tagline?: boolean }) {
  return (
    <a className={`brand${tagline ? " has-tagline" : ""}`} href={href} aria-label={`${BRAND} 首页`}>
      <LogoMark />
      {tagline ? <span className="brand-text"><span className="brand-name">{BRAND}</span><span className="brand-tagline">{TAGLINE}</span></span> : <span className="brand-name">{BRAND}</span>}
      {suffix && <span className="brand-suffix">{suffix}</span>}
    </a>
  );
}

/* ---------- 按钮 ---------- */

export const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const shortcutAria = (shortcut: string) => shortcut.replace(/Mod/g, IS_MAC ? "Meta" : "Control").replace(/⌘/g, "Meta+").replace(/⇧/g, "Shift+").replace(/⌫/g, "Backspace").replace(/↵/g, "Enter").replace(/\bDel\b/g, "Delete");
export function shortcutLabel(shortcut: string): string {
  if (shortcut.endsWith("++")) return `${shortcutLabel(shortcut.slice(0, -2))}${IS_MAC ? "" : " + "}+`;
  const labels: Record<string, string> = { Mod: IS_MAC ? "⌘" : "Ctrl", Meta: "⌘", Control: "Ctrl", Shift: IS_MAC ? "⇧" : "Shift", Alt: IS_MAC ? "⌥" : "Alt", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Enter: "↵", Escape: "Esc", Backspace: IS_MAC ? "⌫" : "Backspace", Space: "空格" };
  return shortcut.split("+").map(key => labels[key] ?? (/^[a-z]$/.test(key) ? key.toUpperCase() : key)).join(IS_MAC ? "" : " + ");
}

/** 下载沿用传入的授权与版本地址；在用户点击或按键触发时调用。name 用于 blob: 地址（否则浏览器用随机名）。 */
export function downloadFile(href: string, name = "") {
  const link = document.createElement("a");
  link.href = href; link.download = name; link.hidden = true;
  document.body.append(link); link.click(); link.remove();
}

/** ghost-danger：安静的危险操作（如「取消密码」「清除全部」），不抢主按钮的位置。 */
export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "ghost-danger";
type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: "sm" | "md" | "lg";
  icon?: IconName;
  loading?: boolean;
  block?: boolean;
  /** 只提供提示和无障碍标记，按键由所属区域处理。 */
  shortcut?: string;
};
export function Button({ variant = "secondary", size = "md", icon, loading, block, shortcut, className = "", children, disabled, type = "button", ...rest }: ButtonProps) {
  return (
    <button type={type} data-dismiss={children === "取消" || children === "关闭" ? "" : undefined} className={`btn btn-${variant} btn-${size}${block ? " btn-block" : ""}${loading && !icon ? " is-waiting" : ""} ${className}`} disabled={disabled || loading} aria-busy={loading || undefined} aria-keyshortcuts={shortcut ? shortcutAria(shortcut) : undefined} title={shortcut ? `${typeof children === "string" ? children : "快捷键"}（${shortcutLabel(shortcut)}）` : undefined} {...rest}>
      {loading ? <span className="spinner" aria-hidden="true" /> : icon && <Icon name={icon} size={size === "sm" ? 15 : 17} />}
      {children && <span className="btn-label">{children}</span>}
    </button>
  );
}

/** 外观与 Button 一致的链接：下载、打开新页面等需要真实地址的操作用它，不要手写 btn 类名。 */
export function ButtonLink({ variant = "secondary", size = "md", icon, shortcut, className = "", children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { variant?: ButtonVariant; size?: "sm" | "md" | "lg"; icon?: IconName; shortcut?: string }) {
  return (
    <a className={`btn btn-${variant} btn-${size} ${className}`} aria-keyshortcuts={shortcut ? shortcutAria(shortcut) : undefined} title={shortcut ? `${typeof children === "string" ? children : "快捷键"}（${shortcutLabel(shortcut)}）` : undefined} {...rest}>
      {icon && <Icon name={icon} size={size === "sm" ? 15 : 17} />}
      {children && <span>{children}</span>}
    </a>
  );
}

/** 长列表滚动后出现在右下角（文件助手入口上方）的「返回顶部」按钮；按钮 portal 到 body，不受列表行的包含块影响。 */
export function BackToTop({ threshold = 800 }: { threshold?: number }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    let frame = 0;
    const check = () => { frame = 0; setVisible(window.scrollY > threshold); };
    const scrolled = () => { if (!frame) frame = requestAnimationFrame(check); };
    check();
    window.addEventListener("scroll", scrolled, { passive: true });
    return () => { window.removeEventListener("scroll", scrolled); if (frame) cancelAnimationFrame(frame); };
  }, [threshold]);
  if (!visible) return null;
  return createPortal(<button type="button" className="back-to-top" aria-label="返回顶部" title="返回顶部"
    onClick={() => window.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })}>
    <Icon name="arrowUp" size={18} /></button>, document.body);
}

export function IconButton({ id, icon, label, onClick, variant = "ghost", size = "md", disabled, active, shortcut, spinning, className = "" }: { id?: string; className?: string; icon: IconName; label: string; onClick?: () => void; variant?: "ghost" | "secondary"; size?: "sm" | "md"; disabled?: boolean; active?: boolean; shortcut?: string; spinning?: boolean }) {
  return (
    <button id={id} type="button" className={`icon-btn icon-btn-${variant} icon-btn-${size}${active ? " is-active" : ""}${spinning ? " is-spinning" : ""} ${className}`} aria-busy={spinning || undefined} onClick={onClick} aria-label={label} aria-keyshortcuts={shortcut ? shortcutAria(shortcut) : undefined} title={shortcut ? `${label}（${shortcutLabel(shortcut)}）` : label} disabled={disabled} aria-pressed={active}>
      <Icon name={icon} size={size === "sm" ? 16 : 18} />
    </button>
  );
}

/* ---------- 状态标签 ---------- */

export type Tone = "neutral" | "success" | "warning" | "danger" | "accent" | "public";
export function Badge({ tone = "neutral", icon, children, dot }: { tone?: Tone; icon?: IconName; children: ReactNode; dot?: boolean }) {
  return (
    <span className={`badge badge-${tone}`}>
      {dot && <i className="badge-dot" aria-hidden="true" />}
      {icon && <Icon name={icon} size={13} />}
      {children}
    </span>
  );
}

/* ---------- 表单 ---------- */

export function Field({ label, hint, error, children, htmlFor }: { label: string; hint?: ReactNode; error?: string; children: ReactNode; htmlFor?: string }) {
  const id = useId();
  const content = Children.toArray(children);
  const control = content.find(child => isValidElement(child) && (child.type === ByteSizeInput || typeof child.type === "string" && ["input", "select", "textarea"].includes(child.type)));
  const input = isValidElement<{ id?: string; "aria-describedby"?: string; "aria-invalid"?: boolean }>(control) ? control : null;
  const inputId = htmlFor ?? input?.props.id ?? (input ? `${id}-input` : undefined);
  const descriptionId = `${id}-description`;
  return (
    <div className={`field${error ? " has-error" : ""}`}>
      <label className="field-label" htmlFor={inputId}>{label}</label>
      {content.map(child => child === input ? cloneElement(input, {
        id: inputId, "aria-invalid": error ? true : input.props["aria-invalid"],
        "aria-describedby": [input.props["aria-describedby"], (error || hint) && descriptionId].filter(Boolean).join(" ") || undefined,
      }) : child)}
      {error ? <p id={descriptionId} className="field-error" role="alert"><Icon name="alert" size={14} /><span>{error}</span></p> : hint && <p id={descriptionId} className="field-hint">{hint}</p>}
    </div>
  );
}

const BYTE_UNITS = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 } as const;
type ByteUnit = keyof typeof BYTE_UNITS;
function byteDisplay(value: string): { amount: string; unit: ByteUnit } {
  const bytes = Number(value), unit = bytes >= BYTE_UNITS.GB ? "GB" : bytes >= BYTE_UNITS.MB ? "MB" : "KB";
  return { amount: value.trim() && Number.isFinite(bytes) ? String(bytes / BYTE_UNITS[unit]) : "", unit };
}

/** 容量输入使用易读单位，向表单回传整数字节；切换单位只改变显示，不修改容量。 */
export function ByteSizeInput({ label, value, onChange, min, max, id, "aria-describedby": describedBy, "aria-invalid": invalid }: {
  label: string; value: string; onChange: (value: string) => void; min: number; max: number; id?: string;
  "aria-describedby"?: string; "aria-invalid"?: boolean;
}) {
  const [display, setDisplay] = useState(() => byteDisplay(value)), reported = useRef(value);
  useEffect(() => {
    // 保留用户正在输入的小数格式；只有重置或外部回填才重新选择显示单位。
    if (value !== reported.current) { reported.current = value; setDisplay(byteDisplay(value)); }
  }, [value]);
  function changeAmount(amount: string) {
    setDisplay(current => ({ ...current, amount }));
    const bytes = amount.trim() ? Number(amount) * BYTE_UNITS[display.unit] : NaN;
    const next = Number.isFinite(bytes) ? String(Math.round(bytes)) : "";
    reported.current = next;
    onChange(next);
  }
  function changeUnit(unit: ByteUnit) {
    const amount = Number(display.amount);
    setDisplay({ amount: display.amount.trim() && Number.isFinite(amount) ? String(amount * BYTE_UNITS[display.unit] / BYTE_UNITS[unit]) : display.amount, unit });
  }
  return <div className="input-affix byte-size-input">
    <input id={id} className="input" type="number" inputMode="decimal" step="any" min={min / BYTE_UNITS[display.unit]} max={max / BYTE_UNITS[display.unit]}
      value={display.amount} onChange={event => changeAmount(event.target.value)} aria-describedby={describedBy} aria-invalid={invalid} />
    <select className="input" aria-label={`${label}单位`} value={display.unit} onChange={event => changeUnit(event.target.value as ByteUnit)}>
      {Object.keys(BYTE_UNITS).map(unit => <option key={unit} value={unit}>{unit}</option>)}
    </select>
  </div>;
}

export function PasswordField({ label, value, onChange, name, autoComplete = "current-password", hint, error, disabled, autoFocus }: {
  label: string; value: string; onChange: (value: string) => void; name?: string;
  autoComplete?: "current-password" | "new-password" | "off"; hint?: ReactNode; error?: string; disabled?: boolean; autoFocus?: boolean;
}) {
  const id = useId();
  const [visible, setVisible] = useState(false), [capsLock, setCapsLock] = useState(false);
  return <div className="password-field">
    <Field label={label} htmlFor={id} error={error} hint={capsLock ? <span className="tone-warning">大写锁定已开启</span> : hint}>
      <input id={id} name={name} className="input" type={visible ? "text" : "password"} value={value}
        onChange={event => onChange(event.target.value)} autoComplete={autoComplete} autoFocus={autoFocus} disabled={disabled}
        autoCapitalize="none" spellCheck={false} onKeyDown={event => setCapsLock(event.getModifierState("CapsLock"))}
        onKeyUp={event => setCapsLock(event.getModifierState("CapsLock"))} onBlur={() => setCapsLock(false)} />
      <Button variant="ghost" size="sm" className="password-field-toggle" disabled={disabled} aria-pressed={visible}
        aria-controls={id} aria-label={`${visible ? "隐藏" : "显示"}${label}`} onClick={() => setVisible(value => !value)}>{visible ? "隐藏" : "显示"}</Button>
    </Field>
  </div>;
}

/** 开关。默认是带标题与说明的设置行；compact 用于表格行内，没有可见文字，标题作为 aria-label 与悬停提示。 */
export function Switch({ checked, onChange, label, description, disabled, compact = false }: { checked: boolean; onChange: (value: boolean) => void; label: string; description?: ReactNode; disabled?: boolean; compact?: boolean }) {
  if (compact) return (
    <label className={`toggle${disabled ? " is-disabled" : ""}`} title={label}>
      <input type="checkbox" role="switch" className="switch-input" aria-label={label} checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
      <span className="switch-track" aria-hidden="true"><span className="switch-thumb" /></span>
    </label>
  );
  return (
    <label className={`switch-row${disabled ? " is-disabled" : ""}`}>
      <span className="switch-copy">
        <span className="switch-label">{label}</span>
        {description && <span className="switch-description">{description}</span>}
      </span>
      <input type="checkbox" role="switch" className="switch-input" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
      <span className="switch-track" aria-hidden="true"><span className="switch-thumb" /></span>
    </label>
  );
}

export function Checkbox({ checked, indeterminate, onChange, label, disabled }: { disabled?: boolean; checked: boolean; indeterminate?: boolean; onChange: (value: boolean) => void; label: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = Boolean(indeterminate); }, [indeterminate]);
  return <input ref={ref} type="checkbox" className="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} aria-label={label} onClick={event => event.stopPropagation()} />;
}

export function SearchInput({ value, onChange, onSubmit, onClear, placeholder, label, shortcut }: { value: string; onChange: (value: string) => void; onSubmit?: () => void; onClear?: () => void; placeholder: string; label: string; shortcut?: string }) {
  return (
    <form className="search-input" role="search" noValidate onSubmit={event => { event.preventDefault(); onSubmit?.(); }}>
      {!onSubmit && <Icon name="search" size={16} />}
      <input value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder} aria-label={label} aria-keyshortcuts={shortcut ? shortcutAria(shortcut) : undefined} title={shortcut ? `${label}（${shortcutLabel(shortcut)}）` : undefined} enterKeyHint="search" />
      {value && <button type="button" className="search-clear" aria-label="清除搜索" onClick={() => { onChange(""); onClear?.(); }}><Icon name="x" size={14} /></button>}
      {onSubmit && <button type="submit" className="search-submit" title="搜索" aria-label="提交搜索"><Icon name="search" size={16} /></button>}
    </form>
  );
}

/** 快速筛选标签：单选，一行放不下时横向滚动；键盘用左右方向键切换（与 Segmented 相同的单选语义）。 */


/**
 * 页面级标签页（设置页、控制台的分区）：下划线样式，窄屏横向滚动。只负责切换，内容由调用方按 value 渲染；
 * 方向键、Home／End 在标签间移动并立即切换（与 Segmented 相同）。同一组里的少量选项筛选请用 Segmented。
 */
export function Tabs<T extends string>({ value, options, onChange, label, className = "" }: { value: T; options: { value: T; label: string; icon?: IconName; count?: number }[]; onChange: (value: T) => void; label: string; className?: string }) {
  return (
    <div className={`tabs ${className}`} role="tablist" aria-label={label}>
      {options.map((option, index) => (
        <button key={option.value} type="button" role="tab" aria-selected={value === option.value} tabIndex={value === option.value ? 0 : -1}
          className={`tab${value === option.value ? " is-active" : ""}`} onClick={() => onChange(option.value)}
          onKeyDown={event => {
            const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            if (!offset && event.key !== "Home" && event.key !== "End") return;
            event.preventDefault();
            const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 : (index + offset + options.length) % options.length;
            onChange(options[next].value);
            const target = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next];
            target?.focus(); target?.scrollIntoView({ block: "nearest", inline: "nearest" });
          }}>
          {option.icon && <Icon name={option.icon} size={15} />}
          <span>{option.label}</span>
          {option.count !== undefined && option.count > 0 && <span className="tab-count">{option.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label, disabled, shortcut, showLabels = false }: { value: T; options: { value: T; label: string; icon?: IconName; count?: number }[]; onChange: (value: T) => void; label: string; disabled?: boolean; shortcut?: string; /** 有图标时同时显示文字（默认只显示图标） */ showLabels?: boolean }) {
  return (
    <div className="segmented" role="radiogroup" aria-label={label} aria-keyshortcuts={shortcut ? shortcutAria(shortcut) : undefined} title={shortcut ? `${label}（${shortcutLabel(shortcut)}）` : undefined}>
      {options.map((option, index) => (
        <button key={option.value} type="button" role="radio" disabled={disabled} aria-checked={value === option.value} tabIndex={value === option.value || (!options.some(item => item.value === value) && index === 0) ? 0 : -1} className={value === option.value ? "is-active" : ""} onClick={() => onChange(option.value)} title={shortcut ? `${option.label}（${shortcutLabel(shortcut)} 切换）` : option.icon && !showLabels ? option.label : undefined}
          onKeyDown={event => {
            const offset = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 0;
            if (!offset && event.key !== "Home" && event.key !== "End") return;
            event.preventDefault();
            const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 : (index + offset + options.length) % options.length;
            onChange(options[next].value);
            event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("[role=radio]")[next]?.focus();
          }}>
          {option.icon && <Icon name={option.icon} size={15} />}
          {(!option.icon || showLabels || option.count !== undefined) && <span className={option.icon && !showLabels ? "sr-only" : ""}>{option.label}</span>}
          {option.count !== undefined && <span className="segmented-count">{option.count}</span>}
        </button>
      ))}
    </div>
  );
}

/* ---------- 浮层 ---------- */

const FOCUSABLE = "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";
const modalStack: HTMLElement[] = [];
// 弹窗里再打开的弹窗（例如确认下载里的解锁）。React 先挂载子组件，同一次渲染里一起打开时子弹窗会先进入 body 与 modalStack，
// 被外层盖住并设为 inert；所以按嵌套层级排序：层级更深的始终在上层（z-index 与 modalStack 顺序一致）。
const ModalDepth = createContext(0);
/** preview：图片与播放器的固定深色画布；reader：文本、PDF、电子书等阅读界面，跟随当前主题（令牌见 00-tokens.css）。 */
export type PreviewSurface = "preview" | "reader";
export const OverlaySurface = createContext<PreviewSurface | undefined>(undefined);
function syncModalInert() {
  modalStack.forEach((item, index) => {
    item.toggleAttribute("inert", index < modalStack.length - 1);
    item.parentElement?.toggleAttribute("data-stacked", index > 0);
  });
}
/** 最小化的小窗按最小化的先后排列：快捷键 I 只恢复最近最小化的一个，新小窗排在已有小窗上方。 */
const minimizedStack: HTMLElement[] = [];
/** 最近最小化、且匹配 selector 的小窗（例如只看音视频小窗）；没有时返回 null。 */
export const latestMinimized = (selector: string) => [...minimizedStack].reverse().find(node => node.matches(selector)) ?? null;
let scrollLocks = 0;
let restoreScroll: (() => void) | null = null;

/** 固定背景并记住原位置；触屏不能只依赖 overflow，嵌套弹框共用同一把滚动锁。 */
export function lockPageScroll() {
  if (scrollLocks++ === 0) {
    const body = document.body, x = window.scrollX, y = window.scrollY;
    const properties = ["position", "top", "left", "width", "paddingRight"] as const;
    const previous = properties.map(name => [name, body.style[name]] as const);
    const gutter = window.innerWidth - document.documentElement.clientWidth;
    const padding = parseFloat(getComputedStyle(body).paddingRight) || 0;
    body.style.position = "fixed"; body.style.top = `${-y}px`; body.style.left = `${-x}px`; body.style.width = "100%";
    if (gutter > 0) body.style.paddingRight = `${padding + gutter}px`;
    body.classList.add("has-modal");
    restoreScroll = () => {
      for (const [name, value] of previous) body.style[name] = value;
      body.classList.remove("has-modal");
      window.scrollTo({ left: x, top: y, behavior: "instant" });
    };
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--scrollLocks === 0) { restoreScroll?.(); restoreScroll = null; }
  };
}

const focusable = (node: HTMLElement) => Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(item => item.tabIndex >= 0 && item.getClientRects().length > 0);
const WINDOW_POINTER = "(min-width: 861px) and (hover: hover) and (pointer: fine)";
const RESIZE_CURSORS = { n: "ns-resize", e: "ew-resize", s: "ns-resize", w: "ew-resize", ne: "nesw-resize", se: "nwse-resize", sw: "nesw-resize", nw: "nwse-resize" } as const;
type ResizeDirection = keyof typeof RESIZE_CURSORS;

/* 焦点框只在键盘导航时显示：Tab、方向键等切到键盘模式，指针按下切回指针模式。
 * Esc、Enter 不改变模式，所以鼠标打开的弹窗按 Esc 关闭后，焦点归还到原按钮时也不会出现焦点框。 */
const NAVIGATION_KEYS = new Set(["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
if (typeof document !== "undefined") {
  const root = document.documentElement;
  document.addEventListener("pointerdown", () => { root.dataset.input = "pointer"; }, true);
  document.addEventListener("keydown", event => { if (NAVIGATION_KEYS.has(event.key)) root.dataset.input = "keyboard"; }, true);
}

/** 输入、选择、进度条与菜单优先使用各自的键盘操作。 */
export function isShortcutControl(target: Element): boolean {
  return Boolean(target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='slider'], [role='spinbutton'], [role='combobox'], [role^='menu'], .menu, .art-settings"));
}

/** 窗口四周 8px（含圆角被裁掉的角落）也是缩放区：返回方向，离窗口更远时返回 null。 */
function resizeEdge(rect: DOMRect, x: number, y: number, band = 8): ResizeDirection | null {
  if (x < rect.left - band || x > rect.right + band || y < rect.top - band || y > rect.bottom + band) return null;
  const vertical = y <= rect.top + 16 ? "n" : y >= rect.bottom - 16 ? "s" : "";
  const horizontal = x <= rect.left + 16 ? "w" : x >= rect.right - 16 ? "e" : "";
  return (vertical + horizontal || null) as ResizeDirection | null;
}

/** 把记住的窗口尺寸换算到新的宽高比：保持面积，再整体缩小到视口之内。 */
/** 记住的窗口尺寸按面积换算到当前宽高比；缩小时用和样式相同的边距（背景层四周各 24px，`.modal` 最高为可视高度减 48px），
 *  否则窗口高度会被样式截短而宽度不变，竖屏视频两侧留出黑边。 */
function fitAspect(size: { width: number; height: number }, ratio: number) {
  const width = Math.sqrt(size.width * size.height * ratio), height = width / ratio;
  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
  const scale = Math.min(1, (window.innerWidth - 48) / width, (viewportHeight - 48) / height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/** 独立查看器的辅助对话框在预览全屏时仍需可见。 */
export const FullscreenDialogContext = createContext(false);

export type WindowMaximize = {
  toggleMaximize: () => Promise<void>;
  onMaximized: (listener: (maximized: boolean) => void) => () => void;
};

export function Modal({ title, description, onClose, children, footer, actions, headerTools, backdropStyle, menuItems = [], compactActions = false, size: modalSize = "md", icon, leading, tone, dismissible = true, closable = true, className = "", style, initialFocus = "auto", onKeyDownCapture, expandable = false, windowMaximize, expandActionTarget, expandActionClassName, fullscreenInMenu = true, pinnable = false, minimizable = false, minimizeShortcut = true, minimizeActionTarget, minimizedContent, windowKey, windowShortcuts = false, windowMenu = true, movable = false, resizable, aspectRatio, minimizeRequest, surface }: { title: string; description?: ReactNode; onClose: () => void; children?: ReactNode; footer?: ReactNode; actions?: ReactNode; headerTools?: ReactNode; backdropStyle?: CSSProperties; menuItems?: MenuItem[]; /** 窄预览窗口将窗口操作合并到更多菜单。 */ compactActions?: boolean; size?: "sm" | "md" | "lg" | "xl"; icon?: IconName; leading?: ReactNode; tone?: Tone; dismissible?: boolean; /** false 时不显示右上角关闭按钮（必须完成的对话框） */ closable?: boolean; className?: string; style?: CSSProperties; initialFocus?: "auto" | "dialog" | "cancel"; onKeyDownCapture?: KeyboardEventHandler<HTMLDivElement>; expandable?: boolean; /** 指定全屏按钮的工具栏位置，null 表示目标尚未挂载。 */ expandActionTarget?: HTMLElement | null; expandActionClassName?: string; /** 播放器已提供全屏入口时，省去窗口菜单里的重复入口。 */ fullscreenInMenu?: boolean; pinnable?: boolean; minimizable?: boolean; minimizedContent?: ReactNode; windowKey?: string; windowShortcuts?: boolean;
  /** 省略时在页面内最大化。独立窗口由宿主控制，null 表示宿主不支持。 */
  windowMaximize?: WindowMaximize | null;
  /** 单独控制最小化与恢复的 I 快捷键。 */ minimizeShortcut?: boolean;
  /** 宿主指定迷你模式入口在工具栏的位置，null 表示目标尚未挂载。 */ minimizeActionTarget?: HTMLElement | null;
  /** false 时不显示「更多」菜单（宿主自己在头部放常用操作）：菜单项不再显示，可最小化的窗口改为单独的最小化按钮。 */ windowMenu?: boolean; /** 拖动头部移动窗口（正常与最小化分别记住位置，最大化与全屏时不生效） */ movable?: boolean;
  /** 桌面上拖动四边或四角调整窗口大小；值是记住尺寸用的名称（同名窗口共用），双击边角还原默认大小。手机、最大化、全屏与最小化时不生效。 */ resizable?: string;
  /** 调整大小时保持的宽高比（视频窗口），按住 Shift 自由调整；记住的尺寸按面积换算到当前比例，同名窗口的横竖内容不会互相留下黑边。 */ aspectRatio?: number;
  /** 由外部要求最小化：数值变化（非 0）时最小化，例如打开另一类预览时把正在播放的窗口收成小窗。 */ minimizeRequest?: number;
  /** 透传给挂到页面根部的子弹框与菜单，供宿主应用查看器配色。 */ surface?: PreviewSurface }) {
  const id = useId();
  const fullscreenDialog = useContext(FullscreenDialogContext);
  const [portalTarget] = useState(() => fullscreenDialog && !surface ? overlayRoot() : document.body);
  const ref = useRef<HTMLDivElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const [maximized, setMaximized] = useState(false), [fullscreen, setFullscreen] = useState(false), [switchingScreen, setSwitchingScreen] = useState(false);
  const [pinned, setPinned] = useState(false), [minimized, setMinimized] = useState(false);
  const supportsFullscreen = Boolean(document.fullscreenEnabled && document.documentElement.requestFullscreen);
  const canMaximize = expandable && windowMaximize !== null;
  useEffect(() => windowMaximize?.onMaximized(setMaximized), [windowMaximize]);
  const minimizeKey = windowShortcuts && minimizeShortcut ? "I" : undefined;
  const previousFocus = useRef(document.activeElement as HTMLElement | null);
  const closeRef = useRef(onClose);
  const dismissibleRef = useRef(dismissible);
  const pinnedRef = useRef(pinned);
  closeRef.current = onClose;
  dismissibleRef.current = dismissible;
  pinnedRef.current = pinned;
  const [offsets, setOffsets] = useState<Record<"normal" | "mini", { x: number; y: number }>>({ normal: { x: 0, y: 0 }, mini: { x: 0, y: 0 } });
  const depth = useContext(ModalDepth);
  const parentSurface = useContext(OverlaySurface);
  const activeSurface = surface ?? parentSurface;
  const [moving, setMoving] = useState(false);
  const expanded = !minimized && (fullscreen || (maximized && !windowMaximize));
  const sizeKey = resizable ? `tessera:window-size:${resizable}` : "";
  const [size, setSize] = useState<{ width: number; height: number } | null>(() => {
    try { const value = sizeKey ? JSON.parse(localStorage.getItem(sizeKey) ?? "null") : null; return value && value.width > 0 && value.height > 0 ? value : null; } catch { return null; }
  });
  const [windowPointer, setWindowPointer] = useState(() => window.matchMedia(WINDOW_POINTER).matches);
  const [resizing, setResizing] = useState<ResizeDirection | null>(null);
  const resizeCleanup = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const node = backdrop.current;
    if (!node || minimized) return;
    const viewport = window.visualViewport;
    const sync = () => {
      node.style.setProperty("--modal-viewport-height", `${viewport?.height ?? window.innerHeight}px`);
      node.style.setProperty("--modal-viewport-top", `${viewport?.offsetTop ?? 0}px`);
    };
    sync(); window.addEventListener("resize", sync);
    viewport?.addEventListener("resize", sync); viewport?.addEventListener("scroll", sync);
    return () => {
      window.removeEventListener("resize", sync);
      viewport?.removeEventListener("resize", sync); viewport?.removeEventListener("scroll", sync);
    };
  }, [minimized]);
  useEffect(() => {
    const media = window.matchMedia(WINDOW_POINTER);
    const sync = () => { resizeCleanup.current?.(); setResizing(null); setWindowPointer(media.matches); };
    media.addEventListener("change", sync);
    return () => { media.removeEventListener("change", sync); resizeCleanup.current?.(); };
  }, []);
  const sized = Boolean(resizable && windowPointer && size && !expanded && !minimized);
  const shown = sized && size ? aspectRatio ? fitAspect(size, aspectRatio) : size : null;
  const positionable = movable && !expanded && (minimized || windowPointer);
  function startResize(event: ReactPointerEvent<HTMLElement>, direction: ResizeDirection) {
    const node = ref.current;
    if (!resizable || !windowPointer || !node || expanded || minimized || event.pointerType === "touch" || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault(); event.stopPropagation();
    resizeCleanup.current?.();
    const rect = node.getBoundingClientRect(), startX = event.clientX, startY = event.clientY, base = offsets.normal;
    const outer = backdrop.current && getComputedStyle(backdrop.current);
    const west = direction.includes("w"), east = direction.includes("e"), north = direction.includes("n"), south = direction.includes("s");
    const maxWidth = Math.min(west ? rect.right - 8 : window.innerWidth - 8 - rect.left, window.innerWidth - (outer ? parseFloat(outer.paddingLeft) + parseFloat(outer.paddingRight) : 0));
    const maxHeight = Math.min(north ? rect.bottom - 8 : window.innerHeight - 8 - rect.top, window.innerHeight - (outer ? parseFloat(outer.paddingTop) + parseFloat(outer.paddingBottom) : 0));
    // 自动适配的竖屏或矮窗口可能小于常规最小尺寸，开始拖动时不强制放大。
    const minWidth = Math.min(420, rect.width, maxWidth), minHeight = Math.min(300, rect.height, maxHeight);
    const handle = event.currentTarget, pointerId = event.pointerId;
    handle.setPointerCapture(pointerId);
    let latest = { width: rect.width, height: rect.height }, changed = false;
    setResizing(direction);
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      const dx = next.clientX - startX, dy = next.clientY - startY;
      if (!dx && !dy) return;
      let width = west || east ? Math.round(Math.max(minWidth, Math.min(maxWidth, rect.width + (west ? -dx : dx)))) : rect.width;
      let height = north || south ? Math.round(Math.max(minHeight, Math.min(maxHeight, rect.height + (north ? -dy : dy)))) : rect.height;
      if (aspectRatio && !next.shiftKey) {
        // 保持比例：角上按变化更大的方向驱动，边上由被拖动的那一维驱动，另一维随之计算并一起受上下限约束。
        const byWidth = (west || east) && (!(north || south) || Math.abs(width - rect.width) / rect.width >= Math.abs(height - rect.height) / rect.height);
        const low = Math.max(minWidth, minHeight * aspectRatio), high = Math.min(maxWidth, maxHeight * aspectRatio);
        width = Math.round(Math.max(Math.min(low, high), Math.min(high, byWidth ? width : height * aspectRatio)));
        height = Math.round(width / aspectRatio);
      }
      latest = { width, height };
      changed = true;
      setSize(latest);
      // 弹窗由网格居中：补偿尺寸变化引起的位移，让拖动边的对侧保持不动。
      setOffsets(current => ({ ...current, normal: {
        x: base.x + (west ? -1 : east ? 1 : 0) * (width - rect.width) / 2,
        y: base.y + (north ? -1 : south ? 1 : 0) * (height - rect.height) / 2,
      } }));
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end);
      window.removeEventListener("resize", end);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      resizeCleanup.current = null;
    };
    const end = (next: Event) => {
      if (next instanceof PointerEvent && next.pointerId !== pointerId) return;
      cleanup(); setResizing(null);
      if (changed) try { localStorage.setItem(sizeKey, JSON.stringify(latest)); } catch { /* 隐私模式不保存 */ }
    };
    resizeCleanup.current = cleanup;
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", end); window.addEventListener("pointercancel", end);
    window.addEventListener("resize", end);
  }
  function resetSize() {
    setSize(null); setOffsets(current => ({ ...current, normal: { x: 0, y: 0 } }));
    try { localStorage.removeItem(sizeKey); } catch { /* 忽略 */ }
  }
  const offset = offsets[minimized ? "mini" : "normal"];
  const resizeEnabled = Boolean(resizable && windowPointer && !expanded && !minimized);
  /** 窗口有圆角且裁剪溢出，角上的缩放区有一部分落在遮罩上：按下遮罩时先判断是否在窗口边缘，在则开始缩放，不能当作点击外部关闭窗口。 */
  const edgeOf = (event: { clientX: number; clientY: number; target: EventTarget; currentTarget: EventTarget }) =>
    resizeEnabled && event.target === event.currentTarget && ref.current ? resizeEdge(ref.current.getBoundingClientRect(), event.clientX, event.clientY) : null;
  // 关闭时淡出。预览窗口（画面、播放器）与小窗直接消失。
  useLayoutEffect(() => () => {
    const node = backdrop.current;
    if (node && !node.matches(".is-minimized, .is-expanded, :has(> .preview-modal)")) fadeOut(node, { inner: ".modal" });
  }, []);
  useEffect(() => { setMinimized(false); setOffsets({ normal: { x: 0, y: 0 }, mini: { x: 0, y: 0 } }); }, [windowKey]);
  /** 把位移限制在视口内（四周留 8px），头部的窗口按钮始终可见；窗口比视口大时只保证左上角不出界。 */
  const clampOffset = (rect: DOMRect, base: { x: number; y: number }, dx: number, dy: number) => {
    const edge = 8, limit = (start: number, end: number, size: number, delta: number) =>
      Math.max(edge - start, Math.min(Math.max(edge - start, size - edge - end), delta));
    return { x: base.x + limit(rect.left, rect.right, window.innerWidth, dx), y: base.y + limit(rect.top, rect.bottom, window.innerHeight, dy) };
  };
  function startMove(event: ReactPointerEvent<HTMLElement>) {
    const node = ref.current;
    if (!movable || !node || expanded || event.button !== 0 || !event.isPrimary) return;
    if ((event.target as Element).closest("button, a, input, select, textarea, [role='button'], .menu")) return;
    // 窄屏的预览几乎占满屏幕，只允许拖动最小化的小窗。
    if (!minimized && !windowPointer) return;
    event.preventDefault();
    const mode = minimized ? "mini" : "normal", base = offsets[mode], rect = node.getBoundingClientRect();
    const startX = event.clientX, startY = event.clientY;
    setMoving(true);
    const move = (next: PointerEvent) => setOffsets(current => ({ ...current, [mode]: clampOffset(rect, base, next.clientX - startX, next.clientY - startY) }));
    const end = () => {
      setMoving(false);
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end);
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", end); window.addEventListener("pointercancel", end);
  }
  useLayoutEffect(() => {
    const node = ref.current;
    if (!minimized || !node) return;
    minimizedStack.push(node);
    // 同时最小化多个预览（例如边看视频边听音乐）：没有手动拖过的新小窗放到已有小窗上方，不互相遮挡。
    if (movable && !offsets.mini.x && !offsets.mini.y) {
      const rect = node.getBoundingClientRect();
      const others = [...document.querySelectorAll<HTMLElement>(".modal.is-minimized")].filter(item => item !== node)
        .map(item => item.getBoundingClientRect()).filter(other => other.left < rect.right && other.right > rect.left);
      if (others.length) {
        const dy = Math.min(...others.map(other => other.top)) - 12 - rect.bottom;
        if (dy < 0) setOffsets(current => ({ ...current, mini: clampOffset(rect, current.mini, 0, dy) }));
      }
    }
    return () => { const index = minimizedStack.indexOf(node); if (index >= 0) minimizedStack.splice(index, 1); };
  }, [minimized]);
  useEffect(() => {
    if (!positionable || (!offset.x && !offset.y)) return;
    // 窗口缩小后把已移动的窗口拉回可见区域。
    const fit = () => {
      const node = ref.current;
      if (!node) return;
      const mode = minimized ? "mini" : "normal";
      setOffsets(current => {
        const next = clampOffset(node.getBoundingClientRect(), current[mode], 0, 0);
        return next.x === current[mode].x && next.y === current[mode].y ? current : { ...current, [mode]: next };
      });
    };
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [positionable, minimized, offset.x, offset.y]);
  useEffect(() => {
    if (!expandable) return;
    const node = backdrop.current;
    const sync = () => setFullscreen(document.fullscreenElement === node);
    document.addEventListener("fullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      if (node && document.fullscreenElement && node.contains(document.fullscreenElement)) void document.exitFullscreen().catch(() => {});
    };
  }, [expandable]);
  async function toggleFullscreen() {
    if (!backdrop.current || switchingScreen) return;
    setSwitchingScreen(true);
    try {
      if (document.fullscreenElement && backdrop.current.contains(document.fullscreenElement)) await document.exitFullscreen();
      else await backdrop.current.requestFullscreen();
    } catch { toast.error("无法进入全屏，可以使用最大化预览。"); }
    finally { setSwitchingScreen(false); }
  }
  useEffect(() => { if (minimizeRequest && minimizable && !minimized) void minimize(); }, [minimizeRequest]);
  async function minimize() {
    if (switchingScreen) return;
    setSwitchingScreen(true);
    try {
      if (document.fullscreenElement && backdrop.current?.contains(document.fullscreenElement)) await document.exitFullscreen();
      setMinimized(true);
    } catch { toast.error("请先退出全屏，再最小化预览。"); }
    finally { setSwitchingScreen(false); }
  }
  async function toggleMaximize() {
    if (switchingScreen || !canMaximize) return;
    setSwitchingScreen(true);
    try {
      if (document.fullscreenElement && backdrop.current?.contains(document.fullscreenElement)) await document.exitFullscreen();
      if (windowMaximize) await windowMaximize.toggleMaximize();
      else setMaximized(value => !value);
    } catch { toast.error(document.fullscreenElement ? "请先退出全屏，再调整预览窗口。" : "无法调整预览窗口大小。"); }
    finally { setSwitchingScreen(false); }
  }
  const handleWindowKey: KeyboardEventHandler<HTMLDivElement> = event => {
    onKeyDownCapture?.(event);
    if (!windowShortcuts || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement, key = event.key.toLowerCase();
    if (!event.currentTarget.contains(target) || event.currentTarget.closest("[inert]") || isShortcutControl(target)) return;
    if (event.shiftKey && key !== "f") return;
    if ((key !== "i" || !minimizable || !minimizeKey) && (key !== "f" || !expandable) && (key !== "p" || !pinnable)) return;
    event.preventDefault(); event.stopPropagation();
    if (event.repeat || switchingScreen) return;
    event.currentTarget.classList.remove("is-chrome-idle");
    if (key === "p") setPinned(value => !value);
    else if (key === "i") { if (minimized) setMinimized(false); else void minimize(); }
    else {
      setMinimized(false);
      if (event.shiftKey || !supportsFullscreen) void toggleMaximize(); else void toggleFullscreen();
    }
  };
  const focusWindowHeader = (event: ReactPointerEvent<HTMLElement>) => {
    const target = event.target as Element;
    if (windowShortcuts && !isShortcutControl(target) && !target.closest("button, a, summary, [role='button']")) ref.current?.focus({ preventScroll: true });
    if (movable) startMove(event);
  };
  useEffect(() => {
    if (!minimizeKey || !minimizable || !minimized) return;
    // 小窗口释放页面焦点后，仍可恢复；其他弹窗与输入控件不受影响。
    const restore = (event: KeyboardEvent) => {
      if (modalStack.length || minimizedStack.at(-1) !== ref.current || event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.key.toLowerCase() !== "i") return;
      if (!(event.target instanceof Element) || isShortcutControl(event.target) || event.target.closest(".assistant-drawer, .assistant-page, .sidebar") || document.querySelector(".menu")) return;
      event.preventDefault(); event.stopPropagation(); setMinimized(false);
    };
    document.addEventListener("keydown", restore);
    return () => document.removeEventListener("keydown", restore);
  }, [minimizeKey, minimizable, minimized]);
  useLayoutEffect(() => {
    if (minimized) return;
    const previous = previousFocus.current;
    const node = ref.current;
    if (!node) return;
    const above = modalStack.findIndex(item => Number(item.dataset.modalDepth ?? 0) > depth);
    modalStack.splice(above < 0 ? modalStack.length : above, 0, node);
    syncModalInert();
    const unlockScroll = lockPageScroll();
    // 表单优先聚焦输入控件，危险确认聚焦取消，预览聚焦对话框本身。
    const preferred = initialFocus === "cancel" ? node.querySelector<HTMLElement>("[data-cancel]")
      : initialFocus === "auto" ? node.querySelector<HTMLElement>("[data-initial-focus]:not(:disabled)")
        ?? focusable(node).find(item => item.matches("[autofocus], .modal-body input, .modal-body select, .modal-body textarea")) : undefined;
    if (modalStack.at(-1) === node) (preferred ?? node).focus({ preventScroll: true });
    const handleKey = (event: KeyboardEvent) => {
      if (modalStack.at(-1) !== node || event.defaultPrevented || event.isComposing) return;
      if ((event.target as HTMLElement).closest?.(".menu")) return;
      if (event.key === "Escape") {
        event.preventDefault(); event.stopPropagation();
        if (event.repeat || pinnedRef.current) return;
        // 全屏中的 Esc 只还原视图，避免同时关掉正在播放的预览。
        if (document.fullscreenElement && backdrop.current?.contains(document.fullscreenElement)) void document.exitFullscreen().catch(() => {});
        else if (dismissibleRef.current) closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusable(node);
      if (!items.length) { event.preventDefault(); node.focus(); return; }
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && (document.activeElement === node || document.activeElement === first || !node.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === node || document.activeElement === last || !node.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("keydown", handleKey);
      const wasTop = modalStack.at(-1) === node;
      modalStack.splice(modalStack.indexOf(node), 1);
      syncModalInert();
      unlockScroll();
      if (wasTop && previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [minimized, initialFocus]);
  const expandAction = expandable && (supportsFullscreen || canMaximize) && !minimized && (expandActionTarget === undefined ? !compactActions : expandActionTarget !== null) && <IconButton
    icon={supportsFullscreen ? fullscreen ? "exitFullscreen" : "fullscreen" : maximized ? "restore" : "maximize"}
    label={supportsFullscreen ? fullscreen ? "退出全屏" : "全屏预览" : maximized ? "还原预览" : "最大化预览"}
    shortcut={windowShortcuts ? "F" : undefined} size="sm" active={supportsFullscreen ? fullscreen : maximized} disabled={switchingScreen}
    className={expandActionClassName}
    onClick={() => void (supportsFullscreen ? toggleFullscreen() : toggleMaximize())} />;
  return createPortal(<OverlaySurface.Provider value={activeSurface}><ModalDepth.Provider value={depth + 1}>
    <div ref={backdrop} data-surface={activeSurface} style={backdropStyle || depth ? { ...backdropStyle, ...(depth ? { "--modal-depth": depth } : {}) } as CSSProperties : undefined} className={`modal-backdrop${!minimized && (maximized || fullscreen) ? " is-expanded" : ""}${fullscreen ? " is-fullscreen" : ""}${minimized ? " is-minimized" : ""}`} role="presentation"
      onPointerDown={event => { const edge = edgeOf(event); if (edge) startResize(event, edge); }}
      onPointerMove={event => { if (!resizing) event.currentTarget.style.cursor = (() => { const edge = edgeOf(event); return edge ? RESIZE_CURSORS[edge] : ""; })(); }}
      onMouseDown={event => { if (event.target === event.currentTarget && !edgeOf(event) && dismissible && !pinned && !minimized && modalStack.at(-1) === ref.current) onClose(); }}>
      <div ref={ref} data-modal-depth={depth || undefined} className={`modal modal-${modalSize} ${className}${expanded ? " is-expanded" : ""}${minimized ? " is-minimized" : ""}${positionable ? " is-movable" : ""}${moving ? " is-moving" : ""}${sized ? " is-sized" : ""}${resizing ? " is-resizing" : ""}`}
        style={{ ...style, ...(positionable && (offset.x || offset.y) ? { translate: `${offset.x}px ${offset.y}px` } : {}), ...(resizing ? { "--modal-resize-cursor": RESIZE_CURSORS[resizing] } : {}),
          ...(shown ? { "--modal-width": `${shown.width}px`, "--modal-height": `${shown.height}px` } : {}) } as CSSProperties} role={minimized ? "region" : "dialog"} aria-modal={minimized ? undefined : true} aria-labelledby={`${id}-title`} aria-describedby={description && !minimized ? `${id}-description` : undefined} tabIndex={-1} onKeyDownCapture={handleWindowKey}>
        <header className="modal-header" onPointerDown={focusWindowHeader}>
          {leading ?? (icon && <span className={`modal-icon tone-${tone ?? "accent"}`}><Icon name={icon} size={20} /></span>)}
          <div className="modal-heading">
            <h2 id={`${id}-title`} title={title}>{title}</h2>
            {description && <p id={`${id}-description`}>{description}</p>}
          </div>
          <div className="modal-window-actions">
            {!minimized && actions}
            {/* 宽窗口保留全屏和关闭；窄窗口将其余操作合并到更多菜单。固定状态在按钮或菜单中提示。 */}
            {pinned && !minimized && !compactActions && <IconButton icon="pin" label="取消固定预览" shortcut={windowShortcuts ? "P" : undefined} size="sm" active onClick={() => setPinned(false)} />}
            {minimized && <IconButton icon="restore" label="恢复预览" shortcut={minimizeKey} size="sm" disabled={switchingScreen} onClick={() => setMinimized(false)} />}
            {expandActionTarget === undefined && expandAction}
            {!minimized && !windowMenu && minimizable && minimizeActionTarget === undefined && <IconButton icon="minimize" label="最小化" shortcut={minimizeKey} size="sm" onClick={() => void minimize()} />}
            {!minimized && windowMenu && (() => {
              const items: MenuItem[] = [...menuItems];
              if (compactActions && expandable && (supportsFullscreen ? fullscreenInMenu : canMaximize)) items.push(supportsFullscreen
                ? { label: fullscreen ? "退出全屏" : "全屏预览", icon: fullscreen ? "exitFullscreen" : "fullscreen", divider: items.length > 0, shortcut: windowShortcuts ? "F" : undefined, disabled: switchingScreen, onSelect: () => void toggleFullscreen() }
                : { label: maximized ? "还原大小" : "最大化", icon: maximized ? "restore" : "maximize", divider: items.length > 0, shortcut: windowShortcuts ? "F" : undefined, disabled: switchingScreen, onSelect: () => void toggleMaximize() });
              if (minimizable && minimizeActionTarget === undefined) items.push({ label: "最小化", icon: "minimize", shortcut: minimizeKey, onSelect: () => void minimize() });
              if (canMaximize && supportsFullscreen && !fullscreen) items.push({ label: maximized ? "还原大小" : "最大化", icon: maximized ? "restore" : "maximize", shortcut: windowShortcuts ? "Shift+F" : undefined, disabled: switchingScreen, onSelect: () => void toggleMaximize() });
              if (pinnable && (!pinned || compactActions)) items.push({ label: pinned ? "取消固定预览" : "固定", icon: "pin", shortcut: windowShortcuts ? "P" : undefined, checked: compactActions ? pinned : undefined, onSelect: () => setPinned(value => !value) });
              return items.length > 0 && <Menu label={compactActions ? "更多操作" : "窗口选项"} className={compactActions && pinned ? "is-active" : ""} items={items} />;
            })()}
            {closable && <IconButton icon="x" label="关闭" shortcut={dismissible && !pinned && !minimized ? "Escape" : undefined} onClick={onClose} size="sm" disabled={!dismissible} />}
          </div>
          {!minimized && headerTools}
        </header>
        {children && <div className="modal-body">{children}</div>}
        {minimizable && !minimized && minimizeActionTarget && createPortal(<IconButton icon="miniPlayer" label="切换到迷你播放器" size="sm"
          className="audio-button audio-mini-button" disabled={switchingScreen} onClick={() => void minimize()} />, minimizeActionTarget)}
        {expandActionTarget && expandAction && createPortal(expandAction, expandActionTarget)}
        {footer && <footer className="modal-footer">{footer}</footer>}
        {minimized && minimizedContent && <div className="modal-minimized-controls">{minimizedContent}</div>}
        {resizable && windowPointer && !expanded && !minimized && (Object.keys(RESIZE_CURSORS) as ResizeDirection[]).map(direction => <span key={direction} className={`modal-resize modal-resize-${direction}`} aria-hidden="true" title="拖动调整窗口大小，双击还原" onPointerDown={event => startResize(event, direction)} onDoubleClick={resetSize} />)}
      </div>
    </div></ModalDepth.Provider></OverlaySurface.Provider>, portalTarget,
  );
}

export function ConfirmDialog({ title, description, confirmLabel, cancelLabel = "取消", onConfirm, onClose, danger = true, className, children }: { title: string; description: ReactNode; confirmLabel: string; cancelLabel?: string; onConfirm: () => Promise<void> | void; onClose: () => void; danger?: boolean; className?: string; children?: ReactNode }) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function confirm() {
    setBusy(true); setError("");
    try { await onConfirm(); }
    catch { setError("操作未完成，请稍后重试。"); }
    finally { setBusy(false); }
  }
  return (
    <Modal className={`confirm-dialog ${className ?? ""}`} title={title} description={description} onClose={onClose} dismissible={!busy} size="sm" icon={danger ? "alert" : "info"} tone={danger ? "danger" : "accent"}
      initialFocus={danger && !children ? "cancel" : "auto"}
      footer={<><Button data-cancel="" disabled={busy} onClick={onClose}>{cancelLabel}</Button><Button variant={danger ? "danger" : "primary"} loading={busy}
        type={children ? "submit" : "button"} form={children ? id : undefined} onClick={children ? undefined : () => void confirm()}>{confirmLabel}</Button></>}>
      {children && <form id={id} className="form" noValidate onSubmit={event => { event.preventDefault(); if (!busy) void confirm(); }}>{children}</form>}
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}

/* ---------- 未保存的修改 ---------- */

const unsavedForms = new Set<symbol>();
let leaveRequest: ((resolve: (leave: boolean) => void) => void) | null = null;

/** 表单有未保存的修改时登记：关闭或刷新页面由浏览器提示，应用内切换页面与标签页经 confirmLeave 确认。 */
export function useUnsavedChanges(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const token = Symbol("unsaved");
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    unsavedForms.add(token);
    window.addEventListener("beforeunload", warn);
    return () => { unsavedForms.delete(token); window.removeEventListener("beforeunload", warn); };
  }, [dirty]);
}

export const hasUnsavedChanges = () => unsavedForms.size > 0;

/** 应用内导航前调用：没有未保存的修改时立即放行，否则弹窗确认是否放弃修改。 */
export function confirmLeave(): Promise<boolean> {
  if (!unsavedForms.size || !leaveRequest) return Promise.resolve(true);
  return new Promise(resolve => leaveRequest!(resolve));
}

/** confirmLeave 的弹窗挂载点，放在应用外壳里。 */
export function LeaveGuard() {
  const [pending, setPending] = useState<((leave: boolean) => void) | null>(null);
  useEffect(() => {
    leaveRequest = resolve => setPending(() => resolve);
    return () => { leaveRequest = null; };
  }, []);
  if (!pending) return null;
  const finish = (leave: boolean) => { setPending(null); pending(leave); };
  return <ConfirmDialog title="放弃未保存的修改？" description="当前页面的修改还没有保存，离开后这些修改会丢失。" confirmLabel="放弃修改"
    onConfirm={() => finish(true)} onClose={() => finish(false)} />;
}

/** 菜单按固定分组排列（DESIGN.md「菜单分组」：打开、获取、编辑、整理、共享、本机、其他、危险），每组第一项加分隔线，假值项与空组去掉。 */
export function menuSections(...groups: (MenuItem | false | null | undefined | "" | 0)[][]): MenuItem[] {
  const result: MenuItem[] = [];
  for (const group of groups) {
    const items = group.filter((item): item is MenuItem => Boolean(item)).map(item => ({ ...item, divider: false }));
    if (!items.length) continue;
    if (result.length) items[0] = { ...items[0], divider: true };
    result.push(...items);
  }
  return result;
}
export type MenuItem = { label: string; description?: string; icon: IconName; onSelect: () => void; danger?: boolean; href?: string; divider?: boolean; heading?: string; checked?: boolean; checkable?: boolean; shortcut?: string; disabled?: boolean;
  /** 打开对话框前先聚焦触发按钮，使对话框关闭后可以把焦点还给它。 */ restoreFocusOnSelect?: boolean;
  /** 二级菜单：悬停、点击或按 → 展开，选中其中一项后整个菜单关闭（此时 onSelect 不会被调用）。 */ children?: MenuItem[] };

/** 浮层挂载点：全屏时只有全屏元素内的内容可见，所以菜单挂到全屏元素里，否则挂到 body。 */
const overlayRoot = () => (document.fullscreenElement as HTMLElement | null) ?? document.body;

/** 菜单列表：按锚点定位，处理方向键、Esc、Tab、点外部与滚动关闭。 */
function MenuList({ items, label, anchor, onClose, restoreFocus, dark, audio, className = "", trigger, scrollAnchor }: { items: MenuItem[]; label: string; anchor: () => { x: number; y: number; bottom?: number; alignRight?: boolean; above?: boolean; beside?: boolean; insetTop?: number }; onClose: () => void; restoreFocus?: () => void; dark?: boolean; audio?: boolean; className?: string; trigger?: HTMLButtonElement | null; scrollAnchor?: HTMLElement }) {
  const surface = useContext(OverlaySurface);
  const appearance = `${dark ? " is-dark" : ""}${audio ? " is-audio-menu" : ""}`;
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const openedAt = useRef<ReturnType<typeof anchor> | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // 展开的二级菜单：parent 是父项按钮的位置，place 是测量后实际放置的位置（右侧放不下时放到左侧）。
  const [sub, setSub] = useState<{ label: string; parent: DOMRect; focus: boolean } | null>(null);
  const [subPlace, setSubPlace] = useState<{ top: number; left: number } | null>(null);
  const subList = useRef<HTMLDivElement>(null);
  const subRef = useRef(sub); subRef.current = sub;
  const openSub = (item: MenuItem, element: HTMLElement, focus: boolean) => {
    if (subRef.current?.label === item.label) { if (focus) subList.current?.querySelector<HTMLElement>("[role^=menuitem]")?.focus(); return; }
    setSubPlace(null);
    setSub({ label: item.label, parent: element.getBoundingClientRect(), focus });
  };
  useLayoutEffect(() => {
    if (!sub || !subList.current) return;
    const width = subList.current.offsetWidth, height = subList.current.offsetHeight;
    const right = sub.parent.right + 4, left = sub.parent.left - width - 4;
    setSubPlace({ top: Math.max(8, Math.min(sub.parent.top - 4, window.innerHeight - height - 8)),
      left: right + width <= window.innerWidth - 8 || left < 8 ? Math.max(8, Math.min(right, window.innerWidth - width - 8)) : left });
  }, [sub]);
  useLayoutEffect(() => () => { fadeOut(list.current, { duration: 90 }); fadeOut(subList.current, { duration: 90 }); }, []);
  useLayoutEffect(() => {
    if (sub?.focus && subPlace) subList.current?.querySelector<HTMLElement>("[role^=menuitem]")?.focus({ preventScroll: true });
  }, [subPlace]);
  useLayoutEffect(() => {
    if (!list.current) return;
    const point = anchor();
    openedAt.current = point;
    const height = list.current.offsetHeight, width = list.current.offsetWidth;
    // 长菜单靠指针一侧展开，留出宿主窗口按钮的空间，避免鼠标正好停在某个操作上。
    if (point.beside) {
      const left = point.x + width + 12 <= window.innerWidth ? point.x + 4 : point.x - width - 4;
      const top = Math.max((point.insetTop ?? 0) + 8, Math.min(point.y, window.innerHeight - height - 8));
      setPosition({ top, left: Math.max(8, Math.min(left, window.innerWidth - width - 8)) });
      return;
    }
    // 默认向下展开，放不下才向上；贴着底部控制条的菜单（above）优先向上，放不下才向下。
    const below = point.above && point.y - 6 - height >= 8 ? false : (point.bottom ?? point.y) + 6 + height < window.innerHeight;
    const top = below ? (point.bottom ?? point.y) + (point.bottom === undefined ? 2 : 6) : point.y - height - (point.bottom === undefined ? 2 : 6);
    const left = point.alignRight ? point.x - width : point.x;
    setPosition({ top: Math.max(8, top), left: Math.max(8, Math.min(left, window.innerWidth - width - 8)) });
  }, []);
  useLayoutEffect(() => {
    const node = list.current;
    if (!position || !node) return;
    // 长到需要滚动的菜单从已选中的一项开始，否则打开后看不到当前选了什么。
    const checked = node.scrollHeight > node.clientHeight ? node.querySelector<HTMLElement>("[aria-checked=true]:not(:disabled)") : null;
    if (checked) node.scrollTop += checked.getBoundingClientRect().top - node.getBoundingClientRect().top - (node.clientHeight - checked.offsetHeight) / 2;
    (checked ?? node.querySelector<HTMLElement>("[role^=menuitem]:not(:disabled)"))?.focus({ preventScroll: true });
  }, [position]);
  useEffect(() => {
    const close = () => closeRef.current();
    const within = (target: EventTarget | null) => Boolean(list.current?.contains(target as Node) || subList.current?.contains(target as Node));
    const origin = scrollAnchor?.getBoundingClientRect();
    const scrolled = (event: Event) => {
      if (within(event.target)) return;
      // 定位完成后到达的旧滚动事件不应立即关闭刚打开的右键菜单。
      if (origin && scrollAnchor?.isConnected) {
        const box = scrollAnchor.getBoundingClientRect();
        if (Math.abs(box.top - origin.top) < 1 && Math.abs(box.left - origin.left) < 1) return;
      }
      // 触屏上点击刚滚入视口的按钮时，旧 scroll 事件可能晚于菜单挂载。
      const point = openedAt.current;
      if (trigger?.isConnected && point) {
        const next = anchor();
        if (Math.abs(next.x - point.x) < 1 && Math.abs(next.y - point.y) < 1 && Math.abs((next.bottom ?? next.y) - (point.bottom ?? point.y)) < 1) return;
      }
      close();
    };
    // 触发按钮自己切换开关；捕获 pointerdown 时先收起会导致随后 click 把菜单再次打开。
    const outside = (event: Event) => { if (!within(event.target) && !trigger?.contains(event.target as Node)) close(); };
    const key = (event: KeyboardEvent) => {
      const inSub = Boolean(subList.current?.contains(document.activeElement));
      const parentOf = () => list.current?.querySelector<HTMLElement>(`[data-submenu="${CSS.escape(subRef.current?.label ?? "")}"]`);
      // 二级菜单里按 Esc 或 ← 只收起二级菜单，焦点回到父项。
      if ((event.key === "Escape" || event.key === "ArrowLeft") && subRef.current) {
        event.preventDefault(); event.stopPropagation();
        const parent = parentOf();
        setSub(null); parent?.focus();
        return;
      }
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); restoreFocus?.(); }
      if (event.key === "Tab") { event.preventDefault(); close(); restoreFocus?.(); }
      if (event.key === "ArrowRight" && !inSub) {
        const active = document.activeElement as HTMLElement | null;
        if (active?.dataset.submenu) { event.preventDefault(); active.click(); }
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const scope = inSub ? subList.current : list.current;
        const entries = Array.from(scope?.querySelectorAll<HTMLElement>(inSub ? "[role^=menuitem]:not(:disabled)" : ":scope > [role^=menuitem]:not(:disabled)") ?? []);
        const index = entries.indexOf(document.activeElement as HTMLElement);
        entries[(index + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length]?.focus();
      }
    };
    // 推迟到下一帧再监听，避免打开菜单的那次点击（或右键）立即把它关掉。
    // 用捕获阶段的 pointerdown：拖动窗口头部会 preventDefault，浏览器不再派发 mousedown，菜单就会留在原处。
    const timer = window.setTimeout(() => {
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("contextmenu", outside);
    });
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    document.addEventListener("scroll", scrolled, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("contextmenu", outside);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      document.removeEventListener("scroll", scrolled, true);
    };
  }, []);
  const menu = createPortal(
    <div ref={list} data-surface={surface} className={`menu${appearance}${items.some(item => item.description !== undefined) ? " has-descriptions" : ""}${className ? ` ${className}` : ""}`} role="menu" aria-label={label}
      style={position ?? { visibility: "hidden", top: 0, left: 0 }}
      onClick={event => event.stopPropagation()} onContextMenu={event => event.preventDefault()}>
      {items.map(item => {
        if (item.children) {
          const expanded = sub?.label === item.label;
          const element = <button key={item.label} type="button" role="menuitem" aria-haspopup="menu" aria-expanded={expanded} data-submenu={item.label}
            className={`menu-item has-submenu${expanded ? " is-expanded" : ""}${item.divider && !item.heading ? " has-divider" : ""}`} disabled={item.disabled}
            onPointerEnter={event => { if (event.pointerType === "mouse") openSub(item, event.currentTarget, false); }}
            onClick={event => openSub(item, event.currentTarget, true)}>
            <Icon name={item.icon} size={16} /><span className="menu-copy"><span>{item.label}</span></span><Icon name="chevronRight" size={14} className="menu-submenu-arrow" />
          </button>;
          return item.heading ? <Fragment key={item.label}><div className={`menu-heading${item.divider ? " has-divider" : ""}`} role="presentation">{item.heading}</div>{element}</Fragment> : element;
        }
        const content = <><Icon name={item.icon} size={16} /><span className="menu-copy"><span>{item.label}</span>{item.description !== undefined && <small title={item.description}>{item.description}</small>}</span>{item.checked ? <span className="menu-check"><Icon name="check" size={15} /></span> : item.shortcut && <kbd className="menu-shortcut">{shortcutLabel(item.shortcut)}</kbd>}</>;
        // 带标题的分组由标题承担分隔线，多选筛选显式使用复选语义。
        const className = `menu-item${item.description !== undefined ? " has-description" : ""}${item.danger ? " is-danger" : ""}${item.divider && !item.heading ? " has-divider" : ""}`;
        const role = item.checked === undefined ? "menuitem" : item.checkable ? "menuitemcheckbox" : "menuitemradio";
        const element = item.href
          ? <a key={item.label} role={role} className={className} aria-checked={item.checked} aria-keyshortcuts={item.shortcut ? shortcutAria(item.shortcut) : undefined} href={item.href} onClick={() => onClose()}>{content}</a>
          : <button key={item.label} type="button" role={role} aria-keyshortcuts={item.shortcut ? shortcutAria(item.shortcut) : undefined} aria-checked={item.checked === undefined ? undefined : item.checked} className={className} disabled={item.disabled}
            onPointerEnter={event => { if (event.pointerType === "mouse" && subRef.current) setSub(null); }} onClick={() => { if (item.restoreFocusOnSelect) restoreFocus?.(); onClose(); item.onSelect(); }}>{content}</button>;
        return item.heading ? <Fragment key={item.label}><div className={`menu-heading${item.divider ? " has-divider" : ""}`} role="presentation">{item.heading}</div>{element}</Fragment> : element;
      })}
    </div>,
    overlayRoot(),
  );
  const submenu = sub && createPortal(<>
      {sub && (() => {
        const parent = items.find(item => item.label === sub.label);
        if (!parent?.children) return null;
        // 二级菜单单独挂到页面根部（父菜单的模糊背景会让固定定位相对它计算），点外部关闭的判断包含它。
        return <div ref={subList} data-surface={surface} className={`menu menu-submenu${appearance}${parent.children.some(child => child.description !== undefined) ? " has-descriptions" : ""}`} role="menu" aria-label={parent.label} onClick={event => event.stopPropagation()} onContextMenu={event => event.preventDefault()}
          style={subPlace ? { position: "fixed", top: subPlace.top, left: subPlace.left } : { position: "fixed", visibility: "hidden", top: 0, left: 0 }}>
          {parent.children.map(child => <button key={child.label} type="button" role={child.checked === undefined ? "menuitem" : "menuitemradio"} aria-checked={child.checked} className={`menu-item${child.description !== undefined ? " has-description" : ""}${child.danger ? " is-danger" : ""}${child.divider ? " has-divider" : ""}`} disabled={child.disabled}
            aria-keyshortcuts={child.shortcut ? shortcutAria(child.shortcut) : undefined} onClick={() => { onClose(); child.onSelect(); }}>
            <Icon name={child.icon} size={16} /><span className="menu-copy"><span>{child.label}</span>{child.description !== undefined && <small title={child.description}>{child.description}</small>}</span>
            {child.checked ? <span className="menu-check"><Icon name="check" size={15} /></span> : child.shortcut && <kbd className="menu-shortcut">{shortcutLabel(child.shortcut)}</kbd>}
          </button>)}
        </div>;
      })()}
  </>, overlayRoot());
  return <>{menu}{submenu}</>;
}

export function Menu({ id, items, label, icon = "more", size = "sm", children, className = "", popupClassName, shortcut, align = "end", above = false }: { id?: string; shortcut?: string; align?: "start" | "end"; above?: boolean; items: MenuItem[]; label: string; icon?: IconName; size?: "sm" | "md"; children?: ReactNode; className?: string; popupClassName?: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={trigger} id={id} type="button" className={`icon-btn icon-btn-ghost icon-btn-${size}${open ? " is-active" : ""} ${className}`} aria-label={label} aria-keyshortcuts={shortcut ? shortcutAria(shortcut) : undefined} title={shortcut ? `${label}（${shortcutLabel(shortcut)}）` : label} aria-haspopup="menu" aria-expanded={open}
        onMouseDown={event => { if (open) event.stopPropagation(); }}
        onClick={event => { event.stopPropagation(); setOpen(value => !value); }}>
        {children ?? <Icon name={icon} size={16} />}
      </button>
      {/* 深色画布（预览窗口）里打开的菜单跟随深色配色，不在暗色画面上弹出白色面板。 */}
      {open && <MenuList items={items} label={label} className={popupClassName} trigger={trigger.current} dark={Boolean(trigger.current?.closest(".is-dark-surface, .has-media-surface"))} audio={Boolean(trigger.current?.closest(".preview-modal-audio"))} onClose={() => setOpen(false)} restoreFocus={() => trigger.current?.focus({ preventScroll: true })}
        anchor={() => { const rect = trigger.current!.getBoundingClientRect(); return { x: align === "start" ? rect.left : rect.right, y: rect.top, bottom: rect.bottom, alignRight: align === "end", above }; }} />}
    </>
  );
}

/** 右键菜单：在指针位置打开，内容与行尾“更多操作”菜单相同。 */
export function ContextMenu({ items, label, x, y, onClose, className, beside, insetTop, scrollAnchor }: {
  items: MenuItem[]; label: string; x: number; y: number; onClose: () => void; className?: string; beside?: boolean; insetTop?: number; scrollAnchor?: HTMLElement;
}) {
  return <MenuList items={items} label={label} className={className} scrollAnchor={scrollAnchor} onClose={onClose} anchor={() => ({ x, y, beside, insetTop })} />;
}

/* ---------- 全局提示 ---------- */

export type ToastAction = { label: string; onClick: () => void };
type Toast = { id: number; tone: "success" | "error" | "info"; message: string; action?: ToastAction };
let toasts: Toast[] = [];
const listeners = new Set<(items: Toast[], incoming?: Toast) => void>();
let toastId = 0;

// 普通消息和操作提示在鼠标悬停或键盘聚焦时保留。私密锁定、主动关闭仍可立即撤下。
const toastTimers = new Map<number, { remaining: number; started: number; timer?: number }>();
function stopToast(id: number) {
  window.clearTimeout(toastTimers.get(id)?.timer);
  toastTimers.delete(id);
}
function holdToasts(ids: number[], held: boolean) {
  for (const id of ids) {
    const entry = toastTimers.get(id);
    if (!entry) continue;
    if (held && entry.timer !== undefined) {
      window.clearTimeout(entry.timer);
      entry.remaining = Math.max(0, entry.remaining - (performance.now() - entry.started));
      entry.timer = undefined;
    } else if (!held && entry.timer === undefined) {
      entry.started = performance.now();
      entry.timer = window.setTimeout(() => dismissToast(id), entry.remaining);
    }
  }
}

function enqueueToast(item: Toast) {
  // 普通反馈不能把仍可撤销或继续操作的提示挤出队列。
  const sameClass = toasts.filter(current => Boolean(current.action) === Boolean(item.action));
  const limit = item.action ? 4 : 2;
  const replaced = sameClass.length >= limit ? sameClass[0] : null;
  if (replaced) stopToast(replaced.id);
  toasts = [...toasts.filter(current => current !== replaced), item];
  listeners.forEach(listener => listener(toasts, item));
}

function pushToast(tone: Toast["tone"], message: string, action?: ToastAction) {
  const id = ++toastId;
  enqueueToast({ id, tone, message, action });
  // 带操作的提示保留原有时长，错误停留更久，操作处仍保留重试入口。
  toastTimers.set(id, { remaining: tone === "error" ? 9000 : action ? 8000 : 3800, started: 0 });
  holdToasts([id], false);
  return id;
}

function dismissToasts(ids: number[]) {
  ids.forEach(stopToast);
  const remaining = toasts.filter(item => !ids.includes(item.id));
  if (remaining.length === toasts.length) return;
  toasts = remaining;
  listeners.forEach(listener => listener(toasts));
}
const dismissToast = (id: number) => dismissToasts([id]);

/** 同一名称的状态提示原地更新（如连续调速、调整歌词时间），不叠出多条。 */
const statusToasts = new Map<string, { id: number; timer: number }>();
function statusToast(key: string, message: string) {
  const current = statusToasts.get(key);
  if (current) {
    window.clearTimeout(current.timer);
    const shown = toasts.find(item => item.id === current.id);
    if (shown) {
      const updated = { ...shown, message };
      toasts = toasts.map(item => item === shown ? updated : item);
      listeners.forEach(listener => listener(toasts, updated));
      current.timer = window.setTimeout(() => { dismissToast(current.id); statusToasts.delete(key); }, 2400);
      return current.id;
    }
  }
  const id = ++toastId;
  enqueueToast({ id, tone: "info", message });
  statusToasts.set(key, { id, timer: window.setTimeout(() => { dismissToast(id); statusToasts.delete(key); }, 2400) });
  return id;
}
export const toast = {
  dismiss: dismissToast,
  /** 提示里的操作已经在别处完成（如用快捷键撤销），撤下那条提示。 */
  withdraw: (action: ToastAction) => dismissToasts(toasts.filter(item => item.action === action).map(item => item.id)),
  status: statusToast,
  success: (message: string, action?: ToastAction) => pushToast("success", message, action),
  error: (message: string, action?: ToastAction) => pushToast("error", message, action),
  info: (message: string, action?: ToastAction) => pushToast("info", message, action),
};

export function Toaster() {
  const [items, setItems] = useState<Toast[]>(toasts);
  const [announcement, setAnnouncement] = useState<Toast | undefined>(toasts.at(-1));
  useEffect(() => {
    const update = (next: Toast[], incoming?: Toast) => {
      setItems(next);
      setAnnouncement(previous => incoming ?? (next.some(item => item.id === previous?.id) ? previous : undefined));
    };
    listeners.add(update);
    return () => { listeners.delete(update); if (!listeners.size) holdToasts(toasts.map(item => item.id), false); };
  }, []);
  // 每条反馈保留自己的 ID，私密空间锁定时仍能按页面撤下提示。带动作的反馈从不合并。
  const groups: { item: Toast; ids: number[] }[] = [];
  for (const item of items) {
    const group = !item.action && groups.find(current => !current.item.action && current.item.tone === item.tone && current.item.message === item.message);
    if (group) group.ids.push(item.id);
    else groups.push({ item, ids: [item.id] });
  }
  return (
    <div className="toaster">
      <div className="sr-only" role="status" aria-atomic="true">{announcement?.tone !== "error" ? announcement?.message : ""}</div>
      <div className="sr-only" role="alert" aria-atomic="true">{announcement?.tone === "error" ? announcement.message : ""}</div>
      {groups.map(({ item, ids }) => <ToastItem key={item.id} item={item} ids={ids} />)}
    </div>
  );
}

function ToastItem({ item, ids }: { item: Toast; ids: number[] }) {
  const node = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => () => fadeOut(node.current, { duration: 140, fixed: true }), []);
  return (
    <div ref={node} className={`toast toast-${item.tone}`}
      onPointerEnter={event => { if (event.pointerType !== "touch") holdToasts(ids, true); }}
      onPointerLeave={event => { if (!event.currentTarget.matches(":focus-within")) holdToasts(ids, false); }}
      onFocus={() => holdToasts(ids, true)}
      onBlur={event => { if (!event.currentTarget.matches(":hover") && !event.currentTarget.contains(event.relatedTarget)) holdToasts(ids, false); }}>
      <Icon name={item.tone === "success" ? "checkCircle" : item.tone === "error" ? "alert" : "info"} size={18} />
      <span className="toast-message" title={item.message}>{item.message} {ids.length > 1 && <small className="toast-repeat" aria-label={`重复 ${ids.length} 次`}>×{ids.length}</small>}</span>
      {item.action && <button type="button" className="toast-action" onClick={() => { dismissToast(item.id); item.action!.onClick(); }}>{item.action.label}</button>}
      <button type="button" aria-label="关闭提示" onClick={() => dismissToasts(ids)}><Icon name="x" size={14} /></button>
    </div>
  );
}

/* ---------- 布局与状态 ---------- */

export function PageHeader({ title, description, actions, children }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-header">
      <div className="page-header-main">
        {children}
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="page-header-actions">{actions}</div>}
    </header>
  );
}

export function Panel({ title, description, actions, children, flush, className = "" }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean; className?: string }) {
  return (
    <section className={`panel ${className}`}>
      {(title || actions) && (
        <header className={`panel-header${description ? " has-description" : ""}`}>
          <div className="panel-header-main">
            {title && <h2>{title}</h2>}
            {description && <p>{description}</p>}
          </div>
          {actions && <div className="panel-actions">{actions}</div>}
        </header>
      )}
      <div className={flush ? "panel-body is-flush" : "panel-body"}>{children}</div>
    </section>
  );
}

export type GuideStep = { title: ReactNode; body?: ReactNode };
/**
 * 配置页的「配置指南」：带编号的步骤卡片，可折叠。用户手动展开／收起后记在 localStorage（tessera-guide-<id>），
 * 默认收起，让表单留在首屏。
 */
export function SetupGuide({ id, title = "配置指南", description, steps, docHref }: { id: string; title?: string; description?: ReactNode; steps: GuideStep[]; docHref?: string }) {
  const key = `tessera-guide-${id}`;
  const [stored, setStored] = useState<boolean | null>(() => { try { const value = localStorage.getItem(key); return value === null ? null : value === "open"; } catch { return null; } });
  const open = stored ?? false;
  const toggle = () => { const next = !open; setStored(next); try { localStorage.setItem(key, next ? "open" : "closed"); } catch { /* 存储不可用时只在本次生效。 */ } };
  const body = useId();
  return (
    <section className={`setup-guide${open ? " is-open" : ""}`}>
      <button type="button" className="setup-guide-toggle" aria-expanded={open} aria-controls={body} onClick={toggle}>
        <span className="setup-guide-icon"><Icon name="book" size={16} /></span>
        <span className="setup-guide-heading"><strong>{title}</strong>{description && <small>{description}</small>}</span>
        <span className="setup-guide-count">{steps.length} 步</span>
        <Icon name="chevronDown" size={16} className="setup-guide-chevron" />
      </button>
      {open && <div id={body} className="setup-guide-body">
        <ol className="setup-guide-steps">{steps.map((step, index) => <li key={index}>
          <span className="setup-guide-number" aria-hidden="true">{index + 1}</span>
          <div><strong>{step.title}</strong>{step.body && <div className="setup-guide-text">{step.body}</div>}</div>
        </li>)}</ol>
        {docHref && <a className="setup-guide-doc link" href={docHref} target="_blank" rel="noreferrer">查看完整文档<Icon name="external" size={13} /></a>}
      </div>}
    </section>
  );
}

/** 折叠区：设置页的「高级参数」、检测信息等不常用的内容。默认收起，标题行说明里面有什么。 */
export function Disclosure({ title, description, defaultOpen = false, children }: { title: string; description?: ReactNode; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <div className={`disclosure${open ? " is-open" : ""}`}>
      <button type="button" className="disclosure-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
        <Icon name="chevronRight" size={14} />
        <span><strong>{title}</strong>{description && <small>{description}</small>}</span>
      </button>
      {open && <div className="disclosure-body" id={id}>{children}</div>}
    </div>
  );
}

/**
 * 页面内提示：info 普通说明、warning 需要留意的后果、success 完成、danger 错误（表单提交失败等，默认 role="alert"）。
 * 图标按语气自动选择，icon={false} 不显示图标（例如前面已经有加载圈）。不要再手写 inline-note／form-alert 类名。
 */
export function Notice({ tone = "info", icon, role, className = "", children }: { tone?: "info" | "warning" | "success" | "danger"; icon?: IconName | false; role?: "alert" | "status"; className?: string; children: ReactNode }) {
  const glyph = icon === false ? null : icon ?? (tone === "success" ? "checkCircle" : tone === "info" ? "info" : "alert");
  const base = tone === "danger" ? "form-alert" : `inline-note${tone === "info" ? "" : ` tone-${tone}`}`;
  return <div className={`${base} ${className}`.trim()} role={role ?? (tone === "danger" ? "alert" : undefined)}>{glyph && <Icon name={glyph} size={16} />}<div className="notice-body">{children}</div></div>;
}

/** 页面级空状态的插图：品牌的四块拼片散开着、等内容来拼好，前面的卡片上是当前页面的图标。只作装饰。 */
function EmptyArt({ icon }: { icon: IconName }) {
  return <span className="empty-art" aria-hidden="true">
    <svg viewBox="0 0 160 104" width="160" height="104">
      <g className="empty-art-tile is-mint" transform="translate(5 -4) rotate(-9 31 69)"><path d={markTiles[1]} /></g>
      <g className="empty-art-tile is-sky" transform="translate(56 -6) rotate(8 69 69)"><path d={markTiles[2]} /></g>
      <g className="empty-art-plane" transform="translate(50 -10) rotate(5 69 31)"><path d={plane} /><path className="is-wing" d={wing} /><path className="is-fold" d={fold} /></g>
    </svg>
    <span className="empty-art-card"><Icon name={icon} size={26} /></span>
  </span>;
}

/** 空状态。页面级用默认尺寸，带品牌插图；读取失败和需要留意的情况只用图标，不加装饰。面板、弹窗与设置分组里用 compact（更小的内边距，左对齐的图标与文字）。 */
export function EmptyState({ headingId, icon = "folder", tone = icon === "alert" ? "danger" : "neutral", title, description, action, compact = false }: { headingId?: string; icon?: IconName; tone?: "neutral" | "warning" | "danger"; title: string; description?: ReactNode; action?: ReactNode; compact?: boolean }) {
  const alert = tone === "danger" ? "alert" : undefined;
  return (
    <div className={`empty-state${compact ? " is-compact" : ""}${tone === "neutral" ? "" : ` tone-${tone}`}`}>
      {compact || tone !== "neutral" ? <span className="empty-icon"><Icon name={icon} size={22} /></span> : <EmptyArt icon={icon} />}
      {headingId ? <h2 id={headingId}>{title}</h2> : <h3>{title}</h3>}
      {description && <p role={alert}>{description}</p>}
      {!description && alert && <span className="sr-only" role={alert}>{title}</span>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

/** 保留页面已有内容时用行内反馈，首次加载用区块反馈或与内容同形的骨架。 */
export function LoadingState({ label = "正在加载…", inline = false }: { label?: string; inline?: boolean }) {
  return <span className={`loading-state${inline ? " is-inline" : ""}`} role="status">
    <span className="spinner" aria-hidden="true" /><span>{label}</span>
  </span>;
}

export function SkeletonRows({ rows = 5 }: { rows?: number }) {
  return (
    <div className="skeleton-rows" role="status" aria-label="正在加载">
      {Array.from({ length: rows }, (_, index) => (
        <div className="skeleton-row" key={index}>
          <span className="skeleton skeleton-icon" />
          <span className="skeleton skeleton-line" style={{ width: `${48 - (index % 3) * 9}%` }} />
          <span className="skeleton skeleton-line skeleton-short" />
        </div>
      ))}
    </div>
  );
}

/** 卡片网格的骨架：封面形状与真实网格一致（square 方形、wide 16:9、book 3:4），下方两行文字，首屏不跳动。
 *  className 传真实网格的类名（如 "video-grid"、"media-folders is-books"），列宽与间距直接沿用。 */
export function SkeletonCards({ count = 8, shape = "square", className = "skeleton-grid", lines = 2 }: { count?: number; shape?: "square" | "wide" | "book"; className?: string; lines?: 0 | 1 | 2 }) {
  return (
    <div className={`${className} skeleton-cards`} aria-busy="true" aria-label="正在加载">
      {Array.from({ length: count }, (_, index) => (
        <div className="skeleton-card" key={index}>
          <span className={`skeleton skeleton-cover is-${shape}`} />
          {lines > 0 && <span className="skeleton skeleton-line" style={{ width: `${82 - (index % 3) * 14}%` }} />}
          {lines > 1 && <span className="skeleton skeleton-line is-sub" style={{ width: `${52 - (index % 2) * 12}%` }} />}
        </div>
      ))}
    </div>
  );
}

/** 曲目列表的骨架：序号、封面小图、两行文字与时长，与 .track-row 等高。 */
export function SkeletonTracks({ rows = 6 }: { rows?: number }) {
  return (
    <div className="skeleton-tracks" aria-busy="true" aria-label="正在加载">
      {Array.from({ length: rows }, (_, index) => (
        <div className="skeleton-track" key={index}>
          <span className="skeleton skeleton-line is-number" />
          <span className="skeleton skeleton-thumb" />
          <span className="skeleton-track-text">
            <span className="skeleton skeleton-line" style={{ width: `${44 - (index % 3) * 8}%` }} />
            <span className="skeleton skeleton-line is-sub" style={{ width: `${28 - (index % 2) * 6}%` }} />
          </span>
          <span className="skeleton skeleton-line is-time" />
        </div>
      ))}
    </div>
  );
}

export function Progress({ value, tone = "accent", label }: { value: number; tone?: Tone; label?: string }) {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div className={`progress progress-${tone}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clamped)} aria-label={label}>
      <span style={{ width: `${clamped}%` }} />
    </div>
  );
}

export function usageTone(percent: number): Tone {
  return percent >= 95 ? "danger" : percent >= 80 ? "warning" : "accent";
}

export async function copyText(value: string, message = "已复制到剪贴板", announce = true) {
  try {
    await navigator.clipboard.writeText(value);
    if (announce) toast.success(message);
    return true;
  } catch {
    toast.error("无法访问剪贴板，请手动选择并复制");
    return false;
  }
}

export function CopyField({ value, label, secret, copyMessage, primary = false }: { value: string; label: string; secret?: boolean; copyMessage?: string; primary?: boolean }) {
  const [revealed, setRevealed] = useState(!secret);
  const [copied, setCopied] = useState(false);
  useEffect(() => { setCopied(false); }, [value]);
  useEffect(() => { if (!copied) return; const timer = window.setTimeout(() => setCopied(false), 2500); return () => window.clearTimeout(timer); }, [copied]);
  return (
    <div className="copy-field">
      <input readOnly value={revealed ? value : "•".repeat(Math.min(32, value.length))} aria-label={label} onFocus={event => revealed && event.target.select()} />
      {secret && <IconButton icon="eye" label={revealed ? "隐藏" : "显示"} size="sm" active={revealed} onClick={() => setRevealed(value => !value)} />}
      <Button size={primary ? "md" : "sm"} variant={primary ? "primary" : "secondary"} icon={copied ? "check" : "copy"} onClick={() => void copyText(value, copyMessage, false).then(setCopied)}>{copied ? "已复制" : primary ? "复制分享链接" : "复制"}</Button>
      <span className="sr-only" role="status">{copied ? copyMessage ?? "已复制到剪贴板" : ""}</span>
    </div>
  );
}

export function KeyValue({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="key-value">
      {items.map(([key, value], index) => <div key={index}><dt>{key}</dt><dd>{value}</dd></div>)}
    </dl>
  );
}

/** 有头像图片时显示图片（加载失败退回首字母），否则显示名字的首字母。 */
export function Avatar({ name, tone = "accent", src, size }: { name: string; tone?: "accent" | "admin"; src?: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  const style = size ? { width: size, height: size, fontSize: Math.round(size * .4) } : undefined;
  if (src && !failed) return <img className="avatar avatar-image" src={src} alt="" aria-hidden="true" style={style} onError={() => setFailed(true)} />;
  return <span className={`avatar avatar-${tone}`} aria-hidden="true" style={style}>{Array.from(name.trim() || "?")[0].toUpperCase()}</span>;
}

/* ---------- 格式化 ---------- */

export function formatBytes(value: number | null | undefined) {
  if (!value) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const index = Math.max(0, Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1));
  const amount = value / 1024 ** index;
  return `${index === 0 ? Math.round(amount) : amount >= 100 ? amount.toFixed(0) : amount.toFixed(1)} ${units[index]}`;
}

/** 指标卡片里的大数字：十万起缩写为「万」「亿」（五位数仍写全，避免 10,018 显示成「1 万」），精确值用 formatNumber 放进提示。 */
export function formatCount(value: number) {
  if (Math.abs(value) >= 1e8) return `${trimFixed(value / 1e8)} 亿`;
  if (Math.abs(value) >= 1e5) return `${trimFixed(value / 1e4)} 万`;
  return formatNumber(value);
}
export const formatNumber = (value: number) => value.toLocaleString("zh-CN");
const trimFixed = (value: number) => (Math.abs(value) >= 100 ? value.toFixed(0) : value.toFixed(1)).replace(/\.0$/, "");

const dateFormatter = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
const timeFormatter = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" });
/** 文件工作区短日期：当前年份省略年份，完整时间仍可用于标题提示。 */
export function formatFileDate(seconds: number | null | undefined) {
  if (!seconds) return "—";
  const date = new Date(seconds * 1000), now = new Date();
  const day = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
  const diff = (day(now) - day(date)) / 86_400_000;
  if (diff === 0) return `今天 ${timeFormatter.format(date)}`;
  if (diff === 1) return `昨天 ${timeFormatter.format(date)}`;
  const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === now.getFullYear() ? monthDay : `${date.getFullYear()}年${monthDay}`;
}
export function formatDate(seconds: number | null | undefined) {
  if (!seconds) return "—";
  const date = new Date(seconds * 1000);
  const diff = (Date.now() - date.getTime()) / 1000;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400 && new Date().getDate() === date.getDate()) return `今天 ${timeFormatter.format(date)}`;
  return dateFormatter.format(date);
}
export function formatDateTime(seconds: number | null | undefined) {
  if (!seconds) return "—";
  const date = new Date(seconds * 1000);
  return `${dateFormatter.format(date)} ${timeFormatter.format(date)}`;
}

/** title 为 null 时不修改（组件嵌在其他页面里，由外层页面设置标题）。 */
export function useDocumentTitle(title: string | null) {
  useEffect(() => { if (title !== null) document.title = title; }, [title]);
}

/** 页码按钮：当前页前后各两页，首尾页总是显示，中间用省略号。 */
function pageNumbers(current: number, pages: number): (number | "gap")[] {
  const shown = new Set([1, pages, current - 2, current - 1, current, current + 1, current + 2].filter(page => page >= 1 && page <= pages));
  const sorted = [...shown].sort((a, b) => a - b);
  return sorted.flatMap((page, index) => index && page - sorted[index - 1] > 1 ? ["gap" as const, page] : [page]);
}

/** 窄栏收起长页码串后仍能直接跳页。只在确认时提交，失焦和 Esc 恢复当前页。 */
function PageJump({ current, pages, loading, goto }: { current: number; pages: number; loading: boolean; goto: (page: number) => void }) {
  const [draft, setDraft] = useState<string>();
  useEffect(() => setDraft(undefined), [current, pages, loading]);
  return <label className="pagination-jump" title="输入页码，回车跳转">
    <input aria-label={`页码，共 ${pages} 页，回车跳转`} readOnly={loading} enterKeyHint="go"
      inputMode="numeric" type="text" value={draft ?? current} maxLength={String(pages).length}
      style={{ "--page-digits": `${String(pages).length}ch` } as CSSProperties}
      onFocus={event => event.currentTarget.select()} onBlur={() => setDraft(undefined)}
      onChange={event => { if (/^\d*$/.test(event.target.value)) setDraft(event.target.value); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || !["Enter", "Escape"].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        const page = Number(draft ?? current);
        if (event.key === "Enter" && (!Number.isInteger(page) || page < 1 || page > pages)) {
          event.currentTarget.select();
          toast.info(`请输入 1 至 ${pages} 的页码`);
          return;
        }
        setDraft(undefined);
        if (event.key === "Enter" && page !== current && !loading) goto(page);
      }} />
    <span aria-hidden="true">/ {pages}</span>
  </label>;
}

export function Pagination({ number, hasPrevious, hasNext, loading, previous, next, pageSize, changePageSize, sizes = FILE_PAGE_SIZES, total, goto, arrows }: {
  arrows?: boolean;
  number: number; hasPrevious: boolean; hasNext: boolean; loading: boolean; previous: () => void; next: () => void;
  pageSize?: number; changePageSize?: (size: number) => void; sizes?: number[];
  /** 可以直接跳到任意页（按偏移量分页的本机列表）：显示页码按钮；游标分页的列表不传，只有上一页／下一页。 */
  goto?: (page: number) => void;
  /** 总条数：给出时显示「第 n / 共 N 页」，并在内容多于最小每页数量时保留数量选择。 */
  total?: number;
}) {
  const pages = total != null && pageSize ? Math.max(1, Math.ceil(total / pageSize), number) : null;
  // 只有一页时不显示分页；数量选择在内容多于最小每页数量时保留，调大后仍能调回去。
  const sizeful = Boolean(changePageSize && total != null && total > Math.min(...sizes));
  if (number === 1 && !hasPrevious && !hasNext && !sizeful) return null;
  const numbered = Boolean(goto && pages && pages > 1);
  const position = pages ? `第 ${number} / ${pages} 页` : `第 ${number} 页`;
  return <nav className="pagination" aria-label="分页" aria-busy={loading} data-arrows={arrows || undefined}>
    {changePageSize && <label className="pagination-size"><span>每页</span><select className="input" aria-label="每页数量" disabled={loading} value={pageSize} onChange={event => changePageSize(Number(event.target.value))}>
      {sizes.map(size => <option key={size} value={size}>{size} 项</option>)}
    </select></label>}
    <Button size="sm" disabled={loading || !hasPrevious} onClick={previous} aria-label="上一页" title={arrows ? "上一页" : undefined}
      icon="chevronLeft">{!arrows && "上一页"}</Button>
    <span className={numbered ? "sr-only" : "pagination-position"} aria-live="polite" aria-atomic="true">{position}</span>
    {goto && pages && pages > 1 && <>
      <PageJump current={number} pages={pages} loading={loading} goto={goto} />
      <span className="pagination-pages">{pageNumbers(number, pages).map((page, index) => page === "gap"
        ? <span key={`gap-${index}`} className="pagination-gap" aria-hidden="true">…</span>
        : <button key={page} type="button" className={`pagination-page${page === number ? " is-current" : ""}`} aria-current={page === number ? "page" : undefined}
          aria-label={`第 ${page} 页`} disabled={loading} onClick={() => page !== number && goto(page)}>{page}</button>)}</span>
    </>}
    <Button size="sm" disabled={loading || !hasNext} onClick={next} aria-label="下一页" title={arrows ? "下一页" : undefined}
      icon="chevronRight">{!arrows && "下一页"}</Button>
    <span className="pagination-busy" role="status">{loading && <><span className="spinner" aria-hidden="true"/><span className="sr-only">正在加载页面</span></>}</span>
  </nav>;
}
