"""批量改名与归类的命名模板（docs/assistant-design.md §7.3）：文件名、序号、修改时间，以及拍摄时间与媒体信息。

拍摄时间依次取照片的 EXIF、文件名里的日期；媒体信息取文件级元数据（手动修改优先）。缺少的值不猜：跳过这个文件并说明缺什么，
模板写了默认值（{artist|未知歌手}）时用默认值。
"""

from __future__ import annotations

import re
from collections.abc import Callable
from datetime import datetime
from zoneinfo import ZoneInfo

from .. import photo_time
from ..filekinds import kind_of
from .tools import ToolContext, ToolError, _thread

VARIABLE = re.compile(r"\{([a-z0-9_]+)(?::([^{}|]{1,30}))?(?:\|([^{}/\\]{0,40}))?\}")
MEDIA = {"title": "标题", "artist": "歌手", "album": "专辑", "album_artist": "专辑歌手", "track": "曲目编号", "year": "发行年份", "genre": "流派",
         "director": "导演"}
SPECIAL = {"taken": "拍摄时间", **MEDIA}
VALUE_BYTES = 100
# 名称里不能出现、或同步到 Windows 后无法使用的字符换成全角。
_UNSAFE = str.maketrans({"/": "／", "\\": "＼", ":": "：", "*": "＊", "?": "？", '"': "＂", "<": "＜", ">": "＞", "|": "｜"})
# 改名与归类共用的说明，写进系统提示词一次，不在两个工具里重复。
GUIDE = ("- 命名模板（propose_rename 的 template、propose_organize 的 folder 与 rename）还可用：{taken:%Y-%m-%d} 拍摄时间（照片 EXIF，没有时取文件名里的日期），"
         "音视频的 {title} {artist} {album} {album_artist} {track:02} {year} {genre} {director}。缺少某项的文件会跳过并说明，写默认值则不跳过，如 {album|未知专辑}、{year|}。"
         "照片按拍摄时间用 {taken}，不用 {mtime}；归类要同时改名时用 propose_organize 一次完成。")


class MissingValue(ToolError):
    """这个文件缺少模板需要的值。"""


def used(*templates: str) -> set[str]:
    """模板里用到的拍摄时间与媒体信息变量。"""
    return {match[1] for template in templates for match in VARIABLE.finditer(template or "")} & set(SPECIAL)


def clean(value: object) -> str:
    """把标签内容变成可以放进名称的文字：多位歌手的「 / 」改为顿号，去掉控制字符，过长时截断。"""
    text = re.sub(r"\s+/\s+", "、", str(value or ""))
    text = re.sub(r"\s+", " ", re.sub(r"[\x00-\x1f\x7f]", " ", text)).translate(_UNSAFE).strip()
    return text.encode()[:VALUE_BYTES].decode(errors="ignore").strip()


def tidy(name: str) -> str:
    """默认值为空的变量会留下空括号和多余的连接符，整理掉。"""
    name = re.sub(r"\(\s*\)|\[\s*\]|（\s*）|【\s*】", "", name)
    name = re.sub(r"^[\s\-_]+(?=\S)", "", re.sub(r"\s{2,}", " ", name))
    return re.sub(r"[\s\-_]+(?=\.[A-Za-z0-9]{1,10}$|$)", "", name)


def _moment(value: datetime, spec: str | None, name: str) -> str:
    if spec and not re.fullmatch(r"[%A-Za-z0-9 _.\-]+", spec):
        raise ToolError(f"{name} 的格式只能包含 %Y %m %d %H %M %S 与 - _ . 空格")
    return value.strftime(spec or "%Y-%m-%d")


def _special(var: str, spec: str | None, facts: dict) -> str:
    value = facts.get(var)
    if var == "taken":
        return _moment(value, spec, "taken") if value else ""
    if var == "track":
        match = re.match(r"\s*(\d{1,4})", str(value or ""))
        if not match or not int(match[1]):
            return ""
        try:
            return format(int(match[1]), spec or "")
        except ValueError as exc:
            raise ToolError(f"模板变量 {{track:{spec}}} 的格式不正确，示例 {{track:02}}") from exc
    if spec:
        raise ToolError(f"模板变量 {{{var}}} 不支持格式")
    if var == "year":
        match = re.match(r"\s*(\d{4})", str(value or ""))
        return match[1] if match else ""
    return clean(value)


