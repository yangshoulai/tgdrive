// 平台账号（docs/desktop-client-design.md §7.9「平台登录」）：加密保存、应用内登录现取、解析时使用、成功时记住、被拒绝时清除。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PlatformLogins } from "../dist/fetcher/logins.js";
import { Tickets, parseInput } from "../dist/fetcher/probe.js";
import { YtDlp } from "../dist/fetcher/ytdlp.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tessera-logins-"));
const crypt = { encrypt: text => "e:" + Buffer.from(text).reverse().toString("base64"), decrypt: text => Buffer.from(text.slice(2), "base64").reverse().toString() };
const X_LOGIN = "auth_token=good-token; ct0=csrf";

test("平台账号：加密保存、重启后读回，应用内登录每次从会话现取，清除时一并清掉会话", async () => {
  const root = tmp();
  try {
    const file = path.join(root, "platform-logins.json");
    let live = null, cleared = [];
    const options = { file, ...crypt, live: async () => live, clearLive: async site => { cleared.push(site); } };
    const logins = new PlatformLogins(options);
    assert.throws(() => logins.save("x", "ct0=only-csrf", "import"), /没有 X 的登录凭据/);
    logins.save("x", X_LOGIN, "saved");
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /good-token/, "文件里没有明文");
    const again = new PlatformLogins(options);
    assert.deepEqual(again.list().map(item => [item.site, item.source]), [["x", "saved"]]);
    assert.match(await again.get("x"), /\tauth_token\tgood-token$/m);

    again.markLogin("x");
    assert.equal(await again.get("x"), null, "会话里还没有登录");
    live = ".x.com\tTRUE\t/\tTRUE\t0\tauth_token\tfrom-session\n";
    assert.equal(await again.get("x"), live);
    await again.clear("x");
    assert.deepEqual(again.list(), []);
    assert.deepEqual(cleared, ["x"]);

    // 钥匙串更换后解不开：当作没有保存，不影响启动。
    again.save("youtube", "SID=s; SAPISID=a", "import");
    const broken = new PlatformLogins({ ...options, decrypt: () => { throw new Error("钥匙串已更换"); } });
    assert.deepEqual(broken.list(), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("本机解析：没有提供 Cookie 时用保存的账号，提供了带登录凭据的 Cookie 且成功时记住，平台拒绝时清除",
  { skip: process.platform === "win32" && "用 shell 脚本模拟 yt-dlp" }, async () => {
  const root = tmp();
  try {
    const fake = path.join(root, "yt-dlp");
    // 带 good-token 的 Cookie 返回视频；带 bad-token 的被拒绝；没有 Cookie 时以访客身份找不到视频。
    fs.writeFileSync(fake, `#!/bin/sh
cookies=""
while [ $# -gt 0 ]; do [ "$1" = "--cookies" ] && cookies="$2"; shift; done
if [ -n "$cookies" ] && grep -q good-token "$cookies"; then echo '{"id":"1","title":"clip","formats":[{"vcodec":"avc1","height":720}]}'; exit 0; fi
if [ -n "$cookies" ] && grep -q bad-token "$cookies"; then echo "ERROR: [twitter] 1: Could not authenticate you" >&2; exit 1; fi
echo "[twitter] 1: Downloading guest token" >&2
echo "ERROR: [twitter] 1: No video could be found in this tweet" >&2
exit 1
`, { mode: 0o755 });
    const platform = new YtDlp({ dir: root, fetcher: () => { throw new Error("不应联网"); }, node: null, ffmpeg: () => null, binary: fake });
    const logins = new PlatformLogins({ file: path.join(root, "logins.json"), ...crypt });
    const parse = cookies => parseInput({ fetcher: () => { throw new Error("不应联网"); }, tickets: new Tickets(), input: "https://x.com/u/status/1",
      type: "auto", ffmpeg: true, signal: new AbortController().signal, platform, cookies, logins });

    const first = await parse(X_LOGIN);
    assert.equal(first.candidates.length, 1);
    assert.deepEqual(logins.list().map(item => item.source), ["saved"], "成功后记住");
    const second = await parse("");
    assert.equal(second.candidates.length, 1, "之后不提供 Cookie 也能解析");

    logins.save("x", "auth_token=bad-token; ct0=csrf", "import");
    await assert.rejects(parse(""), /保存的 X 登录已失效，已清除/);
    assert.deepEqual(logins.list(), [], "被拒绝后清除");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
