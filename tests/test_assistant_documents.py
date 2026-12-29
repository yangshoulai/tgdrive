"""读取 PDF 与 Office 文档的文字（docs/assistant-design.md §52），以及读取类工具的续读位置。

样本在测试里直接拼出来，不依赖生成 Office 或 PDF 的第三方库。
"""

import asyncio
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from tgdrive.app import create_app
from tgdrive.assistant.document_tools import read_document
from tgdrive.assistant.tools import PRIVATE, TAINT_TOOLS, ToolContext, ToolError, content_budget, read_text_file
from tgdrive.doctext import DocumentError, extract
from tgdrive.objects import Scope
from tests.test_assistant import AssistantCase, answer, call
from tests.test_assistant_vision import upload

REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="urn:mc" xmlns:v="urn:v"'
S = f'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="{REL}"'
P = ('xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
     f'xmlns:r="{REL}"')


def rels(**links):
    return ("<Relationships>" + "".join(f'<Relationship Id="{key}" Type="{REL}/{kind}" Target="{target}"/>'
                                          for key, (kind, target) in links.items()) + "</Relationships>")


def package(files):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, text in files.items():
            archive.writestr(name, text)
    return output.getvalue()


def word(body, **extra):
    links = {"s": ("styles", "styles.xml"), "n": ("numbering", "numbering.xml"), "f": ("footnotes", "footnotes.xml")}
    return package({"_rels/.rels": rels(a=("officeDocument", "word/document.xml")),
                    "word/_rels/document.xml.rels": rels(**{key: value for key, value in links.items() if value[1][:-4] in extra}),
                    "word/document.xml": f"<w:document {W}><w:body>{body}</w:body></w:document>",
                    **{f"word/{name}.xml": text for name, text in extra.items()}})


def para(text, properties=""):
    return f"<w:p><w:pPr>{properties}</w:pPr><w:r><w:t>{text}</w:t></w:r></w:p>"


def workbook(sheets, *, strings=(), styles="", properties=""):
    links = {f"r{i}": ("worksheet", f"worksheets/s{i}.xml") for i in range(len(sheets))}
    return package({
        "_rels/.rels": rels(a=("officeDocument", "xl/workbook.xml")),
        "xl/_rels/workbook.xml.rels": rels(**links, t=("sharedStrings", "sharedStrings.xml"), y=("styles", "styles.xml")),
        "xl/workbook.xml": f"<workbook {S}>{properties}<sheets>" + "".join(
            f'<sheet name="{name}" sheetId="{i + 1}" {state} r:id="r{i}"/>' for i, (name, state, _) in enumerate(sheets)) + "</sheets></workbook>",
        "xl/sharedStrings.xml": f"<sst {S}>" + "".join(f"<si>{item}</si>" for item in strings) + "</sst>",
        "xl/styles.xml": f"<styleSheet {S}>{styles}</styleSheet>",
        **{f"xl/worksheets/s{i}.xml": f"<worksheet {S}><sheetData>{rows}</sheetData></worksheet>" for i, (_, _, rows) in enumerate(sheets)}})


def slides(pages):
    def shape(kind, text):
        return (f'<p:sp><p:nvSpPr><p:nvPr><p:ph type="{kind}"/></p:nvPr></p:nvSpPr><p:txBody>'
                + "".join(f"<a:p><a:r><a:t>{line}</a:t></a:r></a:p>" for line in text.split("\n")) + "</p:txBody></p:sp>")
    files = {"_rels/.rels": rels(a=("officeDocument", "ppt/presentation.xml")),
             # 放映顺序由 sldIdLst 决定，与文件名无关。
             "ppt/presentation.xml": f"<p:presentation {P}><p:sldIdLst>" + "".join(
                 f'<p:sldId id="{256 + i}" r:id="r{i}"/>' for i in range(len(pages))) + "</p:sldIdLst></p:presentation>",
             "ppt/_rels/presentation.xml.rels": rels(**{f"r{i}": ("slide", f"slides/slide{len(pages) - i}.xml") for i in range(len(pages))})}
    for i, (title, body, notes) in enumerate(pages):
        name = f"slide{len(pages) - i}.xml"
        files[f"ppt/slides/{name}"] = (f"<p:sld {P}><p:cSld><p:spTree>{shape('title', title)}{shape('body', body)}{shape('sldNum', '9')}"
                                       "</p:spTree></p:cSld></p:sld>")
        files[f"ppt/slides/_rels/{name}.rels"] = rels(n=("notesSlide", f"../notesSlides/n{i}.xml"))
        files[f"ppt/notesSlides/n{i}.xml"] = f"<p:notes {P}><p:cSld><p:spTree>{shape('body', notes)}</p:spTree></p:cSld></p:notes>"
    return package(files)


