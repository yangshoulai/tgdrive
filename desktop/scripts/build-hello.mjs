// 编译 Windows Hello 验证小程序（native/hello.cpp）到 vendor/hello/win-x64/。只在 Windows 上运行，用 Visual Studio 自带的编译器。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") process.exit(0);
const root = fileURLToPath(new URL("..", import.meta.url));
const source = path.join(root, "native", "hello.cpp"), target = path.join(root, "vendor", "hello", "win-x64"), exe = path.join(target, "tessera-hello.exe");
if (fs.existsSync(exe) && fs.statSync(exe).mtimeMs > fs.statSync(source).mtimeMs) process.exit(0);
const vswhere = path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
if (!fs.existsSync(vswhere)) {
  // 没有编译器的开发机仍能构建其余部分，只是不能用 Windows Hello；发布的安装包必须带上它。
  if (process.env.CI) throw new Error("没有找到 Visual Studio，不能编译 Windows Hello 验证程序");
  console.warn("  • 警告：没有找到 Visual Studio，跳过 Windows Hello 验证程序");
  process.exit(0);
}
const studio = execFileSync(vswhere, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"], { encoding: "utf8" }).trim();
if (!studio) throw new Error("Visual Studio 没有安装 C++ 工具");
fs.mkdirSync(target, { recursive: true });
// 批处理只含固定命令，路径经环境变量传入，不受空格与特殊字符影响。
const script = path.join(target, "build.cmd");
fs.writeFileSync(script, ["@echo off", "call \"%TESSERA_VCVARS%\" >nul || exit /b 1",
  "cl /nologo /std:c++20 /EHsc /O1 /MT /W3 /utf-8 /DUNICODE /D_UNICODE \"%TESSERA_SOURCE%\" /Fe:tessera-hello.exe /link /SUBSYSTEM:WINDOWS /ENTRY:wmainCRTStartup windowsapp.lib user32.lib || exit /b 1", ""].join("\r\n"));
execFileSync("cmd.exe", ["/d", "/c", "build.cmd"], { cwd: target, stdio: "inherit",
  env: { ...process.env, TESSERA_VCVARS: path.join(studio, "VC", "Auxiliary", "Build", "vcvars64.bat"), TESSERA_SOURCE: source } });
for (const file of ["build.cmd", "hello.obj"]) fs.rmSync(path.join(target, file), { force: true });
console.log(`  • Windows Hello 验证程序：${Math.round(fs.statSync(exe).size / 1024)} KB`);
