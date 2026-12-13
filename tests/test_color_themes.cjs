// 配色列表在 theme.ts 与 build-apps.mjs 的首帧脚本里各写一份；每套配色的浅色和深色令牌都必须完整，
// 深色品牌蓝兼作深色回退（:root[data-theme="dark"]），其它深色配色要覆盖它的每一项。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");

const themeTs = read("web/src/theme.ts");
const values = [...themeTs.match(/COLOR_THEMES = \[([\s\S]*?)\] as const/)[1].matchAll(/value: "(\w+)"/g)].map(m => m[1]);
const css = read("web/src/styles/00-tokens.css");

function block(selector) {
  const start = css.indexOf(selector);
  assert.notEqual(start, -1, `缺少 ${selector}`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  return new Set([...body.matchAll(/--([\w-]+):/g)].map(m => m[1]));
}

test("首帧脚本与 theme.ts 的配色 ID、默认配色一致", () => {
  const build = read("web/build-apps.mjs");
  assert.deepEqual(JSON.parse(build.match(/const colorThemes=(\[[^\]]*\])/)[1].replace(/'/g, '"')), values);
  const fallback = build.match(/\?color:"(\w+)"/)[1];
  assert.equal(themeTs.match(/DEFAULT_COLOR = "(\w+)"/)[1], fallback);
  assert.equal(values[0], fallback);
});

test("每套配色的浅色与深色令牌都覆盖墨白定义的全部项目", () => {
  const light = block(':root[data-color-theme="white"]');
  const dark = block(':root[data-theme="dark"][data-color-theme="white"]');
  assert.ok(light.size >= 19 && dark.size >= 19);
  for (const value of values) {
    assert.deepEqual(block(`:root[data-color-theme="${value}"]`), light, `${value} 浅色`);
    assert.deepEqual(block(`:root[data-theme="dark"][data-color-theme="${value}"]`), dark, `${value} 深色`);
    assert.ok(css.includes(`.color-theme-option[data-color-choice="${value}"] > .color-theme-swatch`), `${value} 色样`);
  }
});

// 分段控件底槽、表头等内凹元素会直接放在画布上：浅色配色的内凹色必须比画布深，否则底槽隐形。
test("浅色配色的内凹色比画布深", () => {
  const luminance = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  for (const value of values) {
    const start = css.indexOf(`:root[data-color-theme="${value}"]`);
    const body = css.slice(start, css.indexOf("}", start));
    const token = name => body.match(new RegExp(`--${name}: (#[0-9a-f]{6});`))[1];
    assert.ok(luminance(token("surface-inset")) < luminance(token("canvas")), `${value}：内凹 ${token("surface-inset")} 不比画布 ${token("canvas")} 深`);
  }
});
