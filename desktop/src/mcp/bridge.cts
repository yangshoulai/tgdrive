// 给只支持「启动一个程序」（stdio）的 AI 应用使用的转发脚本，例如 Claude 桌面版（docs/mcp-design.md §4）。
// 由 AI 应用用 Tessera 自带的 Node 启动：逐行读取标准输入，转给正在运行的 Tessera，再把回答写回标准输出。
// 地址与连接密钥每次从 mcp.json 读取，所以 AI 应用的配置里没有密钥，更换密钥或端口后也不用改配置。
import fs from "node:fs";
import http from "node:http";
import readline from "node:readline";

type Message = { id?: string | number; method?: string; params?: { name?: unknown; _meta?: Record<string, unknown> } };
const file = process.argv[2], write = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function post(line: string, message: Message) {
  return new Promise<string>((resolve, reject) => {
    const config = JSON.parse(fs.readFileSync(file, "utf8")) as { enabled?: boolean; port: number; token: string };
    if (!config.enabled) { reject(new Error("off")); return; }
    const version = message.params?._meta?.["io.modelcontextprotocol/protocolVersion"], name = message.params?.name;
    const request = http.request({ host: "127.0.0.1", port: config.port, path: "/mcp", method: "POST", headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + config.token,
      ...(typeof version === "string" ? { "mcp-protocol-version": version, "mcp-method": message.method ?? "" } : {}),
      ...(typeof version === "string" && typeof name === "string" ? { "mcp-name": "=?base64?" + Buffer.from(name).toString("base64") + "?=" } : {}),
    } }, response => {
      const parts: Buffer[] = [];
      response.on("data", part => parts.push(part)); response.on("error", reject);
      response.on("end", () => { const text = Buffer.concat(parts).toString("utf8"); response.statusCode === 401 ? reject(new Error("account")) : resolve(text); });
    });
    request.on("error", reject); request.end(line);
  });
}

async function forward(line: string) {
  let message: Message;
  try { message = JSON.parse(line) as Message; } catch { write({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" } }); return; }
  // 开机时 AI 应用可能先于 Tessera 启动：连接阶段多等一会儿，读取文件时很快给出说明。
  const until = Date.now() + (message.method === "tools/call" ? 3000 : 20_000);
  for (;;) {
    try {
      const text = await post(line, message);
      if (message.id !== undefined && text) process.stdout.write(text.replace(/\r?\n/g, " ") + "\n");
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code, reason = (error as Error).message;
      if (code === "ECONNREFUSED" && Date.now() < until) { await pause(500); continue; }
      if (message.id === undefined) return;
      const text = reason === "off" || code === "ENOENT" ? "Tessera 没有开启「允许其他 AI 应用读取」，请在桌面应用的「设置 → 文件助手」里打开"
        : reason === "account" ? "Tessera 当前登录的不是这个账号，请切换账号后重试" : "连接不到 Tessera，请先打开 Tessera 桌面应用并登录";
      if (message.method === "tools/call") write({ jsonrpc: "2.0", id: message.id, result: { resultType: "complete", content: [{ type: "text", text }], isError: true } });
      else write({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: text } });
      return;
    }
  }
}

let open = 0, ended = false;
const finish = () => { if (ended && !open) process.exit(0); };
readline.createInterface({ input: process.stdin }).on("line", line => {
  if (!line.trim()) return;
  open++; void forward(line).finally(() => { open--; finish(); });
}).on("close", () => { ended = true; finish(); setTimeout(() => process.exit(0), 5000).unref(); });
