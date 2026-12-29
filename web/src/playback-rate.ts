/** 视频播放速度：记住这台设备上最近一次调节的值，打开播放器和切换视频时沿用。音乐不沿用，仍从原速开始。 */
const KEY = "tessera:video-rate", MIN = 0.25, MAX = 3;

type Store = Pick<Storage, "getItem" | "setItem">;

/** 没有记录、内容损坏或存储不可用时为原速。 */
export function readRate(storage?: Store): number {
  try {
    const value = Number((storage ?? localStorage).getItem(KEY));
    return value >= MIN && value <= MAX ? value : 1;
  } catch { return 1; }
}
export function writeRate(rate: number, storage?: Store) {
  if (!(rate >= MIN && rate <= MAX)) return;
  try { (storage ?? localStorage).setItem(KEY, String(rate)); } catch { /* 偏好保存失败不影响播放 */ }
}
