// 网页端测试公用：把 web/src 里的一个模块打包成 CommonJS 并执行。
const fs = require("node:fs");
const path = require("node:path");
const { buildSync } = require("../web/node_modules/esbuild");
const ts = require("../web/node_modules/typescript");

const root = path.join(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, "web/src", file), "utf8");
/** 打包后的代码。entry 是 web/src 下的文件；要同时取多个模块时在 options 里给 stdin。 */
const bundle = (entry, options = {}) => buildSync({
  ...(entry && { entryPoints: [path.join(root, "web/src", entry)] }), bundle: true, write: false, format: "cjs", platform: "node", target: "es2022",
  jsx: "automatic", nodePaths: [path.join(root, "web/node_modules")], loader: { ".png": "dataurl", ".svg": "dataurl" }, ...options,
}).outputFiles[0].text;
/** 执行代码并返回导出内容；globals 是代码里可以直接使用的变量（如 window、fetch、require）。 */
const run = (code, globals = {}) => {
  const module = { exports: {} }, names = { require, ...globals };
  new Function("module", "exports", ...Object.keys(names), code)(module, module.exports, ...Object.values(names));
  return module.exports;
};
const load = (entry, options) => run(bundle(entry, options));
/** 只转译一个文件，不打包：它的导入由 imports 提供，没有给的是空对象。 */
const loadAlone = (file, imports = {}) => run(ts.transpileModule(read(file), { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React,
} }).outputText, { require: name => imports[name] ?? {}, React: {} });

module.exports = { root, read, bundle, run, load, loadAlone };
