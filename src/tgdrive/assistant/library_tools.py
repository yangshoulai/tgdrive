"""媒体库与歌单工具（docs/assistant-design.md §48）。查询条件与媒体库页面共用 library.query，两边看到的内容一致。

歌单跨文件夹：名称与数量始终可见，歌曲只返回对话作用域内的，其余只给数量。
"""

from __future__ import annotations

from .. import library
from ..filekinds import kind_of
from ..playlists import ITEM_LIMIT, Playlists, clean_name
from .client_tools import SCAN_FILES, _cache_rows
from .tools import CURSOR, LIMIT_ARG, PATH, ToolContext, ToolError, ToolOutput, _cover_condition, _file, _int, _limit, _str, _thread, tool
from .write_tools import _propose

GUIDE = ("- 媒体库与歌单：用户问音乐、专辑、歌手、相册、影视、书籍或收藏的文件时用 browse_library；问歌单时用 list_playlists。"
         "歌单是用户在音乐页整理的歌曲列表，与文件夹无关，不要用目录结构判断有没有歌单。私密空间的文件不在媒体库里。")
GUIDE_EDIT = ("- 整理歌单：propose_playlist 新建歌单、改名、加入或移除歌曲，不移动也不复制文件。用户说建歌单时用它，不要改成新建文件夹。"
              "按歌手、专辑或风格选歌时，先用 browse_library 查到歌曲再传 paths。删除歌单、调整歌曲顺序和分享歌单请用户在音乐页的「歌单」里操作。")
VIEWS = {"music": "音乐", "photos": "相册", "videos": "影视", "books": "书籍", "starred": "收藏"}
SONG = ", ".join(f"{library.field_sql(name)} AS {name}" for name in ("title", "artist", "album")) + ", json_extract(f.auto_fields,'$.duration') AS duration"
# 有歌词：已保存的，或文件内置且用户没有清空过的。
LYRICS = ("(EXISTS(SELECT 1 FROM file_media_assets a WHERE a.metadata_id=o.metadata_id AND a.kind='lyrics') OR coalesce(f.manual_lyrics,0)=0 "
          "AND EXISTS(SELECT 1 FROM media_info m WHERE m.blob_uuid=o.blob_uuid AND m.lyrics>0))")
SONG += f", {LYRICS} AS has_lyrics"
# 「缺少」筛选（媒体信息补全前找文件）：信息字段看手动修改与首次解析，封面与 has_cover 相同。用户清空过歌词的（如纯音乐）不算缺。
MISSING = {name: f"trim(coalesce({library.field_sql(name)},''))=''" for name in ("artist", "album", "year", "genre", "director", "actors", "description")} | {
    "cover": _cover_condition({"has_cover": False}).replace("objects.", "o."),
    "lyrics": f"(coalesce(f.manual_lyrics,0)=0 AND NOT {LYRICS})",
    "subtitle": "NOT EXISTS(SELECT 1 FROM file_media_assets a WHERE a.metadata_id=o.metadata_id AND a.kind='subtitle')"}
MISSING_IN = {"music": ("artist", "album", "year", "genre", "cover", "lyrics"),
              "videos": ("year", "genre", "director", "actors", "description", "cover", "subtitle")}
STARRED = "o.bucket_id=? AND o.starred_at IS NOT NULL AND o.key>=? AND o.key<? AND substr(o.key,1,9)!='.tgdrive/'"


def _media(ctx: ToolContext, view: str, text: str) -> tuple[str, str, str, list]:
    if view != "starred":
        origin, joins, sql, args = library.query(ctx.db, ctx.bucket_id, ctx.scope_root, view, text)
        # 影视的查询本身不连接文件级元数据，按缺少的信息筛选时需要。
        return origin, joins + (" LEFT JOIN file_metadata f ON f.id=o.metadata_id" if view == "videos" else ""), sql, args
    sql, args = STARRED, [ctx.bucket_id, ctx.scope_root, ctx.scope_root + library.PREFIX_END]
    if text:
        sql += " AND instr(lower(substr(o.key,?)),lower(?))>0"
        args += [len(ctx.scope_root) + 1, text]
    return "objects o", "", sql, args