def pdf(pages):
    """每页若干行文字的最小 PDF；空列表表示这一页没有文字。"""
    objects = [b"<</Type/Catalog/Pages 2 0 R>>",
               b"<</Type/Pages/Count %d/Kids[%s]>>" % (len(pages), b" ".join(b"%d 0 R" % (4 + 2 * i) for i in range(len(pages)))),
               b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>"]
    for i, lines in enumerate(pages):
        content = b"BT /F1 12 Tf 72 720 Td " + b" ".join(b"(%s) Tj 0 -16 Td" % line.encode() for line in lines) + b" ET"
        objects.append(b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>/Contents %d 0 R>>" % (5 + 2 * i))
        objects.append(b"<</Length %d>>stream\n%s\nendstream" % (len(content), content))
    output, places = b"%PDF-1.4\n", []
    for number, item in enumerate(objects, 1):
        places.append(len(output))
        output += b"%d 0 obj\n%s\nendobj\n" % (number, item)
    start = len(output)
    output += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1) + b"".join(b"%010d 00000 n \n" % place for place in places)
    return output + b"trailer<</Size %d/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF" % (len(objects) + 1, start)


def parse(data, **options):
    async def read(start, end):
        return data[start:end]
    return asyncio.run(extract(read, len(data), **options))


def text(data, **options):
    return "".join(part["text"] for part in parse(data, **options)["parts"])


class ExtractTests(unittest.TestCase):
    def test_word_headings_numbering_tables_and_revisions(self):
        numbering = (f'<w:numbering {W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="chineseCounting"/>'
                     '<w:lvlText w:val="第%1条"/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:isLgl/><w:lvlText w:val="%1.%2"/></w:lvl>'
                     '</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>')
        styles = (f'<w:styles {W}><w:style w:styleId="a1"><w:name w:val="heading 1"/></w:style>'
                  '<w:style w:styleId="mine"><w:name w:val="合同标题"/><w:basedOn w:val="a1"/></w:style></w:styles>')
        notes = f'<w:footnotes {W}><w:footnote w:id="0" w:type="separator">{para("x")}</w:footnote><w:footnote w:id="2">{para("以实际为准")}</w:footnote></w:footnotes>'
        listed = lambda level: f'<w:numPr><w:ilvl w:val="{level}"/><w:numId w:val="1"/></w:numPr>'
        body = (para("租赁合同", '<w:pStyle w:val="mine"/>') + para("租金", listed(0)) + para("每月支付", listed(1)) + para("逾期", listed(1)) + para("解除", listed(0))
                + '<w:p><w:r><w:t>押金</w:t></w:r><w:del><w:r><w:delText>三千</w:delText></w:r></w:del><w:ins><w:r><w:t>五千</w:t></w:r></w:ins>'
                  '<w:r><w:t>元</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r></w:p>'
                + f'<w:tbl><w:tr><w:tc>{para("项目")}</w:tc><w:tc>{para("金额")}{para("（元）")}</w:tc></w:tr></w:tbl>'
                + '<w:p><w:r><mc:AlternateContent><mc:Choice><w:txbxContent>' + para("文本框") + '</w:txbxContent></mc:Choice><mc:Fallback><w:txbxContent>'
                + para("文本框") + '</w:txbxContent></mc:Fallback></mc:AlternateContent></w:r></w:p>')
        self.assertEqual(text(word(body, styles=styles, numbering=numbering, footnotes=notes)),
                         "# 租赁合同\n第一条 租金\n1.1 每月支付\n1.2 逾期\n第二条 解除\n押金五千元[脚注2]\n| 项目 | 金额 / （元） |\n文本框\n[脚注2] 以实际为准\n")

    def test_sheet_values_keep_columns_and_formats(self):
        styles = ('<numFmts><numFmt numFmtId="164" formatCode="yyyy&quot;年&quot;m&quot;月&quot;d&quot;日&quot;"/><numFmt numFmtId="165" formatCode="[Red]0.0%"/>'
                  '<numFmt numFmtId="166" formatCode="&quot;剩余 days&quot;0"/></numFmts>'
                  '<cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="22"/><xf numFmtId="166"/><xf numFmtId="20"/></cellXfs>')
        rows = ('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>备注</t></is></c></row>'
                '<row r="3"><c r="A3" s="1"><v>46086</v></c><c r="B3" s="2"><v>0.256</v></c><c r="C3" s="3"><v>46086.604166666664</v></c>'
                '<c r="D3" s="4"><v>7</v></c><c r="E3"><v>0.30000000000000004</v></c><c r="F3" t="b"><v>1</v></c><c r="G3" s="5"><v>0.375</v></c>'
                '<c r="H3"><f>SUM(A1:A2)</f></c></row>')
        data = workbook([("收支", "", rows), ("藏", 'state="hidden"', "")], strings=["<r><t>日</t></r><r><t>期</t></r><rPh><t>x</t></rPh>"], styles=styles)
        found = parse(data)
        self.assertEqual(found["parts"], [{"n": 1, "text": "1\t日期\t\t备注\n3\t2026-03-05\t25.6%\t2026-03-05 14:30:00\t7\t0.3\tTRUE\t09:00:00\t=SUM(A1:A2)\n"}])
        self.assertEqual((found["names"], found["total"], found["unit"], found["empty"]), (["收支", "藏（隐藏）"], 2, "sheet", [2]))
        old = workbook([("x", "", '<row r="1"><c r="A1" s="1"><v>1</v></c></row>')], styles=styles, properties='<workbookPr date1904="1"/>')
        self.assertIn("1904-01-02", text(old))

    def test_slides_follow_show_order_with_notes(self):
        found = parse(slides([("开场", "欢迎\n议程", "先自我介绍"), ("结尾", "谢谢", "")]))
        self.assertEqual([part["text"] for part in found["parts"]], ["# 开场\n欢迎\n议程\n备注：先自我介绍\n", "# 结尾\n谢谢\n"])

    def test_continuing_from_next_reads_everything_exactly_once(self):
        samples = {"pdf": pdf([[f"page {i} line one", "second line"] if i % 3 else [] for i in range(1, 12)]),
                   "docx": word("".join(para(f"第 {i} 段「引号」") for i in range(60))),
                   "xlsx": workbook([(f"表{n}", "", "".join(f'<row r="{i}"><c r="A{i}"><v>{i * n}</v></c></row>' for i in range(1, 40))) for n in (1, 2)])}
        for name, data in samples.items():
            whole = {part["n"]: part["text"] for part in parse(data)["parts"]}
            for options in ({"limit": 37}, {"budget": 150}):
                with self.subTest(name=name, **options):
                    joined, position = {}, [1, 0]
                    for _ in range(400):
                        found = parse(data, start=position[0], offset=position[1], **options)
                        for part in found["parts"]:
                            joined[part["n"]] = joined.get(part["n"], "") + part["text"]
                        if found["next"] is None:
                            break
                        self.assertNotEqual(found["next"], position)
                        position = found["next"]
                    self.assertEqual(joined, whole)

    def test_search_crosses_line_breaks_and_continues(self):
        data = pdf([["the payment", "terms are strict"], [], ["Payment terms"]] + [["payment"]] * 40)
        found = parse(data, query="PAYMENT terms")
        self.assertEqual([(item["n"], item["offset"]) for item in found["matches"]], [(1, 0), (3, 0)])
        self.assertEqual((found["empty"], found["next"]), ([2], None))
        found, pages = parse(data, query="payment"), []
        pages += [item["n"] for item in found["matches"]]
        self.assertEqual(len(pages), 30)
        found = parse(data, query="payment", start=found["next"][0], offset=found["next"][1])
        pages += [item["n"] for item in found["matches"]]
        self.assertEqual((pages, found["next"]), ([1, *range(3, 44)], None))
        self.assertEqual(parse(data, query="nothing")["matches"], [])

    def test_unreadable_files_explain_why(self):
        def failure(data, **options):
            with self.assertRaises(DocumentError) as caught:
                parse(data, **options)
            return str(caught.exception)
        self.assertIn("已损坏", failure(b"%PDF-1.4 broken"))
        self.assertIn("已损坏", failure(b"PK\x03\x04 broken"))
        self.assertIn("旧版", failure(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 600))
        self.assertIn("暂不支持", failure(b"plain text"))
        self.assertIn("暂不支持", failure(package({"a.txt": "x"})))
        self.assertIn("超出", failure(pdf([["a"]]), start=2))
        bomb = '<!DOCTYPE x [<!ENTITY a "aaaa">]>'
        self.assertIn("已损坏", failure(package({"_rels/.rels": rels(a=("officeDocument", "word/document.xml")),
                                               "word/document.xml": f"{bomb}<w:document {W}><w:body>&a;</w:body></w:document>"})))


class ToolTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def put(self, key, data, kind="application/octet-stream"):
        asyncio.run(self.app.objects.put_object(self.scope, key, data, len(data), kind))

    def context(self, tool_bytes=None, scope="", params=None):
        return ToolContext(self.alice.id, self.alice.bucket_id, scope, self.app.objects, None, "files", "", params or {}, {},
                           limits={"tool_result_bytes": tool_bytes} if tool_bytes else {})

    def read(self, context=None, **args):
        return asyncio.run(read_document(context or self.context(), args)).result

    def test_reports_pages_position_and_missing_text(self):
        self.put("合同/扫描.pdf", pdf([["first page"], [], [], ["password = hunter2secret99"]]))
        result = self.read(path="/合同/扫描.pdf")
        self.assertIn("[第 1 页]\nfirst page", result["content"])
        self.assertNotIn("hunter2", result["content"])
        self.assertEqual((result["total"], result["pages_without_text"]), (4, "2–3"))
        self.assertIn("扫描件", result["note"])
        self.assertNotIn("truncated", result)
        found = self.read(path="/合同/扫描.pdf", query="first")["matches"]
        self.assertEqual((found[0]["at"], found[0]["start"], found[0]["offset"]), ("第 1 页", 1, 0))
        self.assertIn("read_document", TAINT_TOOLS)
        self.assertEqual(PRIVATE["read_document"][0], "allow")

    def test_result_fits_the_model_window_and_can_continue(self):
        self.put("a.docx", word("".join(para(f"第 {i} 段内容") for i in range(3000))))
        context, content, offset = self.context(tool_bytes=9600), "", 0
        while offset is not None:
            result = self.read(context, path="/a.docx", offset=offset)
            self.assertEqual(self.app.assistant._fit(result, 9600)[1], False, "不会再被截断，续读位置才有效")
            content, offset = content + result["content"], result.get("next_offset")
        self.assertEqual(content, "".join(f"第 {i} 段内容\n" for i in range(3000)))

    def test_rejects_other_files_and_paths_outside_scope(self):
        self.put("a.jpg", b"\xff\xd8\xff", "image/jpeg")
        self.put("旧.doc", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 600)
        self.put("b.pdf", pdf([["x"]]))
        for args, message in (({"path": "/a.jpg"}, "只能读取"), ({"path": "/旧.doc"}, "旧版"), ({"path": "/没有.pdf"}, "找不到")):
            with self.subTest(args), self.assertRaisesRegex(ToolError, message):
                self.read(**args)
        with self.assertRaises(ToolError):
            self.read(self.context(scope="合同/"), path="/b.pdf")
        limited = self.context(params={"max_files_per_run": 1})
        self.read(limited, path="/b.pdf")
        self.put("c.pdf", pdf([["y"]]))
        with self.assertRaisesRegex(ToolError, "达到上限"):
            self.read(limited, path="/c.pdf")

    def test_text_files_are_read_directly(self):
        self.put("说明.md", "# 标题\n正文".encode())
        self.assertIn("正文", self.read(path="/说明.md")["content"])
        context = self.context()
        context.download_allowed = lambda name: name != "read_text_file"  # 管理员关闭了读取文本文件
        self.assertIn("正文", self.read(path="/说明.md", query="正文")["content"])
        self.put("长.md", b"x\n" * 9000)
        for args in ({"path": "/长.md", "query": "正文"}, {"path": "/说明.md", "start": 2}):
            with self.assertRaisesRegex(ToolError, "read_text_file"):
                self.read(**args)
        with self.assertRaisesRegex(ToolError, "read_text_file"):
            self.read(context, path="/说明.md")

    def test_text_files_continue_without_gaps(self):
        """超过模型窗口的文本以前会被直接砍短，续读位置却跳到原来的末尾，中间的内容读不到。"""
        original = "".join(f"第 {i} 行 emoji😀 \"引号\"\n" for i in range(2500))
        for name, data in (("utf8.txt", original.encode()), ("utf16.txt", b"\xff\xfe" + original.encode("utf-16-le"))):
            with self.subTest(name):
                self.put(name, data, "text/plain")
                context, content, offset = self.context(tool_bytes=9600), "", 0
                while offset is not None:
                    result = asyncio.run(read_text_file(context, {"path": "/" + name, "offset": offset})).result
                    self.assertLessEqual(len(json.dumps(result, ensure_ascii=False).encode()), 9600)
                    self.assertFalse(context.state.get("read_full") and result["truncated"], "没读完不能算完整读过")
                    content, offset = content + result["content"], result["next_offset"]
                self.assertEqual(content, original)
        self.assertLess(content_budget(self.context(tool_bytes=9600)), 9600)


class ConversationTests(AssistantCase):
    def test_reads_attached_document_in_a_conversation(self):
        async def scenario():
            await self.setup_assistant()
            user = await self.client.login("user", "alice@example.com", "alice password")
            conversation = await self.start_conversation(user)
            attached = await upload(self, user, "合同.docx", word(para("押金在退租后七日内退还")))
            self.model.replies = [call("read_document", path="附件:合同.docx", query="押金"), answer("七日内退还")]
            status, data = await self.send(user, conversation, "押金怎么退", attachments=[attached["id"]])
            self.assertEqual(status, 201, data)
            tool = next(message for message in await self.messages(user, conversation) if message["role"] == "tool")
            self.assertEqual(tool["result"]["matches"], [{"offset": 0, "text": "押金在退租后七日内退还"}])
            self.assertIn("read_document", self.model.calls[0]["system"])
        self.run_async(scenario())


if __name__ == "__main__":
    unittest.main()
