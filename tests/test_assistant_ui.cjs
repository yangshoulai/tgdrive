const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { bundle, load, loadAlone, read, root, run } = require("./support.cjs");

describe("知识库引用", () => {
  // 知识库引用：编号统一成逐个的行内代码，复制时换成文件名与位置，位置按格式区分说法。
  const link = loadAlone("user/source-link.tsx", {});
  const kit = loadAlone("user/assistant-knowledge.tsx", { react: { createContext: value => value }, "./source-link": link });

  test("位置的说法按格式区分", () => {
    assert.equal(link.placeLabel("a/合同.pdf", { page: 3 }), "第 3 页");
    assert.equal(link.placeLabel("a/手册.docx", { line: 4 }), "第 4 段");
    assert.equal(link.placeLabel("a/台账.xlsx", { page: 2 }), "第 2 个工作表");
    assert.equal(link.placeLabel("a/书.epub", { chapter: 5 }), "第 5 章");
    assert.equal(link.placeLabel("a/课.mp4", { second: 0 }), "0:00");
    assert.equal(link.placeLabel("a/图.png", {}), "");
  });

  test("漏写反引号、加括号或连写的编号都拆成单个", () => {
    const a = "kb:1a2b3c4d", b = "kb:0000ffff";
    for (const text of [`见 \`${a}\` \`${b}\`。`, `见 [${a}, ${b}]。`, `见 ${a}、${b}。`, `见 \`${a}, ${b}\`。`, `见 【${a}】 ${b}。`])
      assert.equal(kit.citationSource(text), `见 \`${a}\` \`${b}\`。`, text);
    assert.equal(kit.citationSource("没有引用 `code`"), "没有引用 `code`");
    // GPT 自带的引用标记：更新前保存的对话里还有，不能显示成乱码。
    assert.equal(kit.citationSource("两年\ue200cite\ue202kb:1a2b3c4d\ue202kb:deadbeef\ue201。"), "两年`kb:1a2b3c4d` `kb:deadbeef`。");
    assert.equal(kit.citationSource("见\ue200cite\ue202turn0search1\ue201此处"), "见此处");
    assert(!kit.isCitation("kb:1a2b3c4d5")); assert(!kit.isCitation("kb:XYZ")); assert(kit.isCitation(a));
  });

  test("复制时换成文件名与位置，没有保存过的编号去掉", () => {
    const known = new Map([["kb:1a2b3c4d", { id: "kb:1a2b3c4d", path: "工作/合同.pdf", etag: "e", page: 3 }]]);
    assert.equal(kit.citationPlain("两个月租金 `kb:1a2b3c4d`。", known), "两个月租金 （合同.pdf 第 3 页）。");
    assert.equal(kit.citationPlain("没有依据`kb:deadbeef`。", known), "没有依据。");
  });

  test("知识库按发送时的运行绑定，换库、撤销、修改范围和重放不会扩大授权", () => {
    const { KnowledgeRuns } = loadAlone("desktop/knowledge-runs.ts", {});
    const runs = new KnowledgeRuns();
    const a = { id: "a", folders: ["甲/"], exclude: ["甲/历史/"], access: "always" };
    const b = { ...a, id: "b", folders: ["乙/"], exclude: [] };
    runs.update([a]);
    const bind = runs.capture();
    runs.update([a, b]); bind("one");
    assert.deepEqual(runs.forRun("one").ids, ["a"]);
    runs.capture()("one");
    assert.deepEqual(runs.forRun("one").ids, ["a"], "补充消息不能扩大原运行");
    const pending = runs.forRun("one");
    runs.capture()("two");
    runs.update([b]); runs.update([a, { ...b }]);
    assert.throws(pending.check, /撤销/);
    assert.throws(() => runs.forRun("one"), /失效/);
    assert.deepEqual(runs.forRun("two").ids, ["b"]);
    runs.capture()("three"); runs.update([{ ...a, exclude: [] }, { ...b, access: "off" }]);
    assert.throws(() => runs.forRun("three"), /失效/);
    assert.throws(() => runs.forRun("unknown"), /失效/);
  });

  test("知识库过期版本不打开，识别进度和重试终止原因可见", async () => {
    const source = loadAlone("user/source-link.tsx", { "../api": { fileInfo: async () => ({ key:"合同.pdf", etag:"new" }) } });
    await assert.rejects(source.openSource({ open:()=>assert.fail("旧位置不应打开新文件") }, {path:"合同.pdf",etag:"old",page:7},true), /版本已变化/);
    const { unfinished } = loadAlone("desktop/index-info.tsx",{});
    const hint=unfinished([{analyzer:"ocr",state:"partial",completed:120,total:121,reason:"recognition",attempts:4,retryAt:null}]);
    assert.match(hint,/120 \/ 121/);assert.match(hint,/停止自动重试/);
    assert.match(unfinished([{analyzer:"text",state:"failed",reason:"network",attempts:1,retryAt:Date.now()+60000}]),/下载失败.*后重试/);
  });

  test("高亮保留全角字形与数字单位，排除词不标为命中",()=>{
    const {ranges,lead}=loadAlone("desktop/index-files.tsx",{});
    assert.deepEqual(ranges("编号ＡＢＣ１２，草稿","abc12 -草稿"),[{start:2,end:7}]);
    assert.deepEqual(ranges("支付违约\n金。","违约金"),[{start:2,end:6}]);
    assert.match(lead("资料目录第一章 付款约定\n第六条 逾期付款按日万分之五计算违约金。","违约金",9),/^….{0,12}违约金/u);
    assert.equal(lead("提前退租需支付两个月租金作为违约金，押金另行结算。","违约金"),"提前退租需支付两个月租金作为违约金，押金另行结算。");
  });

  test("片段只随发送时的运行传递，另一轮不能重用已撤销的授权",()=>{
    const {KnowledgeRuns}=loadAlone("desktop/knowledge-runs.ts",{});
    const runs=new KnowledgeRuns(),kb={id:"k",folders:["docs/"],exclude:[],access:"ask"};
    runs.update([kb]);
    const focus=[{key:"docs/a.txt",etag:"v",revision:"r",index:1,text:"合同条款"}];
    runs.capture(focus)("one");runs.capture()("two");
    assert.deepEqual(runs.forRun("one").focus,focus);
    assert.equal(runs.forRun("two").focus,undefined);
    runs.update([]);assert.throws(()=>runs.forRun("one"),/失效/);
  });

  test("回答依据只认本轮成功的工具引用，按版本去重，文件名和伪造编号不算正文", () => {
    const hit = { id:"kb:1234abcd",path:"资料/合同.pdf",etag:"a",page:3,libraries:["合同"] };
    const message = (...items)=>({role:"tool",status:"ok",event:{type:"citations",items}});
    const files=kit.turnSources([
      message(hit,{...hit,id:"kb:44444444",page:4},{...hit,id:"kb:55555555",etag:"b",nameOnly:true}),
      message({...hit,partial:true,libraries:undefined}),
      {...message({...hit,id:"kb:77777777",path:"无权限"}),status:"error"},
    ],"见 kb:1234abcd、kb:444444440、kb:55555555、kb:77777777");
    assert.equal(files.length,2);
    assert.deepEqual(files[0].cited.map(x=>x.page),[3]);
    assert.equal(files[0].all.length,2);
    assert.equal(files[1].cited.length,0);
    assert.deepEqual(files[0].libraries,["合同"]);
  });

  test("引用卡片：标出与结论最接近的一句，对不上时从头显示", () => {
    const { quoteFocus } = loadAlone("user/citation-quote.ts", {});
    const quote = "第三条 押金。乙方退租并结清费用后，甲方在七日内无息返还押金。\n第四条 违约。逾期支付租金的，按每日千分之三支付滞纳金；超过三十日的，甲方可以解除合同。";
    const found = quoteFocus(quote, "逾期付租金每天要付千分之三的滞纳金");
    assert.equal(found.hit, "逾期支付租金的，按每日千分之三支付滞纳金；");
    assert.ok(found.before.endsWith("第四条 违约。")); assert.ok(found.after.startsWith("超过三十日的"));
    assert.equal(quoteFocus(quote, "押金 7 天内退").hit, "", "只对上一个词时不标，免得标错");
    assert.deepEqual(quoteFocus(quote, "wholly unrelated").hit, "");
    const long = quoteFocus("开头。" + "无关内容".repeat(400) + "。保修期为三年。" + "结尾".repeat(300), "保修期是三年");
    assert.equal(long.hit, "保修期为三年。"); assert.ok(long.before.startsWith("…") && long.after.endsWith("…"));
    assert.ok((long.before + long.hit + long.after).length < 275);
    assert.deepEqual(quoteFocus("", "任意"), { before: "", hit: "", after: "" });
  });

  test("记住选用的知识库：范围或授权方式变过、已删除、改为不允许的都不恢复", () => {
    const { restoreChoice, choiceText } = loadAlone("desktop/knowledge.tsx", { react: {} });
    const a = { id: "a", folders: ["甲/"], exclude: [], access: "always" }, b = { id: "b", folders: ["乙/"], exclude: [], access: "ask" };
    const raw = choiceText(["a", "b", "没有这个"], true, [a, b]);
    assert.deepEqual(restoreChoice(raw, [a, b]), { ids: ["a", "b"], only: true });
    assert.deepEqual(restoreChoice(raw, [{ ...a, folders: ["甲/", "丙/"] }, b]), { ids: ["b"], only: true });
    assert.deepEqual(restoreChoice(raw, [{ ...a, access: "ask" }, { ...b, access: "off" }]), { ids: [], only: false });
    assert.deepEqual(restoreChoice(raw, []), { ids: [], only: false });
    for (const bad of [null, "", "x", "[]", "{\"items\":1}"]) assert.deepEqual(restoreChoice(bad, [a]), { ids: [], only: false });
  });
});

