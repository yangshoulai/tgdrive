"""受限的文档文字解析进程：只经父进程按段读取字节，不写磁盘、不访问网络。

每种格式都整理成有序的「部分」（PDF 的页、PPT 的幻灯片、Excel 的工作表，Word 只有一部分），
部分的正文以文本块逐个产生，读够字符数就停，不必解析整份文档。
"""

from __future__ import annotations

import io
import json
import posixpath
import re
import struct
import sys
import time
import zipfile
from collections import OrderedDict
from collections.abc import Iterator
from datetime import datetime, timedelta
from urllib.parse import unquote
from xml.etree import ElementTree as ET

from .doctext import MAX_READ, READ_CHUNK

MAX_SMALL_XML = 16 * 1024 * 1024
MAX_LARGE_XML = 512 * 1024 * 1024
MAX_ENTRIES = 50_000
MAX_COLUMNS = 200
MAX_MATCHES = 30
EXCERPT = 80
MEMORY = 768 * 1024 * 1024


class Failure(Exception):
    def __init__(self, code="invalid"):
        self.code = code


def emit(value) -> None:
    sys.stdout.buffer.write(json.dumps(value, separators=(",", ":")).encode() + b"\n")
    sys.stdout.buffer.flush()


class RangeFile(io.RawIOBase):
    """向父进程要数据的随机读取文件；按固定大小的块对齐并保留最近的块，减少来回次数。"""

    KEEP = 64

    def __init__(self, size: int):
        self.size, self.position, self.consumed = size, 0, 0
        self.blocks: OrderedDict[int, bytes] = OrderedDict()
        self.failure: Failure | None = None

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.position

    def seek(self, offset, whence=0):
        target = offset + (self.position if whence == 1 else self.size if whence == 2 else 0)
        if target < 0:
            raise ValueError("invalid seek")
        self.position = target
        return target

    def block(self, index: int) -> bytes:
        if index in self.blocks:
            self.blocks.move_to_end(index)
            return self.blocks[index]
        start = index * READ_CHUNK
        end = min(self.size, start + READ_CHUNK)
        if self.consumed + end - start > MAX_READ:
            self.failure = Failure("limit")
            raise self.failure
        emit({"read": [start, end]})
        header = sys.stdin.buffer.read(4)
        data = sys.stdin.buffer.read(end - start) if len(header) == 4 and struct.unpack(">I", header)[0] == end - start else b""
        if len(data) != end - start:
            self.failure = Failure()
            raise self.failure
        self.consumed += len(data)
        self.blocks[index] = data
        while len(self.blocks) > self.KEEP:
            self.blocks.popitem(last=False)
        return data

    def readinto(self, buffer):
        view = memoryview(buffer).cast("B")
        done = 0
        while done < len(view) and self.position < self.size:
            index, skip = divmod(self.position, READ_CHUNK)
            data = self.block(index)[skip:skip + len(view) - done]
            view[done:done + len(data)] = data
            done += len(data)
            self.position += len(data)
        return done


# ---------- PDF ----------

class Pdf:
    type, unit = "pdf", "page"
    lines = False

    def __init__(self, source: RangeFile):
        import pypdfium2 as pdfium
        self.source, self.error = source, pdfium.PdfiumError
        try:
            self.document = pdfium.PdfDocument(source)
        except pdfium.PdfiumError as exc:
            if source.failure:
                raise source.failure from None
            raise Failure("password" if "password" in str(exc).lower() else "invalid") from None
        self.total = len(self.document)
        self.names = None

    def part(self, number: int) -> Iterator[str]:
        try:
            page = self.document[number - 1]
            text_page = page.get_textpage()
            text = text_page.get_text_range()
            text_page.close()
            page.close()
        except self.error:
            if self.source.failure:
                raise self.source.failure from None
            return
        if self.source.failure:
            raise self.source.failure
        # PDFium 用 U+FFFE／U+0002 标出行末断词的连字符。
        text = re.sub(r"[\ufffe\x02]\r?\n?", "", text).replace("\r\n", "\n").replace("\r", "\n")
        if text.strip():
            yield text.strip("\n") + "\n"


# ---------- Office（OOXML） ----------

def local(tag) -> str:
    return tag.rpartition("}")[2] if isinstance(tag, str) else ""


