/** 粘贴时要作为附件接管的文件。从 Word、Excel、备忘录、聊天软件等复制文字时，剪贴板往往同时带一张
 * 「内容截图」（image.png 之类的通用名字）；这时用户要的是文字，按普通粘贴处理，不能把文字吞掉变成图片附件。
 * 截图、复制的图片（没有纯文本）和从访达／资源管理器复制的文件（有真实文件名）仍作为附件。 */
export function pastedFiles(data: DataTransfer | null | undefined): File[] {
  const files = [...(data?.files ?? [])];
  if (!files.length) return files;
  const text = data?.getData("text/plain").trim() ?? "";
  const rendering = files.every(file => file.type.startsWith("image/") && /^(image|clipboard|unknown|untitled)?\.(png|jpe?g|gif|tiff?|bmp|webp)$|^$/i.test(file.name));
  return text && rendering ? [] : files;
}
