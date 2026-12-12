# FFmpeg

桌面版随安装包附带一份静态编译的 FFmpeg 9.1 可执行文件（安装目录的 `Resources/ffmpeg/`），只用于本机下载任务把 M3U8
（以及之后的平台视频）复制编码为 MP4。Tessera 只以独立进程调用它，Tessera 自身仍按 MIT 许可发布。

| 平台 | 来源 | SHA-256（下载的压缩包） |
|---|---|---|
| macOS（Apple 芯片） | [Martin Riedl 的 FFmpeg 构建](https://ffmpeg.martin-riedl.de/)，`macos/arm64/1795207104_9.1/ffmpeg.zip` | `1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1` |
| macOS（Intel） | 同上，`macos/amd64/1795212433_9.1/ffmpeg.zip` | `35b3d82cccc2c1d644d49d15f5e57eb913a08ef68f798042c90eecec62c51f1e` |
| Windows（x64） | [gyan.dev 的 FFmpeg 构建](https://www.gyan.dev/ffmpeg/builds/)（GitHub `GyanD/codexffmpeg` 发布 9.1），`ffmpeg-9.1-essentials_build.zip` 中的 `bin/ffmpeg.exe` | `b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd` |

- 三份构建都以 `--enable-gpl --enable-version3` 编译、不含 `--enable-nonfree`，按 GNU GPL 第 3 版（或更高版本）发布。
- FFmpeg 源代码：<https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz>；各构建使用的依赖库及版本见上述发布页。
- 下载与校验由 `desktop/scripts/fetch-ffmpeg.mjs` 完成，升级时同时更新脚本里的地址、摘要与本说明。
