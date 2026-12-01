import { loadQREngine } from "./preview-runtime";

/** 在浏览器内编码，投递链接不会离开当前页面。 */
export async function qrDataUrl(value: string): Promise<string> {
  const engine = await loadQREngine();
  return engine.encodeURL(value);
}
