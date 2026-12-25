/** 压缩包文件名判断 */
import * as api from "../api";
import { archiveLabel } from "./archive-job-tracking";


/** 压缩包名去掉扩展名，作为「解压到同名文件夹」的名称。 */
export function archiveBase(key: string) {
  return archiveLabel(key).replace(api.ARCHIVE_NAME, "") || "解压结果";
}
export const isArchive = (file: api.FileItem) => api.ARCHIVE_NAME.test(file.key) && !api.archiveVolumeName(file.key)?.part;
