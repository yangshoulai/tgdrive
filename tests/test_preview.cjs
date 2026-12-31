const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const zlib = require("node:zlib");
const fs = require("node:fs");
const { bundle, load, loadAlone, read, root, run } = require("./support.cjs");

describe("读取预览内容", () => {
  // 预览读取只把真实超限标记为截断；小文件的短范围响应需要补救，不能误报大小或进入编辑。
  const code = bundle("preview-data.ts");
  const LIMIT = 2 * 1024 * 1024;
  const lyrics = Buffer.from(Array.from({ length: 100 }, (_, index) => `[00:${String(index % 60).padStart(2, "0")}.00]第 ${index + 1} 行歌词\n`).join(""));
  const signal = () => new AbortController().signal;
  const response = (body, headers = {}, status = 200) => new Response(body, { status, headers });

  function reader(fetcher) {
    const calls = [];
    const { readPreviewText } = run(code, { fetch: async (url, init) => {
      calls.push({ url, ...init, headers: new Headers(init.headers) });
      return fetcher(calls.length, calls.at(-1));
    } });
    return { read: readPreviewText, calls };
  }

  test("几 KB 歌词的完整范围响应正常显示，不重复读取", async () => {
    const h = reader(() => response(lyrics, { "Content-Range": `bytes 0-${lyrics.length - 1}/${lyrics.length}`, "Content-Length": String(lyrics.length) }, 206));
    const result = await h.read("/lyrics", LIMIT, signal());
    assert.equal(result.text, lyrics.toString());
    assert.equal(result.truncated, false);
    assert.equal(result.total, lyrics.length);
    assert.equal(h.calls.length, 1);
  });

  test("小歌词只收到部分范围时，完整重读后成功，不能误报超过 2 MB", async () => {
    const controller = new AbortController();
    const h = reader(attempt => attempt === 1
      ? response(lyrics.subarray(0, 1024), { "Content-Range": `bytes 0-1023/${lyrics.length}`, "Content-Length": "1024" }, 206)
      : response(lyrics, { "Content-Length": String(lyrics.length) }));
    const result = await h.read("/lyrics", LIMIT, controller.signal);
    assert.equal(result.text, lyrics.toString());
    assert.equal(result.truncated, false);
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[0].headers.get("Range"), `bytes=0-${LIMIT}`);
    assert.equal(h.calls[1].headers.has("Range"), false);
    assert.equal(h.calls[1].cache, "reload");
    assert.equal(h.calls[1].credentials, "include");
    assert.equal(h.calls[1].signal, controller.signal);
  });

  test("响应正文比声明大小短时也尝试完整重读", async () => {
    const h = reader(attempt => response(attempt === 1 ? lyrics.subarray(0, 1024) : lyrics, { "Content-Length": String(lyrics.length) }));
    assert.equal((await h.read("/lyrics", LIMIT, signal())).text, lyrics.toString());
    assert.equal(h.calls.length, 2);
  });

  test("已解压文本不和压缩传输长度比较，仍按实际读取字节限制大小", async () => {
    const h = reader(() => response(lyrics, { "Content-Encoding": "gzip", "Content-Length": String(lyrics.length + 20) }));
    const result = await h.read("/encoded", LIMIT, signal());
    assert.equal(result.text, lyrics.toString());
    assert.equal(result.truncated, false);
    assert.equal(h.calls.length, 1);
    const large = reader(() => response("x".repeat(65), { "Content-Encoding": "gzip", "Content-Length": "20" }));
    assert.equal((await large.read("/large-encoded", 64, signal())).truncated, true);
  });

  test("再次读取仍不完整时报告读取失败，不把残缺文本交给播放器或编辑器", async () => {
    const h = reader(() => response(lyrics.subarray(0, 1024), { "Content-Range": `bytes 0-1023/${lyrics.length}` }, 206));
    await assert.rejects(h.read("/lyrics", LIMIT, signal()), /文件读取不完整，请重试/);
    assert.equal(h.calls.length, 2);
  });

  test("真实超过上限的文件仍标记截断，不进入完整重读", async () => {
    const h = reader(() => response("x".repeat(65), { "Content-Range": "bytes 0-64/5000" }, 206));
    const result = await h.read("/large", 64, signal());
    assert.equal(result.truncated, true);
    assert.equal(result.text.length, 64);
    assert.equal(result.total, 5000);
    assert.equal(h.calls.length, 1);
  });

  test("完整重读忽略 Range 且文件已变大时仍受字节上限约束并取消流", async () => {
    let canceled = false, pulls = 0;
    const h = reader(attempt => attempt === 1
      ? response("x", { "Content-Range": "bytes 0-0/32" }, 206)
      : response(new ReadableStream({ pull(controller) { pulls++; controller.enqueue(new Uint8Array(32).fill(120)); }, cancel() { canceled = true; } })));
    const result = await h.read("/changed", 64, signal());
    assert.equal(result.truncated, true);
    assert.equal(result.text.length, 64);
    assert.equal(canceled, true);
    assert.ok(pulls <= 4);
    assert.equal(h.calls.length, 2);
  });

  test("恰好达到上限与没有长度头的小文件不会误判超限", async () => {
    for (const headers of [{ "Content-Length": "64" }, {}]) {
      const h = reader(() => response("x".repeat(64), headers));
      const result = await h.read("/exact", 64, signal());
      assert.equal(result.truncated, false);
      assert.equal(result.text.length, 64);
      assert.equal(h.calls.length, 1);
    }
  });

  test("切歌取消后不重读旧歌词", async () => {
    const controller = new AbortController();
    const h = reader(() => {
      controller.abort();
      return response("x", { "Content-Range": "bytes 0-0/32" }, 206);
    });
    await assert.rejects(h.read("/canceled", 64, controller.signal), { name: "AbortError" });
    assert.equal(h.calls.length, 1);
  });

  test("权限错误不重读；空文件的 416 仍正常返回空文本", async () => {
    const denied = reader(() => response("", {}, 403));
    await assert.rejects(denied.read("/private", LIMIT, signal()), /无法读取文件（403）/);
    assert.equal(denied.calls.length, 1);
    const empty = reader(() => response(null, { "Content-Range": "bytes */0" }, 416));
    const result = await empty.read("/empty", LIMIT, signal());
    assert.equal(result.text, "");
    assert.equal(result.truncated, false);
    assert.equal(result.total, 0);
  });
});

