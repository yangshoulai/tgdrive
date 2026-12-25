/** 预览引擎独立打包并按需加载，普通文件列表不下载播放器和文本编辑器。 */
type TextEngine = typeof import("./preview-text-engine");
type MediaEngine = typeof import("./preview-media-engine");
type ComposerEngine = typeof import("./composer-engine");
type PdfEngine = typeof import("./preview-pdf-engine");
type BookEngine = typeof import("./preview-book-engine");
type QREngine = typeof import("./qr-code-engine");
type Asset = { js: string; css?: string };
declare global {
  interface Window {
    tesseraPreviewAssets: { text: Asset; media: Asset; composer: Asset; pdf: Asset & { worker: string; base: string }; book: Asset; qr: Asset; heif: { worker: string; wasm: string } };
  }
}

const pending = new Map<string, Promise<unknown>>();
/** 载入一个引擎：脚本与样式都就绪后返回它的导出；失败后可以重试。 */
function load<T>(asset: Asset): Promise<T> {
  const existing = pending.get(asset.js);
  if (existing) return existing as Promise<T>;
  const stylesheet = !asset.css || document.querySelector<HTMLLinkElement>(`link[href="${asset.css}"]`)?.sheet ? Promise.resolve() : new Promise<void>((resolve, reject) => {
    const style = document.createElement("link");
    style.rel = "stylesheet"; style.href = asset.css!;
    style.onload = () => resolve();
    style.onerror = () => { style.remove(); reject(new Error("预览样式加载失败，请重试")); };
    document.head.append(style);
  });
  const script = (import(asset.js) as Promise<T>).catch(() => { throw new Error("预览组件加载失败，请重试"); });
  const promise = Promise.all([script, stylesheet]).then(([engine]) => engine).catch(reason => { pending.delete(asset.js); throw reason; });
  pending.set(asset.js, promise);
  return promise;
}
export const loadTextEngine = () => load<TextEngine>(window.tesseraPreviewAssets.text);
export const loadMediaEngine = () => load<MediaEngine>(window.tesseraPreviewAssets.media);
/** 文件助手的输入框（CodeMirror）：打开助手时才加载。 */
export const loadComposerEngine = () => load<ComposerEngine>(window.tesseraPreviewAssets.composer);
/** PDF 预览（pdf.js）：打开 PDF 时才加载，Worker 与字体资源随后按需请求。 */
export async function loadPdfEngine(): Promise<{ engine: PdfEngine; assets: { worker: string; base: string } }> {
  const asset = window.tesseraPreviewAssets.pdf;
  return { engine: await load<PdfEngine>(asset), assets: { worker: asset.worker, base: asset.base } };
}
/** EPUB 电子书（fflate 解压 + DOMPurify 清洗）：打开电子书时才加载。 */
export const loadBookEngine = () => load<BookEngine>(window.tesseraPreviewAssets.book);
export const loadQREngine = () => load<QREngine>(window.tesseraPreviewAssets.qr);
