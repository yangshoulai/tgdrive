"""提议写入工具（docs/assistant-design.md §7.3）。

这些工具从不直接修改文件：它们把规则展开成具体条目（含对象版本），通过 ctx.propose 生成「待确认操作」，
由用户在界面卡片上确认后才由 actions.ActionExecutor 执行。模型拿到的只是编号、条目数、冲突数和前 20 条样例。
"""

from __future__ import annotations

import fnmatch
import re
from collections import Counter
from datetime import datetime

from ..api import normalize_user_path
from ..extract import ARCHIVE_TYPES, SEVEN_ZIP_VOLUME, UNSUPPORTED, has_rar_volume_suffix
from ..filekinds import kind_clause, kind_of, objects_by_kind
from ..objects import PRIVATE_PREFIX
from .actions import KINDS, directory_version, folder_files
from .attachments import PREFIX as ATTACHMENT_PREFIX
from .naming import GUIDE, VARIABLE, MissingValue, load_facts, reason, render_name, used
from .tools import (
    AREA,
    END,
    PRIVATE_LABEL,
    KIND,
    KIND_LABELS,
    PATH,
    ToolContext,
    ToolError,
    ToolOutput,
    _fmt,
    _int,
    _regex,
    _str,
    _thread,
    _time,
    tool,
)

SCAN_LIMIT = 50000
NAME_BYTES = 220

MATCH = {"type": "object", "description": "匹配条件：path 为目录（省略为作用域根），其余条件取交集；默认只匹配文件",
         "properties": {"path": PATH, "glob": {"type": "string", "description": "文件名通配符，如 IMG_*.jpg"},
                        "regex": {"type": "string", "maxLength": 100, "description": "文件名正则（最多 100 字符，不区分大小写），分组可在模板中用 {1}{2} 引用"},
                        "kind": KIND, "ext": {"type": "array", "items": {"type": "string"}, "description": "扩展名列表"},
                        "size_min": {"type": "integer", "description": "最小字节数（含）"},
                        "size_max": {"type": "integer", "description": "最大字节数（含）"},
                        "modified_after": {"type": "string", "description": "修改时间不早于（ISO 日期或时间）"},
                        "modified_before": {"type": "string", "description": "修改时间早于（ISO 日期或时间）"},
                        "recursive": {"type": "boolean", "description": "是否包含子目录，默认 false"}}}
RENAME_MATCH = {**MATCH, "description": "匹配条件：path 为目录（省略为作用域根），其余条件取交集。type=folder 时匹配文件夹（kind、ext 不适用）",
                "properties": {**MATCH["properties"], "type": {"type": "string", "enum": ["file", "folder"],
                                                                "description": "匹配文件（默认）或文件夹"}}}
CONFLICT = {"type": "string", "enum": ["skip", "suffix"], "description": "目标重名时：skip 跳过（默认），suffix 自动加 (1)(2)"}


# ---------- 公共辅助 ----------

def _name_of(key: str) -> str:
    return key.rstrip("/").rsplit("/", 1)[-1]


def _parent_of(key: str) -> str:
    stripped = key.rstrip("/")
    return stripped.rsplit("/", 1)[0] + "/" if "/" in stripped else ""


def _check_name(name: str) -> str:
    if not name or name in (".", "..") or "/" in name or "\\" in name:
        raise ToolError(f"新名称 {name!r} 不合法：不能为空，也不能包含 /")
    if any(ord(char) < 32 or ord(char) == 127 for char in name):
        raise ToolError("新名称不能包含控制字符")
    if len(name.encode()) > NAME_BYTES:
        raise ToolError(f"新名称 {name[:40]}… 超过 {NAME_BYTES} 字节")
    return name


def _match_rows(ctx: ToolContext, match: object, *, limit: int) -> list:
    if not isinstance(match, dict):
        raise ToolError("参数 match 不正确：需要对象")
    unknown = set(match) - {"path", "glob", "regex", "kind", "ext", "recursive", "type", "size_min", "size_max", "modified_after", "modified_before"}
    if unknown:
        raise ToolError(f"参数 match 不支持 {', '.join(sorted(unknown))}")
    if match.get("type") not in (None, "file", "folder"):
        raise ToolError("参数 match.type 只能是 file 或 folder")
    if match.get("type") == "folder":
        return _match_folders(ctx, match, limit=limit)
    prefix = ctx.resolve(match.get("path"), directory=True)
    glob = _str(match, "glob", limit=100)
    pattern = _regex(_str(match, "regex", limit=100)) if match.get("regex") else None
    where = [f"bucket_id=? AND key>? AND key<? AND substr(key,-1)!='/' AND {ctx.hide()}"]
    params: list = [ctx.bucket_id, prefix, prefix + END]
    if not match.get("recursive"):
        where.append("instr(substr(key,?),'/')=0")
        params.append(len(prefix) + 1)
    if match.get("kind"):
        try:
            clause, args = kind_clause(match["kind"])
        except ValueError as exc:
            raise ToolError("参数 kind 不正确") from exc
        where.append(clause)
        params += args
    ext = match.get("ext")
    if ext:
        if not isinstance(ext, list) or len(ext) > 20 or not all(isinstance(e, str) and 0 < len(e) <= 16 for e in ext):
            raise ToolError("参数 ext 不正确")
        where.append("(" + " OR ".join("lower(key) LIKE ?" for _ in ext) + ")")
        params += [f"%.{e.lower().lstrip('.')}" for e in ext]
    # 按大小、修改时间批量处理时直接写进条件，不必由模型从查询结果里逐个抄路径（评测中会漏抄）。
    for name, op in (("size_min", ">="), ("size_max", "<=")):
        if match.get(name) is not None:
            where.append(f"size{op}?")
            params.append(_int(match, name, 0, 0, 2**62))
    for name, op in (("modified_after", ">="), ("modified_before", "<")):
        value = _time(ctx, match.get(name), name)
        if value is not None:
            where.append(f"modified_at{op}?")
            params.append(value)

    def read():
        rows = []
        for row in ctx.db.execute(f"SELECT * FROM {objects_by_kind() if match.get('kind') else 'objects'} WHERE {' AND '.join(where)} ORDER BY key LIMIT ?", (*params, max(SCAN_LIMIT, limit) + 1)):
            name = _name_of(row["key"])
            if glob and not fnmatch.fnmatch(name.lower(), glob.lower()):
                continue
            if pattern is not None and not pattern.search(name):
                continue
            rows.append(row)
            if len(rows) > limit:
                break
        return rows

    return read


def _folder_row(ctx: ToolContext, folder: str, *, limit: int) -> dict:
    version, count = directory_version(ctx.db, ctx.bucket_id, folder, limit=limit)
    if count > limit:
        raise ToolError(f"文件夹 {ctx.display(folder)} 超过单次上限，请指定更小的目录")
    stats = ctx.db.execute("SELECT COALESCE(SUM(size),0), MAX(modified_at) FROM objects WHERE bucket_id=? AND key>=? AND key<?",
                           (ctx.bucket_id, folder, folder + END)).fetchone()
    return {"key": folder, "etag": None, "directory_version": version, "size": int(stats[0]), "modified_at": stats[1],
            "content_type": None}


def _match_folders(ctx: ToolContext, match: dict, *, limit: int):
    """按目录匹配：直接子目录（含只靠前缀存在的隐式目录）；recursive 时包含各级子目录。"""
    if match.get("kind") or match.get("ext") or any(match.get(name) is not None for name in ("size_min", "size_max", "modified_after", "modified_before")):
        raise ToolError("匹配文件夹时不能使用 kind、ext、大小或修改时间条件")
    prefix = ctx.resolve(match.get("path"), directory=True)
    glob = _str(match, "glob", limit=100)
    pattern = _regex(_str(match, "regex", limit=100)) if match.get("regex") else None
    recursive = bool(match.get("recursive"))

    def read():
        folders: set[str] = set()
        for (key,) in ctx.db.execute(f"SELECT key FROM objects WHERE bucket_id=? AND key>? AND key<? AND {ctx.hide()} "
                                     "ORDER BY key LIMIT ?", (ctx.bucket_id, prefix, prefix + END, max(SCAN_LIMIT, limit) + 1)):
            parts = key[len(prefix):].split("/")[:-1]
            if not recursive:
                parts = parts[:1]
            for depth in range(1, len(parts) + 1):
                folders.add(prefix + "/".join(parts[:depth]) + "/")
        rows = []
        for folder in sorted(folders):
            name = _name_of(folder)
            if glob and not fnmatch.fnmatch(name.lower(), glob.lower()):
                continue
            if pattern is not None and not pattern.search(name):
                continue
            if len(rows) >= limit:
                rows.append({"key": folder})
                break
            rows.append(_folder_row(ctx, folder, limit=_item_limit(ctx)))
        return rows

    return read


