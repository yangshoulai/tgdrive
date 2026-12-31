// 运行：node --test tests/test_subtitle_jobs.cjs
// 字幕翻译任务列表按账号隔离：换账号时还在路上的请求作废。
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require(path.join(__dirname, "../web/node_modules/esbuild"));

const code = buildSync({ entryPoints: [path.join(__dirname, "../web/src/user/subtitle-jobs.ts")], bundle: true, write: false, format: "cjs", external: ["react", "../api", "../ui"] }).outputFiles[0].text;
const tick = () => new Promise(done => setImmediate(done));
const job = (id, status = "running", extra = {}) => ({ id, status, total: 10, done: 1, missed: 0, error: null, target: "zh-CN", asset: "s" + id, result: null, path: `${id}/片.mp4`, created_at: 1, updated_at: 1, ...extra });

function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  global.window = { setTimeout, clearTimeout };
  const calls = [], toasts = [], effects = [];
  const request = signal => new Promise((resolve, reject) => { calls.push({ signal, resolve, reject }); });
  const modules = {
    react: { useEffect: (run, deps) => effects.push({ run, deps }), useSyncExternalStore: (_subscribe, read) => read() },
    "../api": { subtitleJobs: (_path, signal) => request(signal), subtitleOptions: signal => request(signal), announceMediaAssets() {} },
    "../ui": { toast: Object.fromEntries(["success", "error", "info"].map(kind => [kind, text => toasts.push(text)])) },
  };
  const module_ = { exports: {} };
  new Function("module", "exports", "require", code)(module_, module_.exports, name => modules[name]);
  const jobs = module_.exports;
  let cleanups = [];
  // 与 React 相同：依赖变化时先执行全部清理，再执行新的 effect。
  const login = bucket => {
    cleanups.forEach(run => run?.()); effects.length = 0;
    jobs.useSubtitleJobSync(bucket, true);
    cleanups = effects.map(effect => effect.run());
  };
  return { jobs, calls, toasts, login, ids: () => jobs.useSubtitleJobs().map(item => item.id), poll: () => t.mock.timers.tick(2000) };
}

test("轮询途中换账号：旧账号的结果不出现，也不再继续轮询", async t => {
  const a = setup(t);
  a.login(1); a.calls[0].resolve([job("甲")]); await tick();
  assert.deepEqual(a.ids(), ["甲"]);
  a.poll(); assert.equal(a.calls.length, 2);
  a.login(2);
  assert.equal(a.calls[1].signal.aborted, true, "在途请求已取消");
  a.calls[2].resolve([]); await tick();
  a.calls[1].resolve([job("甲", "completed")]); await tick();
  assert.deepEqual([a.ids(), a.toasts], [[], []]);
  a.poll(); await tick(); assert.equal(a.calls.length, 3, "没有任务时不轮询");
});

test("登录时的读取、提交任务与助手接手的任务晚到时同样作废", async t => {
  const a = setup(t); let done;
  a.login(1);
  const submitted = a.jobs.trackSubtitleJob(() => new Promise(resolve => { done = resolve; }));
  a.jobs.followSubtitleJobs();
  a.login(2); a.calls[2].resolve([job("乙", "failed")]); await tick();
  a.calls[0].resolve([job("甲")]); a.calls[1].resolve([job("甲二")]); done(job("甲三"));
  await assert.rejects(submitted); await tick();
  assert.deepEqual(a.ids(), ["乙"]);
});

test("账号的可用状态与额度不沿用上一个账号的", async t => {
  const a = setup(t);
  a.login(1); const old = a.jobs.subtitleOptions();
  a.login(2); const fresh = a.jobs.subtitleOptions();
  assert.notEqual(old, fresh);
  a.calls[3].resolve({ available: false }); a.calls[1].resolve({ available: true });
  await assert.rejects(old); assert.deepEqual(await fresh, { available: false });
  assert.deepEqual(await a.jobs.subtitleOptions(), { available: false });
});