def render_name(template: str, row, n: int | None, groups: tuple, facts: dict | None = None,
                moment: Callable[[float], datetime] = datetime.fromtimestamp) -> str:
    """按模板生成名称。facts 为这个文件的拍摄时间与媒体信息；不支持这些变量的场合不传。"""
    name = row["key"].rstrip("/").rsplit("/", 1)[-1]
    stem, dot, ext = name.rpartition(".")
    if not dot or not stem:
        stem, ext = name, ""
    parts = row["key"].rstrip("/").split("/")

    def replace(match: re.Match) -> str:
        var, spec, default = match.groups()
        if var in SPECIAL and facts is not None:
            value = _special(var, spec, facts)
            if value or default is not None:
                return value or default
            raise MissingValue(f"缺少{SPECIAL[var]}")
        if var == "n" and n is not None:
            try:
                return format(n, spec or "")
            except ValueError as exc:
                raise ToolError(f"模板变量 {{n:{spec}}} 的格式不正确，示例 {{n:03}}") from exc
        if var == "mtime":
            return _moment(moment(row["modified_at"] or 0), spec, "mtime")
        if spec:
            raise ToolError(f"模板变量 {{{var}}} 不支持格式")
        if var == "name":
            return name
        if var == "stem":
            return stem
        if var == "ext":
            return f".{ext}" if ext else ""
        if var == "parent":
            return (parts[-2] if len(parts) > 1 else "") or default or ""
        if var.isdigit():
            index = int(var)
            if not 1 <= index <= len(groups):
                raise ToolError(f"模板引用了 {{{var}}}，但 match.regex 没有第 {index} 个分组：在 match.regex 里用括号标出要引用的部分，"
                                f"例如 regex 写 IMG_(\\d{{4}})(\\d{{2}})(\\d{{2}})_，模板写 {{1}}-{{2}}-{{3}}{{ext}}；规则能表达时不要改用逐个映射")
            return groups[index - 1] or ""
        known = "name stem ext parent mtime" + (" n 与正则分组 1–9" if n is not None else "") + (f"，以及 {' '.join(SPECIAL)}" if facts is not None else "")
        raise ToolError(f"未知的模板变量 {{{var}}}；可用 {known}")

    result = VARIABLE.sub(replace, template)
    return tidy(result) if any(match[3] == "" for match in VARIABLE.finditer(template)) else result


async def load_facts(ctx: ToolContext, rows: list, names: set[str]) -> tuple[dict[str, dict], dict]:
    """读取模板用到的拍摄时间与媒体信息，返回（对象键 → 值，拍摄时间的来源统计）。旧照片没有记录时补读文件开头。"""
    facts: dict[str, dict] = {row["key"]: {} for row in rows}
    if not names or not rows:
        return facts, {}
    if any(row["key"].endswith("/") for row in rows):
        raise ToolError("拍摄时间与媒体信息变量只用于文件，不能用于文件夹")
    if names & set(MEDIA):
        store = ctx.objects.file_metadata
        idents = {row["metadata_id"]: row["key"] for row in rows if row["metadata_id"]}

        def read():
            keys = list(idents)
            for start in range(0, len(keys), 500):
                part = keys[start:start + 500]
                for item in ctx.db.execute(f"SELECT * FROM file_metadata WHERE id IN ({','.join('?' * len(part))}) AND kind!='other'", part):
                    facts[idents[item["id"]]].update({name: value for name, value in store.fields(item).items() if name in MEDIA})
        await _thread(ctx, read)
    if "taken" not in names:
        return facts, {}
    images = [(row["blob_uuid"], row["content_type"] if (row["content_type"] or "").startswith("image/") else "image/")
              for row in rows if row["blob_uuid"] and kind_of(row["key"], row["content_type"]) == "image"]
    times, failed = await photo_time.taken(ctx.objects, ctx.bucket_id, images, authorize=ctx.authorize)
    zone = ZoneInfo(ctx.environment["timezone"]) if ctx.environment.get("timezone") else None
    counts = {"exif": 0, "filename": 0, "unread": 0}
    for row in rows:
        value = times.get(row["blob_uuid"])
        if value is None and row["blob_uuid"] in failed:
            # 没读到不等于没有拍摄时间：不改用文件名猜，留给下一次。
            counts["unread"] += 1
            facts[row["key"]]["unread"] = True
            continue
        source = "exif" if value else "filename"
        value = value or photo_time.from_name(row["key"].rsplit("/", 1)[-1], zone)
        if value:
            counts[source] += 1
            facts[row["key"]]["taken"] = value
    return facts, {name: count for name, count in counts.items() if count}


def reason(facts: dict, error: MissingValue) -> str:
    return "照片暂时没有读到，请稍后再整理一次" if facts.get("unread") and "拍摄时间" in str(error) else str(error)
