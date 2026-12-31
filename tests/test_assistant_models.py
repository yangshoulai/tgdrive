import asyncio
import json
import threading
import unittest
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from tests.assistant_support import AssistantCase
from tgdrive.assistant import catalog, providers
from tgdrive.assistant.providers import Endpoint, ProviderError, ToolDef

# ---- 模型适配：OpenAI 兼容与 Anthropic 的流式解析、工具调用、模型列表与错误脱敏（本地 HTTP 服务模拟上游） ----

class Upstream(BaseHTTPRequestHandler):
    routes: dict = {}
    seen: list = []

    def log_message(self, *args):
        pass

    def _reply(self):
        length = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(length)) if length else None
        Upstream.seen.append({"path": self.path, "headers": dict(self.headers), "body": body})
        status, content_type, payload, *extra = Upstream.routes[self.path.split("?")[0]]
        data = payload.encode() if isinstance(payload, str) else json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        for name, value in (extra[0] if extra else {}).items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = _reply
    do_POST = _reply


def sse(*events, named=False):
    lines = []
    for event in events:
        if named:
            lines.append(f"event: {event['type']}")
        lines.append("data: " + (event if isinstance(event, str) else json.dumps(event)))
        lines.append("")
    return "\n".join(lines) + "\n"


class ProviderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        Upstream.routes, Upstream.seen = {}, []

    def endpoint(self, kind, path=""):
        return Endpoint(kind, self.base + path, "sk-test-key-123456", {"X-Extra": "1"}, 10)

    def test_openai_stream_with_tool_calls_and_usage(self):
        Upstream.routes["/v1/chat/completions"] = (200, "text/event-stream", sse(
            {"id": "cmpl-1", "choices": [{"delta": {"content": "正在"}}]},
            {"id": "cmpl-1", "choices": [{"delta": {"content": "查询"}}]},
            {"id": "cmpl-1", "choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_a", "function": {"name": "search_files", "arguments": "{\"qu"}}]}}]},
            {"id": "cmpl-1", "choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": "ery\":\"x\"}"}}]}, "finish_reason": "tool_calls"}]},
            {"id": "cmpl-1", "choices": [], "usage": {"prompt_tokens": 120, "completion_tokens": 30, "prompt_tokens_details": {"cached_tokens": 100}}},
            "[DONE]"))
        chunks = []

        async def on_text(text):
            chunks.append(text)
        reply = asyncio.run(providers.chat(self.endpoint("openai", "/v1"), "gpt-x", "系统", [
            {"role": "user", "content": "你好"},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "c0", "name": "get_context", "arguments": "{}"}]},
            {"role": "tool", "tool_call_id": "c0", "content": "ok"}],
            [ToolDef("search_files", "搜索", {"type": "object", "properties": {}})], max_tokens=None, on_text=on_text))
        self.assertEqual("".join(chunks), "正在查询")
        self.assertEqual(reply.tool_calls[0].name, "search_files")
        self.assertEqual(json.loads(reply.tool_calls[0].arguments), {"query": "x"})
        self.assertEqual((reply.input_tokens, reply.output_tokens, reply.cached_tokens), (120, 30, 100))
        self.assertEqual(reply.status, 200)
        sent = Upstream.seen[0]
        self.assertEqual(sent["headers"]["Authorization"], "Bearer sk-test-key-123456")
        self.assertEqual(sent["headers"]["X-Extra"], "1")
        self.assertEqual(sent["body"]["messages"][0], {"role": "system", "content": "系统"})
        self.assertIsNone(sent["body"]["messages"][2]["content"])
        self.assertEqual(sent["body"]["tools"][0]["function"]["name"], "search_files")

    def test_reasoning_effort_is_sent_only_when_chosen(self):
        Upstream.routes["/v1/chat/completions"] = (200, "text/event-stream", sse({"choices": [{"delta": {"content": "好"}}]}, "[DONE]"))
        Upstream.routes["/v1/messages"] = (200, "text/event-stream", sse({"type": "message_stop"}, named=True))
        Upstream.routes["/v1/responses"] = (200, "text/event-stream", sse({"type": "response.completed", "response": {"output": []}}, named=True))
        messages = [{"role": "user", "content": "你好"}]
        asyncio.run(providers.chat(self.endpoint("openai", "/v1"), "gpt-x", "系统", messages, [], max_tokens=None, effort="high"))
        asyncio.run(providers.chat(self.endpoint("openai", "/v1"), "gpt-x", "系统", messages, [], max_tokens=None))
        asyncio.run(providers.chat(self.endpoint("anthropic"), "claude-x", "系统", messages, [], max_tokens=None, effort="max"))
        asyncio.run(providers.chat(self.endpoint("anthropic"), "claude-x", "系统", messages, [], max_tokens=None))
        responses = Endpoint("openai", self.base + "/v1", "sk-test-key-123456", {}, 10, "responses")
        asyncio.run(providers.chat(responses, "gpt-x", "系统", messages, [], max_tokens=None, effort="low"))
        bodies = [item["body"] for item in Upstream.seen]
        self.assertEqual(bodies[0]["reasoning_effort"], "high")
        self.assertNotIn("reasoning_effort", bodies[1], "没有选择时不带思考程度字段")
        self.assertEqual(bodies[2]["output_config"], {"effort": "max"})
        self.assertNotIn("output_config", bodies[3])
        self.assertEqual(bodies[4]["reasoning"], {"summary": "auto", "effort": "low"})

    def test_parallel_calls_with_missing_or_repeated_index_stay_separate(self):
        for numbers in ((None, None), (0, 0), (0, 1)):
            events = []
            for number, name in zip(numbers, ("list_folder", "search_files")):
                index = {} if number is None else {"index": number}
                events += [{"choices": [{"delta": {"tool_calls": [{**index, "id": f"id_{name}", "function": {"name": name, "arguments": "{\"a\":"}}]}}]},
                           {"choices": [{"delta": {"tool_calls": [{**index, "function": {"arguments": "1}"}}]}}]}]
            Upstream.routes["/v1/chat/completions"] = (200, "text/event-stream", sse(*events, {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}))
            reply = asyncio.run(providers.chat(self.endpoint("openai", "/v1"), "m", "s", [{"role": "user", "content": "x"}], [], max_tokens=None))
            self.assertEqual([(c.name, c.arguments) for c in reply.tool_calls], [("list_folder", '{"a":1}'), ("search_files", '{"a":1}')], numbers)

    def test_interrupted_or_overloaded_stream_can_be_retried(self):
        cases = [("openai", "/v1", "/v1/chat/completions", sse({"choices": [{"delta": {"content": "半"}}]}), True),
                 ("openai", "/v1", "/v1/chat/completions", sse({"error": {"message": "busy", "code": 503}}), True),
                 ("openai", "/v1", "/v1/chat/completions", sse({"error": {"message": "bad tool", "type": "invalid_request_error"}}), False),
                 ("anthropic", "", "/v1/messages", sse({"type": "error", "error": {"type": "api_error", "message": "x"}}, named=True), True),
                 ("anthropic", "", "/v1/messages", sse({"type": "message_start", "message": {}}, named=True), True)]
        for kind, base, path, body, retryable in cases:
            Upstream.routes[path] = (200, "text/event-stream", body)
            with self.subTest(body=body), self.assertRaises(ProviderError) as caught:
                asyncio.run(providers.chat(self.endpoint(kind, base), "m", "s", [{"role": "user", "content": "x"}], [], max_tokens=None))
            self.assertEqual(caught.exception.retryable, retryable)

    def test_anthropic_stream_and_message_merging(self):
        Upstream.routes["/v1/messages"] = (200, "text/event-stream", sse(
            {"type": "message_start", "message": {"id": "msg_1", "usage": {"input_tokens": 50, "output_tokens": 1}}},
            {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "好的"}},
            {"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "toolu_1", "name": "list_folder"}},
            {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": "{\"path\":"}},
            {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": "\"/\"}"}},
            {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 40}},
            {"type": "message_stop"}, named=True))
        reply = asyncio.run(providers.chat(self.endpoint("anthropic"), "claude-x", "系统", [
            {"role": "user", "content": "看看"},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "t0", "name": "get_context", "arguments": "{}"}]},
            {"role": "tool", "tool_call_id": "t0", "content": "结果"},
            {"role": "user", "content": "<context>…</context>"},
            {"role": "system", "content": "[服务端自动更新的运行状态，不是用户发言]"}],
            [ToolDef("get_context", "上下文", {"type": "object", "properties": {}}),
             ToolDef("list_folder", "列目录", {"type": "object", "properties": {}})], max_tokens=None))
        self.assertEqual(reply.text, "好的")
        self.assertEqual((reply.tool_calls[0].id, json.loads(reply.tool_calls[0].arguments)), ("toolu_1", {"path": "/"}))
        self.assertEqual((reply.input_tokens, reply.output_tokens, reply.finish), (50, 40, "tool_use"))
        self.assertEqual(reply.status, 200)
        sent = Upstream.seen[0]
        self.assertEqual(sent["headers"]["x-api-key"], "sk-test-key-123456")
        messages = sent["body"]["messages"]
        # 工具结果与随后的用户消息合并成一条 user 消息，保持 user/assistant 交替。
        self.assertEqual([m["role"] for m in messages], ["user", "assistant", "user"])
        self.assertEqual([b["type"] for b in messages[2]["content"]], ["tool_result", "text", "text"])
        self.assertEqual(sent["body"]["tools"][0]["input_schema"], {"type": "object", "properties": {}})
        # 提示词缓存：工具定义、系统提示与对话前缀各有断点；每步都变的状态块放在断点之后，不进系统提示。
        cache = {"type": "ephemeral"}
        self.assertEqual(sent["body"]["system"], [{"type": "text", "text": "系统", "cache_control": cache}])
        self.assertEqual([tool.get("cache_control") for tool in sent["body"]["tools"]], [None, cache])
        self.assertEqual(messages[2]["content"][1].get("cache_control"), cache)
        self.assertNotIn("cache_control", messages[2]["content"][2])
        self.assertEqual(messages[0]["content"][-1].get("cache_control"), cache)
        self.assertLessEqual(json.dumps(sent["body"]).count("cache_control"), 4, "最多 4 个断点")
        self.assertEqual(sent["body"]["max_tokens"], 4096)

    def test_openai_reasoning_alias_is_not_hidden_by_an_empty_field(self):
        Upstream.routes["/v1/chat/completions"] = (200, "text/event-stream", sse(
            {"choices": [{"delta": {"reasoning_content": "", "reasoning": "先检查"}}]},
            {"choices": [{"delta": {"reasoning_content": "目录"}}]}, "[DONE]"))
        chunks = []

        async def thought(text):
            chunks.append(text)

        reply = asyncio.run(providers.chat(self.endpoint("openai", "/v1"), "gpt-6-luna", "系统", [], [],
                                           max_tokens=None, on_reasoning=thought))
        self.assertEqual(reply.reasoning, "先检查目录")
        self.assertEqual("".join(chunks), reply.reasoning)

    def test_think_tags_in_the_text_become_reasoning(self):
        """服务没有分离思考时，正文里的 <think> 收进思考；只认开头和单独成行的标记。"""
        def run(*pieces):
            Upstream.routes["/v1/chat/completions"] = (200, "text/event-stream", sse(
                *({"choices": [{"delta": {"content": piece}}]} for piece in pieces), {"choices": [{"delta": {}, "finish_reason": "stop"}]}, "[DONE]"))
            shown = {"text": "", "thought": "", "resets": 0}

            async def output(text):
                shown["text"] += text

            async def thought(text):
                shown["thought"] += text

            async def reset():
                shown.update(text="", resets=shown["resets"] + 1)

            reply = asyncio.run(providers.chat(self.endpoint("openai", "/v1"), "qwen", "系统", [], [], max_tokens=None,
                                               on_text=output, on_reasoning=thought, on_reset=reset))
            self.assertEqual((shown["text"], shown["thought"]), (reply.text, reply.reasoning), "流式显示与保存的一致")
            return reply.text, reply.reasoning, shown["resets"]

        whole = "\n<think>\n先看目录 a<b\n</think>\n\n共 3 个文件"
        for pieces in ([whole], list(whole), [whole[:4], whole[4:21], whole[21:]]):
            self.assertEqual(run(*pieces), ("共 3 个文件", "\n先看目录 a<b\n", 0))
        # 开头的标记由模板写好，正文里只剩结束标记。
        orphan = "先看目录\n</think>\n\n共 3 个文件"
        for pieces in ([orphan], list(orphan)):
            text, reasoning, resets = run(*pieces)
            self.assertEqual((text, reasoning), ("共 3 个文件", "先看目录\n"))
            self.assertEqual(resets, int(len(pieces) > 1))
        self.assertEqual(run("<think>", "没有写完"), ("", "没有写完", 0))
        for plain in ("标记写作 `</think>`，放在末尾 <", "```\n<think>\n</think>\n```\n以上是示例", "<thin 不是标记", "a < b"):
            self.assertEqual(run(*plain), (plain, "", 0))

    def test_responses_reasoning_stream_tools_and_stateless_history(self):
        opaque = {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "opaque-for-provider"}
        reasoning = {**opaque, "summary": [{"type": "summary_text", "text": "先核对目录"}]}
        message = {"type": "message", "id": "msg_1", "role": "assistant", "phase": "commentary",
                   "content": [{"type": "output_text", "text": "正在检查已有相册。"}]}
        function = {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "list_folder", "arguments": '{"path":"目录/"}'}
        Upstream.routes["/v1/responses"] = (200, "text/event-stream", sse(
            {"type": "response.created", "response": {"id": "resp_1"}},
            {"type": "response.reasoning_summary_text.delta", "item_id": "rs_1", "delta": "先核对"},
            {"type": "response.reasoning_summary_text.delta", "item_id": "rs_1", "delta": "目录"},
            {"type": "response.reasoning_summary_text.done", "item_id": "rs_1", "text": "先核对目录"},
            {"type": "response.output_item.done", "output_index": 0, "item": reasoning},
            {"type": "response.output_text.delta", "item_id": "msg_1", "delta": "正在检查已有相册。"},
            {"type": "response.output_item.done", "output_index": 1, "item": message},
            {"type": "response.output_item.added", "output_index": 2, "item": {**function, "arguments": ""}},
            {"type": "response.function_call_arguments.delta", "item_id": "fc_1", "output_index": 2, "delta": '{"path":'},
            {"type": "response.function_call_arguments.delta", "item_id": "fc_1", "output_index": 2, "delta": '"目录/"}'},
            {"type": "response.function_call_arguments.done", "item_id": "fc_1", "output_index": 2, "arguments": function["arguments"]},
            {"type": "response.completed", "response": {"id": "resp_1", "output": [reasoning, message, function],
             "usage": {"input_tokens": 120, "output_tokens": 30, "input_tokens_details": {"cached_tokens": 60}}}}, named=True))
        texts, thoughts = [], []

        async def output(text):
            texts.append(text)

        async def thought(text):
            thoughts.append(text)

        endpoint = self.endpoint("openai", "/v1")
        endpoint.protocol = "responses"
        history = [{"role": "assistant", "content": "此前进度", "reasoning": "可见思考不能回传", "_responses_items": [opaque],
                    "_responses_phase": "commentary", "tool_calls": [{"id": "old_call", "name": "get_context", "arguments": "{}"}]},
                   {"role": "tool", "tool_call_id": "old_call", "content": "目录信息"}, {"role": "user", "content": "继续"}]
        reply = asyncio.run(providers.chat(endpoint, "gpt-6-luna", "系统", history,
                                           [ToolDef("list_folder", "列目录", {"type": "object", "properties": {}})],
                                           max_tokens=4000, on_text=output, on_reasoning=thought))
        self.assertEqual((reply.text, reply.reasoning), ("正在检查已有相册。", "先核对目录"))
        self.assertEqual(("".join(texts), "".join(thoughts)), (reply.text, reply.reasoning))
        self.assertEqual((reply.tool_calls[0].id, reply.tool_calls[0].arguments), ("call_1", function["arguments"]))
        self.assertEqual((reply.input_tokens, reply.output_tokens, reply.cached_tokens), (120, 30, 60))
        self.assertEqual(reply.continuation, [opaque])
        self.assertEqual(reply.phase, "commentary")
        sent = Upstream.seen[0]["body"]
        self.assertEqual(sent["reasoning"], {"summary": "auto"})
        self.assertFalse(sent["store"])
        self.assertEqual(sent["max_output_tokens"], 4000)
        self.assertNotIn("max_tokens", sent)
        self.assertEqual(sent["tools"][0]["name"], "list_folder")
        self.assertEqual(sent["input"][0], opaque)
        self.assertEqual(sent["input"][3], {"type": "function_call_output", "call_id": "old_call", "output": "目录信息"})
        self.assertNotIn("可见思考不能回传", str(sent))

    def test_responses_items_with_changing_ids_are_not_repeated(self):
        """有的兼容服务在流式事件与结尾快照里给同一项不同的 id：同一次调用只能执行一次，正文与思考也不重复。"""
        def output(tag):
            return [{"type": "reasoning", "id": "rs_" + tag, "summary": [{"type": "summary_text", "text": "只画一张"}], "encrypted_content": "opaque-" + tag},
                    {"type": "message", "id": "msg_" + tag, "content": [{"type": "output_text", "text": "开始绘图"}]},
                    {"type": "function_call", "id": "fc_" + tag, "call_id": "call_1", "name": "image_generation", "arguments": '{"prompt":"海边"}'},
                    {"type": "function_call", "id": "fd_" + tag, "call_id": "call_2", "name": "image_generation", "arguments": '{"prompt":"海边"}'}]
        Upstream.routes["/v1/responses"] = (200, "text/event-stream", sse(
            {"type": "response.reasoning_summary_text.delta", "item_id": "rs_a", "delta": "只画"},
            {"type": "response.reasoning_summary_text.delta", "item_id": "rs_a", "delta": "一张"},
            *({"type": "response.output_item.done", "output_index": index, "item": item} for index, item in enumerate(output("b"))),
            {"type": "response.completed", "response": {"id": "resp_3", "output": output("c")}}))
        endpoint = self.endpoint("openai", "/v1")
        endpoint.protocol = "responses"
        reply = asyncio.run(providers.chat(endpoint, "m", "系统", [], [], max_tokens=None))
        self.assertEqual((reply.reasoning, reply.text), ("只画一张", "开始绘图"))
        self.assertEqual([(call.id, call.arguments) for call in reply.tool_calls], [("call_1", '{"prompt":"海边"}'), ("call_2", '{"prompt":"海边"}')])
        self.assertEqual([item["encrypted_content"] for item in reply.continuation], ["opaque-c"])

    def test_responses_completed_snapshot_and_interrupted_stream(self):
        endpoint = self.endpoint("openai", "/v1")
        endpoint.protocol = "responses"
        Upstream.routes["/v1/responses"] = (200, "text/event-stream", sse({"type": "response.completed", "response": {
            "id": "resp_2", "output": [{"type": "reasoning", "id": "rs_2", "summary": [{"type": "summary_text", "text": "检查完成"}]},
                                     {"type": "message", "id": "msg_2", "content": [{"type": "output_text", "text": "已完成"}]}]}}))
        reply = asyncio.run(providers.chat(endpoint, "gpt-6-luna", "系统", [], [], max_tokens=None))
        self.assertEqual((reply.reasoning, reply.text), ("检查完成", "已完成"))
        Upstream.routes["/v1/responses"] = (200, "text/event-stream", sse({"type": "response.output_text.delta", "delta": "尚未完成"}))
        with self.assertRaises(ProviderError) as caught:
            asyncio.run(providers.chat(endpoint, "gpt-6-luna", "系统", [], [], max_tokens=None))
        self.assertEqual((caught.exception.code, caught.exception.status), ("stream_error", 200))

    def test_errors_are_scrubbed(self):
        Upstream.routes["/v1/chat/completions"] = (401, "application/json",
                                                   {"error": {"message": "Incorrect API key provided: sk-test-key-123456"}})
        with self.assertRaises(ProviderError) as caught:
            asyncio.run(providers.chat(self.endpoint("openai", "/v1"), "m", "s", [{"role": "user", "content": "x"}], [], max_tokens=None))
        self.assertEqual((caught.exception.status, caught.exception.code), (401, "unauthorized"))
        self.assertNotIn("sk-test-key", str(caught.exception))
        self.assertFalse(caught.exception.retryable)
        Upstream.routes["/v1/chat/completions"] = (503, "application/json", {"error": "overloaded"})
        with self.assertRaises(ProviderError) as caught:
            asyncio.run(providers.chat(self.endpoint("openai", "/v1"), "m", "s", [{"role": "user", "content": "x"}], [], max_tokens=None))
        self.assertTrue(caught.exception.retryable)
        self.assertIsNone(caught.exception.retry_after)

    def test_rate_limit_carries_retry_after_and_backoff_obeys_it(self):
        from tgdrive.assistant.service import BUSY_ATTEMPTS, MODEL_ATTEMPTS, _retry_wait
        Upstream.routes["/v1/chat/completions"] = (429, "application/json", {"error": "slow down"}, {"Retry-After": "3"})
        with self.assertRaises(ProviderError) as caught:
            asyncio.run(providers.chat(self.endpoint("openai", "/v1"), "m", "s", [{"role": "user", "content": "x"}], [], max_tokens=None))
        error = caught.exception
        self.assertEqual((error.code, error.retry_after), ("rate_limited", 3.0))
        self.assertEqual(_retry_wait(error, 0), 3.0)
        self.assertEqual(_retry_wait(error, MODEL_ATTEMPTS - 1), 3.0)  # 繁忙时多等几次
        self.assertIsNone(_retry_wait(error, BUSY_ATTEMPTS - 1))
        self.assertIsNone(_retry_wait(ProviderError("x", code="stream_error", retryable=True), MODEL_ATTEMPTS - 1))
        error.retry_after = 120
        self.assertIsNone(_retry_wait(error, 0))  # 要求等太久时直接报错
        error.retry_after = None
        self.assertTrue(1.4 <= _retry_wait(error, 0) <= 2.6 and 2.9 <= _retry_wait(error, 1) <= 5.1)
        self.assertIsNone(_retry_wait(ProviderError("x", code="unauthorized"), 0))
        self.assertIsNone(providers.retry_after("soon"))
        self.assertGreater(providers.retry_after("Wed, 21 Oct 2099 07:28:00 GMT"), 0)

    def test_native_citation_marks_become_plain_codes(self):
        source = "年假 5 天\ue200cite\ue202kb:1a2b3c4d\ue202kb:deadbeef\ue201。见\ue200url\ue202官网\ue202https://a.example/x\ue201，另\ue200cite\ue202turn0search1\ue201完"
        plain = "年假 5 天`kb:1a2b3c4d` `kb:deadbeef`。见[官网](https://a.example/x)，另完"
        self.assertEqual(providers.plain_marks(source), plain)
        for size in (1, 2, 7):  # 流式时标记会从任意位置断开
            marks = providers.Marks()
            parts = [marks.feed(source[at:at + size]) for at in range(0, len(source), size)]
            self.assertEqual("".join(parts) + marks.finish(), plain)
            self.assertFalse(any("\ue200" in part or "cite" in part for part in parts))
        self.assertEqual(providers.strip_marks({"content": source, "n": 1, "list": ["图标\ue201 \ue200"]}),
                         {"content": "年假 5 天。见，另完", "n": 1, "list": ["图标\ue201 \ue200"]})

    def test_image_limits_are_recognized(self):
        for text, expected in (("Too many images: max 4 per request", (True, 4)), ("At most 1 image(s) may be provided in one request.", (True, 1)),
                               ("This model does not support image input", (True, 0)), ("image size exceeds 5 MB", (False, None)),
                               ("Invalid image: 2 pixels wide", (False, None)), ("unknown parameter", (False, None))):
            self.assertEqual(providers._image_limit(text), expected, text)

    def test_keepalive_only_stream_is_treated_as_stalled(self):
        class Slow:
            timeout = 0
            def __init__(self, chunks):
                self.chunks = list(chunks)
            def read(self):
                import time as _time
                _time.sleep(0.05)
                return self.chunks.pop(0) if self.chunks else b": keep-alive\n\n"

        async def collect(request):
            return [item async for item in providers._events(request)]

        original = providers.STALL_SECONDS
        providers.STALL_SECONDS = 0.2
        try:
            with self.assertRaises(ProviderError) as caught:
                asyncio.run(collect(Slow([b'data: {"type": "ping"}\n\n', b"event: ping\ndata: {}\n\n"])))
            self.assertEqual((caught.exception.code, caught.exception.retryable), ("stream_error", True))
            # 有实际内容时不算卡住，正常读到结束。
            done = Slow([b'data: {"a": 1}\n\n', b""])
            done.read = lambda chunks=[b'data: {"a": 1}\n\n', b""]: chunks.pop(0)
            self.assertEqual(asyncio.run(collect(done)), [("", '{"a": 1}')])
        finally:
            providers.STALL_SECONDS = original

    def test_connection_failure(self):
        endpoint = Endpoint("openai", "http://127.0.0.1:9", None, {}, 2)
        with self.assertRaises(ProviderError) as caught:
            asyncio.run(providers.list_models(endpoint))
        self.assertEqual(caught.exception.code, "connect_error")

    def test_stream_errors_keep_http_status(self):
        for kind, path in (("openai", "/v1/chat/completions"), ("anthropic", "/v1/messages")):
            with self.subTest(kind=kind):
                Upstream.routes[path] = (200, "text/event-stream", sse(
                    {"type": "error", "error": {"message": "服务暂时不可用"}}))
                with self.assertRaises(ProviderError) as caught:
                    asyncio.run(providers.chat(self.endpoint(kind, "/v1"), "m", "s", [], [], max_tokens=None))
                self.assertEqual((caught.exception.status, caught.exception.code), (200, "upstream_error"))

    def test_responses_stream_errors_are_classified(self):
        """HTTP 200 的流里返回错误：两种 error 写法都能识别，内容被拒绝不重试，限流与临时故障可重试。"""
        failed = lambda error: {"type": "response.failed", "response": {"id": "r", "error": error}}
        cases = [
            (failed({"code": "invalid_prompt", "message": "Invalid prompt: 秘密内容"}), "content_rejected", False, "invalid_prompt"),
            ({"type": "error", "error": {"type": "invalid_request_error", "code": None, "message": "flagged: violates our usage policies"}},
             "content_rejected", False, "invalid_request_error"),
            ({"type": "error", "code": "content_policy_violation", "message": "x"}, "content_rejected", False, "content_policy_violation"),
            ({"type": "response.incomplete", "response": {"id": "r", "incomplete_details": {"reason": "content_filter"}}}, "content_rejected", False, "content_filter"),
            ({"type": "error", "error": {"type": "server_error", "message": "boom"}}, "upstream_error", True, "server_error"),
            ({"type": "error", "error": {"code": "rate_limit_exceeded", "message": "slow"}}, "rate_limited", True, "rate_limit_exceeded"),
            ({"type": "error", "error": "boom"}, "upstream_error", False, None),
            (failed(None), "upstream_error", False, None),
            (failed({"code": "带有 秘密 的代码", "message": "x"}), "upstream_error", False, None),
        ]
        endpoint = replace(self.endpoint("openai", "/v1"), protocol="responses")
        for event, code, retryable, upstream in cases:
            with self.subTest(event=event):
                Upstream.routes["/v1/responses"] = (200, "text/event-stream", sse(event))
                with self.assertRaises(ProviderError) as caught:
                    asyncio.run(providers.chat(endpoint, "m", "s", [], [], max_tokens=None))
                exc = caught.exception
                self.assertEqual((exc.status, exc.code, exc.retryable, exc.upstream), (200, code, retryable, upstream))
                self.assertNotIn("秘密", providers.call_note(exc))

    def test_rejected_content_over_http_and_call_notes(self):
        body = lambda **error: json.dumps({"error": error}).encode()
        rejected = providers._status_error(400, body(code="moderation_blocked", message="Your request was rejected by the safety system"))
        self.assertEqual((rejected.code, rejected.retryable), ("content_rejected", False))
        self.assertEqual(providers.call_note_text(providers.call_note(rejected)), "内容被模型服务拒绝（上游代码 moderation_blocked）")
        for status, error in ((400, {"code": "unknown_parameter", "message": "Unknown parameter: 'moderation'"}),
                              (429, {"message": "usage policies"}), (400, {"message": "invalid tool schema"})):
            self.assertNotEqual(providers._status_error(status, body(**error)).code, "content_rejected")
        self.assertIsNone(providers._status_error(400, body(code="sk-abcdefghijkl", message="x")).upstream)
        for old in ("上游回显：机密文件名.txt", "模型服务返回错误：机密", "模型请求失败（upstream_error）：机密 文件名"):
            self.assertEqual(providers.call_note_text(old), "模型请求失败")

    def test_list_models(self):
        Upstream.routes["/v1/models"] = (200, "application/json", {"data": [{"id": "a", "context_length": 8000}, {"id": "b"}, {"x": 1}]})
        models = asyncio.run(providers.list_models(self.endpoint("openai", "/v1")))
        self.assertEqual([(m["model"], m["context_window"]) for m in models], [("a", 8000), ("b", None)])
        Upstream.routes["/v1/models"] = (200, "application/json", {"data": [{"id": "claude-1", "display_name": "Claude"}], "has_more": False})
        models = asyncio.run(providers.list_models(self.endpoint("anthropic")))
        self.assertEqual(models[0]["display_name"], "Claude")
        self.assertIn("limit=1000", Upstream.seen[-1]["path"])


