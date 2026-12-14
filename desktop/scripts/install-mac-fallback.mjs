// 发布机一次性安装。复制脚本快照，避免切分支时运行未经安装的工作区代码。
import { execFileSync } from "node:child_process";
import { accessSync, copyFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") throw new Error("本机打包只支持 macOS");
const label = "app.tessera.release-fallback";
const base = join(homedir(), "Library/Application Support/TesseraRelease");
const plist = join(homedir(), "Library/LaunchAgents", label + ".plist");
const domain = "gui/" + process.getuid();
const scripts = dirname(fileURLToPath(import.meta.url));
const root = resolve(scripts, "../..");
const run = (exe, ...args) => execFileSync(exe, args, { encoding: "utf8" }).trim();
const unload = () => {
  try { execFileSync("launchctl", ["print", domain + "/" + label], { stdio: "ignore" }); }
  catch { return; }
  run("launchctl", "bootout", domain + "/" + label);
};
if (process.argv[2] === "--uninstall") {
  unload();
  if (existsSync(plist)) unlinkSync(plist);
  console.log("已停用兜底，保留构建记录与证书");
  process.exit(0);
}
if (!process.argv[2]) throw new Error("请指定已有的 Tessera 签名证书目录");
const cert = resolve(process.argv[2]);
for (const suffix of ["p12", "password"]) accessSync(join(cert, "tessera-signing." + suffix));
const requirement = run("codesign", "-d", "-r-", "/Applications/Tessera.app");
const signer = /identifier "app\.tessera\.desktop" and certificate leaf = H"([0-9A-Fa-f]{40})"/.exec(requirement)?.[1];
if (!signer) throw new Error("无法确认 /Applications/Tessera.app 的发布签名");
const env = {
  PATH: [dirname(process.execPath), dirname(run("which", "gh")), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
  TESSERA_CERT_DIR: cert, TESSERA_EXPECTED_SIGNER: signer.toUpperCase(), GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0",
};
for (const key of ["HTTPS_PROXY", "HTTP_PROXY"]) {
  if (!process.env[key]) continue;
  const proxy = new URL(process.env[key]);
  if (["localhost", "127.0.0.1", "[::1]"].includes(proxy.hostname) && !proxy.username && !proxy.password) env[key] = proxy.origin;
}
run(process.execPath, join(scripts, "mac-fallback.mjs"), "--check");
process.umask(0o077);
mkdirSync(base, { recursive: true });
mkdirSync(dirname(plist), { recursive: true });
unload();
for (const file of ["mac-fallback.mjs", "publish-mac.mjs", "sign-mac.sh"]) copyFileSync(join(scripts, file), join(base, file));
if (existsSync(join(base, ".checked"))) unlinkSync(join(base, ".checked"));
const config = {
  Label: label, ProgramArguments: [process.execPath, join(base, "mac-fallback.mjs")],
  WorkingDirectory: root, EnvironmentVariables: env, RunAtLoad: true, StartInterval: 30,
  StandardOutPath: join(base, "release.log"), StandardErrorPath: join(base, "release.log"),
};
const xml = execFileSync("plutil", ["-convert", "xml1", "-o", "-", "-"], { input: JSON.stringify(config) });
writeFileSync(plist, xml, { mode: 0o600 });
run("launchctl", "bootstrap", domain, plist);
console.log("已启用", label, "日志", config.StandardOutPath);
