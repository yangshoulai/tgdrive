"""下载入队后默认不轮询。显式等待时仅检查本批编号，等待和中间进度不进入模型上下文。"""

from __future__ import annotations

import asyncio
from collections import Counter

from .tools import ToolContext, ToolError

SUBMIT = frozenset({"propose_downloads", "local_propose_downloads"})
STATUS = frozenset({"list_downloads", "get_download", "local_fetch_status"})
INTERVALS = (15, 30, 45)
MAX_TRACKED = 2000


async def wait_for_batch(ctx: ToolContext, ids: list, *, local: bool) -> dict:
    tool = "local_fetch_status" if local else "list_downloads"
    id_type = str if local else int
    if not ids or len(ids) > MAX_TRACKED or any(type(i) is not id_type for i in ids) or len(set(ids)) != len(ids):
        return {"note": "无法核对完整批次，请在下载任务页查看进度"}
    if not ctx.download_allowed or not ctx.download_allowed(tool):
        return {"note": "当前未启用该位置的状态查询"}
    if ctx.state.get("download_waited"):
        return {"note": "本轮已经等待过一批下载，后续任务在后台执行"}
    ctx.state["download_waited"] = True
    counts = Counter()
    for seconds in INTERVALS:
        await asyncio.sleep(seconds)
        if ctx.authorize:
            ctx.authorize()
        if not ctx.download_allowed(tool):
            return {"note": "状态查询权限已变化，停止等待"}
        if local:
            result = await ctx.client("local_fetch_status", {"root": ctx.scope_root, "private": ctx.private, "ids": ids})
            values = result.get("counts") if isinstance(result, dict) else None
            if not isinstance(values, dict) or any(k not in ("queued", "running", "uploading", "paused", "done", "failed")
                                                   or type(n) is not int or n < 0 for k, n in values.items()):
                raise ToolError("本机未返回本批状态")
            counts = Counter(values)
        else:
            counts.clear()
            for start in range(0, len(ids), 100):
                rows = ctx.offline.status_of(ctx.user_id, ids[start:start + 100], lambda key: key.startswith(ctx.scope_root),
                                             private_scope=ctx.scope() if ctx.private else None)
                counts.update(row["status"] for row in rows)
        if sum(counts.values()) != len(ids):
            return {"note": "部分任务已移除或不可见，无法确认本批完成"}
        if not any(counts[key] for key in ("queued", "running", "uploading", "interrupted")):
            break
    return {"total": len(ids), "counts": dict(counts), "all_completed": counts["done" if local else "completed"] == len(ids)}
