"""浏览器工具（docs/assistant-design.md §19.7）：在用户打开的 Tessera 页面里执行。

- 读取与跳转类（ui_get_view、ui_navigate、ui_select、ui_preview）：服务端校验参数后通过 ctx.client 发出 client_call 事件，
  由对话框执行并回传结果；对话框没有打开时返回「浏览器未连接」。
- 需要用户手势的动作（ui_download、browser_open_url、ui_copy）：浏览器不允许脚本自动下载、弹出新窗口或写剪贴板，
  所以只在对话里生成一张动作卡片，用户点击后执行；工具立即返回。
- ui_generate_thumbnails：缺图（含曾经失败）的文件可重新提交后台生成；审批模式显示卡片，完全访问下自动提交。
- 路径一律经 ctx.resolve 校验在作用域内且不在 .tgdrive/；页面回传的数据同样按不可信数据包装。
- 桌面端（docs/desktop-client-design.md §7.8）：页面上报 client=desktop 与能力列表后，ui_download／ui_copy 在完全访问下由应用直接执行，
  本机缓存工具对应本机存储的三种状态，另外提供 local_open、local_reveal、transfer_status、transfer_control。
  能力只决定提供哪些工具；本机路径、下载位置等由应用主进程自己核对，页面回传的结果同样按不可信数据处理。
- 私密空间（§37.3）：带「私密:/」路径或 area=private 的调用只作用于私密空间页面，需要当前登录会话已解锁；
  页面上的私密路径以「私密:/」回给模型。
"""

from __future__ import annotations

import re
import time
from urllib.parse import urlsplit

from ..filekinds import kind_of
from ..objects import PRIVATE_PREFIX
from .tools import AREA, END, PATH, ToolContext, ToolError, ToolOutput, _str, tool

VIEWS = {"files": "文件", "trash": "回收站", "downloads": "下载任务", "shared": "公开分享"}
PRIVATE_VIEWS = {"files": "私密空间", "trash": "私密回收站"}
# 桌面界面另有的页面（§7.8）：ui_get_view 可能报告这些页面，ui_navigate 在桌面端也能打开。
DESKTOP_VIEWS = {"storage": "本机存储", "transfers": "传输"}


def _desktop(ctx: ToolContext, capability: str) -> bool:
    environment = getattr(ctx, "environment", None) or {}
    return environment.get("client") == "desktop" and capability in (environment.get("capabilities") or ())


async def _call(ctx: ToolContext, name: str, args: dict) -> dict:
    if ctx.client is None:
        raise ToolError("浏览器未连接：用户的对话框没有打开，无法操作页面")
    result = await ctx.client(name, args)
    if not isinstance(result, dict):
        raise ToolError("浏览器返回的数据格式不正确")
    if result.get("error"):
        raise ToolError(str(result["error"])[:200])
    return result


def _inside(ctx: ToolContext, value: object, *, private: bool = False) -> str | None:
    """页面回传的路径：普通页面只保留作用域内的普通文件路径；私密页面回传相对私密空间根的路径（也接受完整对象键）。"""
    if not isinstance(value, str):
        return None
    key = value.lstrip("/")
    if private:
        key = key if key.startswith(PRIVATE_PREFIX) else PRIVATE_PREFIX + key
        return ctx.display(key) if ".." not in key.split("/") else None
    if key.startswith(".tgdrive/") or not key.startswith(ctx.scope_root):
        return None
    return "/" + key


@tool("ui_get_view", "读取当前页面", "browser", "read",
      "读取用户当前在 Tessera 里看到的页面：页面类型、所在目录、用户已选中的文件，以及当前页可见的条目（最多 200 个）。"
      "用户说「这些」「选中的」「这里」时先调用它。用户在私密空间页面时返回「私密:/」路径，需要私密空间已解锁。", timeout=50)
async def ui_get_view(ctx: ToolContext, args: dict) -> ToolOutput:
    result = await _call(ctx, "ui_get_view", {})
    view = str(result.get("view") or "")[:20]
    private = view == "private"
    if private:
        # 页面在私密空间：与带「私密:」路径的调用相同，要求已解锁、模型允许处理私密内容，并把对话标记为涉及私密（§37.3）。
        if ctx.require_private is None:
            raise ToolError("私密空间不可用")
        ctx.require_private()
        view = str(result.get("section") or "files")[:20]
    selected = [path for path in (_inside(ctx, item, private=private) for item in (result.get("selected") or [])[:1000]) if path]
    visible = []
    for item in (result.get("visible") or [])[:200]:
        if isinstance(item, dict):
            path = _inside(ctx, item.get("path"), private=private)
            if path:
                visible.append({"path": path, "kind": "folder" if path.endswith("/") else "file",
                                **({"size": item["size"]} if isinstance(item.get("size"), int) else {})})
    path = _inside(ctx, result.get("path"), private=private) if view == "files" else None
    hidden = len(result.get("selected") or []) - len(selected)
    views = PRIVATE_VIEWS if private else {**VIEWS, **DESKTOP_VIEWS}
    payload = {"view": view, "view_label": views.get(view, view), "path": path, "selected": selected, "visible": visible,
               "visible_total": result.get("total") if isinstance(result.get("total"), int) else len(visible),
               "preview": _inside(ctx, result.get("preview"), private=private)}
    if hidden > 0:
        payload["note"] = f"{hidden} 个选中项不在当前作用域内，已省略"
    label = views.get(view, view or "未知页面")
    return ToolOutput(payload, f"{label}{' ' + path if path else ''} · 已选中 {len(selected)} 项", items=len(visible))