async def _rows(ctx: ToolContext, match: object, limit: int) -> list:
    rows = await _thread(ctx, _match_rows(ctx, match, limit=limit))
    if len(rows) > limit:
        raise ToolError(f"匹配超过 {limit} 项，超过单次上限，请缩小范围（指定子目录、类型或时间）。")
    return rows


def _item_limit(ctx: ToolContext) -> int:
    return int(ctx.limits.get("action_items", 10000))


class Targets:
    """冻结时为每个目标分配位置：已存在或本次已占用的目标按冲突策略跳过或加序号。"""

    def __init__(self, ctx: ToolContext, conflict: str) -> None:
        self.ctx, self.conflict, self.reserved = ctx, conflict, set()
        if conflict not in ("skip", "suffix"):
            raise ToolError("参数 conflict 不正确：可选 skip 或 suffix")

    def taken(self, key: str) -> bool:
        if key in self.reserved:
            return True
        if key.endswith("/"):
            return self.ctx.db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key>=? AND key<? LIMIT 1",
                                       (self.ctx.bucket_id, key, key + END)).fetchone() is not None
        return self.ctx.db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND (key=? OR key=?)",
                                   (self.ctx.bucket_id, key, key + "/")).fetchone() is not None

    def claim(self, key: str) -> str | None:
        if not self.taken(key):
            self.reserved.add(key)
            return key
        if self.conflict == "skip":
            return None
        folder = key.endswith("/")
        stem_key = key.rstrip("/")
        directory, _, name = stem_key.rpartition("/")
        base, dot, ext = name.rpartition(".")
        if folder or not dot or not base:
            base, dot, ext = name, "", ""
        for n in range(1, 1000):
            candidate = f"{directory}{'/' if directory else ''}{base} ({n}){dot}{ext}" + ("/" if folder else "")
            if not self.taken(candidate):
                self.reserved.add(candidate)
                return candidate
        return None


def _move_item(row) -> dict:
    folder = row["key"].endswith("/")
    return {"from": row["key"], "to": None, "folder": folder, "etag": row["etag"], "modified_at": None if folder else row["modified_at"],
            "directory_version": row.get("directory_version") if isinstance(row, dict) else None, "size": int(row["size"] or 0)}


async def _propose(ctx: ToolContext, kind: str, items: list[dict], *, skipped: list[dict], summary: str, options: dict | None = None,
                   danger: bool = False, sample=None, refs: dict | None = None, frozen: object = None,
                   settled: list[str] | None = None) -> ToolOutput:
    if ctx.propose is None:
        raise ToolError("当前无法生成待确认操作")
    if not items:
        if settled:
            # 只说「没有条目」时，模型会以为路径写错而反复重试。
            names = "、".join(settled[:5]) + (f" 等 {len(settled)} 项" if len(settled) > 5 else "")
            others = "；".join(f"{entry['path']}：{entry['reason']}" for entry in skipped[:5])
            raise ToolError(f"没有需要执行的条目：{names} 已经{'是这个名称' if kind == 'rename' else '在目标文件夹里'}，不用再处理"
                            + (f"。其余跳过：{others}" if others else ""))
        reason = "；".join(f"{entry['path']}：{entry['reason']}" for entry in skipped[:5])
        raise ToolError("没有需要执行的条目" + (f"（{reason}{' 等' if len(skipped) > 5 else ''}）" if reason else "，请确认范围是否正确"))
    limit = _item_limit(ctx)
    if len(items) > limit:
        raise ToolError(f"匹配 {len(items)} 项，超过单次上限 {limit}，请缩小范围（指定子目录、类型或时间）。")
    size = sum(int(item.get("size") or 0) for item in items)
    payload = {"kind": kind, "title": KINDS[kind], "scope": ctx.scope_root, "items": items, "skipped": skipped[:200],
               "conflicts": len(skipped), "size": size, "danger": danger, "summary": summary, "options": options or {}}
    if refs:
        # 只在服务端使用的冻结数据（如媒体候选的来源引用）：不进入卡片、条目分页或模型结果。
        payload["_refs"] = refs
    if frozen is not None:
        # 较大的冻结数据（如编辑文本的新内容）：由 trace 单独加密存放，只在执行与查看改动时读取，操作结束后清除。
        payload["_frozen"] = frozen
    created = await ctx.propose(kind, payload, len(items))
    describe = sample or (lambda item: str(item))
    samples = [describe(item) for item in items[:20]]
    result = {"action_id": created["action_id"], "kind": kind, "count": len(items), "conflicts": len(skipped), "samples": samples}
    event = {"type": "action", "action_id": created["action_id"], "kind": kind, "count": len(items)}
    if created.get("auto"):
        # 完全访问模式：操作已自动执行（或仍在执行），把结果直接交给模型。
        outcome = created.get("outcome") or {}
        if outcome.get("status") == "running":
            result["status"] = "已在完全访问模式下自动开始执行，条目较多仍在进行，完成后对话中会出现结果"
        else:
            result["status"] = "已在完全访问模式下自动执行完毕，请按实际结果继续处理"
            result["result"] = {key: outcome.get(key) for key in ("ok", "skipped", "failed", "reasons")}
            if outcome.get("saved_paths"):
                result["result"]["saved_paths"] = outcome["saved_paths"]
        return ToolOutput(result, f"{summary}（已自动执行）", items=len(items), event={**event, "auto": True})
    result["expires_at"] = ctx.moment(created["expires_at"]).isoformat(timespec="seconds")
    result["status"] = "已生成待确认操作，等待用户在界面卡片上确认；确认前不会执行任何修改。用户这次要求的其他修改（如移到另一个文件夹）现在就继续提交，不用等这一项确认"
    if created.get("confirm_reason"):
        result["status"] += f"（当前为完全访问模式，但{created['confirm_reason']}）"
    return ToolOutput(result, f"{summary}（待确认）", items=len(items), event=event)


def _arrow(ctx: ToolContext):
    return lambda item: f"{ctx.display(item['from'])} → {ctx.display(item['to'])}"


# ---------- 改名 ----------

