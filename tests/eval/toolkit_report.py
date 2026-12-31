"""工具按需加载的离线估算（docs/assistant-design.md §60）：不启动服务、不调用模型、不产生费用，几秒内完成。

用 cases.json 的真实问法，算出每次请求带上多少工具定义、需要的工具组有没有提前准备好，以及猜漏一次要多花多少：

    .venv-net/bin/python tests/eval/toolkit_report.py [--terminal web|desktop|telegram]

猜漏时模型要先调用 load_tools，多请求一次，整份系统提示词、历史与工具定义再付一遍，所以不能只看定义变小了多少。
数字按助手自己的算法（字数的一半）估算，只适合对比改动前后；是否真的省钱、成功率有没有变，以 assistant_eval.py 的真实模型结果为准。
"""

from __future__ import annotations

import argparse
import json
import pathlib
from dataclasses import dataclass

from tgdrive.assistant import service as _service  # noqa: F401  注册全部工具
from tgdrive.assistant import prompts, toolkits
from tgdrive.assistant.tools import TERMINALS, TOOLS, effective_tools, tools_for

CASES = pathlib.Path(__file__).resolve().parent / "cases.json"
RECENT = 3  # 与 trace.recent_use 相同：按最近几条用户消息猜


@dataclass
class Turn:
    case: str
    group: str
    prompt: str
    need: set[str]  # 完成这一轮必须有的工具组；空表示常用工具就够
    prepared: set[str]
    offered: int  # 带上的工具定义（估算 token）
    everything: int  # 不按需加载时
    base: int  # 系统提示词

    @property
    def missed(self) -> set[str]:
        return self.need - self.prepared


def size(tools: dict) -> int:
    return len(json.dumps([vars(spec.definition()) for spec in tools.values()], ensure_ascii=False, separators=(",", ":"))) // 2


def needed(turn: dict, tools: dict) -> set[str]:
    """从判断条件推出需要的组。几选一的工具里只要有一个是常用工具，就不需要加载；这一轮无权使用的不算。"""
    kits = {turn["kit"]} if turn.get("kit") else set()
    choices = [[name] for name in turn.get("tools_all", [])]
    choices += [turn.get("tools_any") or [], [f"propose_{kind}" for kind in turn.get("actions_any", [])]]
    for names in choices:
        found = [toolkits.KIT_OF.get(name) for name in names if name in tools]
        if found and all(found):
            kits.add(found[0])
    return kits & set(toolkits.available(tools))


def simulate(cases: list[dict], terminal: str = "web") -> list[Turn]:
    capabilities = {"capabilities": [spec.requires for spec in TOOLS.values() if getattr(spec, "requires", None)]}
    turns = []
    for case in cases:
        tools = tools_for(effective_tools({}, case.get("level") or "write"), terminal, capabilities)
        texts, used = [], set()
        for turn in case.get("turns") or [case]:
            texts.append(turn["prompt"])
            prepared = toolkits.guess(texts[-RECENT:], used)
            need = needed(turn, tools)
            offered = toolkits.offer(tools, prepared)
            system = prompts.system_prompt(date="2026-01-01", timezone="Asia/Shanghai", scope_root="", can_write=True, can_read_text=True,
                                           terminal=terminal, tool_names=set(offered), permitted=set(tools))
            turns.append(Turn(case["id"], case.get("group", ""), turn["prompt"], need, prepared & set(toolkits.available(tools)), size(offered),
                              size({name: spec for name, spec in tools.items() if name != toolkits.LOADER}), len(system) // 2))
            # 下一轮：这一轮用过的组会一直带着（trace.recent_use 取最近的工具调用）。
            used |= {name for kit in need for name in toolkits.KITS[kit].tools if name in tools}
    return turns


def summarize(turns: list[Turn]) -> dict:
    count = len(turns)
    needing = [turn for turn in turns if turn.need]
    missed = [turn for turn in turns if turn.missed]
    average = lambda values: round(sum(values) / count)
    saved, full = average(t.everything - t.offered for t in turns), average(t.everything + t.base for t in turns)
    # 每次猜漏多发一次请求（系统提示词与当时的定义），摊到全部轮次后与省下的定义比较。历史消息与缓存折扣没有算进来。
    extra = average((t.base + t.offered) if t.missed else 0 for t in turns)
    return {"turns": count, "tools_all": average(t.everything for t in turns), "tools_offered": average(t.offered for t in turns), "system": average(t.base for t in turns),
            "saved": saved, "saved_share": round(saved / full, 3), "miss_cost": extra, "net_saved": saved - extra,
            "needing": len(needing), "prepared": len(needing) - len(missed), "unused_kits": round(sum(len(t.prepared - t.need) for t in turns) / count, 2)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--terminal", choices=TERMINALS, action="append")
    args = parser.parse_args()
    cases = json.loads(CASES.read_text())
    for terminal in args.terminal or TERMINALS:
        turns = simulate(cases, terminal)
        result = summarize(turns)
        print(f"{terminal}：{result['turns']} 轮；工具定义平均 {result['tools_offered']}（全部带上 {result['tools_all']}），系统提示词 {result['system']}")
        print(f"  每次请求省 {result['saved']}（{result['saved_share']:.0%}）；需要工具组的 {result['needing']} 轮里提前准备好 {result['prepared']} 轮，"
              f"猜漏平均每轮多付 {result['miss_cost']}；净省 {result['net_saved']}")
        print(f"  平均多准备了 {result['unused_kits']} 组用不到的工具")
        for turn in turns:
            if turn.missed:
                print(f"  没猜到 {turn.case}：{'、'.join(sorted(turn.missed))} ← {turn.prompt}")


if __name__ == "__main__":
    main()