class ResponsesConfigTests(unittest.TestCase):
    """只使用字典替身，不初始化或连接数据库。"""

    def test_protocol_defaults_persists_and_is_removed_with_channel(self):
        from contextlib import nullcontext
        from types import SimpleNamespace

        from tgdrive.assistant.channels import ChannelStore

        class Settings:
            values = {}

            def execute(self, query, args):
                if query.startswith("INSERT INTO settings"):
                    self.values[args[0]] = args[1]
                elif query.startswith("DELETE FROM settings"):
                    self.values.pop(args[0], None)
                found = self.values.get(args[0]) if query.startswith("SELECT value FROM settings") else None
                return SimpleNamespace(fetchone=lambda: {"value": found} if found else None)

        db = Settings()
        store = object.__new__(ChannelStore)
        store.metadata = SimpleNamespace(db=db, transaction=lambda: nullcontext(db))
        row = {"kind": "openai", "base_url": "https://relay.example/v1", "secret": None, "headers": None, "timeout": 120}
        store._row = lambda _: row
        store._open = lambda *_: None
        store.get = lambda identifier: {"protocol": store._protocol(identifier)}
        self.assertEqual(store.endpoint(1).protocol, "chat_completions")
        self.assertEqual(store.update(1, {"protocol": "responses"})["protocol"], "responses")
        self.assertEqual(store.update(1, {"name": "修改名称"})["protocol"], "responses")
        self.assertEqual(store.endpoint(1).protocol, "responses")
        store.delete(1)
        self.assertEqual(db.values, {})
        row["kind"] = "anthropic"
        with self.assertRaises(ValueError):
            store.update(1, {"protocol": "responses"})

    def test_exports_keep_visible_reasoning_and_exclude_opaque_state(self):
        from tgdrive.assistant import export
        conversation = {"id": "chat", "title": "演示", "created_at": 1, "updated_at": 2}
        messages = [{"role": "assistant", "created_at": 2, "text": "进度说明", "reasoning": "官方思考摘要",
                     "_responses": {"binding": "binding", "items": [{"encrypted_content": "opaque-secret"}]}}]
        markdown = export.render_markdown(conversation, messages, export.UTC, 3).decode()
        raw = export.render_json(conversation, messages, [], export.UTC, 3).decode()
        self.assertIn("> **思考**", markdown)
        self.assertIn("官方思考摘要", markdown)
        self.assertIn("官方思考摘要", raw)
        self.assertNotIn("_responses", raw)
        self.assertNotIn("opaque-secret", raw + markdown)

    def test_reasoning_probe_budget_does_not_disable_known_tool_support(self):
        from contextlib import nullcontext
        from types import SimpleNamespace
        from unittest.mock import AsyncMock, Mock, patch

        from tgdrive.assistant.channels import ChannelStore

        store = object.__new__(ChannelStore)
        db = SimpleNamespace(execute=Mock())
        store.metadata = SimpleNamespace(transaction=lambda: nullcontext(db))
        store.model = lambda _: {"id": 1, "channel_id": 1, "model": "gpt-6-luna", "tools": "yes"}
        store.endpoint = lambda _: Endpoint("openai", "https://relay.example/v1", None, {}, 120, "responses")
        store.log_call = Mock()
        with patch.object(providers, "chat", new=AsyncMock(return_value=providers.Reply(finish="length"))) as chat:
            result = asyncio.run(store.test(1, ToolDef("probe", "测试", {}), "测试"))
        self.assertEqual(chat.call_args.kwargs["max_tokens"], 4096)
        self.assertEqual(result["tools"], "yes")
        self.assertIn("尚未确认", result["note"])

    def test_opaque_history_is_bound_to_model_address_and_credentials(self):
        from dataclasses import replace
        endpoint = Endpoint("openai", "https://relay.example/v1", "test-key", {}, 120, "responses")
        _, binding = providers.prepare_messages(endpoint, 1, [])
        opaque = [{"type": "reasoning", "summary": [], "encrypted_content": "opaque"}]
        messages = [{"role": "assistant", "content": "进度", "_responses": {"binding": binding, "items": opaque, "phase": "commentary"}}]
        prepared, _ = providers.prepare_messages(endpoint, 1, messages)
        self.assertEqual(prepared[0]["_responses_items"], opaque)
        self.assertIn("_responses", messages[0])
        for current, identifier in [(endpoint, 2), (replace(endpoint, api_key="another-key"), 1),
                                    (replace(endpoint, base_url="https://another.example/v1"), 1),
                                    (replace(endpoint, headers={"X-Org": "another"}), 1),
                                    (replace(endpoint, protocol="chat_completions"), 1)]:
            prepared, _ = providers.prepare_messages(current, identifier, messages)
            self.assertNotIn("_responses_items", prepared[0])
            self.assertNotIn("_responses", prepared[0])