describe("播放快捷键", () => {
  // 音视频预览的播放快捷键（web/src/preview-keys.ts）：静音、字幕／歌词开关与偏移、按十分位跳转、调速、逐帧。
  const { playerShortcut } = load("preview-keys.ts");

  function player() {
    const calls = [];
    let rate = 1, offset = 0;
    return {
      calls,
      seek: time => calls.push(["seek", time]),
      toggleMute: () => calls.push(["mute"]),
      toggleCaptions: () => calls.push(["captions"]),
      adjustRate: delta => (rate += delta),
      shiftCaptions: delta => (offset = Math.round((offset + delta) * 10) / 10),
      step: direction => calls.push(["step", direction]),
      duration: () => 200,
    };
  }
  const key = (value, extra = {}) => ({ key: value, shiftKey: false, repeat: false, ...extra });

  test("数字键按十分位跳转，未知时长时不跳", () => {
    const p = player();
    assert.deepEqual(playerShortcut(key("5"), "video", p), { feedback: null });
    assert.deepEqual(p.calls, [["seek", 100]]);
    const unknown = { ...player(), duration: () => 0 };
    playerShortcut(key("9"), "audio", unknown);
    assert.deepEqual(unknown.calls, []);
  });

  test("调速：音乐给出状态提示，视频由播放器自己提示", () => {
    const p = player();
    assert.deepEqual(playerShortcut(key(">", { shiftKey: true }), "audio", p), { feedback: { status: "playback-rate", message: "播放速度 1.25×" } });
    assert.deepEqual(playerShortcut(key("<", { shiftKey: true }), "video", p), { feedback: null });
  });

  test("歌词偏移：延后、提前与还原", () => {
    const p = player();
    assert.equal(playerShortcut(key("h"), "audio", p).feedback.message, "歌词延后 0.5 秒");
    assert.equal(playerShortcut(key("g"), "audio", p).feedback.message, "歌词时间已还原");
    assert.equal(playerShortcut(key("g"), "audio", p).feedback.message, "歌词提前 0.5 秒");
  });

  test("静音与字幕开关忽略长按重复；逐帧只对视频生效", () => {
    const p = player();
    playerShortcut(key("m"), "audio", p);
    playerShortcut(key("m", { repeat: true }), "audio", p);
    playerShortcut(key("c"), "video", p);
    assert.deepEqual(p.calls, [["mute"], ["captions"]]);
    assert.equal(playerShortcut(key("."), "audio", p), null, "音乐不处理逐帧，交给其他快捷键");
    playerShortcut(key(","), "video", p);
    assert.deepEqual(p.calls.at(-1), ["step", -1]);
  });

  test("其他按键与 Shift 组合交还给预览窗口", () => {
    const p = player();
    assert.equal(playerShortcut(key("k"), "audio", p), null);
    assert.equal(playerShortcut(key("M", { shiftKey: true }), "audio", p), null);
  });
});

