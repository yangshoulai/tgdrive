// 单独构建 Torrent 引擎。只替换这个依赖的拨号入口，不修改进程全局 net 或 node_modules。
// 上游连接逻辑变化时让构建失败，不能无声恢复原生直连。
import { build } from "esbuild";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

const hooks = new Set();
const result = await build({ metafile: true,
  entryPoints: ["webtorrent"], outfile: "dist/fetcher/torrent-engine.cjs",
  platform: "node", format: "cjs", target: "node22", bundle: true, legalComments: "eof",
  plugins: [{
    name: "tessera-torrent-transport",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]webtorrent[\\/]lib[\\/]torrent\.js$/ }, async ({ path }) => {
        const code = await readFile(path, "utf8");
        if (code.split("peer.conn = net.connect(opts)").length !== 2) throw Error("请重新检查 WebTorrent 连接入口");
        hooks.add("peer");
        return { contents: code.replace("peer.conn = net.connect(opts)", "peer.conn = this.client.connectPeer(opts)") };
      });
      builder.onResolve({ filter: /.*/ }, ({ path, importer }) => {
        if (path === "./lib/conn-pool.js" && /[\\/]webtorrent[\\/]index\.js$/.test(importer)) {
          hooks.add("inbound");
          return { path: "disabled", namespace: "transport" };
        }
        if (path === "cross-fetch-ponyfill" && /[\\/]bittorrent-tracker[\\/]lib[\\/]client[\\/]http-tracker\.js$/.test(importer)) {
          hooks.add("tracker");
          return { path: "tracker", namespace: "transport" };
        }
        if (path === "@thaunknown/simple-peer/lite.js" || path === "./utp.cjs") return { path: "disabled", namespace: "transport" };
      });
      builder.onLoad({ filter: /.*/, namespace: "transport" }, ({ path }) => ({
        contents: path === "tracker"
          ? "export default (url, options) => options.dispatcher(url, options.signal, options.headers)"
          : "export default { WEBRTC_SUPPORT: false, UTP_SUPPORT: false }",
      }));
    },
  }],
});
if (hooks.size !== 3) throw Error("Torrent 网络适配未完整加载");

// 打包进引擎的第三方许可证（MIT 等要求随发行附带版权声明）：按实际打包的包生成，随应用分发。
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input.replaceAll("\\", "/"));
  if (!match) continue;
  const dir = input.slice(0, input.lastIndexOf("node_modules/" + match[1]) + "node_modules/".length + match[1].length);
  packages.set(dir, match[1]);
}
const notices = [];
for (const [dir, name] of [...packages].sort((a, b) => a[1].localeCompare(b[1]))) {
  const meta = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
  const file = (await readdir(dir)).find(item => /^(licen[cs]e|copying)(\.|$)/i.test(item));
  const text = file ? (await readFile(path.join(dir, file), "utf8")).trim() : `License: ${meta.license ?? "未声明"}`;
  notices.push(`${name}@${meta.version} (${meta.license ?? "未声明"})\n\n${text}`);
}
await writeFile("dist/fetcher/torrent-engine.LICENSES.txt",
  "Tessera 桌面版的磁力下载引擎包含以下第三方软件：\n\n" + notices.join("\n\n" + "-".repeat(72) + "\n\n") + "\n");
