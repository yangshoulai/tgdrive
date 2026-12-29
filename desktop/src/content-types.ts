// 不联网时按扩展名给出内容类型。页面按文件记录里的类型选择预览方式，这里只需让 <img>、<audio>、<video> 能认出来。
// 网页一律不给可执行的类型。
import path from "node:path";

const TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", ogv: "video/ogg",
  mp3: "audio/mpeg", m4a: "audio/mp4", m4b: "audio/mp4", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", flac: "audio/flac", aac: "audio/aac",
  pdf: "application/pdf", txt: "text/plain", md: "text/plain", csv: "text/plain", log: "text/plain", srt: "text/plain", vtt: "text/plain", lrc: "text/plain",
};

export const contentType = (key: string) => TYPES[path.posix.extname(key).slice(1).toLowerCase()] ?? "application/octet-stream";