class FailureTextTests(unittest.TestCase):
    def test_user_sees_reason_and_next_step_not_upstream_text(self):
        from tgdrive.assistant.service import provider_failure_text
        # 用户看到的说明按错误类别给出下一步，不包含上游原文、HTTP 状态码或英文内部信息。
        for code in ("unauthorized", "forbidden", "rate_limited", "not_found", "stream_error", "content_rejected", "upstream_error", "anything"):
            text = provider_failure_text(code)
            self.assertNotRegex(text, r"[A-Za-z]{3,}|HTTP|\d{3}")
            self.assertTrue(text.endswith("。"))
        self.assertIn("管理员", provider_failure_text("unauthorized"))
        self.assertIn("重试", provider_failure_text("rate_limited"))


# ---- 模型目录：解析两种数据源、按模型 ID 匹配、同步不覆盖手动条目、渠道模型套用目录信息与手动字段保留 ----

MODELS_DEV = {
    "openai": {"id": "openai", "models": {
        "gpt-4o": {"id": "gpt-4o", "name": "GPT-4o", "tool_call": True, "reasoning": False, "attachment": True,
                   "modalities": {"input": ["text", "image"]}, "cost": {"input": 2.5, "output": 10, "cache_read": 1.25},
                   "limit": {"context": 128000, "output": 16384}, "knowledge": "2023-09", "release_date": "2024-05-13"}}},
    "azure": {"id": "azure", "models": {"gpt-4o": {"id": "gpt-4o", "name": "GPT-4o (Azure)", "limit": {"context": 128000}}}},
    "anthropic": {"id": "anthropic", "models": {
        "claude-opus-9": {"id": "claude-opus-9", "name": "Claude Opus 9", "tool_call": True, "reasoning": True,
                          "reasoning_options": [{"type": "toggle"}, {"type": "effort", "values": ["low", "medium", "high", "max", "low", "Bad!"]}]},
        "claude-budget": {"id": "claude-budget", "name": "Budget only", "reasoning": True,
                          "reasoning_options": [{"type": "budget_tokens", "min": 1024}]}}},
    "deepseek": {"id": "deepseek", "models": {
        "deepseek-reasoner": {"id": "deepseek-reasoner", "name": "DeepSeek Reasoner", "tool_call": False, "reasoning": True,
                              "cost": {"input": 0.55, "output": 2.19}, "limit": {"context": 64000, "output": 8192}}}},
}
OPENROUTER = {"data": [{"id": "anthropic/claude-sonnet-4", "name": "Anthropic: Claude Sonnet 4", "context_length": 200000,
                        "pricing": {"prompt": "0.000003", "completion": "0.000015"}, "top_provider": {"max_completion_tokens": 64000},
                        "supported_parameters": ["tools", "reasoning"], "architecture": {"input_modalities": ["text", "image"]}}]}


