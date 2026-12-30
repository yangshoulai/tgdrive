"""媒体库收录规则：文件决定优先于最近一级目录，格式识别与展示偏好相互独立。"""

from __future__ import annotations

import hashlib
import json
import re

from .filekinds import GENERIC_TYPES, ensure_index, kind_clause, kind_of, literal, objects_by_kind

POLICIES = ("auto", "include", "exclude")
COLLECTIONS = ("included", "excluded", "all")
FOLDER_LIMIT = 200
VIEWS = ("recent", "photos", "videos", "music", "books")
VIEW_KINDS = {"photos": "image", "videos": "video", "music": "audio"}
PREFIX_END = "\U0010ffff"
# 文件所在文件夹（以 / 结尾，根目录为空串）：rtrim 去掉末尾所有非 / 字符，即最后一个 / 之后的文件名。
FOLDER_SQL = "rtrim(o.key, replace(o.key, '/', ''))"


def field_sql(name: str) -> str:
    """文件级元数据（f 为 file_metadata）：手动修改优先于首次解析。"""
    return f"coalesce(json_extract(f.overrides,'$.{name}'),json_extract(f.auto_fields,'$.{name}'))"


# 音乐按专辑名归类（只看名称，同名专辑不再按艺人区分）；没有专辑的歌曲归为空串一组。
ALBUM_SQL = f"trim(coalesce({field_sql('album')}, ''))"
# 曲目号（"3"、"3/12" 取前面的数字）；没有时排在有曲目号的歌曲之后。
TRACK_SQL = f"CASE WHEN CAST({field_sql('track')} AS INTEGER)>0 THEN CAST({field_sql('track')} AS INTEGER) ELSE 1000000 END"
# 扩展名只补充分不清具体格式的容器；实际图片、视频等具体类型不能被电子书文件名推翻。
BOOK_FORMATS = (
    (("epub",), ("application/epub+zip",), ("application/zip", "application/x-zip-compressed")),
    (("mobi", "azw", "azw3"), ("application/x-mobipocket-ebook", "application/vnd.amazon.ebook"), ()),
    (("fb2",), ("application/x-fictionbook+xml", "application/x-fictionbook"), ("text/plain", "text/xml", "application/xml")),
    (("cbz",), ("application/vnd.comicbook+zip", "application/x-cbz"), ("application/zip", "application/x-zip-compressed")),
    (("cbr",), ("application/vnd.comicbook-rar", "application/x-cbr"), ("application/vnd.rar", "application/x-rar-compressed")),
)
DOCUMENT_FORMATS = ((("pdf",), ("application/pdf",), ()), (("txt",), (), ("text/plain",)))


def book_type(key: str, content_type: str | None, *, documents: bool = False) -> bool:
    mime = (content_type or "").partition(";")[0].strip().lower()
    suffix = key.rpartition(".")[2].lower() if "." in key else ""
    generic = not mime or mime.startswith(GENERIC_TYPES)
    formats = BOOK_FORMATS + DOCUMENT_FORMATS if documents else BOOK_FORMATS
    return any(mime in mimes or suffix in extensions and (generic or mime in containers)
               for extensions, mimes, containers in formats)


_MIME_SQL = "lower(trim(substr(coalesce(content_type,'')||';',1,instr(coalesce(content_type,'')||';',';')-1)))"


def _book_sql(formats) -> str:
    """与 book_type 同源的 SQL 条件（不含参数，才能放进表达式索引），仅供媒体库使用，不改变文件管理器的类型。"""
    mime = _MIME_SQL
    generic = f"{mime}='' OR " + " OR ".join(f"{mime} LIKE {literal(value + '%')}" for value in GENERIC_TYPES)
    clauses = []
    for extensions, mimes, containers in formats:
        if mimes:
            clauses.append(f"{mime} IN ({','.join(map(literal, mimes))})")
        allowed = (f"{mime} IN ({','.join(map(literal, containers))}) OR " if containers else "") + generic
        clauses.append("((" + " OR ".join(f"key LIKE {literal('%.' + value)}" for value in extensions) + f") AND ({allowed}))")
    return "(" + " OR ".join(clauses) + ")"


def _maybe_book() -> str:
    """类型和扩展名都不沾边的文件先排除，写入普通文件时不必做完整判断。"""
    formats = BOOK_FORMATS + DOCUMENT_FORMATS
    mimes = [value for _, known, _ in formats for value in known]
    assert all(value.startswith("application/") for value in mimes)
    return (f"(ltrim(content_type) LIKE 'application/%' AND {_MIME_SQL} IN ({','.join(map(literal, mimes))}) OR "
            + " OR ".join(f"key LIKE {literal('%.' + value)}" for extensions, _, _ in formats for value in extensions) + ")")


