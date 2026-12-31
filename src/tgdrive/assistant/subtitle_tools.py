"""字幕翻译工具（docs/assistant-design.md §61）：让助手发起与查看字幕翻译任务，翻译本身由 subtitles.py 在后台完成。

- 只处理已保存的字幕；视频容器里的内嵌字幕轨不能在服务端读取，引导用户先添加或在线获取。
- 每部影片自动挑一条外文字幕；已有中文字幕的默认跳过，避免重复花费。
- 会消耗模型用量，所以按修改操作处理：审批模式由用户在卡片上确认，卡片写明预计用量。
"""

from __future__ import annotations

import asyncio
import re

from ..errors import NotFoundError, VersionConflict
from ..filekinds import kind_clause, kind_of, objects_by_kind
from .subtitles import _worth, plain
from .tools import END, PATH, ToolContext, ToolError, ToolOutput, tool
from .write_tools import _propose

MAX_FILES = 50
MAX_SCAN = 500    # 一次最多核对多少部影片，更多的用 after 继续
MAX_LISTED = 50
GUIDE = ("- 翻译字幕：用户要把外文字幕翻译成中文时用 propose_translate_subtitles，可以一次给出整个剧集文件夹；翻译在后台进行，"
         "提交成功只表示已开始，不要说已经翻译好，用户问进度时用 list_subtitle_jobs 查一次。没有保存字幕的影片，"
         "可先用 propose_media_assets(want=[\"subtitle\"]) 在线获取。只要求在回复里解释某句台词时用 read_media_text，不用创建任务。")
STATUS = {"queued": "排队中", "running": "翻译中", "completed": "已完成", "failed": "已停下"}


def _chinese(text: str) -> bool:
    """没有标明语言时按文字判断是不是中文：汉字占多数且几乎没有假名。"""
    letters = re.findall(r"[^\W\d_]", text)
    han, kana = len(re.findall(r"[\u4e00-\u9fff]", text)), len(re.findall(r"[\u3040-\u30ff]", text))
    return bool(letters) and han / len(letters) > .5 and kana / len(letters) < .05


def _videos(ctx: ToolContext, paths: list, after: str = "") -> tuple[list, list[dict], str | None]:
    """路径可以是影片或文件夹（含子文件夹，剧集常按季分目录）。返回（影片，跳过的，还有更多时本次最后一部的路径）。
    先按类型取出视频再限制数量：文件夹里的图片、字幕再多也不会把影片挤掉。"""
    found, skipped = {}, []
    condition, args = kind_clause("video")
    for value in paths:
        key = ctx.resolve(value)
        row = ctx.db.execute("SELECT * FROM objects WHERE bucket_id=? AND key=?", (ctx.bucket_id, key)).fetchone() if key and not key.endswith("/") else None
        if row is not None:
            if kind_of(row["key"], row["content_type"]) == "video":
                if row["key"] > after:
                    found[row["key"]] = row
            else:
                skipped.append({"path": ctx.display(key), "reason": "不是视频文件"})
            continue
        folder = key if key.endswith("/") or not key else key + "/"
        inside = "bucket_id=? AND key>? AND key<? AND substr(key,1,9)!='.tgdrive/'"
        videos = ctx.db.execute(f"SELECT * FROM {objects_by_kind()} WHERE {inside} AND key>? AND {condition} ORDER BY key LIMIT ?",
                                (ctx.bucket_id, folder, folder + END, after, *args, MAX_SCAN + 1)).fetchall()
        if not videos:
            exists = ctx.db.execute(f"SELECT 1 FROM objects WHERE {inside} LIMIT 1", (ctx.bucket_id, folder, folder + END)).fetchone()
            skipped.append({"path": ctx.display(folder), "reason": "不存在" if exists is None else "后面没有视频了" if after else "文件夹里没有视频"})
        found.update((item["key"], item) for item in videos)
    rows = [found[key] for key in sorted(found)]
    return rows[:MAX_SCAN], skipped, rows[MAX_SCAN - 1]["key"] if len(rows) > MAX_SCAN else None


async def _choose(ctx: ToolContext, row, again: bool) -> tuple[dict | None, str]:
    """挑一条要翻译的字幕，返回（条目, 跳过原因）。"""
    assets = ctx.objects.file_metadata.assets(row["metadata_id"], "subtitle")
    if not assets:
        return None, "没有保存的字幕"
    if not again and any((item["source"] or "").startswith("translated:") or (item["language"] or "").casefold().startswith(("zh", "chi", "cmn"))
                         for item in assets):
        return None, "已有中文字幕"
    foreign = [item for item in assets if not (item["source"] or "").startswith("translated:")
               and not (item["language"] or "").casefold().startswith(("zh", "chi", "cmn"))]
    # 英文字幕通常最完整；其余按默认轨与保存顺序。
    foreign.sort(key=lambda item: not (item["language"] or "").casefold().startswith("en"))
    reason = "没有外文字幕"
    for item in foreign[:4]:
        try:
            _, _, _, cues = await ctx.subtitles._source(ctx.scope(), row["key"], item["id"])
        except (NotFoundError, VersionConflict, ValueError) as exc:
            reason = str(exc) or "字幕读取失败"
            continue
        if not item["language"] and _chinese("".join(plain(cue.text) for cue in cues[:200])):
            if not again:
                return None, "已有中文字幕"
            continue
        lines = [cue.text for cue in cues if _worth(cue.text)]
        return {"path": row["key"], "etag": row["etag"], "modified_at": row["modified_at"], "asset": item["id"],
                "name": item["title"] or "字幕", "language": item["language"], "lines": len(lines), "tokens": ctx.subtitles.tokens(lines)}, ""
    return None, reason