def _song(ctx: ToolContext, row) -> dict:
    """标签缺少的字段不返回，模型按文件名判断。"""
    fields = {name: str(row[name])[:200] for name in ("title", "artist", "album") if row[name] not in (None, "")}
    if row["duration"]:
        fields["duration"] = round(row["duration"])
    return {"path": ctx.display(row["key"]), **fields, "lyrics": bool(row["has_lyrics"])}


@tool("browse_library", "浏览媒体库", "browse", "read",
      "查询作用域内的媒体库，与页面上的音乐、相册、影视、书籍一致，另有 starred（用户收藏的文件，最近收藏的在前）。"
      "省略 view 时返回各类的数量、专辑数和歌单数。view=music 返回歌名、歌手、专辑、时长（秒）与有没有歌词，query 同时匹配歌名、歌手、专辑和路径。"
      "group=true 时音乐按专辑归类，相册、影视和书籍按所在文件夹归类，返回各组数量。"
      "missing 只列缺少指定信息的音乐或影视（缺其中任意一项就列出），用于补全媒体信息前找文件。",
      {"view": {"type": "string", "enum": list(VIEWS), "description": "music 音乐、photos 相册、videos 影视、books 书籍、starred 收藏；省略返回概况"},
       "query": {"type": "string", "description": "关键词，如歌手、歌名、片名或文件夹名"},
       "album": {"type": "string", "description": "只列这张专辑的歌曲（仅 music，完整专辑名），按曲目顺序"},
       "path": {**PATH, "description": "只查这个文件夹（含子文件夹），省略为作用域根"},
       "missing": {"type": "array", "items": {"type": "string", "enum": list(MISSING)},
                   "description": "只列缺少这些信息的文件：音乐可用 " + "、".join(MISSING_IN["music"]) + "；影视可用 " + "、".join(MISSING_IN["videos"])},
       "group": {"type": "boolean", "description": "按专辑或文件夹归类，默认否"},
       "cursor": CURSOR, "limit": LIMIT_ARG}, area="normal", guide=GUIDE,
      params={"max_results": (200, 10, 2000, "单次最多返回条目数")})