describe("表格、JSON、笔记本与字体解析", () => {
  // 预览解析：CSV 分隔符与引号、JSONC 注释、Notebook 新旧格式、字体的名称／字形数／字符表（TrueType 与 WOFF）。
  const { parseDelimited, detectDelimiter, stripJsonComments, parseNotebook, readFontInfo } = load("preview-parsers.ts");

  test("CSV 引号里的分隔符、换行与转义的双引号", () => {
    const rows = parseDelimited('﻿名称,备注\r\n"苹果, 红",“甜”\n"多行\n文本","他说""好"""\n', ",");
    assert.deepEqual(rows, [["名称", "备注"], ["苹果, 红", "“甜”"], ["多行\n文本", '他说"好"']]);
  });

  test("按字段数是否一致判断分隔符，.tsv 固定为制表符", () => {
    assert.equal(detectDelimiter("a;b;c\n1;2;3\n4;5;6\n", "x.csv"), ";");
    assert.equal(detectDelimiter("a,b\n1,2\n", "x.csv"), ",");
    assert.equal(detectDelimiter("a|b|c\n1|2|3\n", "x.txt"), "|");
    assert.equal(detectDelimiter("a,b\n", "data.tsv"), "\t");
  });

  test("JSONC 去掉注释与末尾逗号，字符串里的 // 保留", () => {
    const text = '{\n  // 注释\n  "url": "https://example.com/a", /* 块注释 */\n  "list": [1, 2,],\n}';
    assert.deepEqual(JSON.parse(stripJsonComments(text)), { url: "https://example.com/a", list: [1, 2] });
  });

  test("Notebook：nbformat 4 与 nbformat 3（worksheets、input）", () => {
    const v4 = parseNotebook(JSON.stringify({ nbformat: 4, metadata: { kernelspec: { display_name: "Python 3", language: "python" } }, cells: [{ cell_type: "code", source: ["print(1)"] }] }));
    assert.equal(v4.kernel, "Python 3");
    assert.equal(v4.cells.length, 1);
    const v3 = parseNotebook(JSON.stringify({ nbformat: 3, metadata: {}, worksheets: [{ cells: [{ cell_type: "code", input: ["x = 1"] }, { cell_type: "markdown", source: "# 标题" }] }] }));
    assert.deepEqual(v3.cells.map(cell => cell.source), [["x = 1"], "# 标题"]);
    assert.equal(v3.language, "python");
    assert.throws(() => parseNotebook("不是 JSON"));
  });

  /** 最小的 TrueType：name（Windows UTF-16BE 中英文名称）、maxp（字形数）、cmap 格式 4（A–C 与「中」）。 */
  function fakeFont() {
    const utf16 = text => { const buffer = Buffer.from(text, "utf16le"); buffer.swap16(); return buffer; };
    const records = [[1, 0x0409, "Test Sans"], [1, 0x0804, "测试黑体"], [2, 0x0409, "Regular"], [5, 0x0409, "Version 1.0"]];
    const strings = records.map(([, , text]) => utf16(text));
    const name = Buffer.alloc(6 + records.length * 12);
    name.writeUInt16BE(0, 0); name.writeUInt16BE(records.length, 2); name.writeUInt16BE(name.length, 4);
    let offset = 0;
    records.forEach(([id, language], index) => {
      const at = 6 + index * 12;
      name.writeUInt16BE(3, at); name.writeUInt16BE(1, at + 2); name.writeUInt16BE(language, at + 4); name.writeUInt16BE(id, at + 6);
      name.writeUInt16BE(strings[index].length, at + 8); name.writeUInt16BE(offset, at + 10);
      offset += strings[index].length;
    });
    const maxp = Buffer.alloc(6); maxp.writeUInt32BE(0x00005000, 0); maxp.writeUInt16BE(42, 4);
    // cmap 格式 4：两个区段（0x41–0x43、0x4E2D）加结尾的 0xFFFF。
    const segments = [[0x41, 0x43, -0x40], [0x4e2d, 0x4e2d, -0x4e29], [0xffff, 0xffff, 1]];
    const sub = Buffer.alloc(16 + segments.length * 8);
    sub.writeUInt16BE(4, 0); sub.writeUInt16BE(sub.length, 2); sub.writeUInt16BE(segments.length * 2, 6);
    segments.forEach(([start, end, delta], index) => {
      sub.writeUInt16BE(end, 14 + index * 2);
      sub.writeUInt16BE(start, 16 + segments.length * 2 + index * 2);
      sub.writeInt16BE(delta, 16 + segments.length * 4 + index * 2);
      sub.writeUInt16BE(0, 16 + segments.length * 6 + index * 2);
    });
    const cmap = Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 3, 0, 1, 0, 0, 0, 12]), sub]);
    const tables = [["cmap", cmap], ["maxp", maxp], ["name", Buffer.concat([name, ...strings])]];
    const header = Buffer.alloc(12 + tables.length * 16);
    header.writeUInt32BE(0x00010000, 0); header.writeUInt16BE(tables.length, 4);
    let position = header.length;
    const bodies = tables.map(([tag, data], index) => {
      const at = 12 + index * 16;
      header.write(tag, at, "latin1"); header.writeUInt32BE(position, at + 8); header.writeUInt32BE(data.length, at + 12);
      const padded = Buffer.concat([data, Buffer.alloc((4 - data.length % 4) % 4)]);
      position += padded.length;
      return padded;
    });
    return { sfnt: Buffer.concat([header, ...bodies]), tables };
  }

  /** 同一组表包成 WOFF（每个表用 zlib 压缩）。 */
  function toWoff(tables) {
    const directory = Buffer.alloc(44 + tables.length * 20);
    directory.write("wOFF", 0, "latin1"); directory.writeUInt32BE(0x00010000, 4); directory.writeUInt16BE(tables.length, 12);
    let position = directory.length;
    const bodies = tables.map(([tag, data], index) => {
      const packed = zlib.deflateSync(data), at = 44 + index * 20;
      directory.write(tag, at, "latin1"); directory.writeUInt32BE(position, at + 4); directory.writeUInt32BE(packed.length, at + 8); directory.writeUInt32BE(data.length, at + 12);
      const padded = Buffer.concat([packed, Buffer.alloc((4 - packed.length % 4) % 4)]);
      position += padded.length;
      return padded;
    });
    return Buffer.concat([directory, ...bodies]);
  }

  const arrayBuffer = buffer => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);

  test("TrueType：中文名称优先、字形数、cmap 字符表", async () => {
    const { sfnt } = fakeFont();
    const info = await readFontInfo(arrayBuffer(sfnt));
    assert.equal(info.format, "TrueType");
    assert.equal(info.family, "测试黑体");
    assert.equal(info.style, "Regular");
    assert.equal(info.version, "Version 1.0");
    assert.equal(info.glyphs, 42);
    assert.deepEqual(info.codepoints, [0x41, 0x42, 0x43, 0x4e2d]);
  });

  test("WOFF 逐表解压后读出同样的信息；WOFF2 只报格式", async () => {
    const { tables } = fakeFont();
    const info = await readFontInfo(arrayBuffer(toWoff(tables)));
    assert.equal(info.format, "WOFF");
    assert.equal(info.family, "测试黑体");
    assert.deepEqual(info.codepoints, [0x41, 0x42, 0x43, 0x4e2d]);
    const woff2 = await readFontInfo(arrayBuffer(Buffer.concat([Buffer.from("wOF2"), Buffer.alloc(60)])));
    assert.deepEqual(woff2, { format: "WOFF2", codepoints: null });
  });
});