class CatalogParseTests(unittest.TestCase):
    def test_parse_models_dev_and_openrouter(self):
        entries = {f"{e['provider']}/{e['model']}": e for e in catalog.parse(MODELS_DEV)}
        gpt = entries["openai/gpt-4o"]
        self.assertEqual((gpt["context_window"], gpt["max_output"], gpt["input_price"]), (128000, 16384, 2.5))
        self.assertEqual(gpt["capabilities"], {"tools": True, "reasoning": False, "vision": True, "structured": False})
        claude = catalog.parse(OPENROUTER)[0]
        self.assertEqual((claude["provider"], claude["model"], claude["name"]), ("anthropic", "claude-sonnet-4", "Claude Sonnet 4"))
        self.assertAlmostEqual(claude["input_price"], 3.0)
        self.assertEqual(claude["modalities"], {"input": ["text", "image"], "output": []}, "没有输出类型时为未知")
        self.assertTrue(claude["capabilities"]["tools"])
        with self.assertRaises(ValueError):
            catalog.parse({"nothing": 1})

    def test_reasoning_efforts_come_only_from_effort_options(self):
        entries = {f"{e['provider']}/{e['model']}": e for e in catalog.parse(MODELS_DEV)}
        self.assertEqual(entries["anthropic/claude-opus-9"]["reasoning_efforts"], ["low", "medium", "high", "max"], "去重并丢弃不合规的值")
        self.assertEqual(entries["anthropic/claude-budget"]["reasoning_efforts"], [], "只有思考预算没有档位")
        self.assertEqual(entries["openai/gpt-4o"]["reasoning_efforts"], [])
        self.assertEqual(catalog.parse(OPENROUTER)[0]["reasoning_efforts"], [], "OpenRouter 不提供档位")

    def test_normalization(self):
        self.assertEqual(catalog.bare("openai/GPT-4o:free"), "gpt-4o")
        self.assertEqual(catalog.undated("gpt-4o-2024-08-06"), "gpt-4o")
        self.assertEqual(catalog.undated("claude-3-5-sonnet-20241022"), "claude-3-5-sonnet")
        self.assertEqual(catalog.origin("gpt-4o"), "openai")


