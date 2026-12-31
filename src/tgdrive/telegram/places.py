"""各 Bot 实际写入哪个频道：两份副本是否真的分开，只能按 Telegram 返回的数字频道 ID 判断。

通道设置接受 ``-100…`` 与 ``@用户名``，同一个频道可以有几种写法，也可以由几个 Bot 共用。数字写法本身就是频道 ID；
用户名要向 Telegram 查询一次，结果存在 ``telegram_bots.chat_id``。查到之前返回 None（待核实），不能当作另一个频道。
"""

from __future__ import annotations

import json


def places(db) -> dict[str, str | None]:
    """Bot 编号 → 数字频道 ID；None 表示还没有核实。"""
    rows = db.execute("SELECT id,channel_id,chat_id FROM telegram_bots").fetchall()
    found: dict[str, str | None] = {}
    names: dict[str, str] = {}
    for row in rows:
        channel = str(row["channel_id"])
        place = row["chat_id"] if channel.startswith("@") else channel
        found[str(row["id"])] = place
        if place and channel.startswith("@"):
            names[channel.casefold()] = place
    # 用户名不区分大小写：同名通道里有一个查到了，其余也就知道了。
    return {str(row["id"]): found[str(row["id"])] or names.get(str(row["channel_id"]).casefold()) for row in rows}


def bot_of(ref: str) -> str | None:
    """分片引用里的 Bot 编号；保存在服务器本机的分片返回 None。"""
    try:
        value = json.loads(ref)
        return str(value["bot"]) if value.get("v") == 1 and "bot" in value else None
    except (TypeError, ValueError, AttributeError):
        return None


def bot_sql(column: str) -> str:
    """bot_of 的 SQL 写法。本机分片的引用不是 JSON，要先判断再取值。"""
    return f"CASE WHEN json_valid({column}) THEN CAST(json_extract({column},'$.bot') AS TEXT) END"
