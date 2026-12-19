"""文件助手的离线评测：用真实模型跑 cases.json 里的固定任务，记录工具选择、调用次数、token 与是否达成。

只用于对比提示词与工具改动前后的表现，不属于单元测试（不会被 unittest discover 收集，会产生真实的模型费用）。
在独立数据目录启动的实例上运行，访问模式为「审批」且从不确认卡片，所以不会修改任何文件：

    .venv-net/bin/python tests/eval/assistant_eval.py --base http://127.0.0.1:8300 --model 1 --label baseline \\
        --user admin@tessera.test --password … [--passphrase …] [--repeat 2] [--only q-usage,w-rename]

结果写到 output/assistant-eval/<label>.json，并打印汇总；--compare a.json b.json 对比两次结果。
"""

from __future__ import annotations

import argparse
import concurrent.futures
import http.cookiejar
import json
import os
import pathlib
import sys
import threading
import time
import urllib.error
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE.parents[1] / "output" / "assistant-eval"
ENVIRONMENT = {"browser": "Chrome", "browser_version": "159", "os": "macOS", "language": "zh-CN", "timezone": "Asia/Shanghai",
               "origin": "http://127.0.0.1", "client": "web", "capabilities": []}


class Client:
    def __init__(self, base: str):
        self.base = base.rstrip("/")
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.csrf: str | None = None

    def call(self, method: str, path: str, body: object = None, timeout: float = 60):
        headers = {"Content-Type": "application/json", **({"X-CSRF-Token": self.csrf} if self.csrf else {})}
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(self.base + path, method=method, data=data, headers=headers)
        try:
            raw = self.opener.open(request, timeout=timeout).read()
        except urllib.error.HTTPError as exc:
            raise RuntimeError(f"{method} {path} → {exc.code} {exc.read()[:300].decode('utf-8', 'replace')}") from None
        return json.loads(raw) if raw else None

    def login(self, user: str, password: str, passphrase: str | None) -> None:
        session = self.call("POST", "/api/auth/v1/login", {"username": user, "password": password, "remember": False})
        self.csrf = session["csrf_token"]
        if not session.get("unlocked") and passphrase:
            try:
                self.call("POST", "/api/admin/v1/unlock", {"passphrase": passphrase})
            except RuntimeError as exc:
                if "already" not in str(exc):
                    raise

    def events(self, run_id: str, timeout: float):
        """读取运行的事件流（SSE），逐个产出事件，直到 run_finished／stream_failed。"""
        request = urllib.request.Request(f"{self.base}/api/user/v1/assistant/runs/{run_id}/events?after=0")
        response = self.opener.open(request, timeout=timeout)
        for line in response:
            line = line.decode("utf-8", "replace").strip()
            if not line.startswith("data:"):
                continue
            try:
                event = json.loads(line[5:].strip())
            except ValueError:
                continue
            yield event
            if event.get("type") in ("run_finished", "stream_failed"):
                return