@tool("ui_navigate", "打开页面", "browser", "read",
      "在用户的 Tessera 中打开页面：view=files 时打开 path 指定的目录（默认作用域根；「私密:/…」为私密空间目录），也可以打开 trash 回收站、"
      "downloads 下载任务、shared 公开分享；area=private 配合 trash 打开私密回收站。只在用户明确要求打开页面时调用，提交下载后保持当前对话。",
      {"view": {"type": "string", "enum": list(VIEWS), "description": "页面，默认 files"}, "path": PATH, "area": AREA}, timeout=50,
      desktop={"requires": "transfers", "properties": {"view": {
          "type": "string", "enum": [*VIEWS, *DESKTOP_VIEWS],
          "description": "页面，默认 files；桌面端另有 storage 本机存储、transfers 传输（上传、下载与本机打开的文件）"}}})
async def ui_navigate(ctx: ToolContext, args: dict) -> ToolOutput:
    view = args.get("view") or "files"
    views = PRIVATE_VIEWS if ctx.private else {**VIEWS, **DESKTOP_VIEWS} if _desktop(ctx, "transfers") else VIEWS
    if view not in views:
        raise ToolError("参数 view 不正确" + ("：私密空间只有 files（私密目录）与 trash（私密回收站）" if ctx.private else ""))
    path = ctx.resolve(args.get("path"), directory=True) if view == "files" else None
    if path is not None and path and ctx.db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key>=? AND key<? LIMIT 1",
                                                    (ctx.bucket_id, path, path + END)).fetchone() is None:
        raise ToolError(f"目录 {ctx.display(path)} 不存在")
    await _call(ctx, "ui_navigate", {"view": view, "path": path, **({"private": True} if ctx.private else {})})
    return ToolOutput({"status": "已打开", "view": view, "path": ctx.display(path) if path is not None else None},
                      f"打开{views[view]}" + (f" {ctx.display(path)}" if path and path != ctx.base else ""))


@tool("ui_select", "选中文件", "browser", "read",
      "在文件页选中指定的文件或文件夹（会先打开它们所在的目录，所有路径必须在同一个目录下），方便用户随后自己下载、移动或分享。",
      {"paths": {"type": "array", "items": {"type": "string"}, "description": "同一目录下的文件或文件夹路径（≤200 个）"}}, ("paths",),
      timeout=50)
async def ui_select(ctx: ToolContext, args: dict) -> ToolOutput:
    paths = args.get("paths")
    if not isinstance(paths, list) or not 1 <= len(paths) <= 200:
        raise ToolError("参数 paths 需要 1–200 个路径")
    keys = []
    for value in paths:
        key = ctx.resolve(value)
        if not key or key == ctx.scope_root:
            raise ToolError("请指定具体的文件或文件夹")
        keys.append(key)
    parents = {key.rstrip("/").rsplit("/", 1)[0] + "/" if "/" in key.rstrip("/") else "" for key in keys}
    if len(parents) != 1:
        raise ToolError("一次只能选中同一个目录下的条目")
    parent = parents.pop()
    if not parent.startswith(ctx.scope_root):
        raise ToolError("所在目录不在当前作用域内")
    result = await _call(ctx, "ui_select", {"folder": parent, "paths": keys})
    count = result.get("selected") if isinstance(result.get("selected"), int) else len(keys)
    return ToolOutput({"status": "已选中", "folder": ctx.display(parent), "selected": count,
                       **({"missing": result["missing"]} if isinstance(result.get("missing"), int) and result["missing"] else {})},
                      f"在 {ctx.display(parent)} 选中 {count} 项", items=count)


@tool("ui_preview", "预览文件", "browser", "read",
      "用 Tessera 的预览打开一个文件（图片、视频、音乐、文档、文本等），会先打开它所在的目录。",
      {"path": PATH}, ("path",), timeout=50)
async def ui_preview(ctx: ToolContext, args: dict) -> ToolOutput:
    key = ctx.resolve(_str(args, "path", limit=1024))
    if not key or key.endswith("/"):
        raise ToolError("请指定文件路径")
    if ctx.db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key=?", (ctx.bucket_id, key)).fetchone() is None:
        raise ToolError(f"找不到文件 {ctx.display(key)}")
    await _call(ctx, "ui_preview", {"path": key})
    return ToolOutput({"status": "已打开预览", "path": ctx.display(key)}, f"预览 {ctx.display(key)}")