# 2 为电子书（自动收录），1 为 PDF、TXT（指定收录后才算书籍），0 为其他。只有前两类进入索引，浏览书籍时不必逐行判断全部文件。
BOOK_SQL = (f"CASE WHEN substr(content_type,1,6) IN ('image/','video/','audio/') OR NOT {_maybe_book()} THEN 0 WHEN {_book_sql(BOOK_FORMATS)} THEN 2 "
            f"WHEN {_book_sql(DOCUMENT_FORMATS)} THEN 1 ELSE 0 END")
_BOOK_COLUMNS = f"bucket_id, key, {BOOK_SQL}"
BOOK_INDEX = "objects_by_book_" + hashlib.sha256(_BOOK_COLUMNS.encode()).hexdigest()[:12]


def ensure_book_index(db) -> None:
    ensure_index(db, "objects_by_book_", BOOK_INDEX, _BOOK_COLUMNS, f"{BOOK_SQL}>0")


# 搜索用的标签文字（歌名、艺人、专辑，已转小写）。每个文件都有元数据行，但只有音视频带标签：
# 部分索引只收有标签的行并存好拼接结果，搜索时先从索引一次取出命中的编号，不必逐个文件关联并解析 JSON。
_TAG_TEXT = "lower(" + "||char(10)||".join(f"coalesce({field_sql(name)},'')" for name in ("title", "artist", "album")) + ")"
_TAGGED = "(f.auto_fields<>'{}' OR f.overrides<>'{}')"
_TAG_COLUMNS, _TAG_WHERE = f"bucket_id, id, {_TAG_TEXT}".replace("f.", ""), _TAGGED.replace("f.", "")
TAG_INDEX = "file_metadata_tags_" + hashlib.sha256((_TAG_COLUMNS + _TAG_WHERE).encode()).hexdigest()[:12]
TAG_MATCH = f"SELECT f.id FROM file_metadata f INDEXED BY {TAG_INDEX} WHERE f.bucket_id=? AND {_TAGGED} AND instr({_TAG_TEXT},lower(?))>0"


def ensure_tag_index(db) -> None:
    ensure_index(db, "file_metadata_tags_", TAG_INDEX, _TAG_COLUMNS, _TAG_WHERE, "file_metadata")


def like(text: str) -> str:
    """LIKE 的字面匹配（配合 ESCAPE '\\'）；与 lower() 一样只忽略 ASCII 大小写，但不必先转换整个路径。"""
    return re.sub(r"([\\%_])", r"\\\1", text)


def category(key: str, content_type: str | None) -> str | None:
    if book_type(key, content_type, documents=True):
        return "books"
    return {"image": "photos", "video": "videos", "audio": "music"}.get(kind_of(key, content_type))


def load(db, bucket_id: int) -> dict[str, str]:
    row = db.execute("SELECT value FROM settings WHERE key=?", (f"library.folders.{bucket_id}",)).fetchone()
    try:
        value = json.loads(row["value"]) if row else {}
    except (TypeError, ValueError):
        return {}
    if not isinstance(value, dict):
        return {}
    # 系统区的规则暂存于此，目录从回收站或私密空间移回时仍能恢复；网页读取时必须隐藏。
    return {key: policy for key, policy in value.items()
            if isinstance(key, str) and (not key or key.endswith("/")) and policy in ("include", "exclude")}


def store(db, bucket_id: int, rules: dict[str, str]) -> None:
    key = f"library.folders.{bucket_id}"
    if rules:
        db.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                   (key, json.dumps(rules, ensure_ascii=False)))
    else:
        db.execute("DELETE FROM settings WHERE key=?", (key,))


def inherited(rules: dict[str, str], key: str, *, directory: bool = False) -> tuple[str, str | None]:
    matches = [path for path in rules if key.startswith(path) and (directory or key != path)]
    path = max(matches, key=len) if matches else None
    return (rules[path], path) if path is not None else ("auto", None)


def source(rules: dict[str, str], prefix_end: str, where: str = "1", table: str = "objects x",
           extra: str = "") -> tuple[str, list]:
    """先生成有效收录策略，再让 SQL 统一筛选、分页、聚合和选封面样本。
    where 直接限定 objects（别名 x）：类型条件写在子查询外面时 SQLite 认不出表达式索引，会退回逐行判断。"""
    args, cases = [], []
    for path in sorted(rules, key=len, reverse=True):
        if path.startswith(".tgdrive/"):
            continue
        cases.append("WHEN x.key>=? AND x.key<? THEN ?")
        args.extend((path, path + prefix_end, rules[path]))
    inherited_sql = "CASE " + " ".join(cases) + " ELSE 'auto' END" if cases else "'auto'"
    return (f"(SELECT x.*{extra}, coalesce(fm.library_policy,'auto') AS file_library_policy, "
            f"coalesce(nullif(fm.library_policy,'auto'),{inherited_sql}) AS library_policy "
            f"FROM {table} LEFT JOIN file_metadata fm ON fm.id=x.metadata_id WHERE {where}) o", args)