describe("播放队列上限", () => {
  const { previewQueue } = run(bundle("desktop/native.ts"), { window: {} });
  const file = key => ({ key, content_type: "audio/mpeg", etag: key, size: 1 });

  test("长播放队列保留 20000 项并包含当前文件", () => {
    const files = Array.from({ length: 20001 }, (_, index) => file(`music/${String(index).padStart(5, "0")}.mp3`));
    const current = files.at(-1);
    const queue = previewQueue(files, current, item => item.content_type === "audio/mpeg");
    assert.equal(queue.length, 20000);
    assert.equal(queue.at(-1).key, current.key);
    assert.equal(new Set(queue.map(item => item.key)).size, queue.length);
  });

  test("刷新列表后当前文件不在列表中时仍保留当前文件", () => {
    const current = file("music/current.mp3");
    const queue = previewQueue([file("music/a.mp3"), file("music/b.mp3")], current, item => item.content_type === "audio/mpeg");
    assert.equal(queue[0].key, current.key);
    assert.deepEqual(queue.slice(1).map(item => item.key), ["music/a.mp3", "music/b.mp3"]);
  });
});

describe("按原编码写回", () => {
  // 文本编辑按原编码写回：解码记录编码与 BOM，编码后与原文件逐字节一致。
  const { encodeText } = load("text-encoding.ts");
  const { decodeText } = load("preview-data.ts");

  const roundTrip = bytes => {
    const decoded = decodeText(bytes);
    return { decoded, encoded: encodeText(decoded.text, decoded.encoding, decoded.bom) };
  };

  test("UTF-8 保留有无 BOM", () => {
    for (const bytes of [Buffer.from("第一行\r\n# 标题 😀\n"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a,b\n1,2\n")])]) {
      const { decoded, encoded } = roundTrip(new Uint8Array(bytes));
      assert.equal(decoded.encoding, "utf-8");
      assert.deepEqual(Buffer.from(encoded), bytes);
    }
  });

  test("带 BOM 的 UTF-16 写回同一字节序", () => {
    const text = "日志 log 😀\r\n";
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    const be = Buffer.from(le); be.swap16(); be[0] = 0xfe; be[1] = 0xff;
    be.set(Buffer.from(text, "utf16le").swap16(), 2);
    for (const [bytes, name] of [[le, "utf-16le"], [be, "utf-16be"]]) {
      const { decoded, encoded } = roundTrip(new Uint8Array(bytes));
      assert.equal(decoded.encoding, name);
      assert.equal(decoded.text, text);
      assert.deepEqual(Buffer.from(encoded), bytes);
    }
  });

  test("GB18030（GBK）文件按原编码写回，含四字节字符", () => {
    // 「中文，编码测试」的 GBK 字节，加上四字节区的第一个字符（U+0080，81 30 81 30）和增补平面字符（U+1F600，94 39 FC 36）。
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xa3, 0xac, 0xb1, 0xe0, 0xc2, 0xeb, 0xb2, 0xe2, 0xca, 0xd4, 0x0d, 0x0a, 0x81, 0x30, 0x81, 0x30, 0x94, 0x39, 0xfc, 0x36]);
    const { decoded, encoded } = roundTrip(new Uint8Array(gbk));
    assert.equal(decoded.encoding, "gb18030");
    assert.equal(decoded.exact, true);
    assert.equal(decoded.text, "中文，编码测试\r\n\u0080😀");
    assert.deepEqual(Buffer.from(encoded), gbk);
    const edited = encodeText(decoded.text.replace("测试", "测试完成"), "gb18030", false);
    assert.equal(new TextDecoder("gb18030").decode(edited), "中文，编码测试完成\r\n\u0080😀");
  });

  test("无法识别的字节标记为不能安全编辑", () => {
    const decoded = decodeText(new Uint8Array([0x61, 0xff, 0x62]));
    assert.equal(decoded.exact, false);
  });

  test("所有有效的 GB18030 双字节码都能原样写回", () => {
    const decoder = new TextDecoder("gb18030", { fatal: true }), mismatched = [];
    for (let lead = 0x81; lead <= 0xfe; lead++) for (let trail = 0x40; trail <= 0xfe; trail++) {
      if (trail === 0x7f) continue;
      let text;
      try { text = decoder.decode(new Uint8Array([lead, trail])); } catch { continue; }
      const back = encodeText(text, "gb18030", false);
      if (back.length !== 2 || back[0] !== lead || back[1] !== trail) mismatched.push(((lead << 8) | trail).toString(16));
    }
    // 0xA3A0 与 0xA1A1 在 WHATWG 编码标准里都解为 U+3000（全角空格），写回时统一为 0xA1A1，与标准编码器一致。
    assert.deepEqual(mismatched, ["a3a0"]);
  });
});