@tool("ui_download", "下载到本机", "browser", "read",
      "把文件或文件夹下载到用户的电脑：在对话中生成「下载」按钮，由用户点击后开始（多项或文件夹打包为 ZIP）。工具立即返回，不等待用户点击。",
      {"paths": {"type": "array", "items": {"type": "string"}, "description": "文件或文件夹路径（≤200 个）"}}, ("paths",),
      desktop={"requires": "transfers",
               "description": "把文件或文件夹下载到这台电脑：加入桌面应用的传输队列，保存到用户设置的下载位置，文件夹保持目录结构。"
                              "审批模式在对话中显示「下载」卡片，用户点击后开始；完全访问下自动加入队列（私密文件始终由用户点击卡片）。"
                              "工具不等待下载完成，进度用 transfer_status 查询。",
               "properties": {"subfolder": {"type": "string", "description": "可选：保存到下载位置下的子文件夹（相对路径，如「项目资料/2024」），不存在时自动创建"}}})
async def ui_download(ctx: ToolContext, args: dict) -> ToolOutput:
    paths = args.get("paths")
    subfolder = _subfolder(args.get("subfolder")) if _desktop(ctx, "transfers") else None
    if not isinstance(paths, list) or not 1 <= len(paths) <= 200:
        raise ToolError("参数 paths 需要 1–200 个路径")
    items, size = [], 0
    for value in dict.fromkeys(paths):
        key = ctx.resolve(value)
        if not key or key == ctx.scope_root:
            raise ToolError("请指定具体的文件或文件夹")
        row = None if key.endswith("/") else ctx.db.execute("SELECT size, etag FROM objects WHERE bucket_id=? AND key=?",
                                                           (ctx.bucket_id, key)).fetchone()
        if row is not None:
            items.append({"path": key, "folder": False, "size": int(row["size"] or 0), "etag": row["etag"]})
            size += int(row["size"] or 0)
            continue
        folder = key.rstrip("/") + "/"
        stats = ctx.db.execute("SELECT COUNT(*), COALESCE(SUM(size),0) FROM objects WHERE bucket_id=? AND key>=? AND key<? "
                               "AND substr(key,-1)!='/'", (ctx.bucket_id, folder, folder + END)).fetchone()
        if not stats[0]:
            raise ToolError(f"{ctx.display(key)} 不存在或是空文件夹")
        items.append({"path": folder, "folder": True})
        size += int(stats[1])
    return ToolOutput({"status": "已在对话中显示下载按钮，等待用户点击", "items": len(items), "size": size,
                       **({"subfolder": subfolder} if subfolder else {})},
                      f"准备下载 {len(items)} 项", items=len(items),
                      event={"type": "browser", "action": "download", "items": items, "size": size,
                             **({"subfolder": subfolder} if subfolder else {}), **({"private": True} if ctx.private else {})})


SEGMENT = re.compile(r"[^\\/:*?\"<>|\x00-\x1f]{1,120}")


def _subfolder(value: object) -> str | None:
    """下载位置下的子文件夹：只接受相对路径，逐段核对（应用主进程会再核对一次）。"""
    if value in (None, ""):
        return None
    if not isinstance(value, str) or len(value) > 300:
        raise ToolError("参数 subfolder 需要不超过 300 个字符的相对路径")
    parts = [part.strip() for part in value.replace("\\", "/").strip("/").split("/")]
    if not parts or len(parts) > 8 or any(part in ("", ".", "..") or part.endswith(".") or not SEGMENT.fullmatch(part) for part in parts):
        raise ToolError("参数 subfolder 只能是下载位置下的相对文件夹路径，不能包含 ..、盘符或特殊字符")
    return "/".join(parts)


def shared_object(ctx: ToolContext, path: object):
    key = ctx.resolve(path, allow_root=False)
    row = ctx.db.execute("SELECT public_token, public_expires_at FROM objects WHERE bucket_id=? AND key=?",
                         (ctx.bucket_id, key)).fetchone()
    if row is None or not row["public_token"]:
        raise ToolError("该文件或文件夹尚未公开分享，请先由用户确认创建分享")
    if row["public_expires_at"] is not None and row["public_expires_at"] <= time.time():
        raise ToolError("该分享已过期，请在分享设置中调整有效期")
    return key, row


@tool("ui_open_share", "打开已有分享", "browser", "read",
      "为作用域内已公开分享的文件或文件夹显示「打开分享页」按钮，由用户点击后在新标签页打开。"
      "提供文件路径即可，无需知道分享令牌；不会创建分享，未公开或已过期时返回提示。",
      {"path": PATH}, ("path",))
async def ui_open_share(ctx: ToolContext, args: dict) -> ToolOutput:
    key, _ = shared_object(ctx, _str(args, "path", limit=1024))
    return ToolOutput({"status": "已显示打开分享页按钮，等待用户点击", "path": ctx.display(key)},
                      f"打开 {ctx.display(key)} 的分享页",
                      event={"type": "browser", "action": "share", "path": key, "conversation_id": ctx.conversation_id})