async def browse_library(ctx: ToolContext, args: dict) -> ToolOutput:
    view, text = args.get("view") or "", _str(args, "query", limit=200).strip()
    if view and view not in VIEWS:
        raise ToolError("参数 view 不正确：可选 " + "、".join(VIEWS))
    folder = ctx.resolve(args.get("path"), directory=True)
    album, group, limit = args.get("album"), args.get("group") is True, _limit(ctx, args, 200)
    if album is not None and (view != "music" or not isinstance(album, str)):
        raise ToolError("album 只用于 view=music")
    if group and (view == "starred" or not view or album is not None):
        raise ToolError("group 只用于音乐、相册、影视和书籍，且不能与 album 同时使用")
    missing = args.get("missing") or []
    if missing and (view not in MISSING_IN or not isinstance(missing, list) or any(name not in MISSING_IN[view] for name in missing)):
        raise ToolError("missing 只用于音乐与影视：" + "；".join(f"view={name} 可选 {'、'.join(values)}" for name, values in MISSING_IN.items()))
    lacking = f" AND ({' OR '.join(MISSING[name] for name in dict.fromkeys(missing))})" if missing else ""
    # 位置翻页：分组与专辑都要先归类排序，键集游标没有意义；普通列表按路径翻页。
    raw = _str(args, "cursor", limit=2048)
    offset = 0
    if (group or album is not None or view == "starred") and raw:
        if not raw.isdigit():
            raise ToolError("参数 cursor 不正确")
        offset = min(int(raw), 10 ** 9)

    def rows_of(name: str, select: str, extra: str = "", values: tuple = ()):
        origin, joins, sql, base = _media(ctx, name, text)
        return ctx.db.execute(f"SELECT {select} FROM {origin} {joins} WHERE {sql} AND o.key>=? AND o.key<?{lacking}{extra}",
                              (*base, folder, folder + library.PREFIX_END, *values)).fetchall()

    def read():
        if not view:
            result = {}
            for name, label in VIEWS.items():
                count, size = rows_of(name, "COUNT(*), COALESCE(SUM(o.size),0)")[0]
                result[name] = {"label": label, "count": count, "size": size}
            result["music"]["albums"] = rows_of("music", f"COUNT(DISTINCT nullif({library.ALBUM_SQL},''))")[0][0]
            result["playlists"] = len(Playlists(ctx.objects.metadata).list(ctx.bucket_id))
            return result
        if group:
            music = view == "music"
            key = library.ALBUM_SQL if music else library.FOLDER_SQL
            artist = f"nullif(trim(coalesce({library.field_sql('artist')},'')),'')"
            extra = f", MIN({artist}) AS first, MAX({artist}) AS last" if music else ""
            return rows_of(view, f"{key} AS name, COUNT(*) AS count, SUM(o.size) AS size{extra}",
                           " GROUP BY 1 ORDER BY name='', name LIMIT ? OFFSET ?", (limit + 1, offset))
        columns = "o.*" + (", " + SONG if view == "music" else "")
        if album is not None:
            return rows_of(view, columns, f" AND {library.ALBUM_SQL}=? ORDER BY {library.TRACK_SQL}, o.key LIMIT ? OFFSET ?",
                           (album.strip(), limit + 1, offset))
        if view == "starred":
            return rows_of(view, columns, " ORDER BY o.starred_at DESC, o.key LIMIT ? OFFSET ?", (limit + 1, offset))
        return rows_of(view, columns, " AND o.key>? ORDER BY o.key LIMIT ?", (raw.lstrip("/"), limit + 1))

    found = await _thread(ctx, read)
    if not view:
        return ToolOutput(found, "、".join(f"{label} {found[name]['count']}" for name, label in VIEWS.items()) + f"、歌单 {found['playlists']}")
    page, more = found[:limit], len(found) > limit
    if group and view == "music":
        items = [{"album": row["name"] or None, "count": row["count"], "size": row["size"],
                  "artist": row["first"] if row["first"] == row["last"] else "多位歌手"} for row in page]
        unit = "张专辑"
    elif group:
        items, unit = [{"path": ctx.display(row["name"]), "count": row["count"], "size": row["size"]} for row in page], "个文件夹"
    elif view == "music":
        items, unit = [_song(ctx, row) for row in page], "首"
    else:
        items, unit = [_file(ctx, row) for row in page], "个文件"
    positional = group or album is not None or view == "starred"
    cursor = (str(offset + limit) if positional else ctx.display(page[-1]["key"])) if more else None
    result = {"view": view, "items": items, "next_cursor": cursor}
    if group and view == "music" and any(item["album"] is None for item in items):
        result["note"] = "album 为空的一项是没有专辑信息的歌曲，不是专辑"
    return ToolOutput(result, f"{VIEWS[view]} · {len(items)}{'+' if more else ''} {unit}", items=len(items))


# ---------- 歌单 ----------

def _find(ctx: ToolContext, value: object) -> dict:
    """按编号或名称找歌单；名称先完全一致，再找唯一的部分匹配。"""
    if isinstance(value, int) and not isinstance(value, bool):
        value = str(value)
    if not isinstance(value, str) or not value.strip() or len(value) > 200:
        raise ToolError("请给出歌单编号或名称")
    wanted, every = value.strip().casefold(), Playlists(ctx.objects.metadata).list(ctx.bucket_id)
    for match in ([item for item in every if item["name"].casefold() == wanted], [item for item in every if str(item["id"]) == wanted],
                  [item for item in every if wanted in item["name"].casefold()]):
        if len(match) == 1:
            return match[0]
        if match:
            raise ToolError("有多个符合的歌单，请用编号指定：" + "、".join(f"{item['id']}「{item['name']}」" for item in match[:10]))
    names = "、".join(f"「{item['name']}」" for item in every[:20])
    raise ToolError(f"没有歌单「{value.strip()}」。" + (f"现有歌单：{names}" if names else "用户还没有歌单"))


