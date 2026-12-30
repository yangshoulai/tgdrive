"""文件类型筛选：把前端 `getFileKind`（web/src/files.tsx）的识别规则翻译成 SQL 条件。

规则按顺序匹配，先命中的类型优先（例如 MIME 是 image/* 的 .txt 算图片），所以某一类的条件是
「命中本类规则且没有命中排在前面的任何规则」。两边的扩展名与 MIME 列表必须保持一致。

类型以内容为准（写入时按内容判断，见 sniff.py）：只有 MIME 缺失或是通用二进制时才按扩展名判断，
具体的 MIME（例如内容是文本的 a.jpg 保存为 text/plain）不会被文件名推翻。例外是同一种容器里看不出音频与视频
（明确的音频扩展名配 video/* 仍算音频），以及文本里按扩展名细分出源代码。
"""

import hashlib

# 扩展名生效的条件：generic 只在 MIME 缺失或通用二进制时；text 另外允许文本类 MIME（细分源代码、字幕等）；
# media 另外允许音视频 MIME（容器相同时按音频扩展名区分）。
# 不说明具体格式的类型：空、通用二进制，以及下载站常用的「强制下载」类类型（application/force-download 等）。
# 这些类型按扩展名判断，否则一张 PNG 会被当成「其他文件」而无法预览。前端 files.tsx 的 getFileKind 保持同一份列表。
GENERIC_TYPES = ("application/octet-stream", "binary/", "application/force-download", "application/x-download", "application/download",
                 "application/unknown", "application/x-unknown", "application/binary", "unknown/")
# 内容是文本的 application 类型（字幕、脚本、配置），与前端 files.tsx 的 TEXT_TYPES 一致。
TEXT_TYPES = ("application/x-subrip", "application/xml", "application/yaml", "application/x-yaml", "application/toml", "application/sql",
              "application/x-sql", "application/javascript", "application/x-javascript", "application/x-sh")
# SQLite 的 LIKE 本来就不区分 ASCII 大小写，不要再套 lower()：每写入一个文件都要重算这些表达式（见下方索引）。
_GENERIC = "(coalesce(content_type,'')='' OR " + " OR ".join(f"content_type LIKE '{prefix}%'" for prefix in GENERIC_TYPES) + ")"
_TEXTUAL_SQL = "(content_type LIKE 'text/%' OR content_type LIKE 'application/json%' OR content_type LIKE 'application/%+json%')"
_MEDIA_SQL = "(content_type LIKE 'video/%' OR content_type LIKE 'audio/%')"

def _ext(*names: str) -> list[str]:
    return [f"%.{name}" for name in names]