@tool("browser_open_url", "打开网页", "browser", "read",
      "在用户浏览器的新标签页打开一个外部网页（例如下载来源、相册页，方便用户登录或使用抓取脚本）。生成按钮由用户点击后打开；只允许 http(s)。",
      {"url": {"type": "string", "description": "网页地址"}, "title": {"type": "string", "description": "按钮上显示的简短说明"}}, ("url",))
async def browser_open_url(ctx: ToolContext, args: dict) -> ToolOutput:
    url = _str(args, "url", limit=2000)
    try:
        parts = urlsplit(url)
    except ValueError as exc:
        raise ToolError("网页地址不正确") from exc
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password:
        raise ToolError("只能打开 http(s) 网页，且地址中不能包含账号密码")
    ctx.check_url(url, "seen")
    title = _str(args, "title", limit=60)
    return ToolOutput({"status": "已在对话中显示打开按钮，等待用户点击", "host": parts.hostname}, f"打开 {parts.hostname}",
                      event={"type": "browser", "action": "open", "url": url, "host": parts.hostname, "title": title or None})


@tool("ui_copy", "复制到剪贴板", "browser", "read",
      "把一段文本（例如整理后的清单、命令、命名方案）放进可复制的卡片，用户点击后复制到剪贴板。",
      {"text": {"type": "string", "description": "要复制的文本（≤10000 字符）"}, "title": {"type": "string", "description": "卡片标题"}}, ("text",),
      desktop={"requires": "transfers",
               "description": "把一段文本（例如整理后的清单、命令、命名方案）复制到这台电脑的剪贴板：完全访问下直接复制，"
                              "审批模式或私密对话显示可复制的卡片，用户点击后复制。"})
async def ui_copy(ctx: ToolContext, args: dict) -> ToolOutput:
    text = args.get("text")
    if not isinstance(text, str) or not text.strip() or len(text) > 10000:
        raise ToolError("参数 text 需要 1–10000 个字符")
    title = _str(args, "title", limit=60)
    return ToolOutput({"status": "已在对话中显示复制按钮"}, title or "可复制的文本",
                      event={"type": "browser", "action": "copy", "text": text, "title": title or None,
                             **({"private": True} if ctx.private else {})})


THUMBNAIL_KINDS = {"image", "video", "audio"}
# 展开目录时最多读取的文件行；单次处理数由各工具的 max_files 决定，剩余数量在结果里告诉模型。
SCAN_FILES = 20000


@tool("ui_generate_thumbnails", "生成封面", "browser", "read",
      "为图片、视频和音乐补生成封面（列表小图、网格图与预览大图）。生成需要读取原文件，并且网格图与封面会计入用户空间，"
      "图片按原图缩放；音频、视频依次使用文件内嵌封面、在线查找（管理员启用的媒体信息来源，按匹配度自动采用）、截取视频画面（音频不能截图）。"
      "审批模式显示「生成封面」卡片，完全访问下自动提交给服务器后台生成。path 可以是文件或目录；recursive 包含子目录；"
      "曾尝试但未生成的文件也会重试，不能把 none 失败记录当作已有封面。regenerate 时也重新生成已有但缺少网格图的旧版封面。"
      "用户要求强制更新、重置或按当前规则重新获取封面时设 force=true：已有封面的文件也全部重新生成并覆盖（包括以前截图得到或用户手动设置的封面；"
      "视频没有可用结果时保留原封面）。"
      "单次文件数上限由管理员设置，超出时结果会说明剩余数量。",
      {"path": PATH, "recursive": {"type": "boolean", "description": "目录是否包含子目录，默认否"},
       "regenerate": {"type": "boolean", "description": "是否重新生成缺少网格图的旧封面，默认否"},
       "force": {"type": "boolean", "description": "强制按当前规则重新生成全部文件的封面并覆盖已有封面，默认否"}}, ("path",),
      params={"max_files": (500, 10, 2000, "单次最多处理文件数")})
