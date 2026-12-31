// 查看器与桌面菜单里不依赖界面的部分：续看卡片标题、字幕查找、文本阅读位置、账号名称、右键菜单分层、触屏播放器。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require(path.join(__dirname, "../web/node_modules/typescript"));

const read = file => fs.readFileSync(path.join(__dirname, "../web/src", file), "utf8");
function load(file, imports = {}) {
  const { outputText } = ts.transpileModule(read(file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } });
  const module = { exports: {} };
  new Function("module", "exports", "require", "React", outputText)(module, module.exports, name => imports[name] ?? {}, {});
  return module.exports;
}

const strip = load("user/continue-strip.tsx", {
  "../api": { fileThumbnail: item => item.cover === false ? null : "x" }, "../files": { baseName: key => key.split("/").at(-1) },
});
const titles = items => strip.continueTitles(items.map(item => typeof item === "string" ? { key: item } : item));

test("续看卡片：只有集数的名称带上所在文件夹", () => {
  for (const name of ["01", "第 2 集", "第十二话", "E03", "S01E02", "EP 4", "12"])
    assert.deepEqual(titles([`影视/线性代数/${name}.mp4`]), [`线性代数 · ${name}`], name);
  assert.deepEqual(titles(["影视/北境/北境 第 1 集.mp4", "影视/片库/长夜.mp4", "影视/片库/1917 幕后.mp4"]), ["北境 第 1 集", "长夜", "1917 幕后"]);
});
test("续看卡片：同名、没有封面时也带文件夹，根目录的文件只写名称", () => {
  assert.deepEqual(titles(["a/片头.mp4", "b/片头.mp4"]), ["a · 片头", "b · 片头"]);
  assert.deepEqual(titles([{ key: "书/手册.pdf", cover: false }]), ["书 · 手册"]);
  assert.deepEqual(titles(["01.mp4"]), ["01"]);
});

const transcript = load("preview-transcript.tsx", { "./subtitle-merge": { SECOND_MARK: "\u2063" } });
const cues = [{ start: 1, end: 2, lines: ["Winter is coming"] }, { start: 4, end: 5, lines: ["To the wall", "\u2063去长城 &amp; 回来"] }, { start: 9, end: 10, lines: ["Wall &lt;again&gt;"] }];
test("字幕全文：多个关键词都要命中，译文与转义字符也能搜到", () => {
  const found = query => transcript.findCues(cues, query).map(row => row.index);
  assert.deepEqual(found("  "), [0, 1, 2]);
  assert.deepEqual(found("WALL"), [1, 2]);
  assert.deepEqual(found("wall 长城"), [1]);
  assert.deepEqual(found("& 回来"), [1]);
  assert.deepEqual(found("<again>"), [2]);
  assert.deepEqual(found("没有"), []);
});
test("字幕全文：当前句在两句之间停在前一句，开头之前没有", () => {
  assert.deepEqual([0, 1, 3, 4.5, 60].map(time => transcript.cueAt(cues, time)), [-1, 0, 0, 1, 2]);
  assert.equal(transcript.cueAt([], 3), -1);
});

const memory = () => { const data = new Map(); return { data, getItem: key => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) }; };
test("文本阅读位置：最多记 200 个，源码与排版分开保留", () => {
  const { readTextPosition, writeTextPosition } = load("text-position.ts"), storage = memory();
  writeTextPosition("v1", true, { line: 40 }, storage); writeTextPosition("v1", true, { ratio: .5 }, storage);
  assert.deepEqual(readTextPosition("v1", true, storage), { line: 40, ratio: .5 });
  for (let i = 0; i < 210; i++) writeTextPosition("f" + i, true, { line: i }, storage);
  assert.equal(Object.keys(JSON.parse([...storage.data.values()][0])).length, 200);
  assert.deepEqual(readTextPosition("v1", true, storage), {});
  assert.deepEqual(readTextPosition("f209", true, storage), { line: 209 });
});
test("文本阅读位置：私密文件不写入本机存储，存储损坏或不可用时不报错", () => {
  const { readTextPosition, writeTextPosition } = load("text-position.ts"), storage = memory();
  writeTextPosition("secret", false, { line: 7 }, storage);
  assert.equal(storage.data.size, 0);
  assert.deepEqual(readTextPosition("secret", false, storage), { line: 7 });
  const broken = { getItem: () => "{oops", setItem: () => { throw Error("满了"); } };
  assert.doesNotThrow(() => writeTextPosition("v", true, { line: 1 }, broken));
  assert.deepEqual(readTextPosition("v", true, broken), {});
});

