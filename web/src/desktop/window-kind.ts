/** 当前窗口的用途：各独立窗口都是同一页面，用 ?window= 区分；主窗口没有这个参数。 */
export const windowKind = new URLSearchParams(window.location.search).get("window");
export const isVideoWindow = windowKind === "video";
export const isAudioWindow = windowKind === "music";
export const isMiniWindow = windowKind === "mini";
export const isSettingsWindow = windowKind === "settings";
export const isFilePreviewWindow = windowKind === "image" || windowKind === "document";