async def ui_generate_thumbnails(ctx: ToolContext, args: dict) -> ToolOutput:
    key = ctx.resolve(_str(args, "path", limit=1024))
    recursive, regenerate, force = args.get("recursive") is True, args.get("regenerate") is True, args.get("force") is True
    single = None if key.endswith("/") or not key else ctx.db.execute(
        "SELECT * FROM objects WHERE bucket_id=? AND key=?", (ctx.bucket_id, key)).fetchone()
    if single is not None:
        rows = [single]
    else:
        folder = key.rstrip("/") + "/" if key else ctx.scope_root
        rows = ctx.db.execute("SELECT * FROM objects WHERE bucket_id=? AND key>=? AND key<? "
                              f"AND substr(key,-1)!='/' AND {ctx.hide()} ORDER BY key LIMIT ?",
                              (ctx.bucket_id, folder, folder + END, SCAN_FILES)).fetchall()
        if not rows and ctx.db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key>=? AND key<? LIMIT 1",
                                       (ctx.bucket_id, folder, folder + END)).fetchone() is None:
            raise ToolError(f"{ctx.display(folder)} 不存在")
        if not recursive:
            rows = [row for row in rows if "/" not in row["key"][len(folder):]]
    media = [row for row in rows if row["blob_uuid"] and kind_of(row["key"], row["content_type"]) in THUMBNAIL_KINDS]
    versions = ctx.objects.file_thumbnail_versions([ctx.objects._object(row) for row in media])
    variants = {row["key"]: versions.get((ctx.bucket_id, row["key"]), {}) for row in media}
    # 用户明确补图时，none 也属于缺图；只有真实的小图才算已有缩略图。
    todo = media if force else [row for row in media if "thumb" not in variants.get(row["key"], ())
            or regenerate and "grid" not in variants[row["key"]]]
    items = [{"path": row["key"], "size": int(row["size"] or 0), "etag": row["etag"], "content_type": row["content_type"],
              "retry": "none" in variants.get(row["key"], ())}
             for row in todo[:int(ctx.params.get("max_files", 500))]]
    payload = {"media_files": len(media), "need": len(todo), "in_card": len(items),
               "already_have": sum("thumb" in variants.get(row["key"], ()) for row in media),
               "previously_failed": sum("none" in variants.get(row["key"], ()) and "thumb" not in variants[row["key"]] for row in media)}
    if not items:
        return ToolOutput({**payload, "status": "没有需要生成封面的文件"}, "没有需要生成的封面")
    if len(todo) > len(items):
        payload["note"] = f"还有 {len(todo) - len(items)} 个文件，用户完成这一批后可以再调用一次"
    return ToolOutput({**payload, "status": "已在对话中显示生成封面卡片，等待用户点击"}, f"准备为 {len(items)} 个文件生成封面",
                      items=len(items), event={"type": "browser", "action": "thumbnails", "items": items,
                                                "regenerate": regenerate, "force": force})


# ---------- 本机缓存（§26）：缓存只在用户浏览器里，服务端只负责校验路径并列出文件 ----------

CACHE_STATES = {"none", "partial", "auto", "manual", "caching"}
# 桌面端本机存储的三种状态（§7.3）：仅云端、本机可用（会被自动移除）、始终保留。
LOCAL_STATES = {"cloud", "available", "pinned"}
CACHE_PATHS = {"type": "array", "items": {"type": "string"}, "description": "文件或文件夹路径（数量不超过单次文件数上限，至少可传 200 个）"}


def _cache_rows(ctx: ToolContext, paths: object, *, recursive: bool, limit: int, required: bool = True) -> tuple[list, int]:
    """把文件与目录展开成作用域内的文件行（去重、跳过系统区），返回 (前 limit 行, 总数)。"""
    if paths is None and not required:
        return [], 0
    cap = max(200, limit)
    if not isinstance(paths, list) or not 1 <= len(paths) <= cap:
        raise ToolError(f"参数 paths 需要 1–{cap} 个路径")
    rows: dict[str, object] = {}
    for value in dict.fromkeys(paths):
        key = ctx.resolve(value)
        single = None if not key or key.endswith("/") else ctx.db.execute(
            "SELECT key, size, etag, content_type FROM objects WHERE bucket_id=? AND key=?", (ctx.bucket_id, key)).fetchone()
        if single is not None:
            rows.setdefault(single["key"], single)
            continue
        folder = key.rstrip("/") + "/" if key else ctx.scope_root
        found = ctx.db.execute("SELECT key, size, etag, content_type FROM objects WHERE bucket_id=? AND key>=? AND key<? "
                               f"AND substr(key,-1)!='/' AND {ctx.hide()} ORDER BY key LIMIT ?",
                               (ctx.bucket_id, folder, folder + END, SCAN_FILES)).fetchall()
        if not recursive:
            found = [row for row in found if "/" not in row["key"][len(folder):]]
        if not found and ctx.db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key>=? AND key<? LIMIT 1",
                                        (ctx.bucket_id, folder, folder + END)).fetchone() is None:
            raise ToolError(f"{ctx.display(key)} 不存在")
        for row in found:
            rows.setdefault(row["key"], row)
    items = [row for row in rows.values() if row["etag"]]
    return items[:limit], len(items)


def _cache_item(row) -> dict:
    return {"path": row["key"], "size": int(row["size"] or 0), "etag": row["etag"], "content_type": row["content_type"]}


@tool("ui_cache_status", "查看本机缓存", "browser", "read",
      "查询这台设备（用户当前使用的浏览器）上的本机缓存：不传 paths 时只返回占用与上限；传入文件或文件夹时逐个返回缓存状态"
      "（none 未缓存、partial 部分、auto 自动缓存、manual 手动缓存、caching 正在缓存）。文件夹只看直接包含的文件，最多 200 个。",
      {"paths": CACHE_PATHS}, timeout=50,
      desktop={"requires": "local_store",
               "description": "查询这台电脑上桌面应用的本机存储：不传 paths 时只返回占用与上限；传入文件或文件夹时逐个返回状态"
                              "（cloud 仅云端、available 本机可用（打开过，空间不足时会被自动移除）、pinned 始终保留；"
                              "progress 为始终保留的文件已保存到本机的百分比）。文件夹只看直接包含的文件，最多 200 个。"})