def query(db, bucket_id: int, base: str, view: str, text: str = "", collection: str = "included") -> tuple[str, str, str, list]:
    """媒体库一个分类的查询（页面与文件助手共用），返回 (来源, 连接, 条件, 参数)：普通文件，不含私密空间与系统区。
    base 是授权前缀，关键词匹配它之下的相对路径；音乐另匹配标签里的歌名、艺人与专辑。"""
    if view not in VIEWS:
        raise ValueError("浏览方式不正确")
    if collection not in COLLECTIONS:
        raise ValueError("媒体库收录范围不正确")
    text = text.strip()
    if len(text) > 200:
        raise ValueError("搜索词太长")
    # 「最近」只取时间最新的一页：键范围写成 +o.key 不参与选索引，SQLite 才会沿 (bucket_id, modified_at) 索引直接读到够数为止，
    # 否则会按主键读出整个空间再排序。限定了前缀或有搜索词时命中稀疏，仍按主键范围读取。
    key = "+o.key" if view == "recent" and not base and not text else "o.key"
    sql = f"o.bucket_id=? AND {key}>=? AND {key}<? AND substr(o.key,-1)!='/' AND substr(o.key,1,9)!='.tgdrive/'"
    args: list = [bucket_id, base, base + PREFIX_END]
    origin = "objects o"
    if view != "recent":
        inner, inner_args, table, extra = "1", [], "objects x", ""
        if view in VIEW_KINDS:
            # kind_clause 只引用 objects 独有的 key、content_type 列，与 file_metadata 连接后不需要加表名。
            condition, kind_args = kind_clause(VIEW_KINDS[view])
            inner, inner_args = f"x.bucket_id=? AND x.key>=? AND x.key<? AND {condition}", [*args, *kind_args]
            table = objects_by_kind("x")
        else:
            inner, inner_args = f"x.bucket_id=? AND x.key>=? AND x.key<? AND {BOOK_SQL}>0", args[:]
            table, extra = f"objects x INDEXED BY {BOOK_INDEX}", f", {BOOK_SQL} AS book_class"
        origin, rule_args = source(load(db, bucket_id), PREFIX_END, inner, table, extra)
        args = [*rule_args, *inner_args, *args]
    if view != "recent" and collection != "all":
        included = "o.library_policy!='exclude'"
        if view == "books":
            included += " AND (o.book_class=2 OR o.library_policy='include')"
        sql += f" AND {'NOT ' if collection == 'excluded' else ''}({included})"
    if text:
        fields = ["lower(substr(o.key,?))"]
        if view == "music":
            fields += [f"lower(coalesce({field_sql(name)},''))" for name in ("title", "artist", "album")]
        sql += " AND (" + " OR ".join(f"instr({field},lower(?))>0" for field in fields) + ")"
        args += [len(base) + 1, text] + [text] * (len(fields) - 1)
    joins = "LEFT JOIN blobs b ON b.uuid=o.blob_uuid" + (" LEFT JOIN file_metadata f ON f.id=o.metadata_id" if view == "music" else "")
    return origin, joins, sql, args


def moved(db, bucket_id: int, old: str, new: str, moves: dict[str, str], prefix_end: str) -> None:
    rules = load(db, bucket_id)
    updated = dict(rules)
    for path, policy in rules.items():
        if not path.startswith(old) or not any(key.startswith(path) for key in moves):
            continue
        target = new + path[len(old):]
        # 合并目录时保留目的地已有的明确规则；跳过的源文件仍沿用源目录的规则。
        updated.setdefault(target, policy)
        if db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key>=? AND key<? LIMIT 1",
                      (bucket_id, path, path + prefix_end)).fetchone() is None:
            updated.pop(path, None)
    if updated != rules:
        store(db, bucket_id, updated)


def removed(db, bucket_id: int, prefix: str) -> None:
    """永久删除目录时清理对应规则，包括暂存在回收站路径下的规则。"""
    rules = load(db, bucket_id)
    remaining = {path: policy for path, policy in rules.items() if not path.startswith(prefix)}
    if remaining != rules:
        store(db, bucket_id, remaining)
