/** 文件夹统计里的类型，网页的「目录统计」与桌面的「文件夹信息」共用。 */
import type { FolderStats } from "../api";

export const KIND_LABEL: Record<FolderStats["kinds"][number]["kind"], string> = {
  image: "图片", video: "视频", audio: "音频", document: "文档", text: "文本", archive: "压缩包", other: "其他",
};
// 类型顺序固定，颜色跟随类型而不是排名：筛选或数量变化时同一类型始终同一颜色。
export const KIND_ORDER = ["image", "video", "audio", "document", "text", "archive", "other"] as const;