async def ui_cache_status(ctx: ToolContext, args: dict) -> ToolOutput:
    rows, total = _cache_rows(ctx, args.get("paths"), recursive=False, limit=200, required=False)
    sent = {row["key"]: row for row in rows}
    result = await _call(ctx, "ui_cache_status", {"items": [_cache_item(row) for row in rows]})
    if result.get("available") is not True:
        reason = str(result.get("reason") or "这台设备不能使用本机缓存")[:200]
        return ToolOutput({"available": False, "reason": reason}, "本机缓存不可用")
    device = result.get("device") if isinstance(result.get("device"), dict) else {}
    number = lambda value: value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None
    payload: dict = {"available": True, "device": {
        "normal_bytes": number(device.get("normal_bytes")), "normal_limit_bytes": number(device.get("normal_limit_bytes")),
        "private_bytes": number(device.get("private_bytes")), "private_enabled": device.get("private_enabled") is True}}
    local = result.get("client") == "desktop" and _desktop(ctx, "local_store")
    if local:
        payload["device"]["pinned_bytes"] = number(device.get("pinned_bytes"))
        payload["device"]["free_bytes"] = number(device.get("free_bytes"))
    states, empty = (LOCAL_STATES, "cloud") if local else (CACHE_STATES, "none")
    items, counts, reported = [], {}, set()
    for item in (result.get("items") or [])[:200]:
        if not isinstance(item, dict) or item.get("path") not in sent or item["path"] in reported:
            continue  # 只接受自己发出的路径，每个路径一次
        reported.add(item["path"])
        state = item.get("state") if item.get("state") in states else empty
        counts[state] = counts.get(state, 0) + 1
        entry = {"path": ctx.display(item["path"]), "state": state, "size": int(sent[item["path"]]["size"] or 0)}
        percent = number(item.get("percent"))
        if state in ("partial", "caching", "pinned") and percent is not None:
            entry["percent"] = min(percent, 100)
        items.append(entry)
    if rows:
        payload["items"] = items
        payload["counts"] = counts
        if total > len(rows):
            payload["note"] = f"共 {total} 个文件，只查询了前 {len(rows)} 个"
    if result.get("private_note"):
        payload["private_note"] = str(result["private_note"])[:200]
    cached = sum(value for key, value in counts.items() if key != empty)
    if local:
        return ToolOutput(payload, f"本机存储：{cached} / {len(items)} 个文件在本机" if rows else "本机存储占用", items=len(items))
    return ToolOutput(payload, f"本机缓存：{cached} / {len(items)} 个文件已缓存" if rows else "本机缓存占用", items=len(items))


def _cache_card(ctx: ToolContext, args: dict, action: str) -> ToolOutput:
    rows, total = _cache_rows(ctx, args.get("paths"), recursive=args.get("recursive") is True, limit=int(ctx.params.get("max_files", 500)))
    if not rows:
        return ToolOutput({"status": "没有可处理的文件"}, "没有文件")
    items = [_cache_item(row) for row in rows]
    size = sum(item["size"] for item in items)
    payload = {"status": "已在对话中显示卡片，等待用户点击", "files": len(items), "size": size}
    if total > len(items):
        payload["note"] = f"还有 {total - len(items)} 个文件，用户完成这一批后可以再调用一次"
    verb = ("保留到本机" if action == "cache" else "删除本机副本") if _desktop(ctx, "local_store") else "缓存" if action == "cache" else "清除缓存"
    return ToolOutput(payload, f"准备{verb} {len(items)} 个文件", items=len(items),
                      event={"type": "browser", "action": action, "items": items, "size": size, **({"private": True} if ctx.private else {})})


@tool("ui_cache_files", "缓存到本机", "browser", "read",
      "把文件保存到这台设备的本机缓存，之后预览和下载直接读取本机数据（适合即将离线使用或反复打开的文件）。"
      "审批模式显示「缓存到本机」卡片；完全访问下自动加入缓存队列。设备必须已开启本机缓存。path 可以是文件或文件夹；"
      "recursive 包含子目录；单次文件数上限由管理员设置。",
      {"paths": CACHE_PATHS, "recursive": {"type": "boolean", "description": "文件夹是否包含子目录，默认否"}}, ("paths",),
      params={"max_files": (500, 10, 2000, "单次最多处理文件数")},
      desktop={"requires": "local_store",
               "description": "把文件设为「始终保留」：桌面应用把它们完整保存到这台电脑，不会被自动移除，云端更新后自动同步，"
                              "之后打开、预览和下载直接读取本机数据（适合离线使用或常用文件）。审批模式显示卡片；完全访问下自动加入。"
                              "path 可以是文件或文件夹；recursive 包含子目录；单次文件数上限由管理员设置。"})
async def ui_cache_files(ctx: ToolContext, args: dict) -> ToolOutput:
    return _cache_card(ctx, args, "cache")


