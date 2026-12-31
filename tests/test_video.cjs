const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { bundle, load, run } = require("./support.cjs");

describe("分片 MP4 截取", () => {
  const { planFragmentedPrefix, describeLayout, MOOV_LIMIT } = load("video-fragments.ts");

  const box = (type, ...children) => {
    const body = Buffer.concat(children.map(child => typeof child === "number" ? Buffer.alloc(child) : child));
    const head = Buffer.alloc(8); head.writeUInt32BE(body.length + 8); head.write(type, 4, "latin1");
    return Buffer.concat([head, body]);
  };
  const file = (...boxes) => new Uint8Array(Buffer.concat(boxes));

  test("cuts a fragmented MP4 after the last complete moof and mdat pair", () => {
    const head = [box("ftyp", 16), box("moov", box("mvhd", 100), box("trak", 200), box("mvex", box("trex", 24)))];
    const fragment = [box("moof", 64), box("mdat", 1000)];
    const data = file(...head, ...fragment, ...fragment);
    const firstEnd = Buffer.concat([...head, ...fragment]).length;
    assert.deepEqual(planFragmentedPrefix(data, data.length), { fragmented: true, cut: data.length, need: data.length });
    // 只读到第二段中间：截到第一段末尾，需要继续读到第二段的 mdat 结尾。
    const partial = data.subarray(0, firstEnd + 100);
    assert.deepEqual(planFragmentedPrefix(partial, data.length), { fragmented: true, cut: firstEnd, need: firstEnd + 72 + 1008 });
    // 第一段的 mdat 还没读完：还不能截，need 指向它的结尾。
    const early = data.subarray(0, firstEnd - 10);
    assert.deepEqual(planFragmentedPrefix(early, data.length), { fragmented: true, cut: 0, need: firstEnd });
  });

  test("leaves ordinary MP4 files to the browser", () => {
    const moovAtEnd = file(box("ftyp", 16), box("mdat", 5000), box("moov", box("mvhd", 100)));
    assert.equal(planFragmentedPrefix(moovAtEnd, moovAtEnd.length).fragmented, false);
    const moovAtStart = file(box("ftyp", 16), box("moov", box("mvhd", 100), box("trak", 200)), box("mdat", 5000));
    assert.equal(planFragmentedPrefix(moovAtStart, moovAtStart.length).fragmented, false);
    // moov 没读全：先读完再判断，读完后是普通 MP4。
    const partial = planFragmentedPrefix(moovAtStart.subarray(0, 100), moovAtStart.length);
    assert.equal(partial.fragmented, false);
    assert.equal(partial.undecided, true);
    assert.equal(partial.need, Buffer.concat([box("ftyp", 16), box("moov", box("mvhd", 100), box("trak", 200))]).length + 16);
    assert.equal(planFragmentedPrefix(new Uint8Array([0, 0, 0, 3, 1, 2, 3, 4, 5]), 9).fragmented, false);
  });

  test("moov 比开头这段大的分段 MP4：读完 moov 再判断（有 mvex，或没有 mvex 但后面紧跟 moof）", () => {
    const fragment = [box("moof", 64), box("mdat", 1000)];
    const big = file(box("ftyp", 16), box("moov", box("mvhd", 100), box("free", 900 * 1024), box("mvex", box("trex", 24))), ...fragment, ...fragment);
    const head = planFragmentedPrefix(big.subarray(0, 256 * 1024), big.length);
    assert.equal(head.undecided, true);
    assert.ok(head.need > 900 * 1024 && head.need <= big.length);
    const whole = planFragmentedPrefix(big, big.length);
    assert.equal(whole.fragmented, true);
    assert.equal(whole.cut, big.length);
    assert.match(describeLayout(big, big.length), /^ftyp 24B, moov 900K\(mvex\), moof 72B, mdat 1008B/);

    // moov 没有 mvex：跳过 free 后是 moof 算分段文件；是 mdat 就是普通 MP4。
    const noMvex = file(box("ftyp", 16), box("moov", box("mvhd", 100)), box("free", 10), ...fragment);
    assert.equal(planFragmentedPrefix(noMvex, noMvex.length).fragmented, true);
    const plain = file(box("ftyp", 16), box("moov", box("mvhd", 100)), box("free", 10), box("mdat", 1000));
    assert.equal(planFragmentedPrefix(plain, plain.length).fragmented, false);
    // 只读到 moov 结尾、还看不到后面的 box 头：再读 16 字节。
    const moovOnly = Buffer.concat([box("ftyp", 16), box("moov", box("mvhd", 100))]).length;
    assert.deepEqual(planFragmentedPrefix(noMvex.subarray(0, moovOnly), noMvex.length), { fragmented: false, cut: 0, need: moovOnly + 16, undecided: true });
  });

  test("超大的 moov 不读完，直接交给浏览器", () => {
    const head = Buffer.concat([box("ftyp", 16), Buffer.from([0, 0, 0, 0]), Buffer.from("moov")]);
    head.writeUInt32BE(MOOV_LIMIT * 2, 24);
    assert.equal(planFragmentedPrefix(new Uint8Array(head), MOOV_LIMIT * 3).undecided, undefined);
    assert.equal(planFragmentedPrefix(new Uint8Array(head), MOOV_LIMIT * 3).fragmented, false);
  });

  test("moov 在前、之后有多个 mdat 的 MP4：读完前两块再判断，截到完整的 mdat 为止", () => {
    const head = [box("ftyp", 16), box("moov", box("mvhd", 100), box("free", 900 * 1024))];
    const chunks = [box("mdat", 700 * 1024), box("mdat", 150 * 1024), box("mdat", 1200 * 1024), box("mdat", 150 * 1024)];
    const data = file(...head, ...chunks);
    const sizes = [...head, ...chunks].map(item => item.length);
    const at = n => sizes.slice(0, n).reduce((a, b) => a + b, 0);
    // 开头 256 KB：moov 没读全。
    assert.equal(planFragmentedPrefix(data.subarray(0, 256 * 1024), data.length).undecided, true);
    // 读到第一块 mdat 结尾，还看不到下一个 box 头：再多读 16 字节。
    assert.deepEqual(planFragmentedPrefix(data.subarray(0, at(3)), data.length), { fragmented: false, cut: 0, need: at(3) + 16, undecided: true });
    // 看到第二块 mdat：拼接，截到第一块末尾，需要读完第二块。
    assert.deepEqual(planFragmentedPrefix(data.subarray(0, at(3) + 100), data.length), { fragmented: true, cut: at(3), need: at(4) });
    assert.deepEqual(planFragmentedPrefix(data.subarray(0, at(5) + 10), data.length), { fragmented: true, cut: at(5), need: at(6) });
    assert.deepEqual(planFragmentedPrefix(data, data.length), { fragmented: true, cut: data.length, need: data.length });
    assert.match(describeLayout(data, data.length), /^ftyp 24B, moov 900K, mdat 700K, mdat 150K, mdat 1\.2M, mdat 150K$/);

    // 只有一个到文件末尾的 mdat：普通 MP4，不读 mdat。
    const one = file(...head, box("mdat", 2048 * 1024));
    assert.deepEqual(planFragmentedPrefix(one.subarray(0, at(2) + 16), one.length), { fragmented: false, cut: 0, need: 0 });
  });
});