@tool("propose_rename", "批量改名", "write", "write",
      "生成批量改名操作（文件或文件夹）；审批模式等待确认，完全访问下自动执行。不能跨目录（移动请用 propose_move）。\n"
      "- 规则模式：match 指定范围（match.type=folder 时改文件夹名），template 指定新名称。可用变量：{name} 原名称、{stem} 不含扩展名、"
      "{ext} 含点的扩展名（文件夹为空）、{n} 序号（{n:03} 补零，按 sort 排序后从 start 开始；restart_by 可让每组各自编号）、{parent} 所在目录名、"
      "{mtime:%Y-%m-%d} 修改时间（文件夹取其中最新文件）、{1}{2} match.regex 的分组，以及 {taken}、{artist} 等。\n"
      "- 映射模式：仅改用户引用的文件时用 mapping，不用正则枚举。mapping 为 [{from, to}]，条数上限与单个操作条目上限相同，from 为文件或文件夹路径，to 只能是新名称。\n"
      "可以修改扩展名：模板里用 {stem}.新扩展名（不写 {ext}），或在映射模式的 to 里写完整的新文件名；改名只改名称，"
      "文件的实际类型与内容不变（不做格式转换）。\n"
      "同一次提议不能同时改名某个文件夹和它的下级。返回待确认操作的编号、条目数、冲突数和前 20 条样例。",
      {"match": RENAME_MATCH, "template": {"type": "string", "description": "新名称模板，如 {mtime:%Y%m%d}_{n:03}{ext}"},
       "mapping": {"type": "array", "items": {"type": "object", "properties": {"from": {"type": "string"}, "to": {"type": "string"}},
                                              "required": ["from", "to"]}, "description": "逐个指定新名称（上限为单个操作条目数）"},
       "sort": {"type": "string", "enum": ["name", "mtime", "taken"], "description": "{n} 的排序依据，默认 name；taken 为拍摄时间"},
       "start": {"type": "integer", "description": "{n} 的起始值，默认 1"},
       "restart_by": {"type": "string", "description": "按分组重新编号：模板写法同 template（不含 {n}），渲染结果相同的条目为一组，"
                                                      "每组的 {n} 各自从 start 开始，如按日期编号写 {1}{2}{3} 或 {mtime:%Y-%m-%d}"},
       "drop_ext": {"type": "boolean", "description": "用户明确要求去掉扩展名时设为 true；默认新名称去掉原扩展名会被拒绝"},
       "conflict": CONFLICT}, timeout=180, guide=GUIDE)
async def propose_rename(ctx: ToolContext, args: dict) -> ToolOutput:
    targets = Targets(ctx, args.get("conflict") or "skip")
    items, skipped, settled, dates = [], [], [], {}
    mapping, template = args.get("mapping"), _str(args, "template", limit=300)
    if bool(mapping) == bool(template):
        raise ToolError("请在 template（规则模式）与 mapping（映射模式）中二选一")
    if mapping:
        if not isinstance(mapping, list) or not 1 <= len(mapping) <= _item_limit(ctx):
            raise ToolError(f"参数 mapping 需要 1–{_item_limit(ctx)} 项")
        plan = []
        for entry in mapping:
            if not isinstance(entry, dict) or not isinstance(entry.get("from"), str) or not isinstance(entry.get("to"), str):
                raise ToolError("mapping 的每一项需要 from 与 to")
            name = _check_name(entry["to"].strip().strip("/"))
            rows, missing = _source_rows(ctx, [entry["from"]])
            if missing:
                skipped.append({"path": missing[0]["path"], "reason": "不存在"})
                continue
            plan.append((rows[0], name))
    else:
        match = args.get("match") or {}
        rows = await _rows(ctx, match, _item_limit(ctx))
        if (args.get("sort") or "name") == "mtime":
            rows.sort(key=lambda row: (row["modified_at"] or 0, row["key"]))
        elif args.get("sort") not in (None, "name", "taken"):
            raise ToolError("参数 sort 不正确")
        start = _int(args, "start", 1, 0, 10**9)
        restart = _str(args, "restart_by", limit=200)
        if "{n" in restart:
            raise ToolError("restart_by 不能包含 {n}")
        pattern = _regex(_str(match, "regex", limit=100)) if isinstance(match, dict) and match.get("regex") else None
        special = used(template, restart)
        facts, dates = await load_facts(ctx, rows, special | ({"taken"} if args.get("sort") == "taken" else set()))
        if args.get("sort") == "taken":
            rows.sort(key=lambda row: (facts[row["key"]].get("taken") or datetime.max, row["key"]))
        # 标题里常带点号，不能靠新名称里有没有点来判断扩展名还在不在。
        if special and not args.get("drop_ext") and not re.search(r"\{(?:ext|name)\}|\.[A-Za-z0-9]{1,10}$", template):
            raise ToolError("模板会去掉原扩展名，请在末尾加 {ext}；用户明确要求去掉扩展名时设置 drop_ext=true")
        plan, counters = [], {}
        for row in rows:
            groups = pattern.search(_name_of(row["key"])).groups() if pattern else ()
            # 缺少信息而跳过的文件不占序号。
            try:
                group = render_name(restart, row, 0, groups, facts[row["key"]], ctx.moment) if restart else ""
                name = render_name(template, row, start + counters.get(group, 0), groups, facts[row["key"]], ctx.moment)
            except MissingValue as exc:
                skipped.append({"path": ctx.display(row["key"]), "reason": reason(facts[row["key"]], exc)})
                continue
            counters[group] = counters.get(group, 0) + 1
            plan.append((row, _check_name(name.strip().strip("/"))))
        # 模板常写成 app-{stem}：新名称丢了扩展名，用户极少想要这样。先拒绝，让模型改模板，而不是生成一张错误的卡片。
        if not args.get("drop_ext"):
            lost = next(((row, name) for row, name in plan if not row["key"].endswith("/") and "." in _name_of(row["key"]).lstrip(".")
                         and "." not in name.lstrip(".")), None)
            if lost:
                raise ToolError(f"模板会去掉原扩展名（如 {_name_of(lost[0]['key'])} → {lost[1]}）。保留扩展名请在模板末尾加 {{ext}}，"
                                "例如 app-{1}{ext}（配合 match.regex 分组）；用户明确要求去掉扩展名时设置 drop_ext=true")
    folders = sorted(row["key"] for row, _ in plan if row["key"].endswith("/"))
    for row, name in plan:
        source = row["key"]
        folder = source.endswith("/")
        if any(source != other and source.startswith(other) for other in folders):
            skipped.append({"path": ctx.display(source), "reason": "上级文件夹也在改名，请分两次进行"})
            continue
        target = _parent_of(source) + name + ("/" if folder else "")
        if target == source:
            settled.append(ctx.display(source))
            continue
        ctx.valid_key(target)
        claimed = targets.claim(target)
        if claimed is None:
            skipped.append({"path": ctx.display(source), "reason": f"{name} 已存在"})
            continue
        items.append({**_move_item(row), "to": claimed})
    folders_count = sum(1 for item in items if item["folder"])
    noun = "个文件夹" if folders_count == len(items) else "个文件" if not folders_count else "项"
    output = await _propose(ctx, "rename", items, skipped=skipped, settled=settled, sample=_arrow(ctx),
                            summary=f"重命名 {len(items)} {noun}" + _date_note(dates) + (f"，{len(skipped)} 项将跳过" if skipped else ""))
    return _explain(output, skipped, dates)


def _date_note(dates: dict) -> str:
    return f"（{dates['filename']} 个按文件名里的日期）" if dates.get("filename") else ""


def _explain(output: ToolOutput, skipped: list[dict], dates: dict) -> ToolOutput:
    """按原因汇总跳过的文件，模型据此告诉用户缺什么、怎么补。"""
    if skipped:
        output.result["skipped_reasons"] = dict(Counter(entry["reason"] for entry in skipped).most_common(5))
    if dates:
        output.result["taken_from"] = dates
    return output


# ---------- 移动与整理 ----------

def _source_rows(ctx: ToolContext, paths: object) -> tuple[list, list]:
    """把路径列表解析成对象行：文件按键精确匹配，文件夹（以 / 结尾或存在同名前缀）作为整体。"""
    if not isinstance(paths, list) or not 1 <= len(paths) <= _item_limit(ctx):
        raise ToolError(f"参数 paths/sources 需要 1–{_item_limit(ctx)} 个路径")
    rows, missing = [], []
    for value in paths:
        key = ctx.resolve(value)
        if not key:
            raise ToolError("不能对整个空间整体操作，请指定具体的文件或文件夹")
        if key == ctx.scope_root:
            raise ToolError("不能对作用域根目录本身操作，请指定其中的文件或文件夹")
        row = None if key.endswith("/") else ctx.db.execute("SELECT * FROM objects WHERE bucket_id=? AND key=?",
                                                           (ctx.bucket_id, key)).fetchone()
        if row is not None:
            rows.append(row)
            continue
        folder = key if key.endswith("/") else key + "/"
        exists = ctx.db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key>=? AND key<? LIMIT 1",
                                (ctx.bucket_id, folder, folder + END)).fetchone()
        if exists is None:
            missing.append({"path": ctx.display(key), "reason": "不存在"})
            continue
        rows.append(_folder_row(ctx, folder, limit=_item_limit(ctx)))
    return rows, missing