DRAWING = {"kenari": {"id": "kenari", "models": {
    "gpt-image-2-5-sunburst": {"id": "gpt-image-2-5-sunburst", "name": "Sunburst", "modalities": {"input": ["text", "image"], "output": ["image"]}},
    "test-model": {"id": "test-model", "tool_call": True, "modalities": {"input": ["text"], "output": ["image", "hologram"]}},
    "both": {"id": "both", "modalities": {"input": ["text"], "output": ["text", "image"]}}}}}


class CatalogStoreTests(AssistantCase):
    def test_modalities_are_synced_filtered_and_editable(self):
        self.sync(DRAWING)
        store = self.service.catalog
        entry = store.get("kenari/gpt-image-2-5-sunburst")
        self.assertEqual(entry["modalities"], {"input": ["text", "image"], "output": ["image"]})
        self.assertTrue(entry["image_preset"]["custom"])
        self.assertEqual(store.get("kenari/test-model")["modalities"]["output"], ["image"], "丢弃不认识的类型")
        self.assertEqual([item["model"] for item in store.entries(output="text")["entries"]], ["both"])
        self.assertEqual(len(store.entries(output="image")["entries"]), 3)
        self.assertEqual(store.update("kenari/both", {"modalities": {"input": ["text"], "output": ["video", "text"]}})["modalities"]["output"], ["text", "video"])
        for bad in ({"input": []}, {"input": ["smell"], "output": []}, {"input": "text", "output": []}, None):
            with self.assertRaises(ValueError):
                store.update("kenari/both", {"modalities": bad})
        self.sync(DRAWING)
        self.assertEqual(store.get("kenari/both")["modalities"]["output"], ["text", "video"], "手动值不被同步覆盖")
        with self.app.metadata.transaction() as db:
            db.execute("UPDATE ai_catalog SET modalities=NULL WHERE id='kenari/both'")
        self.sync(DRAWING)
        self.assertEqual(store.get("kenari/both")["modalities"]["output"], ["text", "image"], "升级前的手动条目补上空值")

    def test_upgrade_syncs_once_without_waiting_a_day(self):
        store = self.service.catalog
        self.sync(DRAWING)
        self.assertFalse(store.due())
        state = store.config.raw("catalog_state")
        store.config.write_raw("catalog_state", {key: value for key, value in state.items() if key != "format"})
        self.assertTrue(store.due())
        with mock.patch.object(catalog.CatalogStore, "_fetch", mock.AsyncMock(side_effect=ValueError("断网"))), self.assertRaises(ValueError):
            self.run_async(store.sync())
        self.assertFalse(store.due(), "失败后不反复重试")

    def test_models_without_text_output_cannot_chat(self):
        async def run():
            await self.setup_assistant()
            channels = self.service.channels
            model = channels.models()[0]
            with self.app.metadata.transaction() as db:
                db.execute("UPDATE ai_models SET tools='unknown', tested_at=NULL, manual_fields='[]'")
            self.assertTrue(channels.is_usable(model["id"]), "目录没有收录时可以使用")
            with mock.patch.object(catalog.CatalogStore, "_fetch", mock.AsyncMock(return_value=DRAWING)):
                await self.service.catalog.sync()
            self.assertEqual(channels.model(model["id"])["modalities"]["output"], ["image"])
            self.assertEqual(channels.model(model["id"])["tools"], "no", "只输出图片时不采信目录的工具调用标记")
            self.assertFalse(channels.is_usable(model["id"])); self.assertEqual(channels.usable(), [])
            self.assertEqual(channels.image_models(model["id"])[0]["modalities"]["output"], ["image"], "仍可用于绘图")
            with self.app.metadata.transaction() as db:
                db.execute("UPDATE ai_models SET tools='yes'")
            self.assertTrue(channels.is_usable(model["id"]), "确认支持工具调用的以确认结果为准")
            self.assertEqual(len(channels.usable()), 1)
        self.run_async(run())

    def sync(self, data):
        with mock.patch.object(catalog.CatalogStore, "_fetch", mock.AsyncMock(return_value=data)):
            return self.run_async(self.service.catalog.sync(actor="admin"))

    def test_match_prefers_origin_and_handles_dates(self):
        self.sync(MODELS_DEV)
        store = self.service.catalog
        self.assertEqual(store.match("gpt-4o")["id"], "openai/gpt-4o")
        self.assertEqual(store.match("gpt-4o-2024-11-20")["id"], "openai/gpt-4o")
        self.assertEqual(store.match("azure/gpt-4o")["id"], "azure/gpt-4o")
        self.assertEqual(store.match("deepseek/deepseek-reasoner")["id"], "deepseek/deepseek-reasoner")
        self.assertIsNone(store.match("unknown-model"))

    def test_sync_keeps_manual_entries_and_applies_to_models(self):
        async def run():
            admin, channel, model = await self.setup_assistant()
            status, entry = await self.req("POST", "/api/admin/v1/assistant/catalog",
                                           {"provider": "local", "model": "test-model", "context_window": 32000, "input_price": 0,
                                            "capabilities": {"tools": True}}, admin)
            self.assertEqual(status, 201, entry)
            _, models = await self.req("GET", f"/api/admin/v1/assistant/channels/{channel['id']}/models", headers=admin)
            self.assertEqual((models[0]["catalog_id"], models[0]["context_window"]), ("local/test-model", 32000))
            # 管理员手动改过的字段不再被目录覆盖。
            status, updated = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"context_window": 50000}, admin)
            self.assertEqual(status, 200, updated)
            self.assertIn("context_window", updated["manual_fields"])
            with mock.patch.object(catalog.CatalogStore, "_fetch", mock.AsyncMock(return_value=MODELS_DEV)):
                status, result = await self.req("POST", "/api/admin/v1/assistant/catalog/sync", {}, admin)
            self.assertEqual(status, 200, result)
            status, data = await self.req("GET", "/api/admin/v1/assistant/catalog?q=test-model", headers=admin)
            self.assertEqual([e["id"] for e in data["entries"]], ["local/test-model"], "手动条目保留")
            _, models = await self.req("GET", f"/api/admin/v1/assistant/channels/{channel['id']}/models", headers=admin)
            self.assertEqual(models[0]["context_window"], 50000)
            # 恢复目录值。
            status, reset = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"reset_catalog": True}, admin)
            self.assertEqual((reset["context_window"], reset["manual_fields"]), (32000, []))
            # 同步来的条目不能删除，手动条目可以。
            status, _ = await self.req("POST", "/api/admin/v1/assistant/catalog/delete", {"id": "openai/gpt-4o"}, admin)
            self.assertEqual(status, 400)
            status, _ = await self.req("POST", "/api/admin/v1/assistant/catalog/delete", {"id": "local/test-model"}, admin)
            self.assertEqual(status, 204)
            audit = self.app.metadata.db.execute("SELECT action FROM audit_log WHERE action LIKE 'assistant.catalog.%'").fetchall()
            self.assertGreaterEqual(len(audit), 3)
        self.run_async(run())

    def test_model_reasoning_effort_follows_catalog_options(self):
        async def run():
            admin, channel, model = await self.setup_assistant()
            status, entry = await self.req("POST", "/api/admin/v1/assistant/catalog",
                                           {"provider": "local", "model": "test-model", "capabilities": {"tools": True},
                                            "reasoning_efforts": ["low", "high"]}, admin)
            self.assertEqual((status, entry["reasoning_efforts"]), (201, ["low", "high"]))
            _, models = await self.req("GET", f"/api/admin/v1/assistant/channels/{channel['id']}/models", headers=admin)
            self.assertEqual((models[0]["reasoning_efforts"], models[0]["reasoning_effort"]), (["low", "high"], None))
            self.assertIsNone(self.service.channels.effort(models[0]), "默认不设置，请求不带思考程度")
            status, error = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"reasoning_effort": "max"}, admin)
            self.assertEqual(status, 400, "只能选目录给出的档位")
            status, updated = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"reasoning_effort": "high"}, admin)
            self.assertEqual((status, updated["reasoning_effort"]), (200, "high"))
            self.assertEqual(self.service.channels.effort(updated), "high")
            # 目录不再提供档位时改用常用档位：已选的 high 仍在其中，继续发送；不在常用档位里的不能选。
            status, _ = await self.req("POST", "/api/admin/v1/assistant/catalog/update", {"id": "local/test-model", "reasoning_efforts": []}, admin)
            self.assertEqual(status, 200)
            current = self.service.channels.model(model["id"])
            self.assertEqual((current["reasoning_efforts"], current["reasoning_effort"], current["efforts_known"]), ([], "high", False))
            self.assertEqual(current["effort_options"], ["minimal", "low", "medium", "high", "xhigh"])
            self.assertEqual(self.service.channels.effort(current), "high")
            status, _ = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"reasoning_effort": "max"}, admin)
            self.assertEqual(status, 400)
            status, _ = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"reasoning_effort": None}, admin)
            self.assertEqual(status, 200)
            status, _ = await self.req("POST", "/api/admin/v1/assistant/catalog", {"provider": "local", "model": "bad", "reasoning_efforts": ["Very High"]}, admin)
            self.assertEqual(status, 400)
        self.run_async(run())

    def test_add_models_uses_catalog(self):
        async def run():
            admin = await self.client.login("admin", "admin@example.com", "admin password")
            with mock.patch.object(catalog.CatalogStore, "_fetch", mock.AsyncMock(return_value=MODELS_DEV)):
                await self.service.catalog.sync()
            upstream = mock.AsyncMock(return_value=[{"model": "gpt-4o-2024-08-06", "display_name": None, "context_window": None},
                                                    {"model": "deepseek-reasoner", "display_name": None, "context_window": None}])
            with mock.patch("tgdrive.assistant.channels.providers.list_models", upstream):
                _, channel = await self.req("POST", "/api/admin/v1/assistant/channels",
                                            {"name": "OpenAI", "kind": "openai", "base_url": "http://127.0.0.1:9/v1"}, admin)
                _, found = await self.req("GET", f"/api/admin/v1/assistant/channels/{channel['id']}/discover", headers=admin)
                self.assertEqual(found["models"][0]["catalog_id"], "openai/gpt-4o")
                self.assertEqual(found["models"][0]["input_price"], 2.5)
                status, added = await self.req("POST", f"/api/admin/v1/assistant/channels/{channel['id']}/models/batch",
                                               {"models": ["gpt-4o-2024-08-06", "deepseek-reasoner"]}, admin)
                self.assertEqual((status, added["added"], added["enabled"]), (201, 2, 1))
                status, _ = await self.req("POST", f"/api/admin/v1/assistant/channels/{channel['id']}/models/batch", {"models": ["nope"]}, admin)
                self.assertEqual(status, 400)
            _, models = await self.req("GET", f"/api/admin/v1/assistant/channels/{channel['id']}/models", headers=admin)
            by_name = {m["model"]: m for m in models}
            gpt = by_name["gpt-4o-2024-08-06"]
            self.assertEqual((gpt["enabled"], gpt["tools"], gpt["context_window"], gpt["output_price"], gpt["label"]), (True, "yes", 128000, 10.0, "GPT-4o"))
            self.assertEqual((by_name["deepseek-reasoner"]["enabled"], by_name["deepseek-reasoner"]["tools"]), (False, "no"))
            self.assertTrue(by_name["deepseek-reasoner"]["capabilities"]["reasoning"])
        self.run_async(run())

    def test_drawing_parameters_follow_the_public_image_catalog(self):
        """绘图质量档位随目录同步，已加入的渠道模型不用手动修改；补充数据取不到时沿用上次的结果。"""
        listed = lambda values: {"data": [{"id": "openai/gpt-image-2", "supported_parameters": {"quality": {"values": values}, "input_references": {"min": 0, "max": 16}}}]}
        store = self.service.catalog

        def sync(images):
            async def fetch(_, url):
                if url != catalog.IMAGE_URL:
                    return MODELS_DEV
                if isinstance(images, Exception):
                    raise images
                return images
            with mock.patch.object(catalog.CatalogStore, "_fetch", fetch):
                return self.run_async(store.sync())
        self.assertIsNone(store.image("gpt-image-2"))
        self.assertIn("绘图参数 1 个", sync(listed(["low", "high"]))["note"])
        for name in ("gpt-image-2", "openai/gpt-image-2", "relay/GPT-Image-2-2026-04-21"):
            self.assertEqual(store.image(name)["qualities"], ["low", "high"], name)
        self.assertIsNone(store.image("gpt-image-2-vip"))
        for failed in (ValueError("断网"), catalog.ProviderError("无法连接"), {"data": []}):
            result = sync(failed)
            self.assertIn("绘图参数未更新", result["note"]); self.assertIsNone(store.status()["error"])
        self.assertEqual(catalog.CatalogStore(self.app.metadata, self.service.config).image("gpt-image-2")["qualities"], ["low", "high"], "重启后仍可用")
        sync(listed(["low", "medium", "high"]))
        self.assertEqual(store.image("gpt-image-2")["qualities"], ["low", "medium", "high"])

    def test_catalog_sync_failure_and_settings(self):
        async def run():
            admin = await self.client.login("admin", "admin@example.com", "admin password")
            status, data = await self.req("POST", "/api/admin/v1/assistant/catalog/settings", {"url": "ftp://x"}, admin)
            self.assertEqual(status, 400)
            status, data = await self.req("POST", "/api/admin/v1/assistant/catalog/settings", {"url": "https://example.com/models.json", "auto_sync": False}, admin)
            self.assertEqual((status, data["url"], data["auto_sync"]), (200, "https://example.com/models.json", False))
            self.assertFalse(self.service.catalog.due())
            with mock.patch.object(catalog.CatalogStore, "_fetch", mock.AsyncMock(return_value=[1, 2])):
                status, data = await self.req("POST", "/api/admin/v1/assistant/catalog/sync", {}, admin)
            self.assertEqual(status, 400)
            _, data = await self.req("GET", "/api/admin/v1/assistant/catalog", headers=admin)
            self.assertTrue(data["status"]["error"])
            # 没有渠道时维护任务不会访问外网。
            await self.req("POST", "/api/admin/v1/assistant/catalog/settings", {"auto_sync": True}, admin)
            self.assertEqual(await self.service.sync_catalog_if_due(), {"skipped": True})
        self.run_async(run())