describe("预览帧是否可用", () => {
  const { videoFramePixelsUsable } = load("video-frame.ts");

  test("rejects black, white, flat frames and mostly blank frames with small logos", () => {
    for (const sample of [[], new Uint8Array(1024), new Uint8Array(1024).fill(255), new Uint8Array(1024).fill(128),
      [...new Uint8Array(800), ...new Uint8Array(224).fill(144)],
      [...new Uint8Array(800).fill(255), ...new Uint8Array(224).fill(48)]]) assert.equal(videoFramePixelsUsable(sample), false);
  });

  test("accepts detailed dark scenes and normal letterboxing", () => {
    for (const sample of [Array.from({ length: 1024 }, (_, index) => [28, 64, 50, 110][index % 4]),
      [...new Uint8Array(400), ...Array.from({ length: 624 }, (_, index) => 40 + index % 156)],
      Array.from({ length: 1024 }, (_, index) => 64 + index % 128)]) assert.equal(videoFramePixelsUsable(sample), true);
  });

  test("rejects colored intros with small logos, smooth gradients and empty letterboxed scenes", () => {
    const frame = pixel => Array.from({ length: 1024 }, (_, index) => pixel(index % 32, Math.floor(index / 32)));
    const samples = [
      ...[32, 64, 96, 128, 160, 200].map(value => frame((x, y) => x >= 26 && y >= 4 && y < 10 ? 230 : value)),
      frame((x, y) => x >= 27 && y >= 4 && y < 10 ? 200 : 30 + x + y),
      frame((x, y) => 40 + x * 4 + y),
      frame((x, y) => y < 6 || y >= 26 ? 0 : 60),
      frame((x, y) => x >= 12 && x < 20 && y >= 12 && y < 20 ? 200 : 64),
    ];
    for (const pixels of samples) assert.equal(videoFramePixelsUsable(pixels), false);
  });

  test("retains detailed single-tone scenes and detail inside letterboxing", () => {
    for (const letterbox of [false, true]) {
      const pixels = Array.from({ length: 1024 }, (_, index) => {
        const x = index % 32, y = Math.floor(index / 32);
        return letterbox && (y < 6 || y >= 26) ? 0 : 40 + (x * 17 + y * 13) % 100;
      });
      assert.equal(videoFramePixelsUsable(pixels), true);
    }
  });
});

