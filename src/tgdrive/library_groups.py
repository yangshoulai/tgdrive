"""媒体库分组（相册、影视、书籍按文件夹，音乐按专辑）的汇总与翻页。

- 汇总要读一遍这一类的全部文件，与取第几页无关：逐行累加，每组只留 4 个样本，内存只随分组数量增长。
- 第一页的汇总结果留作快照，后面的页从同一份快照里取：不重算，期间有文件写入也不会漏掉或重复分组。
  没有任何写入时，重新打开第一页也直接复用（``Metadata.revision``）；有写入就重新汇总，不会看到旧内容。
- 快照只存分组与样本的路径，每页现查样本文件，已删除的不再返回；一组的样本全都不在了时按最新的汇总换上这一组，合计随之更新。
  一段时间不用就丢弃，丢弃后续取会从头返回（api.py 的 ``_groups``），不能沿用旧的位置。
"""

from __future__ import annotations

import secrets
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field

SAMPLES = 4


@dataclass(slots=True)
class Group:
    name: str                       # 文件夹路径；专辑为专辑名
    folder: str = ""                # 没有专辑的歌曲所在的文件夹
    count: int = 0
    size: int = 0
    latest: float = 0.0
    duration: float = 0.0
    artist: str | None = None       # 只有一位艺人时的名字
    artists: int = 0                # 0 没有、1 一位、2 多位
    year: object = None
    samples: list[tuple] = field(default_factory=list)   # (排序键…, 路径)

    def add(self, order: tuple, size: int | None, stamp: float) -> None:
        self.count += 1
        self.size += size or 0
        self.latest = max(self.latest, stamp)
        self.samples.append(order)
        if len(self.samples) > 32:
            self.trim()

    def trim(self) -> None:
        self.samples.sort()
        del self.samples[SAMPLES:]

    def tag(self, artist: str | None, year: object, duration: float) -> None:
        self.duration += duration
        if artist and artist != self.artist:
            self.artists += 1
            self.artist = artist
        if year is not None and (self.year is None or (isinstance(year, str), year) > (isinstance(self.year, str), self.year)):
            self.year = year


def by_folder(rows, *, newest: bool) -> list[Group]:
    """rows：(路径, 大小, 时间)。样本取最新的（相册）或路径最靠前的；分组按最近时间倒序。"""
    groups: dict[str, Group] = {}
    for key, size, stamp in rows:
        folder = key[:key.rfind("/") + 1]
        group = groups.get(folder) or groups.setdefault(folder, Group(folder))
        group.add((-stamp, key) if newest else (key,), size, stamp)
    for group in groups.values():
        group.trim()
    return sorted(groups.values(), key=lambda group: (-group.latest, group.name))


def by_album(rows) -> list[Group]:
    """rows：(路径, 大小, 时间, 专辑, 艺人, 年份, 时长, 曲目号)。没有专辑的按文件夹分组，排在全部专辑之后。"""
    groups: dict[tuple[str, str], Group] = {}
    for key, size, stamp, album, artist, year, duration, track in rows:
        folder = "" if album else key[:key.rfind("/") + 1]
        group = groups.get((album, folder)) or groups.setdefault((album, folder), Group(album, folder))
        group.add((track, key), size, stamp)
        group.tag(artist, year, duration or 0)
    for group in groups.values():
        group.trim()
    return sorted(groups.values(), key=lambda group: (not group.name, group.name, group.folder))


@dataclass(slots=True)
class Snapshot:
    ident: str
    owner: tuple                    # 账号、浏览方式、收录范围与搜索词；别的查询不能用这份快照
    revision: int
    groups: list[Group]             # 已经清空的分组留着空位（count 为 0），后面的位置才不会移动
    used: float

    @property
    def files(self) -> int:
        """与分组同一份数据：翻页时换上或清空过分组，合计随之改变。"""
        return sum(group.count for group in self.groups)

    @property
    def total(self) -> int:
        return sum(group.count > 0 for group in self.groups)


class Snapshots:
    KEEP_SECONDS = 600.0
    MAX_SNAPSHOTS = 32
    MAX_GROUPS = 100_000            # 全部快照合计；一份就超过时也留着这一份，否则翻不了页

    def __init__(self) -> None:
        self._items: OrderedDict[str, Snapshot] = OrderedDict()
        self._lock = threading.Lock()

    def find(self, owner: tuple, ident: str, revision: int, first: bool) -> Snapshot | None:
        """续页按编号取；第一页只在这期间没有任何写入时复用。"""
        now = time.monotonic()
        with self._lock:
            for key in [key for key, item in self._items.items() if now - item.used > self.KEEP_SECONDS]:
                del self._items[key]
            found = next((item for item in self._items.values() if item.owner == owner and item.revision == revision), None) if first else self._items.get(ident)
            if found is None or found.owner != owner:
                return None
            found.used = now
            self._items.move_to_end(found.ident)
            return found

    def add(self, owner: tuple, revision: int, groups: list[Group]) -> Snapshot:
        item = Snapshot(secrets.token_urlsafe(12), owner, revision, groups, time.monotonic())
        with self._lock:
            self._items[item.ident] = item
            while len(self._items) > 1 and (len(self._items) > self.MAX_SNAPSHOTS or sum(len(value.groups) for value in self._items.values()) > self.MAX_GROUPS):
                self._items.popitem(last=False)
        return item
