import { mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
const exec=promisify(execFile), root=fileURLToPath(new URL("..",import.meta.url));
if(process.platform!=="darwin") process.exit(0);
const env={...process.env,CLANG_MODULE_CACHE_PATH:"/private/tmp/tessera-swift-module-cache"};
// 安装包同时有 Apple 芯片和 Intel 两种，两种架构都要编译；不指定最低系统版本时，编译出的程序在比构建机器旧的系统上打不开。
await Promise.all([["arm64","arm64"],["x64","x86_64"]].map(async ([arch,cpu])=>{
  const target=path.join(root,"vendor","ocr",`mac-${arch}`);
  await mkdir(target,{recursive:true});
  await exec("swiftc",["-target",`${cpu}-apple-macos13.0`,path.join(root,"scripts","ocr-vision.swift"),"-O","-framework","Vision","-framework","ImageIO","-o",path.join(target,"tessera-ocr")],{env});
}));