@tool("ui_clear_cache", "清除本机缓存", "browser", "read",
      "删除这台设备上指定文件的本机缓存（云端文件不受影响）。审批模式显示「清除」卡片；完全访问下自动执行，不删除云端文件。"
      "参数同 ui_cache_files；单次文件数上限由管理员设置。",
      {"paths": CACHE_PATHS, "recursive": {"type": "boolean", "description": "文件夹是否包含子目录，默认否"}}, ("paths",),
      params={"max_files": (500, 10, 2000, "单次最多处理文件数")},
      desktop={"requires": "local_store",
               "description": "删除这台电脑上指定文件的本机副本并改回「仅云端」（取消始终保留；云端文件不受影响），用于释放本机空间。"
                              "审批模式显示卡片；完全访问下自动执行。参数同 ui_cache_files；单次文件数上限由管理员设置。"})
async def ui_clear_cache(ctx: ToolContext, args: dict) -> ToolOutput:
    return _cache_card(ctx, args, "uncache")


# ---------- 只有桌面端才提供的工具（§7.8）：服务端只校验参数和页面回传的结果，执行与本机权限由应用主进程负责 ----------

TASK_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
TRANSFER_STATUS = {"listing", "queued", "running", "paused", "done", "failed"}
OPEN_STATUS = {"opening", "open", "modified", "uploading"}


@tool("local_open", "用本机应用打开", "desktop", "read",
      "用这台电脑上的默认应用打开一个文件（例如用 Office 编辑文档、用专业软件打开设计稿）：在对话中显示卡片，用户点击后下载到临时位置并打开；"
      "用户保存修改后，应用会询问是否上传为新版本或另存为副本。工具立即返回，不等待用户点击。私密文件不能这样打开。",
      {"path": PATH}, ("path",), requires="local_open")
async def local_open(ctx: ToolContext, args: dict) -> ToolOutput:
    key = ctx.resolve(_str(args, "path", limit=1024))
    if ctx.private:
        raise ToolError("私密文件不能用本机应用打开：请在私密空间页面下载后打开")
    if not key or key.endswith("/"):
        raise ToolError("请指定文件路径")
    row = ctx.db.execute("SELECT size, etag, content_type FROM objects WHERE bucket_id=? AND key=?", (ctx.bucket_id, key)).fetchone()
    if row is None or not row["etag"]:
        raise ToolError(f"找不到文件 {ctx.display(key)}")
    return ToolOutput({"status": "已在对话中显示打开卡片，等待用户点击", "path": ctx.display(key)}, f"准备打开 {ctx.display(key)}",
                      event={"type": "browser", "action": "local_open", "path": key, "etag": row["etag"],
                             "size": int(row["size"] or 0), "content_type": row["content_type"]})


@tool("local_reveal", "在文件夹中显示", "desktop", "read",
      "在访达（macOS）或资源管理器（Windows）中显示已下载的文件：task_id 为 transfer_status 返回的下载任务编号；不传时打开下载位置。",
      {"task_id": {"type": "string", "description": "可选：下载任务编号"}}, timeout=50, requires="transfers")
async def local_reveal(ctx: ToolContext, args: dict) -> ToolOutput:
    task = args.get("task_id")
    if task is not None and (not isinstance(task, str) or not TASK_ID.fullmatch(task)):
        raise ToolError("参数 task_id 不正确，请使用 transfer_status 返回的编号")
    result = await _call(ctx, "local_reveal", {"task_id": task} if task else {})
    shown = "file" if result.get("shown") == "file" else "folder"
    return ToolOutput({"status": "已在文件夹中显示" if shown == "file" else "已打开下载位置", "shown": shown},
                      "在文件夹中显示" if shown == "file" else "打开下载位置")


def _number(value: object) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else 0


def _text(value: object, limit: int) -> str | None:
    return value[:limit] if isinstance(value, str) and value else None


def _task(ctx: ToolContext, kind: str, item: object) -> dict | None:
    """页面回传的一个传输任务：只保留低熵字段；私密空间与作用域外的任务不交给模型（由调用方计数）。"""
    if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not TASK_ID.fullmatch(item["id"]):
        return None
    remote = item.get("path")
    if not isinstance(remote, str) or len(remote) > 4096:
        return None
    key = remote.lstrip("/")
    if key.startswith(".tgdrive/") or not key.startswith(ctx.scope_root):
        return None
    status = item.get("status")
    entry = {"id": item["id"], "kind": kind, "path": "/" + key,
             "status": status if status in (OPEN_STATUS if kind == "open" else TRANSFER_STATUS) else "unknown"}
    if kind != "open":
        entry.update({"bytes": _number(item.get("bytes")), "size": _number(item.get("size")), "files": _number(item.get("files")),
                      "done_files": _number(item.get("doneFiles")), "failed_files": _number(item.get("failedFiles")),
                      "speed": _number(item.get("speed"))})
    saved = _text(item.get("saved_as"), 300)
    if kind == "download" and saved and ".." not in saved.replace("\\", "/").split("/"):
        entry["saved_as"] = saved
    error = _text(item.get("error"), 200)
    if error:
        entry["error"] = error
    return entry