def _songs(ctx: ToolContext, playlist_id: int) -> tuple[list, int]:
    """歌单里作用域内的歌曲（按歌单顺序）与作用域外的数量。"""
    rows = ctx.db.execute(
        f"SELECT o.*, {SONG} FROM playlist_items i JOIN objects o ON o.bucket_id=i.bucket_id AND o.key=i.key "
        "LEFT JOIN file_metadata f ON f.id=o.metadata_id "
        "WHERE i.playlist_id=? AND i.bucket_id=? AND substr(o.key,1,9)!='.tgdrive/' ORDER BY i.position", (playlist_id, ctx.bucket_id)).fetchall()
    inside = [row for row in rows if row["key"].startswith(ctx.scope_root)]
    return inside, len(rows) - len(inside)


async def playlist_rows(ctx: ToolContext, value: object) -> tuple[list, int, str]:
    def read():
        found = _find(ctx, value)
        return *_songs(ctx, found["id"]), found["name"]
    return await _thread(ctx, read)


async def album_rows(ctx: ToolContext, value: object) -> tuple[list, int, str]:
    if not isinstance(value, str) or not value.strip():
        raise ToolError("参数 album 需要专辑名")

    def read():
        origin, joins, sql, args = _media(ctx, "music", "")
        return ctx.db.execute(f"SELECT o.* FROM {origin} {joins} WHERE {sql} AND {library.ALBUM_SQL}=? COLLATE NOCASE "
                              f"ORDER BY {library.TRACK_SQL}, o.key", (*args, value.strip())).fetchall()
    rows = await _thread(ctx, read)
    if not rows:
        raise ToolError(f"没有找到专辑「{value.strip()}」，请先用 browse_library(view=music, group=true) 查看专辑名")
    return rows, 0, value.strip()


@tool("list_playlists", "查看歌单", "browse", "read",
      "查看用户的歌单。省略 playlist 时列出全部歌单的编号、名称、歌曲数、总时长（秒）和是否已分享；"
      "给出 playlist 时按歌单顺序返回其中的歌曲。作用域外的歌曲只给数量。",
      {"playlist": {"type": "string", "description": "歌单编号或名称"},
       "cursor": {"type": "integer", "description": "上一页返回的 next_cursor"}, "limit": LIMIT_ARG}, area="normal", guide=GUIDE,
      params={"max_results": (200, 10, 2000, "单次最多返回歌曲数")})
async def list_playlists(ctx: ToolContext, args: dict) -> ToolOutput:
    if args.get("playlist") in (None, ""):
        every = await _thread(ctx, Playlists(ctx.objects.metadata).list, ctx.bucket_id)
        items = [{"id": item["id"], "name": item["name"], "count": item["count"], "duration": round(item["duration"]), "shared": item["shared"]}
                 for item in every]
        return ToolOutput({"playlists": items}, f"{len(items)} 个歌单" if items else "还没有歌单", items=len(items))
    offset, limit = _int(args, "cursor", 0, 0, ITEM_LIMIT), _limit(ctx, args, 200)

    def read():
        found = _find(ctx, args["playlist"])
        return found, *_songs(ctx, found["id"])
    found, songs, outside = await _thread(ctx, read)
    page = songs[offset:offset + limit]
    result = {"id": found["id"], "name": found["name"], "count": found["count"], "shared": found["shared"],
              "songs": [_song(ctx, row) for row in page], "next_cursor": offset + limit if len(songs) > offset + limit else None}
    if outside:
        result["note"] = f"另有 {outside} 首不在当前作用域内，没有列出。用户要查看时调用 request_scope"
    return ToolOutput(result, f"「{found['name']}」共 {found['count']} 首", items=len(page))


