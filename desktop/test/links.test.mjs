// tessera:// 链接（docs/desktop-client-design.md §4.9 [2]）：解析、校验、生成与命令行参数。
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildOpenLink, buildShareLink, findLink, parseLink, sameServer } from "../dist/links.js";

const SERVER = "https://drive.example.com";

test("打开文件或文件夹：生成后能解析回来（中文与空格）", () => {
  for (const path of ["", "文档/", "文档/会议 纪要.md", "a/b/c.txt"]) {
    const link = buildOpenLink(SERVER + "/some/page", path);
    assert.ok(link.startsWith("tessera://open?"));
    assert.deepEqual(parseLink(link), { kind: "open", server: SERVER, path });
  }
});

test("分享：生成与解析", () => {
  const link = buildShareLink("http://127.0.0.1:8100", "AbC_def-1234");
  assert.equal(link, "tessera://share/AbC_def-1234?server=http%3A%2F%2F127.0.0.1%3A8100");
  assert.deepEqual(parseLink(link), { kind: "share", server: "http://127.0.0.1:8100", token: "AbC_def-1234" });
});

test("不可信输入一律拒绝", () => {
  const bad = [
    "https://drive.example.com/s/abc",
    "tessera://open?path=a.txt",
    "tessera://open?server=javascript:alert(1)&path=a.txt",
    "tessera://open?server=file:///etc&path=a.txt",
    "tessera://open?server=https://user:pw@drive.example.com&path=a.txt",
    "tessera://open?server=https://drive.example.com&path=/etc/passwd",
    "tessera://open?server=https://drive.example.com&path=a/../../b",
    "tessera://open?server=https://drive.example.com&path=a//b",
    "tessera://open?server=https://drive.example.com&path=.tgdrive/private/x",
    "tessera://open?server=https://drive.example.com&path=a%00b",
    "tessera://share/short?server=https://drive.example.com",
    "tessera://share/bad$token1?server=https://drive.example.com",
    "tessera://delete?server=https://drive.example.com&path=a",
    "tessera://share/abcdefgh/extra?server=https://drive.example.com",
    "tessera://open?server=https://drive.example.com&path=" + "a".repeat(9000),
  ];
  for (const link of bad) assert.equal(parseLink(link), null, link);
  assert.throws(() => buildOpenLink(SERVER, "../x"));
  assert.throws(() => buildOpenLink("ftp://x", "a"));
});

test("同一台服务器只比较来源；命令行里找出链接", () => {
  assert.ok(sameServer("https://drive.example.com", "https://drive.example.com/"));
  assert.ok(sameServer("HTTPS://Drive.Example.com:443", "https://drive.example.com"));
  assert.ok(!sameServer("https://drive.example.com", "http://drive.example.com"));
  assert.ok(!sameServer(null, SERVER));
  assert.equal(findLink(["C:\\Tessera.exe", "--flag", "tessera://open?server=x"]), "tessera://open?server=x");
  assert.equal(findLink(["electron", "."]), null);
});