@tool("propose_move", "移动", "write", "write",
      "生成把文件或文件夹移动到目标目录的操作；审批模式等待确认，完全访问下自动执行。sources 与 match 二选一；不能把文件夹移入它自己的子目录。",
      {"sources": {"type": "array", "items": {"type": "string"}, "description": "要移动的文件或文件夹路径（上限为单个操作条目数）"},
       "match": MATCH, "target": {"type": "string", "description": "目标目录，不存在时自动创建，无需先新建"}, "conflict": CONFLICT},
      ("target",))
async def propose_move(ctx: ToolContext, args: dict) -> ToolOutput:
    target_dir = ctx.resolve(_str(args, "target", limit=1024) or None, directory=True)
    targets = Targets(ctx, args.get("conflict") or "skip")
    if bool(args.get("sources")) == bool(args.get("match")):
        raise ToolError("请在 sources 与 match 中二选一")
    if args.get("sources"):
        rows, skipped = _source_rows(ctx, args["sources"])
    else:
        rows, skipped = await _rows(ctx, args["match"], _item_limit(ctx)), []
    items, settled = [], []
    for row in rows:
        source = row["key"]
        if source.endswith("/") and target_dir.startswith(source):
            skipped.append({"path": ctx.display(source), "reason": "不能移入它自己的子目录"})
            continue
        if _parent_of(source) == target_dir:
            settled.append(ctx.display(source))
            continue
        target = target_dir + _name_of(source) + ("/" if source.endswith("/") else "")
        ctx.valid_key(target)
        claimed = targets.claim(target)
        if claimed is None:
            skipped.append({"path": ctx.display(source), "reason": "目标已存在同名项目"})
            continue
        items.append({**_move_item(row), "to": claimed})
    size = sum(item["size"] for item in items)
    return await _propose(ctx, "move", items, skipped=skipped, settled=settled, sample=_arrow(ctx),
                          summary=f"移动 {len(items)} 项（{_fmt(size)}）到 {ctx.display(target_dir)}"
                          + (f"，{len(skipped)} 项将跳过" if skipped else ""))


@tool("propose_copy", "复制", "write", "write",
      "生成把文件或文件夹复制到目标目录的操作（服务端引用同一份数据，不重新上传，计入配额）；审批模式等待确认，完全访问下自动执行。"
      "sources 与 match 二选一；文件夹连同其中全部内容一起复制；目标已有同名时默认自动加 (1)(2)。不能复制到文件夹自身里面。",
      {"sources": {"type": "array", "items": {"type": "string"}, "description": "要复制的文件或文件夹路径（上限为单个操作条目数）"},
       "match": MATCH, "target": {"type": "string", "description": "目标目录，不存在时自动创建，无需先新建"},
       "conflict": {**CONFLICT, "description": "目标重名时：suffix 自动加 (1)(2)（默认），skip 跳过"}},
      ("target",))
async def propose_copy(ctx: ToolContext, args: dict) -> ToolOutput:
    target_dir = ctx.resolve(_str(args, "target", limit=1024) or None, directory=True)
    targets = Targets(ctx, args.get("conflict") or "suffix")
    if bool(args.get("sources")) == bool(args.get("match")):
        raise ToolError("请在 sources 与 match 中二选一")
    if args.get("sources"):
        rows, skipped = _source_rows(ctx, args["sources"])
    else:
        rows, skipped = await _rows(ctx, args["match"], _item_limit(ctx)), []
    folders = sorted(row["key"] for row in rows if row["key"].endswith("/"))
    items = []
    for row in rows:
        source = row["key"]
        # 同时选中文件夹和其中的文件时只复制文件夹。
        if any(source != folder and source.startswith(folder) for folder in folders):
            continue
        if source.endswith("/") and target_dir.startswith(source):
            skipped.append({"path": ctx.display(source), "reason": "不能复制到它自己里面"})
            continue
        target = target_dir + _name_of(source) + ("/" if source.endswith("/") else "")
        ctx.valid_key(target)
        claimed = targets.claim(target)
        if claimed is None:
            skipped.append({"path": ctx.display(source), "reason": "目标已存在同名项目"})
            continue
        items.append({**_move_item(row), "to": claimed})
    size = sum(item["size"] for item in items)
    return await _propose(ctx, "copy", items, skipped=skipped, sample=_arrow(ctx),
                          summary=f"复制 {len(items)} 项（{_fmt(size)}）到 {ctx.display(target_dir)}"
                          + (f"，{len(skipped)} 项将跳过" if skipped else ""))


@tool("propose_extract", "解压", "write", "write",
      "生成在线解压压缩包的操作（服务端边读边解压，支持 ZIP、7z 和 RAR 单包、TAR、.tar.gz/.tgz、.tar.bz2、.tar.xz 与单个 .gz/.bz2/.xz）。"
      "destination 省略时解压到压缩包所在目录下与压缩包同名的文件夹。加密压缩包请在文件页用「解压」输入密码，7z 和 RAR 分卷请在文件列表选齐后解压。"
      "conflict：rename 保留两者（默认）、skip 跳过、overwrite 覆盖；keep_archive=false 时全部成功后把压缩包移入回收站。",
      {"paths": {"type": "array", "items": {"type": "string"}, "description": "压缩包路径（最多 20 个）"},
       "destination": {"type": "string", "description": "解压到的目录；省略时为压缩包同名文件夹"},
       "conflict": {"type": "string", "enum": ["rename", "skip", "overwrite"]},
       "keep_archive": {"type": "boolean", "description": "是否保留压缩包，默认 true"}}, ("paths",))
async def propose_extract(ctx: ToolContext, args: dict) -> ToolOutput:
    paths = args.get("paths")
    if not isinstance(paths, list) or not 1 <= len(paths) <= 20:
        raise ToolError("参数 paths 需要 1–20 个压缩包路径")
    conflict = args.get("conflict") or "rename"
    if conflict not in ("rename", "skip", "overwrite"):
        raise ToolError("参数 conflict 不正确：可选 rename、skip 或 overwrite")
    keep = args.get("keep_archive", True)
    if not isinstance(keep, bool):
        raise ToolError("参数 keep_archive 必须是布尔值")
    chosen = _str(args, "destination", limit=1024)
    destination = ctx.resolve(chosen, directory=True) if chosen else None
    items, skipped = [], []
    for value in dict.fromkeys(paths):
        key = ctx.resolve(value)
        name = _name_of(key)
        if SEVEN_ZIP_VOLUME.fullmatch(name) or has_rar_volume_suffix(name):
            skipped.append({"path": ctx.display(key), "reason": "请在文件列表选齐所有分卷后解压"})
            continue
        if UNSUPPORTED.search(name):
            skipped.append({"path": ctx.display(key), "reason": "暂不支持这种压缩格式"})
            continue
        if not ARCHIVE_TYPES.search(name):
            skipped.append({"path": ctx.display(key), "reason": "不是支持的压缩包"})
            continue
        row = ctx.db.execute("SELECT size, etag FROM objects WHERE bucket_id=? AND key=?", (ctx.bucket_id, key)).fetchone()
        if row is None:
            skipped.append({"path": ctx.display(key), "reason": "文件不存在"})
            continue
        folder = destination or _parent_of(key) + ARCHIVE_TYPES.sub("", name).rstrip(". ") + "/"
        if folder.startswith(key + "/"):
            skipped.append({"path": ctx.display(key), "reason": "不能解压到压缩包自身的位置"})
            continue
        ctx.valid_key(folder)
        items.append({"path": key, "etag": row["etag"], "size": int(row["size"] or 0), "destination": folder,
                      "conflict": conflict, "keep_archive": keep})
    return await _propose(ctx, "extract", items, skipped=skipped,
                          sample=lambda item: f"{ctx.display(item['path'])} → {ctx.display(item['destination'])}",
                          summary=f"解压 {len(items)} 个压缩包" + ("" if keep else "，完成后把压缩包移入回收站"))


