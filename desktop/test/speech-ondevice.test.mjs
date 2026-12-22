import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("本机语音识别无设备模型时快速安全退出", t=>{
  if (process.platform!=="darwin") return t.skip("当前平台没有本机 Speech helper");
  const binary=path.join(path.resolve(import.meta.dirname,".."),"vendor","ocr",`mac-${process.arch}`,"tessera-speech");
  if (!fs.existsSync(binary)) return t.skip("没有本机 Speech helper");
  const wav=Buffer.alloc(44+16000*2); wav.write("RIFF"); wav.writeUInt32LE(wav.length-8,4); wav.write("WAVE",8); wav.write("fmt ",12); wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22); wav.writeUInt32LE(16000,24); wav.writeUInt32LE(32000,28); wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34); wav.write("data",36); wav.writeUInt32LE(32000,40);
  const start=Date.now(), result=spawnSync(binary,{input:wav,encoding:"utf8",timeout:20000});
  assert.equal(result.status,0,result.stderr); assert.ok(Date.now()-start<18000); assert.ok([{error:"unauthorized"}, {unsupported:true}, {items:[]}].some(expected=>JSON.stringify(JSON.parse(result.stdout))===JSON.stringify(expected)), result.stdout);
});
