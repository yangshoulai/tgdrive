// MCP 服务提供的内容（docs/mcp-design.md §5）：服务器上的普通文件（工具定义与执行都在服务器），以及这台电脑上的知识库。
import type { Upstream } from "../engine/keys.js";
import { failure, type Source } from "./server.js";
import type { Tool, ToolResult } from "./protocol.js";

/** 服务器的文件工具：用当前登录会话调用，旧服务器没有这个接口时不提供。 */
export function fileSource(upstream: Upstream, csrf: string): Source {
  let cached: { at: number; tools: Tool[] } | null = null;
  const tools = async () => {
    if (cached && Date.now() - cached.at < 300_000) return cached.tools;
    try {
      const response = await upstream("/api/user/v1/mcp/tools", { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) { await response.body?.cancel(); return cached?.tools ?? []; }
      const { tools: list } = await response.json() as { tools: Tool[] };
      cached = { at: Date.now(), tools: Array.isArray(list) ? list : [] };
      return cached.tools;
    } catch { return cached?.tools ?? []; }
  };
  return { tools, call: async (name, args) => {
    if (/^knowledge_/.test(name)) return null;
    try {
      const response = await upstream("/api/user/v1/mcp/call", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf }, signal: AbortSignal.timeout(130_000),
        body: JSON.stringify({ name, arguments: args, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }) });
      if (response.ok) return await response.json() as ToolResult;
      await response.body?.cancel();
      if (response.status === 400) return null;
      return failure(response.status === 401 || response.status === 403 ? "Tessera 的登录已过期，请在桌面应用里重新登录" : "服务器暂时无法读取，请稍后重试");
    } catch { return failure("连接不到 Tessera 服务器，请检查网络"); }
  } };
}

const PATH = { type: "string", description: "以 / 开头的完整路径，来自 knowledge_search 或 knowledge_files" };
const tool = (name: string, title: string, description: string, properties: Record<string, unknown>, required: string[] = []): Tool =>
  ({ name, title, description, inputSchema: { type: "object", properties, required, additionalProperties: false }, annotations: { title, readOnlyHint: true, openWorldHint: false } });
const TOOLS = [
  tool("knowledge_search", "检索知识库", "在用户的知识库里按内容查找原文，返回最相关的片段、文件路径和位置（页码、章节、行或秒）。知识库是用户挑选并在本机分析过的文件夹。",
    { terms: { type: "array", items: { type: "string", maxLength: 64 }, minItems: 1, maxItems: 8, description: "关键词或短语，每项至少两个字；同时给出同义词能找到更多" },
      question: { type: "string", maxLength: 200, description: "用一句话写出要找的内容，用于按意思匹配" }, path: { ...PATH, description: "只在这一个文件里查找（完整路径）" },
      limit: { type: "integer", minimum: 1, maximum: 15, description: "片段数，默认 8" } }, ["terms"]),
  tool("knowledge_read", "阅读知识库文件", "读取知识库里一个文件的正文，一次最多约一万字，用 next 继续。长篇资料先用 overview=true 取得目录，再按目录里的 offset 细读。",
    { path: PATH, page: { type: "integer", minimum: 1, description: "从第几页开始" }, chapter: { type: "integer", minimum: 1, description: "从第几章开始" }, line: { type: "integer", minimum: 1, description: "从第几行开始" },
      second: { type: "integer", minimum: 0, description: "从第几秒开始（音视频）" }, offset: { type: "integer", minimum: 0, description: "上次返回的 next，或目录里的 offset" },
      overview: { type: "boolean", description: "true 时返回目录与各部分的开头、结尾" } }, ["path"]),
  tool("knowledge_files", "列出知识库文件", "列出用户的知识库和其中的文件，每次 100 个。", { query: { type: "string", maxLength: 256, description: "只列出路径包含这段文字的文件" }, offset: { type: "integer", minimum: 0, description: "上次返回的 next" } }),
];
const PLACES = ["page", "chapter", "line", "second", "offset"] as const;

export type Knowledge = {
  /** 允许外部应用使用的知识库数量；没有开启智能索引时为 0。 */ available: () => Promise<number>;
  /** 执行检索或阅读；每次都核对授权与文件版本（indexing/controller.ts 的 external）。 */ run: (value: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

/** 参数只取认识的字段并核对类型；抛出的错误由调用方写进结果。 */
export function knowledgeInput(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const known = Object.keys(TOOLS.find(item => item.name === name)!.inputSchema.properties as object), extra = Object.keys(args).filter(key => !known.includes(key));
  if (extra.length) throw new Error(`不支持的参数：${extra.slice(0, 5).join("、").slice(0, 120)}`);
  const integer = (key: string, low: number, high = Number.MAX_SAFE_INTEGER) => {
    const value = args[key];
    if (value === undefined || value === null) return undefined;
    if (!Number.isInteger(value) || (value as number) < low || (value as number) > high) throw new Error(`参数 ${key} 不正确`);
    return value as number;
  };
  const file = () => {
    if (typeof args.path !== "string" || !args.path.replace(/^\/+/, "") || args.path.length > 1024) throw new Error("参数 path 需要是完整路径");
    return args.path.replace(/^\/+/, "").normalize("NFC");
  };
  if (name === "knowledge_search") {
    const terms = (Array.isArray(args.terms) ? args.terms : [args.terms]).filter((term): term is string => typeof term === "string" && term.trim().length > 1).slice(0, 8).map(term => term.trim().slice(0, 64));
    if (!terms.length) throw new Error("terms 需要 1–8 个关键词，每个至少两个字");
    return { name, terms, question: typeof args.question === "string" && args.question.trim() ? args.question.trim().slice(0, 200) : undefined,
      key: args.path === undefined || args.path === "" ? undefined : file(), limit: integer("limit", 1, 15) ?? 8 };
  }
  if (name === "knowledge_files") return { name, query: typeof args.query === "string" ? args.query.trim().replace(/^\/+/, "").slice(0, 256) || undefined : undefined, offset: integer("offset", 0) || undefined };
  if (args.overview === true) return { name, key: file(), overview: true };
  // 有 next 时按它继续，否则只取给出的第一种位置。
  const at = args.offset ? "offset" as const : PLACES.find(place => integer(place, 0));
  return { name, key: file(), ...(at ? { [at]: integer(at, 0) } : {}) };
}

export function knowledgeSource(knowledge: Knowledge): Source {
  return { tools: async () => await knowledge.available().catch(() => 0) ? TOOLS : [], call: async (name, args) => {
    if (!TOOLS.some(item => item.name === name)) return null;
    try {
      const result = await knowledge.run(knowledgeInput(name, args));
      return { content: [{ type: "text", text: JSON.stringify(result) }], isError: false };
    } catch (error) {
      // 内部错误可能带本机路径，只转告写给用户看的说明。
      const text = error instanceof Error ? error.message : "";
      return failure(/^[\u4e00-\u9fff]/.test(text) && !/[\\/]/.test(text.replace(/1–8/, "")) ? text : /^(terms|path) /.test(text) ? text : "知识库暂时不可用，请确认 Tessera 已登录且电脑没有锁定");
    }
  } };
}