describe("消息分组", () => {
  // 消息分组：被后续步骤取代的回复回到时间线中原来的位置，不能留在末尾当作最终回复。
  const { group, renderThread } = load(null, { stdin: { contents: `export { group } from "./web/src/user/assistant-thread";
  import { Thread } from "./web/src/user/assistant-thread";
  import { createElement } from "react";
  import { renderToStaticMarkup } from "react-dom/server";
  export const renderThread = props => renderToStaticMarkup(createElement(Thread, props));`, resolveDir: root } });

  let seq = 0;
  const user = text => ({ seq: ++seq, role: "user", run_id: "r1", text });
  const say = (run, text, calls = []) => ({ seq: ++seq, role: "assistant", run_id: run, text, tool_calls: calls });
  const tool = (run, name) => ({ seq: ++seq, role: "tool", run_id: run, call_id: `c${seq}`, name, status: "ok" });
  const call = name => [{ id: `c${seq + 1}`, name, arguments: "{}" }];
  const shape = turn => turn.steps.map(step => step.kind === "note" ? `note:${step.text}` : step.kind === "tool" ? `tool:${step.message.name}` : step.kind);

  test("工具之间的说明按顺序出现在时间线里", () => {
    seq = 0;
    const [item] = group([user("下载相册"), say("r1", "先分析第 1 页", call("analyze_page")), tool("r1", "analyze_page"),
      say("r1", "共 12 张，开始下载", call("propose_downloads")), tool("r1", "propose_downloads"), say("r1", "已全部提交")]);
    assert.deepEqual(shape(item.turn), ["note:先分析第 1 页", "tool:analyze_page", "note:共 12 张，开始下载", "tool:propose_downloads"]);
    assert.equal(item.turn.answer.text, "已全部提交");
  });

  test("执行中的工具显示计时、对象与先完成的结果，不逐条重复名称", () => {
    seq = 0;
    const now = Date.now();
    const html = renderThread({ detail: { conversation: { id: "c", scope: "/" }, messages: [user("整理")], actions: [] }, runId: "r1", httpApprovals: [], modelLabel: () => "", onActionChanged() {},
      live: { reasoning: "", reasoningStartedAt: null, streaming: "", phase: "tool", tools: [
        { callId: "a", name: "search_files", label: "搜索文件", startedAt: now - 65_000, timeout: 100, target: "/照片/2025/" },
        { callId: "b", name: "read_text_file", label: "读取文本内容", startedAt: now, done: { status: "ok", summary: "读取完成", ms: 2100 } }] } });
    assert.match(html, /1 分 5 秒/); assert.match(html, /最长 1 分 40 秒/); assert.match(html, />2025</);
    assert.match(html, /读取完成/); assert.match(html, /正在搜索文件/); assert.match(html, /2\.1 秒/);
  });

  test("确认后续跑的运行没有新回复时，旧回复回到原位而不是留在最后", () => {
    seq = 0;
    const [item] = group([user("下载相册"), say("r1", "", call("propose_downloads")), tool("r1", "propose_downloads"),
      say("r1", "确认后我会自动继续处理"), say("r2", "", call("list_downloads")), tool("r2", "list_downloads")]);
    assert.equal(item.turn.answer, undefined);
    assert.deepEqual(shape(item.turn), ["tool:propose_downloads", "note:确认后我会自动继续处理", "tool:list_downloads"]);
  });

  test("续跑有新回复时，旧回复按顺序留在时间线中", () => {
    seq = 0;
    const [item] = group([user("下载相册"), say("r1", "", call("propose_downloads")), tool("r1", "propose_downloads"),
      say("r1", "请确认下载"), say("r2", "", call("list_downloads")), tool("r2", "list_downloads"), say("r2", "12 个任务都已完成")]);
    assert.deepEqual(shape(item.turn), ["tool:propose_downloads", "note:请确认下载", "tool:list_downloads"]);
    assert.equal(item.turn.answer.text, "12 个任务都已完成");
  });

  const view = (messages, live = null, actions = []) => renderThread({ detail: { conversation: { id: "chat-1" }, messages, actions },
    live, runId: live ? "r1" : null, httpApprovals: [], modelLabel: () => "", onActionChanged: () => undefined, onReview: () => undefined });
  const running = { reasoning: "", reasoningStartedAt: null, streaming: "", tools: [], phase: "tool" };

  test("批量引用保留完整路径和指令前的换行", () => {
    const mentions = ["/图片/春 日.png", "/图片/夏.png", "/图片/秋.png"];
    const html = view([{ ...user(mentions.map(path => "@" + path).join(" ") + "\n这几个也改名"), mentions }]);
    assert.equal((html.match(/class="md-mention"/g) ?? []).length, 3);
    for (const path of mentions) assert.ok(html.includes(`title="${path}"`));
    assert.match(html, /<br\s*\/?>(这几个也改名)/);
  });

  test("进度说明显示一行摘要并可展开，普通进度不冒充思考", () => {
    seq = 0;
    const html = view([user("分析相册"), say("r1", "已确认列表共有四页", call("collect_links")), tool("r1", "collect_links")],
      { ...running, phase: "writing", streaming: "正在核对相册与已有文件" });
    assert.equal((html.match(/class="ai-step ai-note/g) ?? []).length, 2);
    assert.equal((html.match(/aria-expanded="false"/g) ?? []).length, 3);
    assert.match(html, /进度说明/);
    assert.match(html, /已确认列表共有四页/);
    assert.match(html, /正在核对相册与已有文件/);
    assert.doesNotMatch(html, /思考中|ai-step ai-thinking/);
  });

  test("等待模型只显示等待状态，真实 reasoning 才生成思考节点", () => {
    seq = 0;
    const messages = [user("分析相册")];
    const waiting = view(messages, { ...running, phase: "thinking" });
    assert.match(waiting, /等待模型响应/);
    assert.doesNotMatch(waiting, /ai-step ai-thinking|思考中/);
    const streaming = view(messages, { ...running, phase: "thinking", reasoning: "逐页检查分页与链接结构" });
    assert.match(streaming, /思考中/);
    assert.doesNotMatch(streaming, /逐页检查分页与链接结构/);
  });

  test("完成后的最终回复保持正常展示，过程说明仍在时间线", () => {
    seq = 0;
    const html = view([user("分析相册"), say("r1", "中途核对已有目录", call("list_folder")), tool("r1", "list_folder"), say("r1", "已经整理完成")]);
    assert.match(html, /class="ai-answer"[\s\S]*已经整理完成/);
    assert.doesNotMatch(html, /中途核对已有目录/);
  });

  const actionMessage = (event = {}) => ({ ...tool("r1", "propose_downloads"),
    event: { type: "action", action_id: "a1", kind: "downloads", count: 2, auto: true, ...event } });
  const action = (status, extra = {}) => ({ id: "a1", kind: "downloads", count: 2, status,
    payload: { auto: true }, created_at: 1, expires_at: Date.now() / 1000 + 60, decided_at: 2, ...extra });

  test("自动执行的操作详情未到达时显示加载状态，真实结果到达后显示已自动执行", () => {
    seq = 0;
    const messages = [user("保存这两项"), actionMessage()];
    const loading = view(messages, running);
    assert.match(loading, /正在获取状态/);
    assert.doesNotMatch(loading, /已过期|已自动执行|等待确认|去处理|ai-action-progress/);
    const done = view(messages, running, [action("done", { result: { ok: 2, skipped: 0, failed: 0 } })]);
    assert.match(done, /已自动执行/);
    assert.match(done, /成功 2/);
    assert.doesNotMatch(done, /已过期|正在获取状态|去处理/);
  });

  test("缺失详情的决定节点在运行结束及较长时间线中仍可见，范围请求也不误报过期", () => {
    seq = 0;
    const messages = [user("保存文件"), actionMessage()];
    for (let i = 0; i < 10; i++) messages.push(tool("r1", "list_folder"));
    const html = view(messages);
    assert.match(html, /正在获取状态/);
    assert.doesNotMatch(html, /已过期|去处理/);
    const scope = view([user("整理文件"), actionMessage({ type: "scope_request", from: "/当前/", to: "/" })], running);
    assert.match(scope, /扩大访问范围/);
    assert.match(scope, /正在获取状态/);
    assert.doesNotMatch(scope, /已过期|等待确认|去处理/);
  });

  test("自动执行只在成功终态显示完成，准备中和执行中不因确认有效期已过而显示过期", () => {
    seq = 0;
    const messages = [user("保存文件"), actionMessage()];
    for (const [status, label] of [["confirmed", "准备执行"], ["running", "执行中"], ["partial", "部分完成"], ["failed", "执行失败"], ["cancelled", "已取消"]]) {
      const html = view(messages, running, [action(status, { expires_at: 1 })]);
      assert.match(html, new RegExp(label));
      assert.doesNotMatch(html, /已自动执行|已过期|等待确认|去处理/);
    }
  });

  test("审批操作仍显示等待确认，明确过期或待确认已超时才显示已过期", () => {
    seq = 0;
    const messages = [user("保存文件"), actionMessage({ auto: false })];
    const pending = action("pending", { payload: {} });
    const html = view(messages, running, [pending]);
    assert.match(html, /等待确认/);
    assert.match(html, /去处理/);
    for (const expired of [{ ...pending, status: "expired" }, { ...pending, expires_at: 1 }]) {
      const html = view(messages, running, [expired]);
      assert.match(html, /已过期/);
      assert.doesNotMatch(html, /已自动执行|正在获取状态|等待确认|去处理/);
    }
  });
});

describe("手机键盘与页面锁", () => {
  // 键盘缩小、平移及收起后的视口恢复；页面锁不能遗留 inert 或覆盖原滚动位置。
  const { watchAssistantViewport, lockAssistantPage } = load("user/assistant-layout.ts");

  class Style {
    values = new Map();
    getPropertyValue(key) { return this.values.get(key)?.[0] ?? ""; }
    getPropertyPriority(key) { return this.values.get(key)?.[1] ?? ""; }
    setProperty(key, value, priority = "") { this.values.set(key, [value, priority]); }
    removeProperty(key) { this.values.delete(key); }
  }
  function fixture() {
    const attributes = new Set(), restored = [];
    const app = { hasAttribute: key => attributes.has(key), setAttribute: key => attributes.add(key), removeAttribute: key => attributes.delete(key) };
    const viewport = Object.assign(new EventTarget(), { height: 844, width: 390, offsetTop: 0, offsetLeft: 0 });
    const body = { style: new Style() }, node = { style: new Style() };
    global.window = Object.assign(new EventTarget(), { visualViewport: viewport, scrollX: 0, scrollY: 640, scrollTo: (...args) => restored.push(args) });
    global.document = { documentElement: { clientHeight: 844, clientWidth: 390 }, body, getElementById: id => id === "root" ? app : null };
    return { app, viewport, body, node, restored };
  }
  const value = (node, key) => node.style.getPropertyValue(`--assistant-viewport${key ? `-${key}` : ""}`);

  test("键盘 resize 与随后 scroll 均更新抽屉，窄屏使用实际可视宽度", () => {
    const { viewport, node } = fixture();
    const cleanup = watchAssistantViewport(node);
    assert.equal(value(node, "width"), "390px");
    assert.equal(value(node), "844px");
    viewport.height = 430;
    viewport.dispatchEvent(new Event("resize"));
    assert.equal(value(node), "430px");
    viewport.offsetTop = 150;
    viewport.width = 320;
    viewport.offsetLeft = 35;
    viewport.dispatchEvent(new Event("scroll"));
    assert.equal(value(node, "top"), "150px");
    assert.equal(value(node, "left"), "35px");
    assert.equal(value(node, "width"), "320px");
    cleanup();
  });

  test("收起键盘后残留偏移与橡皮筋负偏移不能把抽屉移出屏幕", () => {
    const { viewport, node } = fixture();
    viewport.height = 430;
    viewport.offsetTop = 150;
    const cleanup = watchAssistantViewport(node);
    viewport.height = 844;
    viewport.offsetLeft = 35;
    viewport.dispatchEvent(new Event("resize"));
    assert.equal(value(node, "top"), "0px");
    assert.equal(value(node, "left"), "0px");
    viewport.offsetTop = -30;
    viewport.offsetLeft = -10;
    viewport.dispatchEvent(new Event("scroll"));
    assert.equal(value(node, "top"), "0px");
    assert.equal(value(node, "left"), "0px");
    cleanup();
  });

  test("旋转屏幕更新尺寸，关闭后移除全部监听与视口样式", () => {
    const { viewport, node } = fixture();
    const cleanup = watchAssistantViewport(node);
    document.documentElement.clientHeight = 390;
    document.documentElement.clientWidth = 740;
    viewport.height = 350;
    viewport.width = 740;
    window.dispatchEvent(new Event("resize"));
    assert.equal(value(node), "350px");
    assert.equal(value(node, "width"), "740px");
    cleanup();
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("resize"));
    assert.equal(node.style.values.size, 0);
  });

  test("无 VisualViewport 的浏览器保留 CSS 尺寸回退", () => {
    const { node } = fixture();
    window.visualViewport = null;
    watchAssistantViewport(node)();
    assert.equal(node.style.values.size, 0);
  });

  test("手机抽屉阻止底层交互，关闭时恢复滚动位置和原样式", () => {
    const { app, body, restored } = fixture();
    body.style.setProperty("position", "relative");
    body.style.setProperty("overflow", "auto", "important");
    const unlock = lockAssistantPage();
    assert.equal(app.hasAttribute("inert"), true);
    assert.equal(body.style.getPropertyValue("position"), "fixed");
    assert.equal(body.style.getPropertyValue("top"), "-640px");
    unlock();
    assert.equal(app.hasAttribute("inert"), false);
    assert.equal(body.style.getPropertyValue("position"), "relative");
    assert.equal(body.style.getPropertyValue("top"), "");
    assert.equal(body.style.getPropertyValue("overflow"), "auto");
    assert.equal(body.style.getPropertyPriority("overflow"), "important");
    assert.deepEqual(restored, [[0, 640]]);
  });

  test("多次打开关闭不累积锁，已被其他流程锁定的根节点保持 inert", () => {
    const { app, body } = fixture();
    for (let count = 0; count < 3; count++) {
      lockAssistantPage()();
      assert.equal(app.hasAttribute("inert"), false);
      assert.equal(body.style.values.size, 0);
    }
    app.setAttribute("inert", "");
    lockAssistantPage()();
    assert.equal(app.hasAttribute("inert"), true);
  });
});

describe("选择模型", () => {
  // 模型选择器按显示名称排序；复制渠道时的默认名称；各处选择模型的界面都用同一个排序。
  const { sortModels, copyName } = load("assistant-models.ts");

  test("按显示名称排序：没有显示名用模型 ID，不分大小写，数字按大小，同名按渠道", () => {
    const list = [
      { id: 1, model: "z-id", display_name: "qwen 10", channel_name: "甲" }, { id: 2, model: "a-id", display_name: "Qwen 9", channel_name: "甲" },
      { id: 3, model: "deepseek-chat", display_name: null, channel_name: "甲" }, { id: 4, model: "x", display_name: "Claude", channel_name: "B" },
      { id: 5, model: "y", display_name: "claude", channel_name: "A" },
    ];
    const before = list.map(item => item.id);
    assert.deepEqual(sortModels(list).map(item => item.id), [5, 4, 3, 2, 1]);
    assert.deepEqual(list.map(item => item.id), before, "不改动原来的列表：没有默认模型时仍取服务端排在最前的");
  });

  test("副本名称不重复、不超过长度", () => {
    assert.equal(copyName("DeepSeek", ["DeepSeek"]), "DeepSeek 副本");
    assert.equal(copyName("DeepSeek", ["DeepSeek", "DeepSeek 副本"]), "DeepSeek 副本 2");
    assert.equal(copyName("DeepSeek 副本", ["DeepSeek", "DeepSeek 副本"]), "DeepSeek 副本 2");
    const long = copyName("长".repeat(40), []);
    assert.equal(long.length, 40);
    assert.ok(long.endsWith(" 副本"));
  });

  test("选择模型的界面都按显示名称排序", () => {
    assert.match(read("user/assistant.tsx"), /sortModels\(config\.models\)\.map/);
    assert.match(read("user/subtitle-translate.tsx"), /sortModels\(options\.models\)\.map/);
    assert.match(read("admin/assistant/tools.tsx"), /sortModels\(tool\.image_models!\)/);
  });
});

describe("页面内的导航", () => {
  // 验证页面侧也拦截锁定时的私密导航和隐藏抽屉；不创建 DOM、数据库或真实下载任务。
  const { executeClientTool } = load(null, { stdin: { contents: 'export { executeClientTool } from "./web/src/user/assistant";', resolveDir: root } });
  const context = (privateUnlocked, onNavigate) => ({ open: true, privateUnlocked, page: false, cacheQueue: null,
    location: { view: "files", prefix: "" }, onNavigate });

  test("私密空间只有私密目录与回收站；锁定时不导航", async () => {
    const calls = [], state = context(true, (...args) => calls.push(args));
    for (let replay = 0; replay < 3; replay++) {
      await assert.rejects(executeClientTool("ui_navigate", { view: "downloads", private: true }, state), /私密空间只有/);
    }
    await assert.rejects(executeClientTool("ui_navigate", { view: "files", private: true }, context(false, (...args) => calls.push(args))), /已锁定/);
    await assert.rejects(executeClientTool("ui_select", { folder: ".tgdrive/private/a/", paths: [] }, context(false, (...args) => calls.push(args))), /已锁定/);
    assert.deepEqual(calls, []);
  });

  test("隐藏抽屉与已取消调用不能执行导航", async () => {
    const calls = [], state = context(false, (...args) => calls.push(args));
    await assert.rejects(executeClientTool("ui_navigate", { view: "downloads" }, { ...state, open: false }), /对话已关闭/);
    await assert.rejects(executeClientTool("ui_navigate", { view: "downloads" }, state, AbortSignal.abort()), { name: "AbortError" });
    assert.deepEqual(calls, []);
  });

  test("用户打开普通对话时仍可导航到下载任务", async () => {
    const calls = [];
    const result = await executeClientTool("ui_navigate", { view: "downloads" }, context(false, (...args) => calls.push(args)));
    assert.deepEqual(calls, [["downloads", ""]]);
    assert.equal(result.ok, true);
  });
});

describe("回复里的文件路径", () => {
  // 回复里以 / 开头的行内代码：确实是用户的文件或文件夹才显示成可点击的路径（web/src/user/path-exists.ts）。
  const fromWeb = require("node:module").createRequire(path.join(__dirname, "../web/package.json"));
  const code = bundle("user/path-exists.ts", { external: ["react"] });

  function load(existing, { fail = false } = {}) {
    const requests = [];
    const fetch = async (url, init) => {
      if (fail) throw new TypeError("offline");
      const { paths } = JSON.parse(init.body); requests.push(paths);
      return new Response(JSON.stringify({ paths: paths.filter(item => existing.includes(item)) }), { headers: { "content-type": "application/json" } });
    };
    const window = { addEventListener() {}, dispatchEvent() {}, setTimeout, clearTimeout, location: { pathname: "/", search: "", origin: "http://localhost" } };
    let state;
    const hooks = { ...fromWeb("react"), useState: initial => { state = initial(); return [state, value => { state = value; }]; }, useEffect: run => { run(); } };
    const kit = run(code, { require: name => name === "react" ? hooks : fromWeb(name), window, document: { cookie: "" }, fetch });
    /** 渲染一次，等查询结束后返回最终结果。 */
    const use = async item => { const first = kit.usePathExists(item); const read = state; await new Promise(done => setTimeout(done, 120)); return [first, state === true, read]; };
    return { use, requests, kit };
  }

  test("接口地址不是文件；文件、带或不带结尾斜杠的文件夹都认得出来", async () => {
    const { use, requests } = load(["资料/合同.pdf", "音乐/", "README"]);
    assert.deepEqual((await use("/api/v2/login/token")).slice(0, 2), [false, false]);
    for (const item of ["/资料/合同.pdf", "/音乐", "/音乐/", "/README"]) assert.deepEqual((await use(item)).slice(0, 2), [false, true], item);
    const asked = requests.length;
    assert.equal((await use("/音乐"))[0], true, "查过的直接显示，不闪一下");
    assert.equal((await use("/api/v2/login/token"))[1], false);
    assert.equal(requests.length, asked, "短时间内不重复查询");
  });

  test("根目录与私密路径不查询，写法不对的直接按代码显示", async () => {
    const { use, requests, kit } = load([]);
    assert.equal((await use("/"))[0], true);
    assert.equal((await use("私密:/账单.pdf"))[0], true);
    for (const item of ["//cdn.example.com/a.js", "/a/../b", "/.tgdrive/x"]) assert.deepEqual((await use(item)).slice(0, 2), [false, false], item);
    assert.deepEqual(requests, []);
    assert.deepEqual(kit.pathCandidates("/音乐"), ["音乐", "音乐/"]);
  });

  test("离线时按原来的方式显示成路径，也不记住结果", async () => {
    const { use } = load([], { fail: true });
    assert.deepEqual((await use("/资料/合同.pdf")).slice(0, 2), [false, true]);
    assert.equal((await use("/资料/合同.pdf"))[0], false);
  });
});

describe("取回发过的消息", () => {
  // 助手输入框用上下方向键取回发过的消息（web/src/user/assistant-recall.ts）。
  const { recall, recallEntries } = load("user/assistant-recall.ts");
  const walk = (entries, draft) => { let state = null, text = draft; return { get text() { return text; }, type(value) { text = value; }, go(direction) { const next = recall(entries, state, text, direction); if (!next) return false; ({ state, text } = next); return true; } }; };

  test("向上逐条往前，向下回到正在写的内容", () => {
    const box = walk(["一", "二", "三"], "草稿");
    assert.equal(box.go("down"), false); for (const value of ["三", "二", "一"]) { assert.ok(box.go("up")); assert.equal(box.text, value); }
    assert.equal(box.go("up"), false); assert.equal(box.text, "一");
    for (const value of ["二", "三", "草稿"]) { assert.ok(box.go("down")); assert.equal(box.text, value); } assert.equal(box.go("down"), false);
  });

  test("改过取回的内容后按新草稿处理，不会丢", () => {
    const box = walk(["一", "二"], ""); box.go("up"); box.type("二，改过"); assert.equal(box.go("down"), false);
    box.go("up"); assert.equal(box.text, "二"); box.go("down"); assert.equal(box.text, "二，改过");
  });

  test("没有历史时不接管；跳过空白、连续重复和与当前相同的", () => {
    assert.equal(recall([], null, "", "up"), null);
    assert.deepEqual(recallEntries(["一", "一", " ", null, "二", "一"]), ["一", "二", "一"]);
    assert.equal(recall(["一", "二"], null, "二", "up").text, "一");
  });
});

describe("待确认队列", () => {
  // 确认区队列只保留未处理请求，不复活历史表单。
  const { pendingReviews } = load(null, { stdin: { contents: 'export { pendingReviews } from "./web/src/user/assistant-review";', resolveDir: root } });
  const action = (id, status = "pending", expires_at = 100) => ({ id, status, expires_at, created_at: 1, kind: "move" });
  const question = { seq: 2, role: "tool", created_at: 2, event: { type: "question", question: "规则？", options: [] } };

  test("已完成、已拒绝和过期操作不进入队列，范围请求可恢复", () => {
    const detail = { actions: [action("done", "done"), action("rejected", "rejected"), action("expired", "pending", 1),
      action("active"), { ...action("scope"), kind: "scope" }], messages: [] };
    assert.deepEqual(pendingReviews(detail, [], null, 2000).map(item => [item.id, item.kind]), [["active", "action"], ["scope", "scope"]]);
  });

  test("开放问题支持空选项，回答后不再出现，运行中等待回复结束", () => {
    const detail = { actions: [], messages: [question] };
    assert.equal(pendingReviews(detail, [], null, 2000)[0].kind, "question");
    assert.equal(pendingReviews(detail, [], "run", 2000).length, 0);
    detail.messages.push({ seq: 3, role: "user", text: "按年月命名" });
    assert.equal(pendingReviews(detail, [], null, 2000).length, 0);
  });

  test("即时 HTTP 审批只属于当前运行，决定后移除", () => {
    const detail = { actions: [], messages: [] };
    const approval = { callId: "http", runId: "r", status: "pending", expires: 10000, requestedAt: 1 };
    assert.equal(pendingReviews(detail, [approval], "r", 2000).length, 1);
    assert.equal(pendingReviews(detail, [approval], "other", 2000).length, 0);
    assert.equal(pendingReviews(detail, [{ ...approval, status: "approved" }], "r", 2000).length, 0);
    assert.equal(pendingReviews(detail, [approval], "r", 10000).length, 0);
  });
});

describe("下载绘图结果", () => {
  const code = bundle("assistant-api.ts");

  function fixture(fetch) {
    const window = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
    return run(code, { window, fetch }).prepareImageDownload;
  }

  const id = "a".repeat(32);
  const url = `/api/user/v1/assistant/attachments/${id}/content?download=1`;

  test("绘图下载只检查一次附件响应头，返回同一授权地址供浏览器下载", async () => {
    const calls = [];
    const prepare = fixture(async (href, options) => {
      calls.push([href, options.method, options.credentials, options.cache]);
      return new Response(null, { headers: { "Content-Type": "image/png" } });
    });
    assert.equal(await prepare(id, new AbortController().signal), url);
    assert.deepEqual(calls, [[url, "HEAD", "include", "no-store"]]);
  });

  test("附件已删除或被重定向到登录页时，不交给浏览器保存", async () => {
    const missing = fixture(async () => new Response(null, { status: 404 }));
    const login = fixture(async () => new Response(null, { headers: { "Content-Type": "text/html" } }));
    await assert.rejects(missing(id, new AbortController().signal), /不存在/);
    await assert.rejects(login(id, new AbortController().signal), /未能获取原图/);
  });
});
