// 启动预取：窗口创建与页面加载约需几百毫秒，这段时间里先把页面一定会用到的几个请求发出去
// （界面入口、登录状态、账号存储密钥、上次所在的列表）。页面随后发出同样的请求时直接接上这一份，
// 不必按「页面 → 登录状态 → 列表」一个接一个等服务器往返。不依赖 Electron，便于测试（desktop/test/warm.test.mjs）。

/** 预取的内容只在刚启动时有效：界面迟迟没有用到就丢弃，之后照常请求。 */
const TTL_MS = 10_000;

type Item = { cookie: string | null; until: number; response: Promise<Response | null> };
export type WarmRequest = { method: "GET" | "POST"; path: string; body?: string };

export class WarmRequests {
  private readonly items = new Map<string, Item>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly cookie: () => string | null, private readonly now: () => number = Date.now) {}

  /** send 与正常请求走同一条路径（代理、Cookie、连接池相同）。 */
  start(requests: WarmRequest[], send: (request: WarmRequest) => Promise<Response>) {
    this.clear();
    const cookie = this.cookie();
    for (const request of requests)
      this.items.set(`${request.method} ${request.path}`, { cookie, until: this.now() + TTL_MS, response: send(request).catch(() => null) });
    this.timer = setTimeout(() => this.clear(), TTL_MS);
  }

  /** 每份只能用一次。登录会话已变化或过期时返回 null，由调用方照常请求。 */
  take(method: string, path: string): Promise<Response | null> | null {
    const key = `${method} ${path}`, item = this.items.get(key);
    if (!item) return null;
    this.items.delete(key);
    if (item.cookie === this.cookie() && this.now() < item.until) return item.response;
    discard(item);
    return null;
  }

  /** 更换服务器、账号变化或超时：取消没有用到的响应，释放连接。 */
  clear() {
    clearTimeout(this.timer);
    for (const item of this.items.values()) discard(item);
    this.items.clear();
  }
}

const discard = (item: Item) => { void item.response.then(response => response?.body?.cancel()).catch(() => undefined); };