@tool("propose_compress", "压缩", "write", "write",
      "生成把文件与文件夹打包成一个 ZIP 保存到网盘的操作（服务端边读边压缩，不改动原文件）。name 是压缩包名称（自动补 .zip），"
      "target 为保存目录，默认是第一项所在的目录，不能放在要压缩的文件夹里面；同名时自动改名。compression：deflate 压缩（默认）、store 只打包。",
      {"sources": {"type": "array", "items": {"type": "string"}, "description": "要压缩的文件或文件夹路径（最多 200 项）"},
       "name": {"type": "string", "description": "压缩包名称，如 旅行照片.zip"},
       "target": {"type": "string", "description": "保存到的目录"},
       "compression": {"type": "string", "enum": ["deflate", "store"]}}, ("sources", "name"))
async def propose_compress(ctx: ToolContext, args: dict) -> ToolOutput:
    sources = args.get("sources")
    if not isinstance(sources, list) or not 1 <= len(sources) <= 200:
        raise ToolError("参数 sources 需要 1–200 个路径")
    rows, skipped = _source_rows(ctx, sources)
    roots = [row["key"] for row in rows]
    roots = [key for key in dict.fromkeys(roots) if not any(key != other and other.endswith("/") and key.startswith(other) for other in roots)]
    if not roots:
        raise ToolError("没有可以压缩的文件或文件夹")
    name = _check_name(_str(args, "name", limit=255).strip())
    if not name.lower().endswith(".zip"):
        name += ".zip"
    chosen = _str(args, "target", limit=1024)
    folder = ctx.resolve(chosen, directory=True) if chosen else _parent_of(roots[0])
    if any(root.endswith("/") and folder.startswith(root) for root in roots):
        raise ToolError("压缩包不能保存到要压缩的文件夹里面")
    target = ctx.valid_key(folder + name)
    compression = args.get("compression") or "deflate"
    if compression not in ("deflate", "store"):
        raise ToolError("参数 compression 不正确：可选 deflate 或 store")
    size = sum(int(row["size"] or 0) for row in rows if row["key"] in roots)
    item = {"path": target, "sources": roots, "size": size, "deflate": compression == "deflate"}
    return await _propose(ctx, "compress", [item], skipped=skipped,
                          sample=lambda value: f"{len(value['sources'])} 项 → {ctx.display(value['path'])}",
                          summary=f"把 {len(roots)} 项（{_fmt(size)}）压缩为 {ctx.display(target)}")


@tool("propose_organize", "整理文件", "write", "write",
      "按规则把目录中的文件归类到子文件夹；审批模式等待确认，完全访问下自动执行。by：kind 按类型（图片、视频…）、ext 按扩展名、"
      "year 按修改年份、month 按修改年月（YYYY-MM）、mapping 按扩展名映射到指定文件夹（mapping 形如 {\"jpg\":\"照片\",\"*\":\"其他\"}，"
      "没有 * 时未映射的文件保持不动）、template 按 folder 模板放进一级或多级文件夹。target 为放置子文件夹的目录，默认就是 path。\n"
      "缺少媒体信息的文件较多时，先用 propose_media_assets 补全。",
      {"path": PATH, "by": {"type": "string", "enum": ["kind", "ext", "year", "month", "mapping", "template"]},
       "folder": {"type": "string", "description": "文件夹模板，用 / 分级，如照片 {taken:%Y}/{taken:%m}、歌曲 {artist}/{album}"},
       "rename": {"type": "string", "description": "可选，同时按模板改文件名（不支持 {n}），如 {track:02} {title}{ext}"},
       "mapping": {"type": "object", "additionalProperties": {"type": "string"}, "description": "扩展名 → 文件夹名"},
       "target": {"type": "string", "description": "放置子文件夹的目录，默认与 path 相同"},
       "recursive": {"type": "boolean", "description": "是否包含子目录中的文件，默认 false"},
       "kind": KIND, "conflict": CONFLICT}, ("by",), timeout=180, guide=GUIDE)
async def propose_organize(ctx: ToolContext, args: dict) -> ToolOutput:
    by = args.get("by")
    if by not in ("kind", "ext", "year", "month", "mapping", "template"):
        raise ToolError("参数 by 不正确")
    layout, naming = _str(args, "folder", limit=300).strip("/"), _str(args, "rename", limit=300)
    if (by == "template") != bool(layout) or naming and by != "template":
        raise ToolError("by=template 时需要 folder；folder 与 rename 只用于 by=template")
    if naming and not re.search(r"\{(?:ext|name)\}", naming):
        raise ToolError("rename 会去掉原扩展名，请在末尾加 {ext}")
    if any("{" in VARIABLE.sub("", part) for part in layout.split("/")):
        raise ToolError("folder 模板的变量写法不正确：一个变量内不能有 /，按年月分级请写 {taken:%Y}/{taken:%m}")
    path = ctx.resolve(args.get("path"), directory=True)
    base = ctx.resolve(_str(args, "target", limit=1024) or args.get("path"), directory=True)
    mapping = args.get("mapping") or {}
    if by == "mapping":
        if not isinstance(mapping, dict) or not 1 <= len(mapping) <= _item_limit(ctx):
            raise ToolError(f"参数 mapping 需要 1–{_item_limit(ctx)} 项")
        mapping = {str(key).lower().lstrip("."): _check_name(str(value).strip().strip("/")) for key, value in mapping.items()}
    rows = await _rows(ctx, {"path": ctx.display(path), "recursive": bool(args.get("recursive")),
                             **({"kind": args["kind"]} if args.get("kind") else {})}, _item_limit(ctx))
    targets = Targets(ctx, args.get("conflict") or "skip")
    items, skipped, settled, folders = [], [], [], set()
    facts, dates = await load_facts(ctx, rows, used(layout, naming))
    for row in rows:
        name = _name_of(row["key"])
        ext = name.rsplit(".", 1)[-1].lower() if "." in name.strip(".") else ""
        if by == "kind":
            group = KIND_LABELS.get(kind_of(row["key"], row["content_type"]) or "", "其他")
        elif by == "ext":
            group = ext.upper() if ext else "无扩展名"
        elif by == "year":
            group = ctx.moment(row["modified_at"]).strftime("%Y")
        elif by == "month":
            group = ctx.moment(row["modified_at"]).strftime("%Y-%m")
        elif by == "template":
            try:
                parts = [render_name(part, row, None, (), facts[row["key"]], ctx.moment).strip().rstrip(".") for part in layout.split("/")]
                if naming:
                    name = _check_name(render_name(naming, row, None, (), facts[row["key"]], ctx.moment).strip())
            except MissingValue as exc:
                skipped.append({"path": ctx.display(row["key"]), "reason": reason(facts[row["key"]], exc)})
                continue
            group = "/".join(_check_name(part) for part in parts if part)
            if not group:
                skipped.append({"path": ctx.display(row["key"]), "reason": "文件夹名称为空"})
                continue
        else:
            group = mapping.get(ext) or mapping.get("*")
            if not group:
                continue
        folder = base + group + "/"
        target = folder + name
        if target == row["key"]:
            settled.append(ctx.display(row["key"]))
            continue
        ctx.valid_key(target)
        claimed = targets.claim(target)
        if claimed is None:
            skipped.append({"path": ctx.display(row["key"]), "reason": "目标已存在同名文件"})
            continue
        folders.add(group)
        items.append({**_move_item(row), "to": claimed})
    size = sum(item["size"] for item in items)
    output = await _propose(ctx, "organize", items, skipped=skipped, settled=settled, sample=_arrow(ctx), options={"by": by, "folders": sorted(folders)[:50]},
                            summary=f"把 {len(items)} 个文件（{_fmt(size)}）归类到 {len(folders)} 个文件夹" + ("并改名" if naming else "")
                            + _date_note(dates) + (f"，{len(skipped)} 项{'重名' if by != 'template' else ''}将跳过" if skipped else ""))
    return _explain(output, skipped, dates)