@tool("propose_translate_subtitles", "翻译字幕", "write", "write",
      "把影片已保存的外文字幕翻译成简体中文，另存为一条新字幕，不改动原字幕与影片。paths 可以是影片或文件夹（包含子文件夹），"
      f"一次最多 {MAX_FILES} 部。每部自动选一条外文字幕（优先英文），已有中文字幕的跳过。翻译会消耗模型用量，在后台依次进行。"
      "执行结果里的成功表示已加入翻译队列。",
      {"paths": {"type": "array", "items": PATH, "description": "影片或文件夹路径"},
       "after": {**PATH, "description": "可选：上次返回的 next_after，只处理排在它之后的影片"},
       "terms": {"type": "string", "description": "可选：人名与术语的译法，每行一条「原文=译名」。只写用户给出或已确认的"},
       "again": {"type": "boolean", "description": "已有中文字幕时也重新翻译，仅在用户明确要求时使用，默认否"}},
      ("paths",), timeout=120, guide=GUIDE)
async def propose_translate_subtitles(ctx: ToolContext, args: dict) -> ToolOutput:
    if ctx.subtitles is None:
        raise ToolError("字幕翻译不可用")
    paths, terms = args.get("paths"), args.get("terms") or ""
    if not isinstance(paths, list) or not 1 <= len(paths) <= MAX_FILES:
        raise ToolError(f"参数 paths 需要 1–{MAX_FILES} 个路径")
    if not isinstance(terms, str) or len(terms) > 2000:
        raise ToolError("参数 terms 最多 2000 字")
    after = ctx.resolve(args["after"]) if args.get("after") else ""
    rows, skipped, more = _videos(ctx, paths, after)
    gate, again = asyncio.Semaphore(4), args.get("again") is True

    async def one(row):
        async with gate:
            return row["key"], *await _choose(ctx, row, again)

    items = []
    for key, item, reason in await asyncio.gather(*(one(row) for row in rows)):
        if item is None:
            skipped.append({"path": ctx.display(key), "reason": reason})
        else:
            items.append(item)
    left = len(items) - MAX_FILES
    items = items[:MAX_FILES]
    if not items and more:
        raise ToolError(f"按路径排在前面的 {len(rows)} 部影片都不需要或不能翻译（例如「{skipped[-1]['reason']}」），后面还有影片。"
                        f"用 after=\"{ctx.display(more)}\" 继续")
    tokens = sum(item["tokens"] for item in items)
    output = await _propose(ctx, "subtitle", items, skipped=skipped, options={"terms": terms.strip(), "tokens": tokens},
                            summary=f"把 {len(items)} 部影片的字幕翻译成中文，预计使用约 {max(1, round(tokens / 1000))} 千 token",
                            sample=lambda item: f"{ctx.display(item['path'])}：{item['name']}（{item['language'] or '未标语言'}，{item['lines']} 条）")
    if left > 0:
        output.result |= {"note": f"还有 {left} 部需要翻译，超过单次上限，等这一批提交后用 next_after 继续", "next_after": ctx.display(items[-1]["path"])}
    elif more:
        output.result |= {"note": f"本次只核对了前 {len(rows)} 部影片，等这一批提交后用 next_after 继续", "next_after": ctx.display(more)}
    return output


@tool("list_subtitle_jobs", "字幕翻译进度", "browse", "read",
      "查看字幕翻译任务的进度与停下的原因（全部进行中的，以及最近结束的 50 个）。path 只看某部影片或文件夹。停下的任务用 propose_translate_subtitles 再次提交即可从断点继续。",
      {"path": {**PATH, "description": "可选：影片或文件夹路径"}}, guide=GUIDE)
async def list_subtitle_jobs(ctx: ToolContext, args: dict) -> ToolOutput:
    if ctx.subtitles is None:
        raise ToolError("字幕翻译不可用")
    prefix = ctx.resolve(args["path"]) if args.get("path") else ctx.scope_root
    folder = prefix if not prefix or prefix.endswith("/") else prefix + "/"
    rows = [job for job in ctx.subtitles.user_jobs(ctx.user_id)
            if job["path"] and job["path"].startswith(ctx.scope_root) and (job["path"] == prefix or job["path"].startswith(folder))]
    jobs = [{"path": ctx.display(job["path"]), "status": job["status"], "status_label": STATUS.get(job["status"], job["status"]),
             "percent": round(job["done"] / job["total"] * 100) if job["total"] else None, "lines": job["total"],
             **({"untranslated": job["missed"]} if job["missed"] else {}), **({"error": job["error"]} if job["error"] else {})} for job in rows]
    active = sum(job["status"] in ("queued", "running") for job in jobs)
    listed = {"jobs": jobs[:MAX_LISTED], **({"total": len(jobs), "active": active, "note": "只列出前面一部分，用 path 查看某个文件夹"} if len(jobs) > MAX_LISTED else {})}
    return ToolOutput(listed, f"{len(jobs)} 个翻译任务，{active} 个进行中" if jobs else "没有翻译任务", len(jobs))