describe("文件版本的差异", () => {
  // 文件助手编辑文本文件确认卡片的按行比较（web/src/text-diff.ts）。
  const { diffLines, diffParts } = load("text-diff.ts");

  const render = lines => lines.map(line => ({ same: " ", add: "+", del: "-" })[line.type] + line.text);
  function apply(before, lines) {
    // 按 same/add 还原新内容，按 same/del 还原旧内容，验证编辑序列完整。
    return [lines.filter(line => line.type !== "del").map(line => line.text), lines.filter(line => line.type !== "add").map(line => line.text)];
  }

  test("minimal line edits with line numbers", () => {
    const lines = diffLines("a\nb\nc\nd\n", "a\nB\nc\nd\ne\n");
    assert.deepEqual(render(lines), [" a", "-b", "+B", " c", " d", "+e"]);
    assert.deepEqual(lines.map(line => [line.oldNo ?? null, line.newNo ?? null]), [[1, 1], [2, null], [null, 2], [3, 3], [4, 4], [null, 5]]);
  });

  test("crlf, empty sides and random edits round-trip", () => {
    assert.deepEqual(render(diffLines("", "x\ny")), ["+x", "+y"]);
    assert.deepEqual(render(diffLines("x\r\ny\r\n", "x\ny\n")), [" x", " y"]);
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let round = 0; round < 50; round++) {
      const a = Array.from({ length: 30 }, () => "abcde"[Math.floor(rand() * 5)]);
      const b = a.filter(() => rand() > 0.2).flatMap(line => rand() > 0.8 ? [line, "z"] : [line]);
      const [after, before] = apply(a, diffLines(a.join("\n"), b.join("\n")));
      assert.deepEqual(after, b);
      assert.deepEqual(before, a);
    }
  });

  test("large rewrites fall back without hanging, and unchanged runs collapse", () => {
    const a = Array.from({ length: 6000 }, (_, i) => `old ${i}`).join("\n");
    const b = Array.from({ length: 6000 }, (_, i) => `new ${i}`).join("\n");
    const started = Date.now();
    const lines = diffLines(a, b);
    assert.ok(Date.now() - started < 2000);
    assert.equal(lines.filter(line => line.type === "del").length, 6000);
    const long = Array.from({ length: 100 }, (_, i) => `l${i}`);
    const changed = [...long]; changed[50] = "changed";
    const parts = diffParts(diffLines(long.join("\n"), changed.join("\n")));
    assert.deepEqual(parts.map(part => part.type === "skip" ? `skip ${part.count}` : `lines ${part.lines.length}`), ["skip 47", "lines 8", "skip 46"]);
  });
});

