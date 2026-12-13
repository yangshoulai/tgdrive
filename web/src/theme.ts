/** 明暗和配色独立选择；build-apps.mjs 生成的 theme-*.js 在首帧前应用相同的偏好。 */
export type ThemePreference = "system" | "light" | "dark";
export const COLOR_THEMES = [
  { value: "brand", label: "品牌蓝" },
  { value: "white", label: "墨白" },
  { value: "lapis", label: "青金蓝" },
  { value: "teal", label: "松石绿" },
  { value: "sand", label: "暖砂" },
  { value: "iris", label: "鸢尾紫" },
  { value: "rosewood", label: "蔷薇红" },
  { value: "osmanthus", label: "金桂" },
] as const;
export type ColorTheme = typeof COLOR_THEMES[number]["value"];

type Appearance = { mode: ThemePreference; color: ColorTheme };
/* 存储键、配色 ID 和回退规则需和 build-apps.mjs 里的 themeInit 保持一致。 */
const MODE_STORAGE_KEY = "tessera-theme";
const COLOR_STORAGE_KEY = "tessera-color-theme";
const DEFAULT_COLOR = "brand";
const media = window.matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

function readAppearance(fallback: Appearance): Appearance {
  try {
    const mode = localStorage.getItem(MODE_STORAGE_KEY);
    const color = localStorage.getItem(COLOR_STORAGE_KEY);
    return {
      mode: mode === "light" || mode === "dark" ? mode : "system",
      color: COLOR_THEMES.find(theme => theme.value === color)?.value ?? DEFAULT_COLOR,
    };
  } catch { return fallback; }
}

let appearance = readAppearance({ mode: "system", color: DEFAULT_COLOR });
export const appearancePreference = () => appearance;

function applyAppearance() {
  const dark = appearance.mode === "dark" || (appearance.mode === "system" && media.matches);
  const { dataset } = document.documentElement;
  dataset.theme = dark ? "dark" : "light";
  dataset.colorTheme = appearance.color;
  // 移动浏览器的顶栏与当前页面画布一致，切换配色或明暗时同步更新。
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) {
    const canvas = getComputedStyle(document.documentElement).getPropertyValue("--canvas").trim();
    if (canvas) meta.content = canvas;
  }
}

function updateAppearance(next: Appearance) {
  if (appearance.mode === next.mode && appearance.color === next.color) return;
  appearance = next;
  applyAppearance();
  listeners.forEach(listener => listener());
}

function savePreference(key: string, value: string, fallback: string) {
  try {
    if (value === fallback) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* 隐私模式下无法保存，仍对当前页面生效 */ }
}

export function setThemePreference(mode: ThemePreference) {
  savePreference(MODE_STORAGE_KEY, mode, "system");
  updateAppearance({ ...appearance, mode });
}

export function setColorTheme(color: ColorTheme) {
  savePreference(COLOR_STORAGE_KEY, color, DEFAULT_COLOR);
  updateAppearance({ ...appearance, color });
}

export function onThemeChange(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// 跟随系统时，系统切换外观立即生效；其他标签页修改偏好时同步。
const syncSystem = () => {
  if (appearance.mode !== "system") return;
  // 回到文件页时仅在系统明暗变化后重新读取画布颜色。
  if (document.documentElement.dataset.theme !== (media.matches ? "dark" : "light")) applyAppearance();
};
media.addEventListener("change", syncSystem);
// 兜底：个别环境切换外观时不派发 change 事件，回到页面时再核对一次。
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") syncSystem(); });
window.addEventListener("focus", syncSystem);
window.addEventListener("storage", event => {
  if (event.key !== null && event.key !== MODE_STORAGE_KEY && event.key !== COLOR_STORAGE_KEY) return;
  try { if (event.storageArea !== localStorage) return; } catch { return; }
  updateAppearance(readAppearance(appearance));
});
applyAppearance();
