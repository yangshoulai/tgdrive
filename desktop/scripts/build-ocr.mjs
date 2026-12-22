import { mkdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
const exec=promisify(execFile), root=path.resolve(new URL("..",import.meta.url).pathname);
if(process.platform!=="darwin") process.exit(0);
const env={...process.env,CLANG_MODULE_CACHE_PATH:"/private/tmp/tessera-swift-module-cache"};
// 安装包同时有 Apple 芯片和 Intel 两种，两种架构都要编译；不指定最低系统版本时，编译出的程序在比构建机器旧的系统上打不开。
await Promise.all([["arm64","arm64"],["x64","x86_64"]].map(async ([arch,cpu])=>{
  const target=path.join(root,"vendor","ocr",`mac-${arch}`), out=path.join(target,"tessera-ocr"), speech=path.join(target,"tessera-speech");
  await mkdir(target,{recursive:true});
  const cc=["-target",`${cpu}-apple-macos13.0`];
await exec("swiftc",[...cc,path.join(root,"scripts","ocr-vision.swift"),"-O","-framework","Vision","-framework","ImageIO","-o",out],{env});
// 命令行程序没有自己的应用包：语音权限的用途说明要嵌进可执行文件的 __info_plist 段，否则系统询问权限时会直接终止进程。
const plist=path.join(target,"speech-Info.plist");
await writeFile(plist,`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>app.tessera.desktop.speech</string>
<key>CFBundleName</key><string>Tessera</string>
<key>NSSpeechRecognitionUsageDescription</key><string>在这台电脑上转写你选中的音频，用于智能索引搜索</string>
</dict></plist>
`);
await exec("swiftc",[...cc,path.join(root,"scripts","speech-ondevice.swift"),"-O","-framework","Speech","-framework","AVFoundation",
  "-Xlinker","-sectcreate","-Xlinker","__TEXT","-Xlinker","__info_plist","-Xlinker",plist,"-o",speech],{env});
await rm(plist,{force:true});
}));