# ---------- 新建、回收站、公开链接 ----------

@tool("propose_create_folders", "新建文件夹", "write", "write", "生成新建一个或多个文件夹的待确认操作（上限为单个操作条目数）。只用于用户要的空文件夹；移动、复制或整理到新目录时目标会自动创建，不要先单独新建（会多一次确认）。",
      {"paths": {"type": "array", "items": {"type": "string"}, "description": "文件夹路径"}}, ("paths",))
async def propose_create_folders(ctx: ToolContext, args: dict) -> ToolOutput:
    paths = args.get("paths")
    if not isinstance(paths, list) or not 1 <= len(paths) <= _item_limit(ctx):
        raise ToolError(f"参数 paths 需要 1–{_item_limit(ctx)} 个路径")
    items, skipped, seen = [], [], set()
    for value in paths:
        key = ctx.valid_key(ctx.resolve(value, directory=True))
        if not key or key == ctx.scope_root or key in seen:
            continue
        seen.add(key)
        if ctx.db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key>=? AND key<? LIMIT 1",
                          (ctx.bucket_id, key, key + END)).fetchone():
            skipped.append({"path": ctx.display(key), "reason": "已存在"})
            continue
        items.append({"path": key})
    return await _propose(ctx, "mkdir", items, skipped=skipped, sample=lambda item: ctx.display(item["path"]),
                          summary=f"新建 {len(items)} 个文件夹")


@tool("propose_trash", "移入回收站", "write", "write",
      "生成把文件或文件夹移入回收站的待确认操作（可从回收站恢复，30 天后自动清除）。paths 与 match 二选一；按大小、修改时间等条件删除时用 match 写条件，不要从查询结果里逐个抄路径。"
      "用户要求删除空目录时必须设置 only_empty=true：服务端会跳过任何含文件的文件夹和所有文件，执行前再核对一次。"
      "结果中的 nonempty_folders 表示其中含文件的文件夹数，与用户意图不符时不要继续，应重新生成。",
      {"paths": {"type": "array", "items": {"type": "string"}, "description": "文件或文件夹路径（上限为单个操作条目数）"}, "match": MATCH,
       "only_empty": {"type": "boolean", "description": "只删除空目录（没有任何文件的文件夹），其余条目跳过"}})
async def propose_trash(ctx: ToolContext, args: dict) -> ToolOutput:
    if bool(args.get("paths")) == bool(args.get("match")):
        raise ToolError("请在 paths 与 match 中二选一")
    only_empty = args.get("only_empty") is True
    if only_empty and not args.get("paths"):
        raise ToolError("only_empty 需要配合 paths 使用：先调用 find_empty_folders，再把结果传入 paths")
    if args.get("paths"):
        rows, skipped = _source_rows(ctx, args["paths"])
    else:
        rows, skipped = await _rows(ctx, args["match"], _item_limit(ctx)), []
    # 同时选中文件夹和其中的文件时只保留文件夹。
    folders = sorted(row["key"] for row in rows if row["key"].endswith("/"))
    items, seen, files_total, nonempty = [], set(), 0, 0
    for row in rows:
        key = row["key"]
        if key in seen or any(key != folder and key.startswith(folder) for folder in folders):
            continue
        seen.add(key)
        folder = key.endswith("/")
        files = await _thread(ctx, lambda: folder_files(ctx.db, ctx.bucket_id, key)) if folder else None
        if only_empty and not folder:
            skipped.append({"path": ctx.display(key), "reason": "不是文件夹"})
            continue
        if only_empty and files:
            skipped.append({"path": ctx.display(key), "reason": f"不是空目录（含 {files} 个文件）"})
            continue
        if files:
            files_total += files
            nonempty += 1
        item = {"path": key, "folder": folder, "etag": row["etag"], "modified_at": row["modified_at"],
                "directory_version": row.get("directory_version") if isinstance(row, dict) else None,
                "size": int(row["size"] or 0)}
        if folder:
            item["files"] = files
        if only_empty:
            item["only_empty"] = True
        items.append(item)
    size = sum(item["size"] for item in items)
    if only_empty:
        summary = f"把 {len(items)} 个空目录移入回收站"
    elif nonempty:
        summary = f"把 {len(items)} 项（{_fmt(size)}）移入回收站，其中 {nonempty} 个文件夹含 {files_total} 个文件"
    else:
        summary = f"把 {len(items)} 项（{_fmt(size)}）移入回收站"
    output = await _propose(ctx, "trash", items, skipped=skipped, sample=lambda item: ctx.display(item["path"]), summary=summary,
                            options={"only_empty": only_empty, "files": files_total, "nonempty": nonempty})
    output.result["nonempty_folders"] = nonempty
    output.result["files_in_folders"] = files_total
    if skipped:
        output.result["skipped"] = len(skipped)
        output.result["skipped_samples"] = skipped[:10]
    return output


def _trash_rows(ctx: ToolContext, ids: object, prefix: str | None, *, limit: int) -> list:
    where = [f"bucket_id=? AND {ctx.hide('original_path')} AND original_path>=? AND original_path<?"]
    params: list = [ctx.bucket_id, ctx.scope_root, ctx.scope_root + END]
    if ids is not None:
        if not isinstance(ids, list) or not 1 <= len(ids) <= _item_limit(ctx) or not all(isinstance(item, str) for item in ids):
            raise ToolError(f"参数 ids 需要 1–{_item_limit(ctx)} 个回收站条目 ID（来自 list_trash）")
        where.append(f"id IN ({','.join('?' * len(ids))})")
        params += ids
    if prefix:
        where.append("original_path>=? AND original_path<?")
        params += [prefix, prefix + END]
    return ctx.db.execute(f"SELECT * FROM trash WHERE {' AND '.join(where)} ORDER BY deleted_at DESC LIMIT ?",
                          (*params, limit + 1)).fetchall()


@tool("propose_restore", "从回收站恢复", "write", "write",
      "生成从回收站恢复条目的待确认操作；恢复到原位置，原位置已有同名项目时自动改名保留两者。ids（来自 list_trash）"
      "与 original_prefix（按原路径所在目录）二选一。只能恢复原路径在当前作用域内的条目。",
      {"ids": {"type": "array", "items": {"type": "string"}}, "original_prefix": {"type": "string", "description": "原路径所在目录"}, "area": AREA})
async def propose_restore(ctx: ToolContext, args: dict) -> ToolOutput:
    ids, prefix_arg = args.get("ids"), _str(args, "original_prefix", limit=1024)
    if bool(ids) == bool(prefix_arg):
        raise ToolError("请在 ids 与 original_prefix 中二选一")
    prefix = ctx.resolve(prefix_arg, directory=True) if prefix_arg else None
    limit = _item_limit(ctx)
    rows = await _thread(ctx, lambda: _trash_rows(ctx, ids or None, prefix, limit=limit))
    if len(rows) > limit:
        raise ToolError(f"匹配超过 {limit} 项，请缩小范围")
    items = [{"id": row["id"], "path": row["original_path"], "size": int(row["size"] or 0), "folder": bool(row["is_folder"])}
             for row in rows]
    return await _propose(ctx, "restore", items, skipped=[], sample=lambda item: ctx.display(item["path"]),
                          summary=f"从回收站恢复 {len(items)} 项（{_fmt(sum(i['size'] for i in items))}）")


@tool("propose_purge_trash", "清空回收站", "write", "danger",
      "生成彻底删除回收站条目的待确认操作，不可恢复。ids（来自 list_trash）或 all=true（原路径在当前作用域内的全部条目）。"
      "提议前必须先告诉用户数量和不可恢复的后果。",
      {"ids": {"type": "array", "items": {"type": "string"}}, "all": {"type": "boolean"}, "area": AREA})
