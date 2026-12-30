// MCP 协议（docs/mcp-design.md §3）：与服务器的 src/tgdrive/mcp.py 同样的规则。没有会话状态，不依赖 Electron。
// 同时支持现行版本（2026-07-28，每个请求自带版本）与旧版本（initialize 握手）。

export const MODERN = "2026-07-28";
export const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SUPPORTED = [MODERN, ...LEGACY], META = "io.modelcontextprotocol/";

export type Tool = { name: string; title?: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> };
export type ToolResult = { content: Record<string, unknown>[]; isError?: boolean };
export type Provider = {
  version: string;
  instructions: () => Promise<string>;
  tools: () => Promise<Tool[]>;
  /** 没有这个工具时返回 null。业务错误写进结果，不抛出。 */
  call: (name: string, args: Record<string, unknown>) => Promise<ToolResult | null>;
  /** 连接的应用自报的名称，只用于界面显示。 */
  client?: (name: string) => void;
};
type Headers = Record<string, string | string[] | undefined>;
export type Answer = { status: number; body: object | null };

class RpcError extends Error { constructor(readonly code: number, message: string, readonly status = 400, readonly data?: object) { super(message); } }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** 处理一个 POST 的正文；通知返回 202 与空内容。 */
export async function answer(provider: Provider, headers: Headers, text: string): Promise<Answer> {
  let id: string | number | undefined;
  try {
    let message: unknown;
    try { message = JSON.parse(text); } catch { throw new RpcError(-32700, "请求不是有效的 JSON"); }
    if (!record(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") throw new RpcError(-32600, "请求需要是一个 JSON-RPC 2.0 消息");
    if (!("id" in message)) return { status: 202, body: null };
    if (typeof message.id !== "string" && !Number.isInteger(message.id)) throw new RpcError(-32600, "id 需要是字符串或整数");
    id = message.id as string | number;
    const params = message.params ?? {};
    if (!record(params)) throw new RpcError(-32602, "params 需要是对象");
    return { status: 200, body: { jsonrpc: "2.0", id, result: await dispatch(provider, headers, message.method, params) } };
  } catch (error) {
    const known = error instanceof RpcError ? error : new RpcError(-32603, "暂时无法处理，请稍后重试", 500);
    return { status: known.status, body: { jsonrpc: "2.0", ...(id === undefined ? {} : { id }), error: { code: known.code, message: known.message, ...(known.data ? { data: known.data } : {}) } } };
  }
}

async function dispatch(provider: Provider, headers: Headers, method: string, params: Record<string, unknown>): Promise<object> {
  const meta = record(params._meta) ? params._meta : {}, declared = meta[META + "protocolVersion"], sent = headers["mcp-protocol-version"];
  const name = (info: unknown) => { if (record(info) && typeof info.name === "string") provider.client?.((typeof info.title === "string" && info.title || info.name).slice(0, 60)); };
  const server = { name: "tessera", title: "Tessera", version: provider.version };
  if (method === "initialize") {
    name(params.clientInfo);
    return { protocolVersion: LEGACY.includes(params.protocolVersion as string) ? params.protocolVersion : LEGACY[0], capabilities: { tools: {} },
      serverInfo: server, instructions: await provider.instructions() };
  }
  const run = async () => {
    if (typeof params.name !== "string" || !record(params.arguments ?? {})) throw new RpcError(-32602, "工具名称或参数不正确", 200);
    const result = await provider.call(params.name, (params.arguments ?? {}) as Record<string, unknown>);
    if (!result) throw new RpcError(-32602, `没有这个工具：${params.name.slice(0, 64)}`, 200);
    return result;
  };
  if (declared === undefined && method !== "server/discover" && (sent === undefined || LEGACY.includes(sent as string))) {
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: await provider.tools() };
    if (method === "tools/call") return run();
    throw new RpcError(-32601, `不支持的方法：${method.slice(0, 64)}`, 200);
  }
  const unsupported = (requested: unknown) => new RpcError(-32022, "不支持的协议版本", 400, { supported: SUPPORTED, requested: String(requested).slice(0, 32) });
  if (declared === undefined) {
    if (sent !== undefined && !SUPPORTED.includes(sent as string)) throw unsupported(sent);
    throw new RpcError(-32602, "_meta 缺少 protocolVersion");
  }
  if (sent !== declared) throw new RpcError(-32020, "MCP-Protocol-Version 请求头与正文不一致");
  if (declared !== MODERN) throw unsupported(declared);
  if (headers["mcp-method"] !== method) throw new RpcError(-32020, "Mcp-Method 请求头与正文不一致");
  if (method === "tools/call") {
    const raw = headers["mcp-name"], encoded = typeof raw === "string" ? /^=\?base64\?(.*)\?=$/.exec(raw) : null;
    if (raw === undefined || (encoded ? Buffer.from(encoded[1], "base64").toString() : raw) !== params.name) throw new RpcError(-32020, "Mcp-Name 请求头与正文不一致");
  }
  if (!record(meta[META + "clientCapabilities"])) throw new RpcError(-32602, "_meta 缺少 clientCapabilities");
  name(meta[META + "clientInfo"]);
  const done = { resultType: "complete", _meta: { [META + "serverInfo"]: server } };
  // 工具随设置与知识库变化，不让客户端长期缓存。
  if (method === "server/discover") return { ...done, supportedVersions: SUPPORTED, capabilities: { tools: {} }, instructions: await provider.instructions(), ttlMs: 30_000, cacheScope: "private" };
  if (method === "tools/list") return { ...done, tools: await provider.tools(), ttlMs: 30_000, cacheScope: "private" };
  if (method === "tools/call") return { ...done, ...await run() };
  throw new RpcError(-32601, `不支持的方法：${method.slice(0, 64)}`, 404);
}
