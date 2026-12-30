import { createContext, type ReactNode } from "react";
import type { BrowserEvent, ClientEnvironment } from "../assistant-api";
import type { MenuItem } from "../ui";

/** 助手的客户端差异（docs/desktop-client-design.md §7.8）：桌面界面通过 AssistantDrawer 的 client 属性注入，网页组件里不判断是否桌面端。
 * - environment：随消息上报的客户端类型与能力，服务端按能力提供工具；
 * - execute：执行服务端发来的客户端工具，返回 undefined 时交给网页的实现；
 * - card：渲染工具生成的卡片，返回 undefined 时用网页的卡片。 */
export type AssistantClient = {
  environment: Pick<ClientEnvironment, "client" | "capabilities" | "knowledge_only">;
  /** 发送前固定本次允许的资料范围，服务端返回运行编号后绑定。 */
  knowledgeOutcome?: (run:string,seq:number,verified:boolean)=>void;
  captureRun?: () => (runId: string) => void;
  execute?: (name: string, args: Record<string, unknown>, signal?: AbortSignal, runId?: string) => Promise<Record<string, unknown>> | undefined;
  /** reply 以用户的名义继续对话：只在用户点击卡片完成选择之后使用。 */
  card?: (event: BrowserEvent, reply: (text: string) => void) => ReactNode | undefined;
  /** 不操作页面、助手面板收起后仍可执行的客户端工具（本机存储、传输等）。 */
  background?: ReadonlySet<string>;
  /** 文件引用菜单里宿主补充的操作；path 为显示路径（/目录/文件）。 */
  pathActions?: (path: string) => MenuItem[];
};

export const AssistantReplyContext = createContext<(text: string) => void>(() => undefined);
export const AssistantClientContext = createContext<AssistantClient | null>(null);