async def propose_purge_trash(ctx: ToolContext, args: dict) -> ToolOutput:
    ids, everything = args.get("ids"), args.get("all") is True
    if bool(ids) == everything:
        raise ToolError("请在 ids 与 all=true 中二选一")
    limit = _item_limit(ctx)
    rows = await _thread(ctx, lambda: _trash_rows(ctx, ids or None, None, limit=limit))
    if len(rows) > limit:
        raise ToolError(f"回收站中超过 {limit} 项，请分批处理")
    items = [{"id": row["id"], "path": row["original_path"], "size": int(row["size"] or 0), "folder": bool(row["is_folder"])}
             for row in rows]
    return await _propose(ctx, "purge", items, skipped=[], danger=True, sample=lambda item: ctx.display(item["path"]),
                          summary=f"彻底删除回收站中的 {len(items)} 项（{_fmt(sum(i['size'] for i in items))}），不可恢复")


@tool("propose_unshare", "取消公开", "write", "write",
      "生成取消公开链接的待确认操作（只能收回，不能创建公开链接）。取消后原链接立即失效，重新公开会得到新链接。",
      {"paths": {"type": "array", "items": {"type": "string"}, "description": "已公开的文件或文件夹路径（上限为单个操作条目数）"}}, ("paths",))
async def propose_unshare(ctx: ToolContext, args: dict) -> ToolOutput:
    paths = args.get("paths")
    if not isinstance(paths, list) or not 1 <= len(paths) <= _item_limit(ctx):
        raise ToolError(f"参数 paths 需要 1–{_item_limit(ctx)} 个路径")
    items, skipped = [], []
    for value in paths:
        key = ctx.resolve(value)
        row = ctx.db.execute("SELECT key, public_token FROM objects WHERE bucket_id=? AND (key=? OR key=?) ORDER BY key DESC LIMIT 1",
                             (ctx.bucket_id, key.rstrip("/") + "/", key)).fetchone() if key else None
        if row is None or row["public_token"] is None:
            skipped.append({"path": ctx.display(key), "reason": "不是公开状态"})
            continue
        items.append({"path": row["key"]})
    return await _propose(ctx, "unshare", items, skipped=skipped, sample=lambda item: ctx.display(item["path"]),
                          summary=f"取消 {len(items)} 个公开链接")


@tool("propose_save_attachment", "保存附件", "write", "write",
      "将生成、编辑的图片或用户上传的附件另存为 Tessera 普通文件。未指定目录时省略 target，保存到当前会话目录。重名自动改名。",
      {"items": {"type": "array", "description": "要保存的附件（最多 10 项，latest_images 按一项算，合计最多 90 张）", "items": {"type": "object", "properties": {
          "attachment": {"type": "string", "description": "latest_image 表示最近一张绘图，latest_images 表示最近一轮全部绘图，也可指定「附件:名称」"},
          "target": {"type": "string", "description": "可选。用户指定的文件夹（以 / 结尾）、完整路径或新文件名。省略时沿用原名和会话目录"}},
          "required": ["attachment"]}}}, ("items",), after=frozenset({"image_generation"}))
async def propose_save_attachment(ctx: ToolContext, args: dict) -> ToolOutput:
    entries = args.get("items")
    if not isinstance(entries, list) or not 1 <= len(entries) <= 10:
        raise ToolError("参数 items 需要 1–10 项")
    items, skipped, seen = [], [], set()
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("attachment"), str):
            raise ToolError("每项需要指定附件")
        reference = entry["attachment"].strip()
        rows = ctx.attachment_rows(reference)
        if not rows:
            skipped.append({"path": reference, "reason": "附件已不存在"})
            continue
        raw = _str(entry, "target", limit=1024)
        if raw.startswith(PRIVATE_LABEL):
            raise ToolError("对话附件只能保存到普通文件夹")
        target = ctx.resolve(raw, directory=raw.endswith("/")) if raw else ctx.scope_root
        folder = not target or target.endswith("/")
        if len(rows) > 1 and not folder:
            raise ToolError("保存多张图片时请指定文件夹或省略目标目录")
        for row in rows:
            path = ctx.valid_key(target + row["name"] if folder else target)
            if (row["id"], path) in seen:
                continue
            seen.add((row["id"], path))
            if len(items) >= 90:  # 每轮最多 10 次绘图、每次 9 张
                raise ToolError("一次最多保存 90 个附件")
            items.append({"attachment": row["id"], "name": ATTACHMENT_PREFIX + row["name"], "path": path, "size": int(row["size"])})
    return await _propose(ctx, "save_attachment", items, skipped=skipped,
                          sample=lambda item: f"{item['name']} → {ctx.display(item['path'])}", summary=f"保存 {len(items)} 个附件到我的文件")


@tool("propose_share", "公开分享", "write", "write",
      "生成公开分享文件或文件夹的待确认操作；已公开的项目会按新设置调整有效期与密码。确认卡片中用户可以修改有效期，"
      "并在卡片里自行输入访问密码（不要向用户索要密码，也不要把密码写进参数）。执行后链接只显示给用户，你不会拿到链接。"
      "公开分享总是需要用户确认。",
      {"paths": {"type": "array", "items": {"type": "string"}, "description": "文件或文件夹路径（上限为单个操作条目数）"},
       "expires_days": {"type": "integer", "description": "有效天数 1–365，0 或省略表示永久有效"},
       "require_password": {"type": "boolean", "description": "是否建议设置访问密码（由用户在卡片中填写）"}}, ("paths",))
async def propose_share(ctx: ToolContext, args: dict) -> ToolOutput:
    paths = args.get("paths")
    if not isinstance(paths, list) or not 1 <= len(paths) <= _item_limit(ctx):
        raise ToolError(f"参数 paths 需要 1–{_item_limit(ctx)} 个路径")
    days = _int(args, "expires_days", 0, 0, 365)
    require = args.get("require_password") is True
    rows, skipped = _source_rows(ctx, paths)
    items, seen = [], set()
    for row in rows:
        key = row["key"]
        if key in seen:
            continue
        seen.add(key)
        current = ctx.db.execute("SELECT public_token FROM objects WHERE bucket_id=? AND key=?", (ctx.bucket_id, key)).fetchone()
        items.append({"path": key, "folder": key.endswith("/"), "public": bool(current and current["public_token"]),
                      "size": int(row["size"] or 0)})
    already = sum(item["public"] for item in items)
    summary = (f"公开分享 {len(items)} 项" + (f"（其中 {already} 项已公开，将更新设置）" if already else "")
               + (f"，{days} 天后失效" if days else "，永久有效") + ("，建议设置访问密码" if require else ""))
    return await _propose(ctx, "share", items, skipped=skipped, sample=lambda item: ctx.display(item["path"]), summary=summary,
                          options={"expires_days": days or None, "require_password": require})


DOWNLOAD_FILTERS = {"active": ("queued", "running", "interrupted"), "stopped": ("stopped",), "completed": ("completed",),
                    "failed": ("failed",), "finished": ("completed", "failed", "stopped")}


@tool("propose_download_control", "下载任务操作", "write", "write",
      "生成停止、继续、重新下载或删除服务器离线下载任务的操作（完全访问下自动执行）。删除任务只删除任务记录，不会删除已保存的文件。"
      "用 ids 指定任务（上限为单个操作条目数），或用 status 选中某类全部任务，例如删除全部已完成和失败的任务用 status=finished 与 op=delete，"
      "不需要先翻页收集编号。删除与停止不受对话作用域限制；继续和重新下载会写入文件，保存位置需要在作用域内。"
      "默认只操作普通任务；area=private 时只操作私密空间的任务。",
      {"ids": {"type": "array", "items": {"type": "integer"}, "description": "任务 ID（来自 list_downloads）"},
       "status": {"type": "string", "enum": list(DOWNLOAD_FILTERS),
                  "description": "按状态选中全部任务：active 进行中、stopped 已停止、completed 已完成、failed 失败、finished 已完成＋失败＋已停止"},
       "op": {"type": "string", "enum": ["stop", "resume", "restart", "delete"]}, "area": AREA}, ("op",))
