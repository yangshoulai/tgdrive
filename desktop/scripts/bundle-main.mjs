// 把主进程入口及其依赖的自有模块合成 dist/app.js：启动时只读一个文件，不必逐个打开上百个模块。
// dist/ 里 tsc 的逐文件输出保留：测试、工作线程（engine/worker.js 等）与脚本仍直接使用它们。
import { build } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
await build({
  entryPoints: [path.join(dist, "main.js")], outfile: path.join(dist, "app.js"),
  bundle: true, splitting: false, format: "esm", platform: "node", target: "node24", packages: "external",
  minifySyntax: true, legalComments: "none",
  plugins: [{ name: "module-url", setup({ onLoad, onResolve }) {
    // 自检与磁力引擎用到时才读取，不并进启动文件。
    onResolve({ filter: /(?:selftest\.js|torrent-engine\.cjs)$/ }, ({ path: name, resolveDir }) =>
      ({ path: "./" + path.relative(dist, path.join(resolveDir, name)).split(path.sep).join("/"), external: true }));
    // 工作线程、预加载脚本等按模块自己的位置寻找文件：合并后仍要指向原来的目录。
    onLoad({ filter: /\.js$/ }, async ({ path: file }) => {
      const source = await fs.readFile(file, "utf8");
      if (!file.startsWith(dist) || !source.includes("import.meta.url")) return null;
      const own = JSON.stringify("./" + path.relative(dist, file).split(path.sep).join("/"));
      return { contents: source.replaceAll("import.meta.url", `new URL(${own}, import.meta.url).href`), loader: "js" };
    });
  } }],
});