describe("卡顿判断", () => {
  const { createStallDetector, STALL_SAMPLES } = load("video-stall.ts");

  /** 连续取样 count 次，每次按 step 前进，返回给出的动作。 */
  function feed(detector, count, step, state = { time: 10, frames: 300, audio: 5000 }) {
    const out = [];
    for (let i = 0; i < count; i++) {
      state.time += step.time ?? 1; state.frames += step.frames ?? 0; state.audio += step.audio ?? 0;
      const action = detector.push({ ...state, presented: step.presented ?? false, painted: step.painted ?? true });
      if (action) out.push(action);
    }
    return out;
  }
  const PLAYING = { frames: 30, audio: 8000, presented: true };

  test("正常播放、低帧率画面、无声录屏、缓冲与不可见时都不处理", () => {
    for (const step of [PLAYING, { frames: 0, audio: 8000 }, { frames: 0, audio: 8000, presented: true }, { time: 0 }, { painted: false }])
      assert.deepEqual(feed(createStallDetector(), 60, step), [], JSON.stringify(step));
    assert.deepEqual(feed(createStallDetector(), 60, {}, { time: 0, frames: 1, audio: 0 }), [], "没有声音的视频画面静止");
  });

  test("进度在走、画面和声音都停住：先跳转，再重新加载，最后停手", () => {
    const detector = createStallDetector();
    assert.deepEqual(feed(detector, STALL_SAMPLES, {}), [], "刚停住几秒先不处理");
    assert.deepEqual(feed(detector, 80, {}), ["seek", "reload", "reload", "failed"]);
  });

  test("继续解码却没有画面送到屏幕也算停住", () => {
    assert.deepEqual(feed(createStallDetector(), STALL_SAMPLES + 1, { frames: 30, audio: 8000 }), ["seek"]);
  });

  test("恢复后只报告一次，正常播放一分钟后重新计数，换文件立即重新计数", () => {
    const detector = createStallDetector();
    assert.deepEqual(feed(detector, STALL_SAMPLES + 1, {}), ["seek"]);
    detector.reset();
    assert.deepEqual(feed(detector, 20, PLAYING), ["recovered"]);
    detector.reset();
    assert.deepEqual(feed(detector, 20, PLAYING), []);
    assert.deepEqual(feed(detector, STALL_SAMPLES + 1, {}), ["reload"], "短时间内再次停住直接重新加载");
    detector.reset();
    assert.deepEqual(feed(detector, 70, PLAYING), ["recovered"]);
    assert.deepEqual(feed(detector, STALL_SAMPLES + 1, {}), ["seek"]);
    detector.reset(true);
    assert.deepEqual(feed(detector, STALL_SAMPLES + 1, {}), ["seek"]);
  });

  test("跳转迟迟没有完成时进入下一步", () => {
    const detector = createStallDetector();
    assert.deepEqual(feed(detector, STALL_SAMPLES + 1, {}), ["seek"]);
    assert.deepEqual([detector.escalate(), detector.escalate(), detector.escalate(), detector.escalate()], ["reload", "reload", "failed", null]);
  });
});

describe("记住播放速度", () => {
  // 视频播放速度的记忆（web/src/playback-rate.ts）
  const { readRate, writeRate } = load("playback-rate.ts");
  const memory = (data = {}) => ({ data, getItem: key => data[key] ?? null, setItem: (key, value) => { data[key] = value; } });

  test("记住上次的倍速，没有记录时为原速", () => {
    const store = memory();
    assert.equal(readRate(store), 1);
    for (const rate of [1.5, 0.25, 3, 1]) { writeRate(rate, store); assert.equal(readRate(store), rate); }
  });

  test("超出范围、损坏的记录与不可用的存储按原速处理", () => {
    const store = memory();
    writeRate(1.25, store);
    for (const rate of [0, 0.1, 16, NaN]) { writeRate(rate, store); assert.equal(readRate(store), 1.25); }
    for (const value of ["", "x", "0", "99", "null"]) assert.equal(readRate(memory({ "tessera:video-rate": value })), 1, value);
    const broken = { getItem() { throw new Error("不可用"); }, setItem() { throw new Error("不可用"); } };
    writeRate(2, broken); assert.equal(readRate(broken), 1);
  });
});