describe("冲突对比的逐行差异", () => {
  // 冲突对比的逐行差异（web/src/desktop/line-diff.ts）。
  const { diffLines, hunks } = load("desktop/line-diff.ts");
  const show = (a, b) => diffLines(a, b).map(line => (line.kind === "removed" ? "-" : line.kind === "added" ? "+" : " ") + line.text);

  test("改动一行、增加、删除，换行符不同不算差异", () => {
    assert.deepEqual(show("一\n二\n三\n", "一\r\n贰\r\n三"), [" 一", "-二", "+贰", " 三"]);
    assert.deepEqual(show("", "一"), ["+一"]); assert.deepEqual(show("一", ""), ["-一"]); assert.deepEqual(show("", ""), []); assert.deepEqual(hunks(diffLines("一\n二", "一\r\n二\r\n")), []);
  });

  test("随机文本：左右两份都能还原，行号正确，改动数最少", () => {
    let seed = 7; const pick = n => (seed = seed * 1103515245 + 12345 & 0x7fffffff) % n;
    for (let round = 0; round < 400; round++) {
      const make = () => Array.from({ length: pick(12) + 1 }, () => "abc"[pick(3)]), a = make(), b = make(), lines = diffLines(a.join("\n"), b.join("\n"));
      assert.deepEqual(lines.filter(line => line.kind !== "added").map(line => line.text), a); assert.deepEqual(lines.filter(line => line.kind !== "removed").map(line => line.text), b);
      for (const line of lines) { if (line.left) assert.equal(a[line.left - 1], line.text); if (line.right) assert.equal(b[line.right - 1], line.text); }
      const best = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
      for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) best[i][j] = a[i - 1] === b[j - 1] ? best[i - 1][j - 1] + 1 : Math.max(best[i - 1][j], best[i][j - 1]);
      assert.equal(lines.filter(line => line.kind === "same").length, best[a.length][b.length]);
    }
  });

  test("只显示改动附近的行；完全不同的大文件也能很快算完", () => {
    const long = Array.from({ length: 1000 }, (_, i) => `行${i}`), changed = [...long]; changed[100] = "改"; changed[500] = "改";
    const parts = hunks(diffLines(long.join("\n"), changed.join("\n"))); assert.equal(parts.length, 2); assert.equal(parts[0].skipped, 97); assert.equal(parts[0].lines.length, 8);
    const start = Date.now(); diffLines(Array.from({ length: 20000 }, (_, i) => "a" + i).join("\n"), Array.from({ length: 20000 }, (_, i) => "b" + i).join("\n")); assert.ok(Date.now() - start < 2000);
  });
});

