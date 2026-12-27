/**
 * 系统身份验证（docs/desktop-client-design.md §4.6）：macOS 用 Touch ID，Windows 用 Windows Hello（指纹、面容或 PIN）。不依赖 Electron，系统接口由调用方注入。
 * 只回答「是不是本人」，不接触密码；同一时间只弹一个验证。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";

export type Verifier = {
  /** 界面上的名称。 */ readonly label: "Touch ID" | "Windows Hello";
  /** 最近一次得知的可用状态（设置页同步读取）。 */ readonly ready: boolean;
  available(): Promise<boolean>;
  /** 通过为 true，取消或失败为 false。 */ verify(reason: string): Promise<boolean>;
};

export type VerifierOptions = {
  platform: string;
  /** macOS：systemPreferences。 */
  touchId: { can: () => boolean; prompt: (reason: string) => Promise<void> };
  /** Windows：验证小程序的位置，没有时为 null。 */
  helper: () => string | null;
  /** Windows：应用窗口句柄，验证窗口显示在它上面。 */
  window: () => string;
  run?: (file: string, args: string[], timeout: number) => Promise<string>;
  log?: (result: string) => void;
};

/** 可用时一分钟内不再询问系统；不可用时很快重查，用户可能刚在系统设置里开启。 */
const KNOWN_MS = 60_000, MISSING_MS = 5_000;

export function createVerifier(options: VerifierOptions): Verifier {
  const mac = options.platform === "darwin", run = options.run ?? runHelper;
  let ready = false, checkedAt = -Infinity, checking: Promise<boolean> | null = null, prompting = false;
  const can = () => { try { return options.touchId.can(); } catch { return false; } };

  function available(): Promise<boolean> {
    if (mac) return Promise.resolve(can());
    const file = options.platform === "win32" ? options.helper() : null;
    if (!file) return Promise.resolve(false);
    if (performance.now() - checkedAt < (ready ? KNOWN_MS : MISSING_MS)) return Promise.resolve(ready);
    return checking ??= run(file, ["check"], 10_000).catch(() => "error").then(result => {
      if (ready !== (result === "available") || checkedAt === -Infinity) options.log?.(result);
      ready = result === "available"; checkedAt = performance.now(); checking = null;
      return ready;
    });
  }

  return {
    label: mac ? "Touch ID" : "Windows Hello",
    get ready() { return mac ? can() : ready; },
    available,
    async verify(reason) {
      if (prompting) throw new Error("已有一个验证正在等待完成");
      prompting = true;
      try {
        if (!await available()) return false;
        if (mac) { await options.touchId.prompt(reason); return true; }
        const result = await run(options.helper()!, ["verify", options.window(), reason], 130_000);
        if (result !== "verified" && result !== "canceled") { options.log?.(result); checkedAt = -Infinity; }
        return result === "verified";
      } catch { return false; }
      finally { prompting = false; }
    },
  };
}

/** 运行验证小程序，返回它报告的一个单词。没有正常退出时不算通过，即使已经输出了内容。 */
export function runHelper(file: string, args: string[], timeout: number): Promise<string> {
  if (!fs.existsSync(file)) return Promise.resolve("missing");
  return new Promise(resolve => {
    // 不能设 windowsHide：它会让验证窗口的父窗口也按隐藏方式打开。程序本身不带控制台窗口。
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on("data", (data: Buffer) => { if (output.length < 200) output += data.toString("latin1"); });
    child.on("error", () => { clearTimeout(timer); resolve("error"); });
    child.on("close", code => {
      clearTimeout(timer);
      const word = /^[a-z-]{2,40}$/.exec(output.trim())?.[0] ?? "error";
      resolve((word === "verified" || word === "available") && code !== 0 ? "error" : word);
    });
  });
}