test("同一账号内照常跟踪并在完成时提醒", async t => {
  const a = setup(t);
  a.login(1); a.calls[0].resolve([]); await tick();
  await a.jobs.trackSubtitleJob(async () => job("甲"));
  a.poll(); a.calls[1].resolve([job("甲", "completed")]); await tick();
  assert.deepEqual([a.ids(), a.toasts.length], [["甲"], 1]);
  a.poll(); assert.equal(a.calls.length, 2);
});

test("轮询途中提交的任务不会被旧响应当成已取消，之后照常提醒完成", async t => {
  const a = setup(t);
  a.login(1); a.calls[0].resolve([job("甲")]); await tick();
  a.poll();
  await a.jobs.trackSubtitleJob(async () => job("乙", "queued"));
  a.calls[1].resolve([job("甲", "completed")]); await tick();
  assert.deepEqual([a.ids().sort(), a.toasts.length], [["乙", "甲"], 1]);
  a.poll(); assert.equal(a.calls.length, 3, "继续轮询新任务");
  a.calls[2].resolve([job("甲", "completed"), job("乙", "completed")]); await tick();
  assert.equal(a.toasts.length, 2);
});

test("轮询途中继续、取消或重新翻译的任务，以用户刚做的为准", async t => {
  const a = setup(t), state = () => Object.fromEntries(a.jobs.useSubtitleJobs().map(item => [item.id, item.status]));
  a.login(1); a.calls[0].resolve([job("甲"), job("乙", "failed"), job("丙"), job("丁", "failed")]); await tick();
  a.poll();
  await a.jobs.trackSubtitleJob(async () => job("乙", "queued"));
  a.jobs.forgetSubtitleJob("丙");
  await a.jobs.trackSubtitleJob(async () => job("丁二", "queued", { asset: "s丁" }));
  a.calls[1].resolve([job("甲"), job("乙", "failed"), job("丙"), job("丁", "failed")]); await tick();
  assert.deepEqual([state(), a.toasts], [{ 甲: "running", 乙: "queued", 丁二: "queued" }, []]);
  // 之后发出的查询照常生效：别处取消的移除，停下的提醒。
  a.poll(); a.calls[2].resolve([job("甲"), job("乙", "failed")]); await tick();
  assert.deepEqual([state(), a.toasts.length], [{ 甲: "running", 乙: "failed" }, 1]);
});

test("两轮查询乱序返回：旧响应不能把已完成的改回进行中，完成只提醒一次", async t => {
  const a = setup(t), state = () => Object.fromEntries(a.jobs.useSubtitleJobs().map(item => [item.id, item.status]));
  a.login(1); a.calls[0].resolve([job("甲")]); await tick();
  a.poll();
  await a.jobs.trackSubtitleJob(async () => job("乙", "queued")); // 另起一轮，与上一轮重叠
  a.poll(); assert.equal(a.calls.length, 3);
  a.calls[2].resolve([job("甲", "completed"), job("乙")]); await tick();
  a.calls[1].resolve([job("甲")]); await tick();
  assert.deepEqual([state(), a.toasts.length], [{ 甲: "completed", 乙: "running" }, 1]);
  a.poll(); a.calls[3].resolve([job("甲", "completed"), job("乙", "completed")]); await tick();
  assert.deepEqual([state(), a.toasts.length], [{ 甲: "completed", 乙: "completed" }, 2]);
});

test("两轮查询乱序返回：在别处取消的任务不会被旧响应带回来", async t => {
  const a = setup(t);
  a.login(1); a.calls[0].resolve([job("甲"), job("乙")]); await tick();
  a.poll(); a.jobs.followSubtitleJobs();
  await a.jobs.trackSubtitleJob(async () => job("丙", "queued"));
  a.poll();
  a.calls[3].resolve([job("甲"), job("丙")]); await tick();
  assert.deepEqual(a.ids().sort(), ["丙", "甲"]);
  a.calls[1].resolve([job("甲"), job("乙")]); a.calls[2].resolve([job("甲"), job("乙"), job("丁")]); await tick();
  assert.deepEqual([a.ids().sort(), a.toasts], [["丙", "甲"], []], "旧列表里多出来的、已经不在的都不要");
  a.poll(); a.calls[4].resolve([job("甲"), job("丙")]); await tick();
  assert.deepEqual(a.ids().sort(), ["丙", "甲"]);
});