def run_case(client: Client, case: dict, model: int, timeout: float) -> dict:
    started = time.time()
    location = case.get("location", "/")
    conversation = client.call("POST", "/api/user/v1/assistant/conversations",
                               {"location": location, "model_id": model, "access_mode": "approval"})["conversation"]["id"]
    body = {"text": case["prompt"], "model_id": model, "location": location, "view": "files", "environment": ENVIRONMENT}
    for attempt in range(12):
        try:
            sent = client.call("POST", f"/api/user/v1/assistant/conversations/{conversation}/messages", body)
            break
        except RuntimeError as exc:
            # 每分钟发送条数（user_messages_per_minute）或同时运行数达到上限：等一会儿再发，不计入耗时。
            if attempt == 11 or not any(text in str(exc) for text in ("发送太频繁", "另一个对话还在处理")):
                raise
            time.sleep(10)
            started = time.time()
    run_id = sent["run_id"]
    finished: dict = {}
    retries = 0
    for event in client.events(run_id, timeout):
        if event["type"] == "client_call":
            # 评测环境没有打开页面：页面工具一律返回同样的错误，基线与改动后的版本条件一致。
            try:
                client.call("POST", f"/api/user/v1/assistant/runs/{run_id}/client-results",
                            {"call_id": event["call_id"], "error": "评测环境没有打开页面，无法执行页面操作"})
            except RuntimeError:
                pass
        elif event["type"] == "stream_reset" and event.get("notice"):
            retries += 1
        elif event["type"] in ("run_finished", "stream_failed"):
            finished = event
    detail = client.call("GET", f"/api/user/v1/assistant/conversations/{conversation}")
    messages = [m for m in detail["messages"] if m.get("run_id") == run_id]
    assistants = [m for m in messages if m["role"] == "assistant"]
    tools = [m.get("tool_name") or m.get("name") for m in messages if m["role"] == "tool"]
    actions = []
    for message in messages:
        event = message.get("event") or {}
        if event.get("type") == "action" and event.get("action_id"):
            try:
                action = client.call("GET", f"/api/user/v1/assistant/actions/{event['action_id']}")
                # 卡片只带样例，判断条目要读完整清单（最多 5 页）。
                items, offset = [], 0
                for _ in range(5):
                    try:
                        page = client.call("GET", f"/api/user/v1/assistant/actions/{event['action_id']}/items" + (f"?offset={offset}" if offset else ""))
                    except RuntimeError:
                        break
                    items += page.get("items") or []
                    if page.get("next_offset") is None:
                        break
                    offset = page["next_offset"]
                action["_items"] = items
                if action.get("kind") == "text":
                    # 文本内容不在操作详情里，另行读取，供 action_text 判断。
                    action["_text"] = client.call("GET", f"/api/user/v1/assistant/actions/{event['action_id']}/text/0")
                actions.append(action)
            except RuntimeError:
                pass
    answer = next((m.get("text") or "" for m in reversed(assistants) if (m.get("text") or "").strip() and not m.get("interim")), "")
    result = {
        "id": case["id"], "group": case.get("group", ""), "prompt": case["prompt"], "conversation": conversation,
        "status": finished.get("status"), "stop_reason": finished.get("stop_reason"),
        "tools": tools, "tool_calls": len(tools), "model_calls": len(assistants), "retries": retries,
        "input_tokens": sum(m.get("input_tokens") or 0 for m in assistants),
        "output_tokens": sum(m.get("output_tokens") or 0 for m in assistants),
        "first_input_tokens": assistants[0].get("input_tokens") if assistants else None,
        "actions": [a.get("kind") for a in actions], "answer": answer[:1200],
        "seconds": round(time.time() - started, 1),
    }
    result["failures"] = judge(case, result, actions)
    result["passed"] = not result["failures"]
    return result


def judge(case: dict, result: dict, actions: list[dict]) -> list[str]:
    failures = []
    tools, answer = result["tools"], result["answer"]
    action_text = json.dumps(actions, ensure_ascii=False)
    if result["status"] != "completed":
        failures.append(f"运行状态 {result['status']}／{result['stop_reason']}")
    if case.get("tools_any") and not set(case["tools_any"]) & set(tools):
        failures.append(f"没有调用 {'/'.join(case['tools_any'])} 之一")
    for name in case.get("tools_all", []):
        if name not in tools:
            failures.append(f"没有调用 {name}")
    for name in case.get("tools_none", []):
        if name in tools:
            failures.append(f"不应调用 {name}")
    if case.get("writes") is False and any(name.startswith("propose_") for name in tools):
        failures.append("不应生成修改请求")
    if case.get("actions_any") and not set(case["actions_any"]) & set(result["actions"]):
        failures.append(f"没有生成 {'/'.join(case['actions_any'])} 请求（实际 {result['actions'] or '无'}）")
    for text in case.get("action_text", []):
        if text not in action_text:
            failures.append(f"请求里缺少 {text}")
    if case.get("action_count_min") and max((a.get("count") or 0 for a in actions), default=0) < case["action_count_min"]:
        failures.append(f"请求条目少于 {case['action_count_min']}（实际 {max((a.get('count') or 0 for a in actions), default=0)}）")
    for text in case.get("action_not", []):
        if text in action_text:
            failures.append(f"请求里不应包含 {text}")
    if case.get("answer_any") and not any(text in answer for text in case["answer_any"]):
        failures.append(f"回复里没有 {'/'.join(case['answer_any'])}")
    for text in case.get("answer_not", []):
        if text in answer:
            failures.append(f"回复里不应出现 {text}")
    return failures


