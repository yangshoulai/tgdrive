/**
 * 检查新版本（docs/desktop-client-design.md §8「自动更新」）。不依赖 Electron。
 *
 * 桌面端与服务端在同一个 GitHub 仓库发版：桌面端的标签是 desktop-v<版本>，服务端是 v<版本>。
 * 这里只读桌面端的发布（跳过草稿；正式版通道也跳过预发布），比当前版本新时报告版本号与发布页。
 * 下载与安装由 installer.ts 负责（electron-updater）；不能自动安装时只提示并打开下载页。
 * 请求不带任何账号或设备信息。
 * GitHub 接口对未登录的访问按出口 IP 限制每小时 60 次，多人共用代理时很容易用完；这时改读发布页的 Atom 订阅，它不占这个额度。
 */

export type Channel = "release" | "prerelease" | "off";
export type ReleaseInfo = { version: string; url: string; name: string; publishedAt: string | null; prerelease: boolean };
export type UpdateState = {
  checking: boolean; checkedAt: number | null; error: string | null;
  /** 比当前版本新的发布；没有时为 null。 */ available: ReleaseInfo | null;
};

/** 本机验证用的发布地址（TESSERA_UPDATE_TEST）只接受回环地址。 */
export const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//;

const TAG = /^desktop-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** 语义化版本比较：返回负数、0、正数。预发布版本低于同号正式版本。 */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => {
    const [core, pre = ""] = value.split("-", 2);
    return { parts: core.split(".").map(part => Number(part) || 0), pre };
  };
  const left = parse(a), right = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
    if (diff) return diff;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  const x = left.pre.split("."), y = right.pre.split(".");
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined) return -1;
    if (y[i] === undefined) return 1;
    const nx = /^\d+$/.test(x[i]) ? Number(x[i]) : null, ny = /^\d+$/.test(y[i]) ? Number(y[i]) : null;
    if (nx !== null && ny !== null) { if (nx !== ny) return nx - ny; continue; }
    if (nx !== null) return -1;
    if (ny !== null) return 1;
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

/**
 * 从 GitHub 发布列表中挑出比当前版本新的最高版本。
 * 当前装的是预发布版（版本号带 -）时，「正式版」通道也接受预发布版：测试版用户不用手动改设置就能收到下一个测试版，
 * 正式版发布后同样会收到它（正式版高于同号的预发布版）。
 */
export function newestRelease(list: unknown, current: string, channel: Channel): ReleaseInfo | null {
  if (!Array.isArray(list) || channel === "off") return null;
  if (channel === "release" && current.includes("-")) channel = "prerelease";
  let best: ReleaseInfo | null = null;
  for (const raw of list) {
    const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const match = typeof item.tag_name === "string" ? TAG.exec(item.tag_name) : null;
    if (!match || item.draft === true) continue;
    const prerelease = item.prerelease === true || match[1].includes("-");
    if (prerelease && channel !== "prerelease") continue;
    const url = typeof item.html_url === "string" && (item.html_url.startsWith("https://github.com/") || LOOPBACK.test(item.html_url)) ? item.html_url : null;
    if (!url || compareVersions(match[1], current) <= 0) continue;
    if (best && compareVersions(match[1], best.version) <= 0) continue;
    best = { version: match[1], url, name: typeof item.name === "string" && item.name ? item.name.slice(0, 120) : `Tessera ${match[1]}`,
      publishedAt: typeof item.published_at === "string" ? item.published_at : null, prerelease };
  }
  return best;
}

/** 发布页的 Atom 订阅 → 与接口相同的发布列表。只含最近十个发布（不分桌面端与服务端），也不标明是否预发布。 */
export function atomReleases(xml: string, repository: string) {
  return [...xml.matchAll(/<entry>[\s\S]*?<\/entry>/g)].flatMap(([entry]) => {
    const tag = /<id>[^<]*\/([^\/<]+)<\/id>/.exec(entry)?.[1] ?? "";
    return TAG.test(tag) ? [{ tag_name: tag, html_url: `https://github.com/${repository}/releases/tag/${tag}`,
      published_at: /<updated>([^<]+)<\/updated>/.exec(entry)?.[1] ?? null }] : [];
  });
}

/** 额度用完时的说明：写明多久后恢复。 */
function limited(response: Response) {
  const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000 - Date.now();
  const wait = reset > 0 && reset <= 3600_000 ? `约 ${Math.ceil(reset / 60_000)} 分钟后` : "稍后";
  return `当前网络访问 GitHub 过于频繁（与使用同一代理或网络的人共用次数），请${wait}再试`;
}

export type UpdateOptions = {
  /** owner/repo */ repository: string | null;
  /** 发布列表的地址，默认 GitHub API；只供本机验证替换。 */ listUrl?: string;
  current: string;
  channel: () => Channel;
  fetch: (url: string) => Promise<Response>;
  /** 状态变化（设置窗口显示）。 */ changed: (state: UpdateState) => void;
  /** 发现一个之前没提示过的新版本。 */ found: (release: ReleaseInfo) => void;
};

export class UpdateChecker {
  state: UpdateState = { checking: false, checkedAt: null, error: null, available: null };
  private announced = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: UpdateOptions) {}

  /** 启动后稍等再检查，之后每天检查一次；没有查成时过一小时再试。 */
  start(delayMs = 30_000, everyMs = 24 * 3600_000, retryMs = 3600_000) {
    const run = () => { void this.check().finally(() => { this.timer = setTimeout(run, this.state.error ? retryMs : everyMs); }); };
    this.timer = setTimeout(run, delayMs);
  }

  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; }

  async check(manual = false): Promise<UpdateState> {
    const channel = this.options.channel();
    if (!this.options.repository || channel === "off" && !manual) return this.state;
    if (this.state.checking) return this.state;
    this.set({ checking: true, error: null });
    try {
      const available = newestRelease(await this.releases(this.options.repository), this.options.current, channel === "off" ? "release" : channel);
      this.set({ checking: false, checkedAt: Date.now(), available });
      if (available && !this.announced.has(available.version)) {
        this.announced.add(available.version);
        this.options.found(available);
      }
    } catch (error) {
      this.set({ checking: false, checkedAt: Date.now(), error: `无法检查更新：${error instanceof Error ? error.message : String(error)}` });
    }
    return this.state;
  }

  private async releases(repository: string): Promise<unknown> {
    const response = await this.options.fetch(this.options.listUrl ?? `https://api.github.com/repos/${repository}/releases?per_page=50`);
    if (response.ok) return response.json();
    if (response.status !== 403 && response.status !== 429) throw new Error(response.status === 404 ? "找不到发布页面" : `GitHub 返回 ${response.status}`);
    const reason = limited(response);
    if (this.options.listUrl) throw new Error(reason);
    const list = await this.options.fetch(`https://github.com/${repository}/releases.atom`)
      .then(async feed => feed.ok ? atomReleases(await feed.text(), repository) : [], () => []);
    // 订阅里没有桌面端的发布时不能说成「已是最新」。
    if (!list.length) throw new Error(reason);
    return list;
  }

  private set(patch: Partial<UpdateState>) {
    this.state = { ...this.state, ...patch };
    this.options.changed(this.state);
  }
}
