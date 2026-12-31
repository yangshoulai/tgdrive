/** 按内容版本记在本机的观看记录（播放位置、电子书与 PDF 阅读位置、视频旋转）：键带账号的存储桶编号，几个账号共用一台电脑时互不影响。 */
const STORES = ["tessera:media-position", "tessera:epub-position", "tessera:pdf-position", "tessera:video-rotation"];

/** 没有登录（查看分享）时为 0。 */
export const recordKey = (bucket: number | null, etag: string) => `${bucket ?? 0}:${etag}`;

/** 旧版本的记录不带账号：归给更新后第一个登录的账号。 */
export function claimRecords(bucket: number, storage: Pick<Storage, "getItem" | "setItem"> = localStorage) {
  for (const name of STORES) {
    try {
      const value = JSON.parse(storage.getItem(name) ?? "null") as Record<string, unknown> | null;
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).every(key => key.includes(":"))) continue;
      // 新的记录放在后面：同一内容两种键都有时，以带账号的为准。
      const entries = Object.entries(value), old = entries.filter(([key]) => !key.includes(":")).map(([key, item]) => [recordKey(bucket, key), item]);
      storage.setItem(name, JSON.stringify(Object.fromEntries([...old, ...entries.filter(([key]) => key.includes(":"))])));
    } catch { /* 存储不可用或内容损坏：当作没有记录 */ }
  }
}

/** 移除一个文件在本机记下的播放与阅读位置，下次从头开始。 */
export function forgetPosition(key: string, storage: Pick<Storage, "getItem" | "setItem"> = localStorage) {
  for (const name of STORES.slice(0, 3)) {
    try {
      const { [key]: found, ...rest } = JSON.parse(storage.getItem(name) ?? "{}") as Record<string, unknown>;
      if (found !== undefined) storage.setItem(name, JSON.stringify(rest));
    } catch { /* 存储不可用或内容损坏：当作没有记录 */ }
  }
}
