# 让其他 AI 应用读取文件（MCP）

让 Claude、Cursor 等支持 [MCP](https://modelcontextprotocol.io) 的应用查找和读取用户的文件与知识库。只能读取。文件助手连接外部 MCP 服务不在这份设计的范围内。

## 1. 两个入口

| 入口 | 适合 | 凭据 | 内容 |
| --- | --- | --- | --- |
| 服务器 `/api/v1/mcp` | 任何电脑或服务器上的应用 | 访问密钥（`Authorization: Bearer AK:SECRET`） | 密钥范围内的普通文件 |
| 桌面应用 `http://127.0.0.1:47610/mcp` 或转发脚本 | 同一台电脑上的应用 | 连接密钥，或配置文件路径 | 普通文件，加上这台电脑上的知识库 |

知识库的索引只在桌面端，所以按内容检索只有桌面入口提供。两个入口用同一组文件工具，定义与执行都在服务器的 `src/tgdrive/mcp.py`；桌面应用经登录会话调用 `/api/user/v1/mcp/tools` 与 `/mcp/call`。

## 2. 边界

- 只有读取工具。读写密钥也一样，不提供写入、分享、下载任务或联网的工具（`read_media_text` 的在线查找参数不开放）。
- 私密空间、回收站、对话附件始终看不到，与助手的 `ToolContext.resolve` 用同一套路径校验。
- 服务器入口：范围由访问密钥决定。新建密钥时可以选「只读」和一个文件夹；授权多个位置的密钥不能用于 MCP。
- 桌面入口：默认关闭，在「设置 → 文件助手」里打开，按账号保存，可以分别关掉文件与知识库。开关和连接密钥只有设置窗口能读取，主窗口的页面不行。
- 知识库沿用每个知识库自己的助手授权：「不允许」的不出现；「询问」的由主进程弹确认框，写明应用自报的名称，锁屏、改动知识库、重启或关闭开关后重新询问；「始终允许」的直接返回。返回前再核对一次文件的当前版本。
- 读到的内容会交给那个应用，并可能发送给它的模型服务，设置里写明。结果经 `redact_content` 遮住疑似密钥。
- 限速：服务器按密钥或用户，同时 4 个、每分钟 120 次；桌面同时 6 个。
- 审计只记新建密钥时的权限，不记文件夹范围。工具调用不写审计，密钥的「最近使用」照常更新。

## 3. 协议

同时支持两代协议，没有会话状态，只返回 JSON，不推送：

- 现行版本 `2026-07-28`：每个请求在 `_meta` 里带版本与客户端能力，请求头 `MCP-Protocol-Version`、`Mcp-Method`、`Mcp-Name` 必须与正文一致，否则返回 400 与 `-32020`。实现 `server/discover`、`tools/list`、`tools/call`。
- 旧版本（`2025-11-25`、`2025-06-18`、`2025-03-26`）：`initialize` 握手后调用 `tools/list`、`tools/call`、`ping`；通知返回 202。不签发会话编号，也不支持批量消息。
- 只接受 POST，其他方法返回 405。带有其他网站 `Origin` 的请求返回 403。

业务错误（路径不对、超出范围、找不到）写进结果的 `isError`，让模型自己纠正；协议错误才用 JSON-RPC 的 `error`。单次结果上限 48 KB（`RESULT_BYTES`），因为常见客户端默认只接受约 2.5 万 token。

协议规则在 Python（`mcp.py`）与 TypeScript（`desktop/src/mcp/protocol.ts`）各有一份，改动时两边一起改。

## 4. 桌面端的服务

- `desktop/src/mcp/server.ts` 只监听 127.0.0.1，端口默认 47610，被占用时往后找并记住。每个请求都要带连接密钥；带 `Origin` 或 `Host` 不是本机的一律拒绝，网页不能借浏览器访问。
- 设置在 `accounts/<账号>/mcp.json`（权限 0600）。退出登录、换服务器、换账号时服务随之停止，每个账号的密钥不同。
- 只支持「启动一个程序」的应用（Claude 桌面版）使用转发脚本 `bridge.cts`：用应用自带的 Node（`ELECTRON_RUN_AS_NODE=1`）运行，逐行转发。配置里只写 `mcp.json` 的路径，没有密钥，换端口或密钥后不用改。脚本在服务启动时复制到应用数据目录，路径不随更新变化。
- AI 应用可能比 Tessera 先启动，脚本在连接阶段最多等 20 秒，读取文件时等 3 秒，之后说明要先打开 Tessera。

## 5. 工具

文件（`mcp.CATALOG`）：`list_folder`、`folder_tree`、`search_files`、`list_recent`、`get_file_info`、`read_text_file`、`read_document`、`read_media_text`、`view_image`。沿用助手的处理函数，说明与参数另写：不出现「作用域」「管理员」这类只在助手里有意义的词，也不提到对方没有的工具。新增时只能放 `level="read"` 的工具。

知识库（`desktop/src/mcp/sources.ts`）：`knowledge_search`、`knowledge_read`、`knowledge_files`，执行在 `IndexController.external`。

## 6. 暂不支持

- claude.ai 网页版的连接器要求 OAuth 登录，不能直接填写访问密钥。
- 写入类工具、资源（resources）、提示词（prompts）与变更通知。

## 7. 测试

`tests/test_mcp.py`、`desktop/test/mcp.test.mjs`。2026-12-30 用 Claude Code 的客户端在隔离的配置目录里实际连接过桌面端的地址与转发脚本，两种都通过；Claude 桌面版与 Cursor 没有实际连接过。