test("账号菜单：昵称唯一时不写邮箱，重复时才写", () => {
  const { menuAccountLabel } = load("desktop/accounts.tsx");
  const a = { name: "阿青", username: "a@example.com", signedIn: true }, b = { name: "阿青", username: "b@example.com", signedIn: false }, c = { name: "小满", username: "c@example.com", signedIn: false };
  assert.equal(menuAccountLabel(a, [a, c]), "阿青");
  assert.equal(menuAccountLabel(c, [a, c]), "小满，需要重新登录");
  assert.equal(menuAccountLabel(a, [a, b]), "阿青（a@example.com）");
});

const kinds = { mp4: "video", mp3: "audio", jpg: "image", zip: "archive", md: "text" }, kindOf = (_, key) => kinds[key.split(".").at(-1)] ?? "other";
const actions = load("desktop/file-actions.ts", {
  "../api": { isPrivatePath: () => false, archiveVolumeName: key => ({ base: key, part: 0, style: "" }), MOVE_BATCH_LIMIT: 1000 },
  "../files": { getFileKind: kindOf, sharePageAvailable: () => false }, "../user/archive-name": { isArchive: file => file.key.endsWith(".zip") },
  "../user/favorites": { isFavorite: () => false }, "../user/files": { folderShareItem: key => ({ key }) },
  "./local": { localAvailable: true, localMenuItems: () => [{ id: "local:keep", label: "保留在本机" }] }, "./transfers": { transfersAvailable: true },
  "./native": { copyExternalLink: true, isDesktopShell: true, menuGroups: (...groups) => groups.map(group => group.filter(Boolean)).filter(group => group.length).flatMap((group, i) => i ? [{ separator: true }, ...group] : group) },
});
const menu = (...keys) => {
  const targets = keys.map(key => key.endsWith("/") ? { kind: "folder", key } : { kind: "file", key, file: { key, etag: "e", size: 9 } });
  return actions.entryMenu(targets, { privateSpace: false, online: true, local: {}, journal: false, canAsk: true, indexed: true, knowledge: true, readable: true }).items;
};
const flat = items => items.flatMap(item => "separator" in item ? [] : item.submenu ? [item.id, ...flat(item.submenu)] : [item.id]);
test("右键菜单：第一层不超过 12 项，按类型突出一项，其余功能仍在二级菜单里", () => {
  const top = items => items.filter(item => !("separator" in item)).map(item => item.id);
  for (const [key, highlight] of [["a.zip", "extract"], ["a.jpg", "edit-image"], ["a.mp4", "edit-info"], ["a.mp3", "edit-info"], ["a.md", null], ["文件夹/", "new-tab"]]) {
    const items = menu(key);
    assert.ok(top(items).length <= 12, `${key} ${top(items)}`);
    if (highlight) assert.ok(top(items).includes(highlight), `${key} 应有 ${highlight}`);
    for (const id of ["open", "download", "rename", "move", "trash", "info", "private", "library", "compress", "ask"]) assert.ok(flat(items).includes(id), `${key} 缺少 ${id}`);
    assert.equal(new Set(flat(items)).size, flat(items).length, `${key} 有重复项`);
  }
  assert.ok(top(menu("a.md", "b.md")).includes("batch") && top(menu("a.md", "b.md")).includes("compress"));
  assert.ok(flat(menu("a.mp4")).includes("remux") && flat(menu("a.mp3")).includes("playlist") && flat(menu("a.jpg")).includes("index-similar"));
});

test("触屏设备上 ArtPlayer 没有右键菜单，删除菜单项之前要先确认它存在", () => {
  const source = read("preview-media-engine.ts");
  for (const [line] of source.matchAll(/^.*contextmenu\.remove\(.*$/gm)) assert.match(line, /if \(player\.contextmenu\[name\]\)/);
  const player = fs.readFileSync(path.join(__dirname, "../web/node_modules/artplayer/dist/artplayer.mjs"), "utf8");
  assert.match(player, /this\.name = "contextmenu";[\s\S]{0,120}if \(!isMobile\)/, "ArtPlayer 的做法变了，这条检查可以重新考虑");
});