@tool("propose_playlist", "整理歌单", "write", "write",
      "生成整理歌单的待确认操作：create 新建歌单（可同时放入歌曲）、rename 改名、add 加入歌曲（排在末尾）、remove 移除歌曲。"
      "只改歌单，不移动、复制或删除文件。每个歌单一次调用。",
      {"action": {"type": "string", "enum": ["create", "rename", "add", "remove"], "description": "操作"},
       "playlist": {"type": "string", "description": "歌单编号或名称（rename、add、remove 必填）"},
       "name": {"type": "string", "description": "新名称（create、rename 必填，最多 80 个字符）"},
       "paths": {"type": "array", "items": {"type": "string"}, "description": "歌曲或文件夹路径；文件夹表示其中的全部音乐"},
       "recursive": {"type": "boolean", "description": "文件夹是否包含子文件夹，默认否"}}, ("action",), area="normal", guide=GUIDE_EDIT)
async def propose_playlist(ctx: ToolContext, args: dict) -> ToolOutput:
    op, paths = args.get("action"), args.get("paths") or None
    if op not in ("create", "rename", "add", "remove"):
        raise ToolError("参数 action 不正确：可选 create、rename、add、remove")
    if op in ("add", "remove") and not paths:
        raise ToolError("参数 paths 需要歌曲或文件夹路径")
    if op == "rename" and paths:
        raise ToolError("改名不能同时增减歌曲，请分两次调用")

    def read():
        options, present = {"op": op}, set()
        if op in ("create", "rename"):
            options["name"] = clean_name(args.get("name"))
            same = [item for item in Playlists(ctx.objects.metadata).list(ctx.bucket_id) if item["name"].casefold() == options["name"].casefold()]
            if same:
                raise ToolError(f"已有歌单「{same[0]['name']}」（编号 {same[0]['id']}），要加入歌曲请用 action=add")
        if op != "create":
            found = _find(ctx, args.get("playlist"))
            options |= {"playlist_id": found["id"], "playlist": found["name"]}
            present = {row[0] for row in ctx.db.execute("SELECT key FROM playlist_items WHERE playlist_id=?", (found["id"],))}
        rows, _ = _cache_rows(ctx, paths, recursive=args.get("recursive") is True, limit=SCAN_FILES, required=False)
        items, skipped = [], []
        for row in rows:
            reason = ("不是音乐" if kind_of(row["key"], row["content_type"]) != "audio" else
                      "已在歌单里" if op == "add" and row["key"] in present else
                      "不在歌单里" if op == "remove" and row["key"] not in present else None)
            if reason:
                skipped.append({"path": ctx.display(row["key"]), "reason": reason})
            else:
                items.append({"path": row["key"], "size": int(row["size"] or 0)})
        room = ITEM_LIMIT - (len(present) if op == "add" else 0)
        if op != "remove" and len(items) > room:
            raise ToolError(f"每个歌单最多 {ITEM_LIMIT} 首，还能加入 {room} 首")
        if paths and not items and op == "create":
            raise ToolError("这些位置里没有音乐")
        return options, items, skipped

    options, items, skipped = await _thread(ctx, read)
    songs, name = len(items), options.get("playlist") or options.get("name")
    summary = {"create": f"新建歌单「{name}」" + (f"，放入 {songs} 首" if songs else ""), "rename": f"把歌单「{name}」改名为「{options.get('name')}」",
               "add": f"把 {songs} 首歌加入歌单「{name}」", "remove": f"从歌单「{name}」移除 {songs} 首"}[op]
    if op == "rename" or op == "create" and not items:
        items = [{"name": options["name"]}]
    return await _propose(ctx, "playlist", items, skipped=skipped, options=options, summary=summary,
                          sample=lambda item: ctx.display(item["path"]) if item.get("path") else item["name"])