# (类型, content_type 的 LIKE 模式, key 的 LIKE 模式[, 扩展名生效条件])，顺序与 getFileKind 相同；"stream" 对应它把 MPEG-TS 归为“其他”的那一步。
_RULES: list[tuple] = [
    ("image", ["image/%"], _ext("png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "ico", "heic")),
    ("stream", ["video/mp2t%"], _ext("mts", "m2ts")),
    # 明确的音频扩展名优先于 video/* MIME（来源常把 FLAC、MP3 标成 video/*），与前端 audioName 一致。
    ("audio", [], _ext("mp3", "wav", "ogg", "oga", "opus", "flac", "m4a", "aac"), "media"),
    ("video", ["video/%"], _ext("mp4", "webm", "mov", "mkv", "avi", "m4v", "ogv")),
    ("audio", ["audio/%"], _ext("mp3", "wav", "ogg", "oga", "opus", "flac", "m4a", "aac")),
    ("pdf", ["application/pdf%"], _ext("pdf")),
    # EPUB 电子书归文档（内容是 ZIP，但排在压缩包之前）。
    ("document", ["%wordprocessingml%", "%msword%", "%opendocument.text%", "application/epub%"],
     _ext("doc", "docx", "dot", "dotx", "odt", "rtf", "pages", "wps", "epub")),
    ("spreadsheet", ["%spreadsheetml%", "%ms-excel%", "%opendocument.spreadsheet%"],
     _ext("xls", "xlsx", "xlsm", "xlt", "xltx", "ods", "numbers", "et")),
    ("presentation", ["%presentationml%", "%ms-powerpoint%", "%opendocument.presentation%"],
     _ext("ppt", "pptx", "pot", "potx", "odp", "key", "dps")),
    ("code", [], _ext("js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "go", "rs", "java", "c", "cc", "cpp", "cxx", "h", "hpp",
                      "cs", "sh", "bash", "zsh", "ps1", "bat", "htm", "html", "css", "scss", "sass", "less", "vue", "svelte",
                      "sql", "rb", "php", "swift", "kt", "kts", "scala", "dart", "gradle", "lua", "diff", "patch")
     + ["dockerfile", "%/dockerfile", "makefile", "%/makefile"], "text"),
    ("text", ["text/%", "application/json%", "application/%+json%", *(f"{prefix}%" for prefix in TEXT_TYPES)],
     _ext("md", "markdown", "mdx", "rst", "txt", "json", "jsonc", "jsonl", "ndjson", "geojson", "ipynb", "csv", "tsv", "log", "xml", "yml", "yaml", "toml", "ini",
          "conf", "cfg", "properties", "env", "gitignore", "editorconfig", "lrc", "srt", "vtt")
     + [".env", "%/.env", ".env.%", "%/.env.%"]),
    ("archive", ["%zip%", "%compressed%", "%x-tar%", "%vnd.rar%", "%x-rar%"],
     _ext("zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "zst", "dmg", "iso")),
]

# 界面上的筛选项：文档合并 PDF／文档／表格／演示文稿，文本合并纯文本与源代码。
KIND_GROUPS: dict[str, set[str]] = {
    "image": {"image"}, "video": {"video"}, "audio": {"audio"},
    "document": {"pdf", "document", "spreadsheet", "presentation"},
    "text": {"text", "code"}, "archive": {"archive"},
}


def _rule(rule: tuple) -> tuple[str, list[str], list[str], str]:
    name, mimes, keys, *rest = rule
    return name, mimes, keys, rest[0] if rest else "generic"


def literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _kind_sql() -> str:
    """把对象归入筛选组的 SQL 表达式，不含参数：查询与 objects 上的表达式索引必须逐字相同，SQLite 才会用索引。"""
    group_of = {name: group for group, names in KIND_GROUPS.items() for name in names}
    guards = {"text": _TEXTUAL_SQL, "media": _MEDIA_SQL}
    # 先判断一次「MIME 是否通用」再分两支：通用时每类都看扩展名；MIME 具体时只有文本与音视频还要看扩展名。
    generic, specific = [], []
    for name, mimes, keys, when in map(_rule, _RULES):
        by_mime = [f"content_type LIKE {literal(value)}" for value in mimes]
        by_key = " OR ".join(f"key LIKE {literal(value)}" for value in keys)
        then = f" THEN {literal(group_of.get(name, 'other'))}"
        generic.append(f"WHEN {' OR '.join([*by_mime, by_key])}{then}")
        if when in guards:
            by_mime.append(f"({guards[when]} AND ({by_key}))")
        if by_mime:
            specific.append(f"WHEN {' OR '.join(by_mime)}{then}")
    return (f"CASE WHEN {_GENERIC} THEN CASE {' '.join(generic)} ELSE 'other' END "
            f"ELSE CASE {' '.join(specific)} ELSE 'other' END END")


KIND_SQL = _kind_sql()
_KIND_COLUMNS = f"bucket_id, {KIND_SQL}, key, size"
# 索引名带规则摘要：识别规则改动后名字随之改变，启动时重建（ensure_kind_index），不会用旧规则的结果。
KIND_INDEX = "objects_by_kind_" + hashlib.sha256(_KIND_COLUMNS.encode()).hexdigest()[:12]


def ensure_index(db, prefix: str, name: str, columns: str, where: str = "", table: str = "objects") -> None:
    """建立表达式索引（默认在 objects 上）；同一前缀的旧索引（规则改动前的）一并删除。"""
    names = [row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE ?", (prefix + "%",))]
    if name in names:
        return
    for old in names:
        db.execute(f"DROP INDEX {old}")
    db.execute(f"CREATE INDEX {name} ON {table}({columns})" + (f" WHERE {where}" if where else ""))


def ensure_kind_index(db) -> None:
    """类型判断要对每一行做几十次匹配，十万个文件约需 150 毫秒；放进索引后写入时算一次，筛选与媒体库直接定位。"""
    ensure_index(db, "objects_by_kind_", KIND_INDEX, _KIND_COLUMNS)


def objects_by_kind(alias: str = "") -> str:
    """带类型条件时的 FROM 片段。必须写明索引：没有统计信息时 SQLite 会选主键，再对每一行重新判断类型，慢几十倍。"""
    return f"objects {alias} INDEXED BY {KIND_INDEX}".replace("  ", " ")


def kind_totals(db, where: str, args) -> list[dict[str, object]]:
    """按类型汇总数量与大小，由大到小。逐类查询只读索引，不逐行判断类型。where 不带表别名，须含 bucket_id 条件。"""
    totals = []
    for name in (*KIND_GROUPS, "other"):
        count, size = db.execute(f"SELECT COUNT(*), COALESCE(SUM(size),0) FROM {objects_by_kind()} "
                                 f"WHERE {where} AND {KIND_SQL}={literal(name)}", args).fetchone()
        if count:
            totals.append({"kind": name, "count": count, "bytes": size})
    return sorted(totals, key=lambda item: (-item["bytes"], -item["count"]))


def kind_clause(kind: str) -> tuple[str, list[str]]:
    """返回 (SQL 条件, 参数)，用于 objects 表。kind 可以是逗号分隔的多个筛选项（取并集，例如 "image,video"）；
    含未知筛选项时抛 ValueError（400）。"""
    names = [item.strip() for item in kind.split(",") if item.strip()]
    if not names or len(names) > len(KIND_GROUPS) or any(name not in KIND_GROUPS for name in names):
        raise ValueError("未知的文件类型筛选")
    wanted = sorted(set(names))
    if len(wanted) == 1:
        return f"{KIND_SQL}={literal(wanted[0])}", []
    return f"{KIND_SQL} IN ({','.join(map(literal, wanted))})", []


def kind_case(*, filename_only: bool = False) -> tuple[str, list[str]]:
    """返回 (SQL CASE 表达式, 参数)：把对象归入界面上的筛选组（image/video/audio/document/text/archive），
    其余归为 other。按规则顺序先命中优先，与 kind_clause 和前端 getFileKind 一致，用于目录统计的 GROUP BY。"""
    if not filename_only:
        return KIND_SQL, []
    group_of = {name: group for group, names in KIND_GROUPS.items() for name in names}
    branches, params = [], []
    for name, mimes, keys, when in map(_rule, _RULES):
        # 下载任务可能还没有成品，只有目标路径，没有可信的 MIME。
        if not keys:
            continue
        sql, args = " OR ".join(["lower(key) LIKE ?"] * len(keys)), keys
        branches.append(f"WHEN {sql} THEN ?")
        params += [*args, group_of.get(name, "other")]
    return "CASE " + " ".join(branches) + " ELSE 'other' END", params


def _like(value: str, pattern: str) -> bool:
    # SQL LIKE 的 Python 版：% 匹配任意串（规则里没有用到 _），比较前统一小写。
    parts = pattern.split("%")
    if len(parts) == 1:
        return value == pattern
    if not value.startswith(parts[0]) or not value.endswith(parts[-1]) or len(value) < len(parts[0]) + len(parts[-1]):
        return False
    position = len(parts[0])
    for middle in parts[1:-1]:
        found = value.find(middle, position, len(value) - len(parts[-1]))
        if found < 0:
            return False
        position = found + len(middle)
    return True


def kind_of(key: str, content_type: str | None) -> str | None:
    """按与 kind_clause 相同的规则判断单个对象属于哪个筛选项（image／video／…），都不属于时返回 None。"""
    mime, name = (content_type or "").lower(), key.lower()
    generic = not mime or mime.startswith(GENERIC_TYPES)
    textual = mime.startswith(("text/", "application/json")) or (mime.startswith("application/") and "+json" in mime)
    allowed = {"generic": generic, "text": generic or textual,
               "media": generic or mime.startswith(("video/", "audio/"))}
    for rule, mimes, keys, when in map(_rule, _RULES):
        if any(_like(mime, pattern) for pattern in mimes) or allowed[when] and any(_like(name, pattern) for pattern in keys):
            return next((group for group, members in KIND_GROUPS.items() if rule in members), None)
    return None


# 音频扩展名对应的标准 MIME。Safari／iOS（包括 iOS 上的 Chrome）按响应的 Content-Type 判断 <audio> 能否播放，
# 不像桌面 Chrome 那样嗅探内容：存成 video/x-flac、application/octet-stream 或 audio/x-flac 等别名的音乐会直接播放失败。
AUDIO_TYPES = {"flac": "audio/flac", "mp3": "audio/mpeg", "m4a": "audio/mp4", "aac": "audio/aac", "wav": "audio/wav",
               "ogg": "audio/ogg", "oga": "audio/ogg", "opus": "audio/ogg"}


def served_type(key: str, content_type: str | None) -> str:
    """响应与保存用的 MIME：明确的音频扩展名在来源没给、给了通用二进制、video/* 或非标准音频别名时改用标准音频类型；
    其余原样返回（与 web/src/cache-store.ts 的 servedType 一致）。"""
    current = (content_type or "application/octet-stream").split(";", 1)[0].strip().lower()
    extension = key.rsplit(".", 1)[-1].lower() if "." in key.rsplit("/", 1)[-1] else ""
    standard = AUDIO_TYPES.get(extension)
    if standard and current != standard and (current == "application/octet-stream" or current.startswith("video/")
                                             or current.startswith("audio/") and current not in AUDIO_TYPES.values()):
        return standard
    return current
