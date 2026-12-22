// 本机连接页在服务器不可达时仍能使用。直接复用桌面样式与现有图标。
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { markSvg } from "../../web/src/brand-mark.js";
import { accentProperties } from "../../web/src/desktop/accent.js";

const desktop = new URL("../", import.meta.url);
const styles = new URL("../web/src/desktop/styles/", desktop);
const dist = new URL("dist/", desktop);
const appearance = await readFile(new URL("connect/appearance.js", desktop), "utf8");
await mkdir(dist, { recursive: true });
await Promise.all([
  copyFile(new URL("00-tokens.css", styles), new URL("connect-tokens.css", dist)),
  copyFile(new URL("52-auth.css", styles), new URL("connect-auth.css", dist)),
  writeFile(new URL("connect-icon.svg", dist), markSvg),
  writeFile(new URL("connect-accent.js", dist), `const accentProperties = ${accentProperties.toString()};\n`),
  // file:// 页在首帧前同步运行普通脚本，与桌面入口复用同一份颜色转换。
  writeFile(new URL("connect-appearance.js", dist), `const accentProperties = ${accentProperties.toString()};\n${appearance}`),
]);