describe("查看器与菜单", () => {
  // 查看器与桌面菜单里不依赖界面的部分：续看卡片标题、字幕查找、文本阅读位置、账号名称、右键菜单分层、触屏播放器。

  const strip = loadAlone("user/continue-strip.tsx", {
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

  const transcript = loadAlone("preview-transcript.tsx", { "./subtitle-merge": { SECOND_MARK: "\u2063" } });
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
    const { readTextPosition, writeTextPosition } = loadAlone("text-position.ts"), storage = memory();
    writeTextPosition("v1", true, { line: 40 }, storage); writeTextPosition("v1", true, { ratio: .5 }, storage);
    assert.deepEqual(readTextPosition("v1", true, storage), { line: 40, ratio: .5 });
    for (let i = 0; i < 210; i++) writeTextPosition("f" + i, true, { line: i }, storage);
    assert.equal(Object.keys(JSON.parse([...storage.data.values()][0])).length, 200);
    assert.deepEqual(readTextPosition("v1", true, storage), {});
    assert.deepEqual(readTextPosition("f209", true, storage), { line: 209 });
  });
  test("文本阅读位置：私密文件不写入本机存储，存储损坏或不可用时不报错", () => {
    const { readTextPosition, writeTextPosition } = loadAlone("text-position.ts"), storage = memory();
    writeTextPosition("secret", false, { line: 7 }, storage);
    assert.equal(storage.data.size, 0);
    assert.deepEqual(readTextPosition("secret", false, storage), { line: 7 });
    const broken = { getItem: () => "{oops", setItem: () => { throw Error("满了"); } };
    assert.doesNotThrow(() => writeTextPosition("v", true, { line: 1 }, broken));
    assert.deepEqual(readTextPosition("v", true, broken), {});
  });

  test("账号菜单：昵称唯一时不写邮箱，重复时才写", () => {
    const { menuAccountLabel } = loadAlone("desktop/accounts.tsx");
    const a = { name: "阿青", username: "a@example.com", signedIn: true }, b = { name: "阿青", username: "b@example.com", signedIn: false }, c = { name: "小满", username: "c@example.com", signedIn: false };
    assert.equal(menuAccountLabel(a, [a, c]), "阿青");
    assert.equal(menuAccountLabel(c, [a, c]), "小满，需要重新登录");
    assert.equal(menuAccountLabel(a, [a, b]), "阿青（a@example.com）");
  });

  const kinds = { mp4: "video", mp3: "audio", jpg: "image", zip: "archive", md: "text" }, kindOf = (_, key) => kinds[key.split(".").at(-1)] ?? "other";
  const actions = loadAlone("desktop/file-actions.ts", {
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
    const player = fs.readFileSync(path.join(root, "web/node_modules/artplayer/dist/artplayer.mjs"), "utf8");
    assert.match(player, /this\.name = "contextmenu";[\s\S]{0,120}if \(!isMobile\)/, "ArtPlayer 的做法变了，这条检查可以重新考虑");
  });
});