def attr(node, name: str, default=None):
    """按本地名取属性：严格版与过渡版 OOXML 的命名空间不同。"""
    for key, value in node.attrib.items():
        if local(key) == name:
            return value
    return default


def child(node, name: str):
    return next((item for item in node if local(item.tag) == name), None) if node is not None else None


def children(node, name: str):
    return [item for item in node if local(item.tag) == name] if node is not None else []


class Package:
    def __init__(self, source: RangeFile):
        self.zip = zipfile.ZipFile(io.BufferedReader(source, 64 * 1024))
        if len(self.zip.infolist()) > MAX_ENTRIES:
            raise Failure("limit")

    def open(self, name: str, limit: int):
        try:
            info = self.zip.getinfo(name)
        except KeyError:
            return None
        if info.flag_bits & 1:
            raise Failure("password")
        if info.file_size > limit:
            raise Failure("limit")
        with self.zip.open(info) as stream:
            # Office 文档不含 DTD；拒绝它可以排除实体展开。
            if b"<!DOCTYPE" in stream.read(4096).replace(b"\0", b"").upper():
                raise Failure()
        return self.zip.open(info)

    def tree(self, name: str | None):
        stream = self.open(name, MAX_SMALL_XML) if name else None
        if stream is None:
            return None
        with stream:
            return ET.parse(stream).getroot()

    def stream(self, name: str, parent: str) -> Iterator[ET.Element]:
        """逐个产出 parent 元素的直接子元素，用完即丢，不保留整棵树。"""
        source = self.open(name, MAX_LARGE_XML)
        if source is None:
            return
        with source:
            stack: list = []
            for event, node in ET.iterparse(source, events=("start", "end")):
                if event == "start":
                    stack.append(node)
                    continue
                stack.pop()
                if stack and local(stack[-1].tag) == parent and not any(local(item.tag) == parent for item in stack[:-1]):
                    yield node
                    stack[-1].clear()

    def relations(self, name: str) -> dict[str, tuple[str, str]]:
        """关系编号 → (类型末段, 目标路径)；外部链接不收录。"""
        folder, _, base = name.rpartition("/")
        root = self.tree(posixpath.join(folder, "_rels", base + ".rels"))
        result = {}
        for item in root if root is not None else ():
            if item.get("TargetMode") == "External":
                continue
            target = unquote(item.get("Target") or "")
            path = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join(folder, target))
            result[item.get("Id")] = ((item.get("Type") or "").rpartition("/")[2], path)
        return result

    def related(self, name: str, kind: str) -> str | None:
        return next((path for found, path in self.relations(name).values() if found == kind), None)