@tool("transfer_status", "查看传输任务", "desktop", "read",
      "查看这台电脑上桌面应用的传输任务：下载到本机、上传到网盘、用本机应用打开的文件（modified 表示已修改、等待用户决定是否上传），"
      "以及「始终保留」文件的保存进度。kind 选择任务类型，state 只看进行中（active）或失败（failed）的任务。"
      "返回任务编号、状态、进度与失败原因；saved_as 是相对下载位置的保存位置。私密空间的任务只计数，不显示名称。",
      {"kind": {"type": "string", "enum": ["all", "download", "upload", "open"], "description": "任务类型，默认 all"},
       "state": {"type": "string", "enum": ["all", "active", "failed", "done"], "description": "任务状态，默认 all"}},
      timeout=50, requires="transfers")
async def transfer_status(ctx: ToolContext, args: dict) -> ToolOutput:
    kind = args.get("kind") or "all"
    state = args.get("state") or "all"
    if kind not in ("all", "download", "upload", "open") or state not in ("all", "active", "failed", "done"):
        raise ToolError("参数 kind 或 state 不正确")
    result = await _call(ctx, "transfer_status", {"kind": kind, "state": state})
    tasks, hidden = [], 0
    for name, group in (("download", "downloads"), ("upload", "uploads"), ("open", "opens")):
        if kind not in ("all", name):
            continue
        for item in (result.get(group) or [])[:500] if isinstance(result.get(group), list) else []:
            entry = _task(ctx, name, item)
            if entry is None:
                hidden += 1
            elif state == "all" or state == "failed" and entry["status"] == "failed" or state == "done" and entry["status"] == "done" \
                    or state == "active" and entry["status"] not in ("done", "failed"):
                tasks.append(entry)
    payload: dict = {"tasks": tasks[:100]}
    if len(tasks) > 100:
        payload["note"] = f"共 {len(tasks)} 个任务，只列出前 100 个"
    if hidden:
        payload["hidden"] = hidden
        payload["hidden_note"] = f"{hidden} 个任务属于私密空间或不在当前作用域内，已省略"
    store = result.get("store") if isinstance(result.get("store"), dict) else None
    if store is not None:
        payload["keep_on_device"] = {"downloading": _number(store.get("downloading")), "queued": _number(store.get("queued")),
                                     "pending_bytes": _number(store.get("pending_bytes"))}
    counts: dict[str, int] = {}
    for task in tasks:
        counts[task["status"]] = counts.get(task["status"], 0) + 1
    payload["counts"] = counts
    active = sum(value for key, value in counts.items() if key not in ("done", "failed"))
    return ToolOutput(payload, f"传输任务 {len(tasks)} 个（进行中 {active}，失败 {counts.get('failed', 0)}）", items=len(tasks))


@tool("transfer_control", "控制传输任务", "desktop", "read",
      "控制这台电脑上的传输任务（ids 为 transfer_status 返回的下载或上传任务编号）：pause 暂停、resume 继续、retry 重试失败的任务、"
      "cancel 取消（下载会删除未完成的文件，已完成的文件不受影响）。只在用户明确要求时调用；cancel 需要完全访问模式，"
      "审批模式下请用户在传输页自己取消。",
      {"action": {"type": "string", "enum": ["pause", "resume", "retry", "cancel"], "description": "操作"},
       "ids": {"type": "array", "items": {"type": "string"}, "description": "任务编号（≤100 个）"}}, ("action", "ids"),
      timeout=50, requires="transfers")
async def transfer_control(ctx: ToolContext, args: dict) -> ToolOutput:
    action, ids = args.get("action"), args.get("ids")
    if action not in ("pause", "resume", "retry", "cancel"):
        raise ToolError("参数 action 不正确")
    if not isinstance(ids, list) or not 1 <= len(ids) <= 100 or not all(isinstance(value, str) and TASK_ID.fullmatch(value) for value in ids):
        raise ToolError("参数 ids 需要 1–100 个 transfer_status 返回的任务编号")
    if action == "cancel" and not (ctx.auto_approve is not None and ctx.auto_approve()):
        raise ToolError("审批模式下不能由助手取消传输任务：请用户在「传输」页点击取消，或切换到完全访问")
    result = await _call(ctx, "transfer_control", {"action": action, "ids": list(dict.fromkeys(ids))})
    total = len(set(ids))
    ok = min(_number(result.get("ok")), total)
    missing = min(_number(result.get("missing")), total - ok)
    verb = {"pause": "暂停", "resume": "继续", "retry": "重试", "cancel": "取消"}[action]
    payload = {"status": f"已{verb} {ok} 个任务", "ok": ok, **({"missing": missing} if missing else {})}
    return ToolOutput(payload, f"{verb}传输任务 {ok} 个" + (f"，{missing} 个未找到" if missing else ""), items=ok)