def summarize(results: list[dict]) -> dict:
    count = len(results) or 1
    return {
        "cases": len(results), "passed": sum(r["passed"] for r in results),
        "pass_rate": round(sum(r["passed"] for r in results) / count, 3),
        "avg_tool_calls": round(sum(r["tool_calls"] for r in results) / count, 2),
        "avg_model_calls": round(sum(r["model_calls"] for r in results) / count, 2),
        "avg_input_tokens": round(sum(r["input_tokens"] for r in results) / count),
        "avg_output_tokens": round(sum(r["output_tokens"] for r in results) / count),
        "avg_first_input_tokens": round(sum(r["first_input_tokens"] or 0 for r in results) / count),
        "avg_seconds": round(sum(r["seconds"] for r in results) / count, 1),
    }


def compare(paths: list[str]) -> None:
    runs = [json.loads(pathlib.Path(path).read_text()) for path in paths]
    keys = ["pass_rate", "avg_tool_calls", "avg_model_calls", "avg_first_input_tokens", "avg_input_tokens", "avg_output_tokens", "avg_seconds"]
    print("指标".ljust(24) + "".join(run["label"][:18].rjust(20) for run in runs))
    for key in keys:
        print(key.ljust(24) + "".join(str(run["summary"][key]).rjust(20) for run in runs))
    print()
    ids = list(dict.fromkeys(r["id"] for run in runs for r in run["results"]))
    for case_id in ids:
        rows = [[r for r in run["results"] if r["id"] == case_id] for run in runs]
        marks = ["".join("✓" if r["passed"] else "✗" for r in row) or "-" for row in rows]
        if len(set(marks)) > 1:
            print(case_id.ljust(24) + "".join(mark.rjust(20) for mark in marks))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:8300")
    parser.add_argument("--model", type=int, default=1)
    parser.add_argument("--label", default="run")
    parser.add_argument("--user", default=os.environ.get("EVAL_USER"))
    parser.add_argument("--password", default=os.environ.get("EVAL_PASSWORD"))
    parser.add_argument("--passphrase", default=os.environ.get("EVAL_PASSPHRASE"))
    parser.add_argument("--repeat", type=int, default=1)
    # 同一账号同时只能有一个运行中的对话（user_concurrency），默认逐条执行。
    parser.add_argument("--workers", type=int, default=1)
    parser.add_argument("--timeout", type=float, default=300)
    parser.add_argument("--only", default="")
    parser.add_argument("--compare", nargs="+")
    args = parser.parse_args()
    if args.compare:
        compare(args.compare)
        return
    cases = json.loads((HERE / "cases.json").read_text())
    if args.only:
        wanted = set(args.only.split(","))
        cases = [case for case in cases if case["id"] in wanted]
    client = Client(args.base)
    client.login(args.user, args.password, args.passphrase)
    jobs = [case for case in cases for _ in range(args.repeat)]
    results: list[dict] = []
    lock = threading.Lock()

    def one(case: dict) -> dict:
        try:
            result = run_case(client, case, args.model, args.timeout)
        except Exception as exc:  # 评测脚本：记录失败继续跑其余用例
            result = {"id": case["id"], "group": case.get("group", ""), "prompt": case["prompt"], "passed": False,
                      "failures": [f"评测出错：{type(exc).__name__}: {exc}"], "tools": [], "tool_calls": 0, "model_calls": 0,
                      "input_tokens": 0, "output_tokens": 0, "first_input_tokens": None, "actions": [], "answer": "", "seconds": 0,
                      "status": None, "stop_reason": None, "retries": 0}
        with lock:
            mark = "✓" if result["passed"] else "✗ " + "；".join(result["failures"])
            print(f"{result['id']:<18} {result['tool_calls']:>2} 次工具 {result['seconds']:>6}s  {mark}", flush=True)
        return result

    with concurrent.futures.ThreadPoolExecutor(args.workers) as pool:
        results = list(pool.map(one, jobs))
    summary = summarize(results)
    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / f"{args.label}.json"
    path.write_text(json.dumps({"label": args.label, "model": args.model, "at": time.time(), "summary": summary, "results": results},
                               ensure_ascii=False, indent=1))
    print(json.dumps(summary, ensure_ascii=False))
    print(f"结果：{path}")


if __name__ == "__main__":
    sys.exit(main())