def letters(value: int) -> str:
    return chr(ord("a") + (value - 1) % 26) * ((value - 1) // 26 + 1)


def roman(value: int) -> str:
    result = ""
    for number, mark in ((1000, "m"), (900, "cm"), (500, "d"), (400, "cd"), (100, "c"), (90, "xc"), (50, "l"), (40, "xl"),
                         (10, "x"), (9, "ix"), (5, "v"), (4, "iv"), (1, "i")):
        while value >= number:
            result, value = result + mark, value - number
    return result


def chinese(value: int) -> str:
    if value >= 10000:
        return str(value)
    digits, text, zero = "零一二三四五六七八九", "", False
    for unit, mark in ((1000, "千"), (100, "百"), (10, "十"), (1, "")):
        digit, value = divmod(value, unit)
        if digit:
            text += ("零" if zero and text else "") + digits[digit] + mark
            zero = False
        else:
            zero = True
    return text[1:] if text.startswith("一十") else text or "零"


def ordinal(value: int, style: str) -> str:
    if value > 0:
        if style in ("lowerLetter", "upperLetter"):
            return letters(value) if style == "lowerLetter" else letters(value).upper()
        if style in ("lowerRoman", "upperRoman") and value < 4000:
            return roman(value) if style == "lowerRoman" else roman(value).upper()
        if style.startswith(("chinese", "ideographDigital", "japaneseCounting", "taiwaneseCounting")):
            return chinese(value)
        if style.startswith("decimalEnclosedCircle") and value <= 20:
            return chr(0x2460 + value - 1)
    return str(value)


class Word:
    type, unit, total, names = "document", None, 1, None
    lines = False
    SKIP = {"del", "moveFrom", "instrText", "delText", "Fallback", "pPr", "rPr", "tblPr", "tblGrid", "sectPr", "sdtPr", "annotationRef"}

    def __init__(self, package: Package, main: str):
        self.package, self.main = package, main
        related = {kind: path for kind, path in package.relations(main).values()}
        self.notes = {kind: related.get(kind) for kind in ("footnotes", "endnotes", "comments")}
        self.levels: dict[str, int] = {}
        self.style_numbers: dict[str, tuple[str | None, int]] = {}
        parents: dict[str, str] = {}
        for style in children(package.tree(related.get("styles")), "style"):
            key, name = attr(style, "styleId", ""), (attr(child(style, "name"), "val", "") if child(style, "name") is not None else "").lower()
            if match := re.fullmatch(r"heading ([1-9])", name):
                self.levels[key] = int(match[1])
            elif name == "title":
                self.levels[key] = 1
            if (base := child(style, "basedOn")) is not None:
                parents[key] = attr(base, "val", "")
            if (numbers := child(child(style, "pPr"), "numPr")) is not None:
                self.style_numbers[key] = self._numbers(numbers)
        for key in parents:
            # 自定义样式常基于内置标题样式：沿继承链取标题级别与编号。
            step, seen = key, set()
            while step in parents and step not in seen:
                seen.add(step)
                step = parents[step]
                if key not in self.levels and step in self.levels:
                    self.levels[key] = self.levels[step]
                if key not in self.style_numbers and step in self.style_numbers:
                    self.style_numbers[key] = self.style_numbers[step]
        self.abstract: dict[str, dict[int, tuple[str, str, int, bool]]] = {}
        self.numbers: dict[str, str] = {}
        self.starts: dict[tuple[str, int], int] = {}
        self.counters: dict[str, dict[int, int]] = {}
        numbering = package.tree(related.get("numbering"))
        for item in children(numbering, "abstractNum"):
            levels = {}
            for level in children(item, "lvl"):
                value = lambda name, default: attr(node, "val", default) if (node := child(level, name)) is not None else default
                levels[int(attr(level, "ilvl", 0))] = (value("numFmt", "decimal"), value("lvlText", ""), int(value("start", 1)),
                                                         child(level, "isLgl") is not None)
            self.abstract[attr(item, "abstractNumId", "")] = levels
        for item in children(numbering, "num"):
            key = attr(item, "numId", "")
            if (link := child(item, "abstractNumId")) is not None:
                self.numbers[key] = attr(link, "val", "")
            for override in children(item, "lvlOverride"):
                if (begin := child(override, "startOverride")) is not None:
                    self.starts[key, int(attr(override, "ilvl", 0))] = int(attr(begin, "val", 1))

    @staticmethod
    def _numbers(node) -> tuple[str | None, int]:
        number, level = child(node, "numId"), child(node, "ilvl")
        return attr(number, "val") if number is not None else None, int(attr(level, "val", 0)) if level is not None else 0

    def _label(self, number: str | None, level: int) -> str:
        """自动编号不在正文里，按编号定义算出来（合同的「第三条」「2.1」要能引用）。"""
        levels = self.abstract.get(self.numbers.get(number or "", ""), {})
        if level not in levels:
            return ""
        style, pattern, begin, legal = levels[level]
        if style in ("bullet", "none"):
            return "- " if style == "bullet" else ""
        # 同一编号定义的多个列表接着往下数，除非这个列表自己指定了起始值。
        shared = number if any(key[0] == number for key in self.starts) else "abstract:" + self.numbers[number]
        counters = self.counters.setdefault(shared, {})
        counters[level] = counters[level] + 1 if level in counters else self.starts.get((number, level), begin)
        for deeper in [key for key in counters if key > level]:
            del counters[deeper]

        def place(match: re.Match) -> str:
            index = int(match[1]) - 1
            style, _, begin, _ = levels.get(index, ("decimal", "", 1, False))
            # isLgl：上级编号也写成阿拉伯数字（「第一条」下面是「1.1」而不是「一.1」）。
            return ordinal(counters.setdefault(index, begin), "decimal" if legal and index < level else style)
        text = re.sub(r"%([1-9])", place, pattern)
        return text + " " if text else ""

    def inline(self, node) -> str:
        pieces: list[str] = []
        for item in node:
            name = local(item.tag)
            if name in self.SKIP:
                continue
            if name == "t":
                pieces.append(item.text or "")
            elif name == "tab":
                pieces.append("\t")
            elif name in ("br", "cr"):
                pieces.append("\n")
            elif name == "noBreakHyphen":
                pieces.append("-")
            elif name in ("footnoteReference", "endnoteReference", "commentReference"):
                pieces.append(f"[{ {'f': '脚注', 'e': '尾注', 'c': '批注'}[name[0]]}{attr(item, 'id', '')}]")
            elif name == "p":
                pieces.append("\n" + self.inline(item))  # 文本框里的段落
            elif name == "tbl":
                pieces.append("\n" + self.table(item))
            else:
                pieces.append(self.inline(item))
        return "".join(pieces)

    def paragraph(self, node) -> str:
        text = self.inline(node).strip()
        properties = child(node, "pPr")
        style = child(properties, "pStyle")
        key = attr(style, "val", "") if style is not None else ""
        numbers = child(properties, "numPr")
        number, level = self._numbers(numbers) if numbers is not None else (None, 0)
        if number is None and key in self.style_numbers:
            number, inherited = self.style_numbers[key]
            level = level or inherited
        if not text:
            return ""
        label = self._label(number, level) if number not in (None, "0") else ""
        outline = child(properties, "outlineLvl")
        heading = self.levels.get(key) or (int(attr(outline, "val", 9)) + 1 if outline is not None else 0)
        return ("#" * heading + " " if 0 < heading <= 9 else "") + label + text + "\n"

    def table(self, node) -> str:
        rows = []
        for row in self._inside(node, "tr"):
            cells = [" / ".join(filter(None, "".join(self.block(item) for item in cell).split("\n"))) for cell in self._inside(row, "tc")]
            rows.append("| " + " | ".join(cells) + " |\n")
        return "".join(rows)

    def _inside(self, node, name: str) -> Iterator[ET.Element]:
        for item in node:
            if local(item.tag) == name:
                yield item
            elif local(item.tag) in ("sdt", "sdtContent", "ins", "moveTo", "customXml"):
                yield from self._inside(item, name)

    def block(self, node) -> str:
        name = local(node.tag)
        if name == "p":
            return self.paragraph(node)
        if name == "tbl":
            return self.table(node)
        if name in self.SKIP:
            return ""
        return "".join(self.block(item) for item in node)

    def part(self, number: int) -> Iterator[str]:
        for node in self.package.stream(self.main, "body"):
            if text := self.block(node):
                yield text
        for kind, title in (("footnotes", "脚注"), ("endnotes", "尾注"), ("comments", "批注")):
            root = self.package.tree(self.notes[kind])
            for item in root if root is not None else ():
                if attr(item, "type") in ("separator", "continuationSeparator", "continuationNotice"):
                    continue
                if text := self.block(item).strip():
                    author = attr(item, "author")
                    yield f"[{title}{attr(item, 'id', '')}]{f'（{author}）' if author else ''} {text}\n"


class Slides:
    type, unit, names = "presentation", "slide", None
    lines = False

    def __init__(self, package: Package, main: str):
        self.package = package
        root, relations = package.tree(main), package.relations(main)
        if root is None:
            raise Failure()
        # sldId 同时有自己的 id 与带命名空间的关系 id，后者才指向幻灯片。
        links = [relations.get(next((value for key, value in item.attrib.items() if key.endswith("}id")), None))
                 for item in children(child(root, "sldIdLst"), "sldId")]
        self.slides = [link[1] for link in links if link]
        self.total = len(self.slides)

    @staticmethod
    def _body(node) -> str:
        lines = []
        for paragraph in children(node, "p"):
            text = ""
            for item in paragraph:
                if local(item.tag) == "br":
                    text += "\n"
                elif local(item.tag) in ("r", "fld") and (run := child(item, "t")) is not None:
                    text += run.text or ""
            if text.strip():
                properties = child(paragraph, "pPr")
                lines.append("  " * min(8, int(attr(properties, "lvl", 0)) if properties is not None else 0) + text.strip())
        return "".join(line + "\n" for line in lines)

    def _shapes(self, node) -> Iterator[str]:
        for item in node:
            name = local(item.tag)
            if name == "sp":
                place = next((sub for sub in item.iter() if local(sub.tag) == "ph"), None)
                kind = attr(place, "type", "") if place is not None else ""
                if kind in ("sldNum", "dt", "ftr"):
                    continue
                if text := self._body(child(item, "txBody")) if child(item, "txBody") is not None else "":
                    yield "# " + text if kind in ("title", "ctrTitle") else text
            elif name == "graphicFrame":
                for table in (sub for sub in item.iter() if local(sub.tag) == "tbl"):
                    for row in children(table, "tr"):
                        yield "| " + " | ".join(self._body(child(cell, "txBody")).strip().replace("\n", " / ") if child(cell, "txBody") is not None else ""
                                                for cell in children(row, "tc")) + " |\n"
            elif name in ("grpSp", "AlternateContent", "Choice"):
                yield from self._shapes(item)

    def part(self, number: int) -> Iterator[str]:
        name = self.slides[number - 1]
        root = self.package.tree(name)
        if root is None:
            return
        if attr(root, "show") in ("0", "false"):
            yield "（已隐藏的幻灯片）\n"
        yield from self._shapes(child(child(root, "cSld"), "spTree") or ())
        notes = self.package.tree(self.package.related(name, "notesSlide"))
        for shape in (item for item in notes.iter() if local(item.tag) == "sp") if notes is not None else ():
            place = next((sub for sub in shape.iter() if local(sub.tag) == "ph"), None)
            if place is not None and attr(place, "type") == "body" and child(shape, "txBody") is not None:
                if text := self._body(child(shape, "txBody")):
                    yield "备注：" + text


class Sheets:
    type, unit = "spreadsheet", "sheet"
    lines = True

    def __init__(self, package: Package, main: str):
        self.package = package
        root = package.tree(main)
        if root is None:
            raise Failure()
        relations = package.relations(main)
        related = {kind: path for kind, path in relations.values()}
        self.strings_path, self.strings = related.get("sharedStrings"), None
        properties = child(root, "workbookPr")
        self.epoch = datetime(1904, 1, 1) if properties is not None and attr(properties, "date1904") in ("1", "true") else datetime(1899, 12, 30)
        self.sheets, self.names = [], []
        for item in children(child(root, "sheets"), "sheet"):
            link = next((relations.get(value) for key, value in item.attrib.items() if local(key) == "id"), None)
            hidden = attr(item, "state") in ("hidden", "veryHidden")
            self.sheets.append(link[1] if link and link[0] == "worksheet" else None)
            self.names.append(attr(item, "name", "") + ("（隐藏）" if hidden else ""))
        self.total = len(self.sheets)
        self.formats = self._formats(package.tree(related.get("styles")))

    @staticmethod
    def _formats(root) -> list[str]:
        """每个单元格样式对应的显示方式：date、time、datetime、percent:N 或空。"""
        custom = {attr(item, "numFmtId"): attr(item, "formatCode", "") for item in children(child(root, "numFmts"), "numFmt")}
        builtin = {**dict.fromkeys(("14", "15", "16", "17", *map(str, range(27, 32)), "36", *map(str, range(50, 55)), "57", "58"), "date"),
                   **dict.fromkeys(("18", "19", "20", "21", "32", "33", "45", "46", "47"), "time"), "22": "datetime", "9": "percent:0", "10": "percent:2"}

        def kind(number: str) -> str:
            if number not in custom:
                return builtin.get(number, "")
            code = re.sub(r'"[^"]*"|\\.|_.|\*.|\[(?!h+\]|m+\]|s+\])[^\]]*\]', "", custom[number]).split(";")[0].lower()
            if "%" in code:
                return f"percent:{len(match[1]) if (match := re.search(r'\.([0#]+)', code)) else 0}"
            if "general" in code or not re.search(r"[ymdhs]", code):
                return ""
            day, clock = re.search(r"[yd]", code) or "m" in code and not re.search(r"[hs]", code), re.search(r"[hs]", code)
            return "datetime" if day and clock else "date" if day else "time"
        return [kind(attr(item, "numFmtId", "0")) for item in children(child(root, "cellXfs"), "xf")]

    def _string(self, index: int) -> str:
        if self.strings is None:
            self.strings = [self._text(item) for item in self.package.stream(self.strings_path, "sst")] if self.strings_path else []
        return self.strings[index] if 0 <= index < len(self.strings) else ""

    @staticmethod
    def _text(node) -> str:
        return "".join(item.text or "" if local(item.tag) == "t" else "".join(sub.text or "" for sub in children(item, "t"))
                       for item in node if local(item.tag) in ("t", "r"))

    def _value(self, cell) -> str:
        kind, value = attr(cell, "t", "n"), child(cell, "v")
        if kind == "inlineStr":
            return self._text(child(cell, "is")) if child(cell, "is") is not None else ""
        text = value.text or "" if value is not None else ""
        if not text:
            formula = child(cell, "f")
            return "=" + formula.text if formula is not None and formula.text else ""
        if kind == "s":
            return self._string(int(text))
        if kind == "b":
            return "TRUE" if text == "1" else "FALSE"
        if kind != "n":
            return text
        style = int(attr(cell, "s", 0))
        display = self.formats[style] if style < len(self.formats) else ""
        try:
            number = float(text)
            if display.startswith("percent"):
                return f"{number * 100:.{min(6, int(display[8:]))}f}%"
            if display == "time" and 0 <= number < 1 or display in ("date", "datetime") and 0 <= number < 2958466:
                moment = self.epoch + timedelta(seconds=round(number * 86400))
                return moment.strftime({"date": "%Y-%m-%d", "time": "%H:%M:%S", "datetime": "%Y-%m-%d %H:%M:%S"}[display])
            return f"{number:.15g}" if "e" not in f"{number:.15g}" else text
        except (ValueError, OverflowError):
            return text

    def part(self, number: int) -> Iterator[str]:
        name = self.sheets[number - 1]
        if name is None:
            return
        row_number = 0
        for row in self.package.stream(name, "sheetData"):
            row_number = int(attr(row, "r", row_number + 1))
            cells: list[str] = []
            for cell in children(row, "c"):
                text = self._value(cell)
                if not text.strip():
                    continue
                column = len(cells)
                if match := re.match(r"[A-Z]+", attr(cell, "r", "")):
                    column = 0
                    for mark in match[0]:
                        column = column * 26 + ord(mark) - 64
                    column -= 1
                if column >= MAX_COLUMNS:
                    break
                cells += [""] * (column - len(cells)) + [re.sub(r"\s+", " ", text).strip()]
            if cells:
                yield f"{row_number}\t" + "\t".join(cells) + "\n"


def open_document(source: RangeFile):
    head = source.read(1024)
    source.seek(0)
    if b"%PDF-" in head:
        return Pdf(source)
    if head[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        raise Failure("legacy")
    if head[:4] != b"PK\x03\x04":
        raise Failure("unsupported")
    package = Package(source)
    main = package.related("", "officeDocument")
    root = None
    if main and (stream := package.open(main, MAX_LARGE_XML)) is not None:
        with stream:
            root = next(local(node.tag) for _, node in ET.iterparse(stream, events=("start",)))
    reader = {"document": Word, "workbook": Sheets, "presentation": Slides}.get(root)
    if reader is None:
        raise Failure("unsupported")
    return reader(package, main)


# ---------- 读取与查找 ----------

def json_size(text: str) -> int:
    return len(json.dumps(text, ensure_ascii=False).encode("utf-8", "replace")) - 2


def read_parts(document, request: dict, deadline: float) -> dict:
    """从 start／offset 起取文字，直到达到字符数、字节数或时间上限；next 是可以接着读的位置。"""
    limit, budget = request["limit"], request["budget"]
    end = min(document.total, request["end"] or document.total)
    parts, empty, following = [], [], None
    for number in range(request["start"], end + 1):
        if parts and (limit <= 0 or budget <= 64) or number > request["start"] and time.monotonic() > deadline:
            following = [number, 0]
            break
        skip = request["offset"] if number == request["start"] else 0
        position, pieces, found = skip, [], False
        for block in document.part(number):
            found = True
            if skip >= len(block):
                skip -= len(block)
                continue
            block, skip = block[skip:], 0
            if following is None and (limit <= 0 or pieces and time.monotonic() > deadline):
                following = [number, position]
            if following is not None:
                break
            taken = block[:limit]
            while taken and json_size(taken) > budget:
                taken = taken[:max(1, len(taken) * 9 // 10) if len(taken) > 1 else 0]
            pieces.append(taken)
            position += len(taken)
            limit -= len(taken)
            budget -= json_size(taken)
            if len(taken) < len(block):
                following = [number, position]
                break
        budget -= 64  # 各部分的标题
        if pieces:
            parts.append({"n": number, "text": "".join(pieces)})
        elif not found:
            empty.append(number)
        if following is not None:
            break
    return {"parts": parts, "empty": empty, "next": following}


def folded(text: str) -> tuple[str, list[int]]:
    """去掉空白并转小写，另返回每个字符在原文里的位置：PDF 会在词句中间换行。"""
    marks, places = [], []
    for index, mark in enumerate(text):
        if not mark.isspace():
            for low in mark.lower():
                marks.append(low)
                places.append(index)
    return "".join(marks), places


def find(document, request: dict, deadline: float) -> dict:
    wanted = folded(request["query"])[0]
    end = min(document.total, request["end"] or document.total)
    matches, empty, budget = [], [], request["budget"]

    def scan(number: int, text: str, base: int) -> list[int] | None:
        nonlocal budget
        flat, places = folded(text)
        at = flat.find(wanted)
        last = -1
        while at >= 0:
            first, stop = places[at], places[at + len(wanted) - 1] + 1
            if first >= last:  # 同一片段里的多次命中只列一次
                low, high = max(0, first - EXCERPT), min(len(text), stop + EXCERPT)
                excerpt = re.sub(r"\s+", " ", text[low:high]).strip()
                if len(matches) >= MAX_MATCHES or matches and json_size(excerpt) + 80 > budget:
                    return [number, base + first]
                budget -= json_size(excerpt) + 80
                matches.append({"n": number, "offset": base + low, "text": excerpt})
                last = high
            at = flat.find(wanted, at + len(wanted))
        return None

    for number in range(request["start"], end + 1):
        if number > request["start"] and time.monotonic() > deadline:
            return {"matches": matches, "empty": empty, "next": [number, 0]}
        skip = request["offset"] if number == request["start"] else 0
        found = False
        if document.lines:
            position = 0
            for block in document.part(number):
                found = True
                stop = scan(number, block, position) if position >= skip else None
                position += len(block)
                if stop is None and time.monotonic() > deadline:
                    stop = [number, position]
                if stop:
                    return {"matches": matches, "empty": empty, "next": stop}
        else:
            text = "".join(document.part(number))
            found = bool(text)
            if stop := scan(number, text[skip:], skip):
                return {"matches": matches, "empty": empty, "next": stop}
        if not found:
            empty.append(number)
    return {"matches": matches, "empty": empty, "next": None}


def main() -> None:
    # 回应走原来的标准输出；第三方库若自己打印内容，不能混进协议。
    try:
        try:
            import resource
            resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
            resource.setrlimit(resource.RLIMIT_CPU, (90, 90))
            if sys.platform == "linux":
                # 只计可写内存：PDFium 内置的分配器可能预留大段虚拟地址，按 RLIMIT_AS 计会受它影响。
                resource.setrlimit(resource.RLIMIT_DATA, (MEMORY, MEMORY))
        except (ImportError, ValueError, OSError):
            pass
        request = json.loads(sys.stdin.buffer.readline(8192))
        deadline = time.monotonic() + request["seconds"]
        document = open_document(RangeFile(request["size"]))
        if request["start"] > max(1, document.total):
            raise Failure("start")
        result = (find if request["query"] else read_parts)(document, request, deadline)
        result.update(type=document.type, unit=document.unit, total=document.total, names=document.names)
        data = json.dumps(result, ensure_ascii=False).encode("utf-8", "replace")
        emit({"result": len(data)})
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
    except Failure as reason:
        emit({"error": reason.code})
    except (MemoryError, RecursionError):
        emit({"error": "limit"})
    except (zipfile.BadZipFile, ET.ParseError, NotImplementedError, StopIteration, KeyError, IndexError, ValueError, TypeError,
            AttributeError, EOFError, OSError, RuntimeError, struct.error):
        emit({"error": "invalid"})


if __name__ == "__main__":
    main()
