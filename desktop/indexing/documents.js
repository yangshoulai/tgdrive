// 在没有 Node 和外网权限的阅读器中运行。普通归档只看目录，绝不递归解析条目。
const utf8 = new TextDecoder("utf-8", { fatal: true });
const limit = 10_000;
function safe(name) {
  return !!name && name.length <= 1024 && !/^[\\/]|[\\\x00-\x1f]|^[a-z]:/i.test(name)
    && !name.split("/").includes("..");
}
function zip(bytes) {
  const v = new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
  const u16 = i=>v.getUint16(i,true), u32 = i=>v.getUint32(i,true);
  let end = bytes.length-22;
  for (;end>=Math.max(0,bytes.length-65557);end--)
    if (u32(end)===0x06054b50 && end+22+u16(end+20)===bytes.length) break;
  if (end<Math.max(0,bytes.length-65557) || u16(end+4) || u16(end+6) || u16(end+8)!==u16(end+10)) throw Error();
  const count=u16(end+10), entries=new Map();
  let offset=u32(end+16), remaining=16*1024**2, partial=count>limit;
  if (offset+u32(end+12)!==end) throw Error();
  for (let i=0;i<Math.min(count,limit);i++) {
    if (u32(offset)!==0x02014b50) throw Error();
    const length=u16(offset+28), next=offset+46+length+u16(offset+30)+u16(offset+32);
    if (next>end) throw Error();
    let name;
    try { name=utf8.decode(bytes.subarray(offset+46,offset+46+length)); } catch { partial=true; break; }
    if (!safe(name) || entries.has(name) || u16(offset+8)&1) { partial=true; break; }
    entries.set(name,offset);
    offset=next;
  }
  if (!partial && offset!==end) throw Error();
  async function read(name) {
    const p=entries.get(name);
    if (p===undefined) throw Error();
    const size=u32(p+24), packed=u32(p+20), method=u16(p+10), local=u32(p+42);
    if (size>4*1024**2 || (remaining-=size)<0 || size>200*Math.max(packed,1) ||
        u32(local)!==0x04034b50 || u16(local+6)&1 || u16(local+8)!==method) throw Error();
    const start=local+30+u16(local+26)+u16(local+28);
    if (start+packed>u32(end+16) || utf8.decode(bytes.subarray(local+30,local+30+u16(local+26)))!==name) throw Error();
    const data=bytes.subarray(start,start+packed);
    if (method===0 && size===packed) return utf8.decode(data);
    if (method!==8) throw Error();
    const stream=new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    const out=new Uint8Array(size);
    let pos=0;
    for await (const chunk of stream) { out.set(chunk,pos); pos+=chunk.length; }
    if (pos!==size) throw Error();
    return utf8.decode(out);
  }
  return {entries,read,partial};
}

function tar(bytes) {
  const pages=[];
  const field=(p,n)=>utf8.decode(bytes.subarray(p,p+n)).split("\0")[0].trim();
  for (let pos=0,count=0;pos+512<=bytes.length;count++) {
    const header=bytes.subarray(pos,pos+512);
    if (!header.some(Boolean)) return {pages,partial:false};
    if (count>=limit) break;
    const checksum=header.reduce((sum,b,i)=>sum+(i>=148&&i<156?32:b),0);
    if (checksum!==parseInt(field(pos+148,8),8)) throw Error();
    const size=parseInt(field(pos+124,12),8), prefix=field(pos+345,155);
    const name=(prefix?prefix+"/":"")+field(pos,100);
    if (!safe(name)||!Number.isSafeInteger(size)||size<0||pos+512+size>bytes.length) break;
    if ([0,48].includes(header[156])) pages.push(name);
    else if (header[156]!==53) break;
    pos+=512+Math.ceil(size/512)*512;
  }
  return {pages,partial:true};
}

function xml(text) {
  if (/<!ENTITY/i.test(text)) throw Error();
  const doc=new DOMParser().parseFromString(text,"application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw Error();
  return doc;
}
function resolvePath(base,href) {
  const parts=base.split("/").slice(0,-1);
  for(const p of decodeURIComponent(href.split("#")[0]).split("/")) {
    if (!p||p===".") continue;
    if (p==="..") { if (!parts.pop()) throw Error(); }
    else parts.push(p);
  }
  const out=parts.join("/");
  if (!safe(out)) throw Error();
  return out;
}
export async function documentText(kind,bytes) {
  if (kind==="archive" && !(bytes[0]===80&&bytes[1]===75)) return tar(bytes);
  const {entries,read,partial}=zip(bytes);
  if (kind==="archive") return {pages:[...entries.keys()].filter(n=>!n.endsWith("/")),partial};
  if (partial) throw Error();
  if (["document","spreadsheet","presentation"].includes(kind)) {
    const groups=kind==="document"?["word/document.xml","word/header1.xml","word/footer1.xml"]:kind==="spreadsheet"?["xl/sharedStrings.xml", ...Array.from(entries.keys()).filter(n=>/^xl\/worksheets\/sheet\d+\.xml$/.test(n))]:[...entries.keys()].filter(n=>/^ppt\/slides\/slide\d+\.xml$/.test(n));
    const pages=[];
    for (const name of groups) if (entries.has(name)) { const text=await read(name), doc=xml(text); // 真实文件的文本节点带命名空间前缀（w:t、a:t），按本地名匹配。
      const value=Array.from(doc.getElementsByTagNameNS("*","t")).map(x=>x.textContent??"").join(" ").trim(); if(value) pages.push(value); }
    if(!pages.length) throw Error();
    return {pages,partial:false};
  }
  if (kind==="snapshot") {
    const manifest=JSON.parse(await read("manifest.json"));
    if (manifest.format!=="tessera-web-snapshot" || manifest.version!==1) throw Error();
    const article=await read("article.md");
    return {pages:[String(manifest.title??"").slice(0,512),article.slice(0,2_000_000)],partial:article.length>2_000_000};
  }
  const container=xml(await read("META-INF/container.xml"));
  const opfPath=container.querySelector("rootfile")?.getAttribute("full-path");
  const book=xml(await read(opfPath)), items=new Map(), pages=[];
  for (const node of book.querySelectorAll("item[id][href]"))
    items.set(node.getAttribute("id"),resolvePath(opfPath,node.getAttribute("href")));
  const spine=[...book.querySelectorAll("itemref")].map(n=>items.get(n.getAttribute("idref"))).filter(n=>entries.has(n));
  if (!spine.length) throw Error();
  let clipped=false, chars=0;
  for (const name of spine.slice(0,500)) {
    try {
      const chapter=xml(await read(name));
      for (const el of chapter.querySelectorAll("script,style,form,iframe,svg,object,template,[hidden]")) el.remove();
      const body=chapter.querySelector("body");
      if (!body) throw Error();
      for (const el of body.querySelectorAll("p,br,li,div,h1,h2,h3")) el.append("\n");
      const text=body.textContent.trim();
      if ((chars+=text.length)>2_000_000) break;
      if (!text) clipped=true;
      pages.push(text);
    } catch { clipped=true; pages.push(""); }
  }
  return {pages,partial:clipped||pages.length!==spine.length,title:book.querySelector("title")?.textContent?.slice(0,512)};
}