describe("双语字幕", () => {
  // 双语字幕的合并与第二字幕挑选
  const { SECOND_MARK: M, mergeSubtitles, parseCues, pickSecond } = load("subtitle-merge.ts");
  const srt = (...cues) => cues.map(([from, to, text], index) => `${index + 1}\n00:00:${from} --> 00:00:${to}\n${text}`).join("\n\n");
  const shown = text => text.split("\n\n").slice(1).map(block => block.trim().split("\n").slice(1).map(line => line.replace(M, "~")));

  test("时间相同的两条逐句合并，第二字幕带标记", () => {
    const merged = mergeSubtitles(srt(["01,000", "02,000", "你好"], ["03,000", "04,500", "再见"]), srt(["01,000", "02,000", "<i>Hello</i>\nthere"], ["03,000", "04,500", "Bye"]));
    assert.deepEqual(shown(merged), [["你好", "~Hello there"], ["再见", "~Bye"]]);
    assert.match(merged, /^WEBVTT\n\n00:00:01\.000 --> 00:00:02\.000\n/);
  });
  test("断句不同：略有偏差的不闪动，一句对多句合成一行，没有对应的单独显示", () => {
    const merged = mergeSubtitles(srt(["01,000", "05,000", "长句"], ["06,000", "07,000", "第二句"]),
      srt(["01,200", "02,900", "One"], ["03,000", "05,300", "two"], ["05,900", "07,100", "Second"], ["20,000", "21,000", "Alone"]));
    assert.deepEqual(shown(merged), [["长句", "~One two"], ["第二句", "~Second"], ["~Alone"]]);
    const spread = mergeSubtitles(srt(["01,000", "02,000", "甲"], ["02,000", "03,000", "乙"]), srt(["01,000", "03,000", "Both"]));
    assert.deepEqual(shown(spread), [["甲", "~Both"], ["乙", "~Both"]]);
  });
  test("解析：忽略样式块与坏时间，正文里的箭头不会破坏文件", () => {
    const cues = parseCues("WEBVTT\n\nSTYLE\n::cue{}\n\n00:01.000 --> 00:02.000 align:start\n{\\an8}上方\n\n坏 --> 时间\nx\n\n1:00:00.000 --> 1:00:01.000\nA --> B");
    assert.deepEqual(cues.map(cue => [cue.start, cue.lines]), [[1, ["上方"]], [3600, ["A --> B"]]]);
    assert.equal(parseCues(mergeSubtitles("1\n00:00:01,000 --> 00:00:02,000\nA --> B", "")).length, 1);
  });
  test("一万条合并足够快", () => {
    const long = text => Array.from({ length: 10000 }, (_, i) => { const s = i * 2, f = v => new Date(v * 1000).toISOString().slice(11, 19); return `${i}\n${f(s)},000 --> ${f(s + 1)},500\n${text}${i}`; }).join("\n\n");
    const started = performance.now();
    assert.equal(shown(mergeSubtitles(long("中"), long("e"))).length, 10000);
    assert.ok(performance.now() - started < 1500);
  });
  test("第二字幕优先不同语言", () => {
    const items = [{ path: "a", language: "zh-CN" }, { path: "b", language: "zh-TW" }, { path: "c", language: "en" }];
    assert.equal(pickSecond(items, items[0]).path, "c");
    assert.equal(pickSecond(items, items[2]).path, "a");
    assert.equal(pickSecond(items.slice(0, 2), items[0]), undefined);
    assert.equal(pickSecond([{ path: "a", language: null }, { path: "b", language: null }], { path: "a", language: null }).path, "b");
  });
});

describe("字幕任务列表", () => {
  // 字幕翻译任务列表按账号隔离：换账号时还在路上的请求作废。
  const code = bundle("user/subtitle-jobs.ts", { external: ["react", "../api", "../ui"] });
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
    const module_ = { exports: run(code, { require: name => modules[name] }) };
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
});