async def propose_download_control(ctx: ToolContext, args: dict) -> ToolOutput:
    if ctx.offline is None:
        raise ToolError("离线下载未启用")
    from ..offline.service import LOCAL_ONLY, requires_desktop_download, task_path
    ids, op, status = args.get("ids"), args.get("op"), args.get("status")
    if op not in ("stop", "resume", "restart", "delete"):
        raise ToolError("参数 op 不正确")
    if (ids is None) == (status is None):
        raise ToolError("请提供 ids 或 status 中的一个")
    if status is not None:
        if status not in DOWNLOAD_FILTERS:
            raise ToolError("参数 status 不正确")
        states = DOWNLOAD_FILTERS[status]
        limit = ctx.limits.get("action_items", 10000)
        rows = ctx.db.execute(f"SELECT id, key, status, kind, platform FROM offline_tasks WHERE user_id=? AND status IN ({','.join('?' * len(states))}) "
                              "ORDER BY id DESC LIMIT ?", (ctx.user_id, *states, limit + 1)).fetchall()
        if len(rows) > limit:
            raise ToolError(f"匹配的任务超过单次上限 {limit} 个，请先处理一部分（例如分别处理 completed 与 failed）")
        ids = [row["id"] for row in rows]
        found = {row["id"]: row for row in rows}
    else:
        if not isinstance(ids, list) or not 1 <= len(ids) <= _item_limit(ctx) or not all(isinstance(i, int) and not isinstance(i, bool) for i in ids):
            raise ToolError(f"参数 ids 需要 1–{_item_limit(ctx)} 个任务 ID")
        found = {}
        unique = list(dict.fromkeys(ids))
        for start in range(0, len(unique), 500):
            chunk = unique[start:start + 500]
            found.update((row["id"], row) for row in ctx.db.execute(
                f"SELECT id, key, status, kind, platform FROM offline_tasks WHERE user_id=? AND id IN ({','.join('?' * len(chunk))})", (ctx.user_id, *chunk)))
    items, skipped = [], []
    labels = {"stop": "停止", "resume": "继续", "restart": "重新下载", "delete": "删除"}
    writes = op in ("resume", "restart")
    for task_id in dict.fromkeys(ids):
        row = found.get(task_id)
        if row is None:
            skipped.append({"path": f"任务 #{task_id}", "reason": "任务不存在或已删除"})
            continue
        path = task_path(row["key"])
        if ctx.private != path.startswith(PRIVATE_PREFIX):
            # 普通与私密任务互不可见，不说明原因，避免泄露私密任务的存在。
            skipped.append({"path": f"任务 #{task_id}", "reason": "任务不存在或已删除"})
            continue
        if (writes or ctx.private) and not path.startswith(ctx.scope_root):
            skipped.append({"path": f"任务 #{task_id}", "reason": f"保存位置 {ctx.display(path)} 不在当前作用域内，继续或重新下载需要先扩大作用域"})
            continue
        if writes and requires_desktop_download(row["kind"], row["platform"]):
            skipped.append({"path": f"任务 #{task_id}", "reason": LOCAL_ONLY})
            continue
        if op == "stop" and row["status"] not in ("queued", "running", "interrupted"):
            skipped.append({"path": f"任务 #{task_id}", "reason": "任务没有在进行"})
            continue
        items.append({"id": task_id, "op": op, "path": row["key"], "status": row["status"]})
    if status is not None and not items and not skipped:
        raise ToolError("没有符合条件的下载任务")
    return await _propose(ctx, "download_control", items, skipped=skipped, options={"op": op},
                          sample=lambda item: f"#{item['id']} {ctx.display(task_path(item['path']))}", summary=f"{labels[op]} {len(items)} 个下载任务")


# ---------- 跨区移动（docs/assistant-design.md §24.5.3） ----------



def _normal_folder(value: object) -> str:
    """普通文件区的目标目录（对象键，根目录为空字符串）；系统区一律拒绝。"""
    if not isinstance(value, str) or len(value) > 1024:
        raise ToolError("参数 target 不正确")
    text = value.strip().strip("/")
    if not text:
        return ""
    try:
        return normalize_user_path(text, directory=True)
    except PermissionError as exc:
        raise ToolError("目标不能是系统保留区域") from exc
    except ValueError as exc:
        raise ToolError(f"目标目录 {value} 不合法") from exc


def _cross_items(ctx: ToolContext, paths: object) -> tuple[list, list]:
    if not isinstance(paths, list) or not 1 <= len(paths) <= _item_limit(ctx):
        raise ToolError(f"参数 paths 需要 1–{_item_limit(ctx)} 个路径")
    rows, skipped = _source_rows(ctx, paths)
    folders = sorted(row["key"] for row in rows if row["key"].endswith("/"))
    items, seen = [], set()
    for row in rows:
        key = row["key"]
        if key in seen or any(key != folder and key.startswith(folder) for folder in folders):
            continue
        seen.add(key)
        items.append({**_move_item(row), "name": _name_of(key)})
    return items, skipped


@tool("propose_move_out", "移出私密空间", "write", "write",
      "生成把私密空间中的文件或文件夹移到普通文件目录的待确认操作。移出后不再受私密空间保护，所以只在用户明确要求时使用；"
      "用户确认时需要重新验证身份，执行后不能撤销。"
      "paths 为私密空间中的路径（「私密:/…」，上限为单个操作条目数），target 为普通文件区的目录（如 /文档/；/ 表示根目录），用户可以在卡片上改选。",
      {"paths": {"type": "array", "items": {"type": "string"}, "description": "私密空间中的文件或文件夹路径（上限为单个操作条目数）"},
       "target": {"type": "string", "description": "普通文件区的目标目录"}}, ("paths", "target"), area="private", area_skip=("target",))
async def propose_move_out(ctx: ToolContext, args: dict) -> ToolOutput:
    if not ctx.private:
        raise ToolError("paths 需要是私密空间中的路径（以「私密:/」开头）")
    target = _normal_folder(args.get("target"))
    items, skipped = _cross_items(ctx, args.get("paths"))
    size = sum(item["size"] for item in items)
    return await _propose(ctx, "move_out", items, skipped=skipped, sample=lambda item: ctx.display(item["from"]),
                          options={"target": target},
                          summary=f"把 {len(items)} 项（{_fmt(size)}）移出私密空间到 /{target}，需要你重新验证身份")


@tool("propose_move_to_private", "移入私密空间", "write", "write",
      "生成把普通文件或文件夹移入私密空间的待确认操作（上限为单个操作条目数）。target 可选，为私密空间中的目录（「私密:/…」）；"
      "省略时由用户在卡片上选择。确认时需要私密空间处于解锁状态。移入后公开链接会被取消。",
      {"paths": {"type": "array", "items": {"type": "string"}, "description": "作用域内的文件或文件夹路径（上限为单个操作条目数）"},
       "target": {"type": "string", "description": "可选，私密空间中的目标目录，如 私密:/相册/"}}, ("paths",), area="normal", area_skip=("target",))
async def propose_move_to_private(ctx: ToolContext, args: dict) -> ToolOutput:
    options = {}
    target = _str(args, "target", limit=1024)
    if target:
        # 目标只作为卡片上的默认选择；用户确认时仍可改选，执行时按当时的授权复核。
        if not target.startswith(PRIVATE_LABEL):
            raise ToolError("target 需要是私密空间中的目录（以「私密:/」开头）")
        relative = target[len(PRIVATE_LABEL):].strip().strip("/")
        try:
            # 与卡片提交的格式一致：相对私密空间根的目录，根目录为空字符串。
            options["target"] = normalize_user_path(relative, directory=True) if relative else ""
        except (PermissionError, ValueError) as exc:
            raise ToolError(f"目标目录 {target} 不合法") from exc
    items, skipped = _cross_items(ctx, args.get("paths"))
    size = sum(item["size"] for item in items)
    where = ctx.display(PRIVATE_PREFIX + options["target"]) if options else "由你在卡片上选择的位置"
    return await _propose(ctx, "move_in", items, skipped=skipped, sample=lambda item: ctx.display(item["from"]), options=options,
                          summary=f"把 {len(items)} 项（{_fmt(size)}）移入私密空间：{where}")
