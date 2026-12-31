"""工具按需加载（docs/assistant-design.md §60）。

工具定义占用大量上下文，也让模型更容易选错。常用工具每次都提供，其余按用途分成工具组：
先按用户的话与这个对话用过的工具自动准备，没有猜到的由模型调用 load_tools 加载。
工具组只决定这一次请求带上哪些定义，不参与权限判断：管理员开关、用户级别、终端与私密规则照旧。
没有登记在任何组里的工具就是常用工具，新增工具忘记登记时只是多占一点上下文，不会让模型找不到。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, replace

LOADER = "load_tools"
# 路径里的文件夹名不代表用户要做的事：「/下载/ 里的重复文件」不是要下载。只去掉写全的目录部分，网址不受影响。
_FOLDERS = re.compile(r"(?<![:/A-Za-z0-9._%-])/(?:[^/\s，。；：！？、]+/)+")


@dataclass(frozen=True)
class Kit:
    label: str
    use: str  # 写给模型：什么时候需要这一组
    tools: tuple[str, ...]
    hint: str = ""  # 用户的话命中时提前准备（正则，忽略大小写）；宁可多准备，不要漏
    needs: tuple[str, ...] = ()  # 通常一起使用的组


KITS: dict[str, Kit] = {
    "cleanup": Kit("清理与回收站", "查找重复文件、大文件、空文件夹；查看、恢复或彻底删除回收站内容",
                   ("find_large_files", "find_duplicates", "find_empty_folders", "list_trash", "trash_stats", "propose_restore", "propose_purge_trash"),
                   r"重复|相同的|一样的|最大|大文件|占用|占空间|空间|腾出|空文件夹|空目录|空的|清理|清空|清掉|(?<!移到)(?<!移入)(?<!放进)(?<!放到)(?<!放入)回收站|恢复|还原|找回|彻底|永久"
                   r"|duplicate|largest|biggest|trash|clean|restore|recycle"),
    "archive": Kit("复制与压缩", "复制文件或文件夹、解压、打包成 ZIP",
                   ("propose_copy", "propose_extract", "propose_compress"),
                   r"复制|拷贝|副本|备份|汇总|压缩|解压|打包|\bzip\b|\brar\b|\b7z\b|\btar\b|copy|archive|extract|unzip"),
    "share": Kit("公开分享", "查看、创建、取消公开分享，打开已有分享",
                 ("list_public_links", "propose_share", "propose_unshare", "ui_open_share", "desktop_open_share"),
                 r"分享|公开|外链|链接给|发给|share|public|link"),
    "private": Kit("私密空间移动", "把文件移入或移出私密空间", ("propose_move_out", "propose_move_to_private"), r"私密|隐私|保密|private|secret"),
    "download": Kit("下载到 Tessera", "从网址下载文件、视频或相册保存到 Tessera，查看和管理下载任务",
                    ("parse_download_source", "propose_downloads", "list_downloads", "get_download", "propose_download_control",
                     "local_parse_download", "local_propose_downloads", "local_fetch_status"),
                    r"https?://|magnet:|下载|离线|抓取|保存.{0,12}(网|图|视频|链接|相册)|任务|curl|wget|m3u8|youtube|download|fetch"),
    "web": Kit("上网与网页", "网络搜索、读取网页、请求 HTTP 接口、收集网页里的链接和相册",
               ("web_search", "http_request", "inspect_page", "collect_links", "analyze_page", "collect_gallery", "get_collection"),
               r"https?://|www\.|网页|网站|网址|网上|上网|联网|搜一下|搜索一下|查一下|查查|(?<!时间)(?<!日期)最新|新闻|接口|相册|爬|\bapi\b|\bhttp\b|web|online|internet|search",
               ("download",)),
    "media": Kit("媒体库", "浏览音乐、影视、相册、书籍媒体库，整理歌单，补全媒体信息、歌词、字幕与封面，把外文字幕翻译成中文，播放音乐",
                 ("browse_library", "list_playlists", "read_media_text", "propose_playlist", "propose_media_assets", "ui_generate_thumbnails",
                  "propose_translate_subtitles", "list_subtitle_jobs",
                  "music_play", "music_control"),
                 r"音乐|歌|专辑|播放|暂停|下一首|上一首|艺人|影视|电影|电视剧|剧集|这部剧|第.{1,3}季|媒体|字幕|台词|翻译|双语|封面|缩略图|海报|书籍|电子书"
                 r"|music|song|album|playlist|\bplay\b|movie|subtitle|lyric|cover|thumbnail"),
    "computer": Kit("本机与传输", "下载到用户电脑、查看并上传电脑里指定文件夹的文件、传输任务、本机存储与缓存、文件夹同步、用本机应用打开",
                    ("desktop_download", "local_upload", "local_reveal", "transfer_status", "transfer_control", "local_status", "local_keep",
                     "local_remove", "local_open", "ui_cache_status", "ui_cache_files", "ui_clear_cache",
                     "local_folders", "request_local_folder", "list_local_files", "upload_local_files", "sync_status", "sync_control"),
                    r"本机|本地|电脑|桌面|传输|上传|下载|始终保留|保留(在|到)|离线(?!下载)|缓存|访达|资源管理器|应用打开|(word|excel|wps|photoshop)打开"
                    r"|同步|冲突|d盘|e盘|computer|local|sync|upload|download|offline|cache|finder"),
    "images": Kit("画图与附件", "生成或修改图片，把绘图结果或对话附件保存到 Tessera", ("image_generation", "propose_save_attachment"),
                  r"画|绘|生成.{0,12}(图|海报|头像|壁纸|插图|logo)|改图|修图|壁纸|头像|插图|附件|这张|这几张|图片|照片|保存|存到|收下"
                  r"|draw|image|picture|attachment|\bsave\b"),
}
KIT_OF: dict[str, str] = {name: kit for kit, spec in KITS.items() for name in spec.tools}


def available(tools: dict) -> dict[str, list[str]]:
    """这一轮有权使用的工具分布在哪些组里；空组不列出。"""
    result: dict[str, list[str]] = {}
    for name in tools:
        if name in KIT_OF:
            result.setdefault(KIT_OF[name], []).append(name)
    return result


def expand(kits) -> set[str]:
    return {item for kit in kits if kit in KITS for item in (kit, *KITS[kit].needs)}


def guess(texts, used=(), *, attachments: bool = False) -> set[str]:
    """按用户最近的话、对话里用过的工具和附件猜测需要的组。"""
    kits = {KIT_OF[name] for name in used if name in KIT_OF}
    texts = [_FOLDERS.sub(" ", text) for text in texts]
    kits |= {name for name, kit in KITS.items() if kit.hint and any(re.search(kit.hint, text, re.IGNORECASE) for text in texts)}
    if attachments:
        kits.add("images")
    return expand(kits)


def offer(tools: dict, loaded: set[str]) -> dict:
    """这次请求带上的工具：常用工具与已加载的组。剩下没有可加载的组时不提供 load_tools。"""
    kits = available(tools)
    pending = [kit for kit in kits if kit not in loaded]
    result = {name: spec for name, spec in tools.items() if name != LOADER and (name not in KIT_OF or KIT_OF[name] in loaded)}
    if pending and LOADER in tools:
        # 说明里列出全部组而不只是没加载的，加载前后保持一致，减少提示词缓存失效。
        spec = tools[LOADER]
        listing = "；".join(f"{name}（{KITS[name].label}）：{KITS[name].use}" for name in KITS if name in kits)
        names = [name for name in KITS if name in kits]
        kinds = {**spec.parameters["properties"]["kits"], "items": {"type": "string", "enum": names}}
        result[LOADER] = replace(spec, description=f"{spec.description}可加载的工具组：{listing}。",
                                 parameters={**spec.parameters, "properties": {"kits": kinds}})
    return result
