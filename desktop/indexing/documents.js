// 在没有 Node 和外网权限的阅读器中运行。普通归档只看目录，绝不递归解析条目。
const utf8 = new TextDecoder("utf-8", { fatal: true });
const limit = 10_000;
/** 解开后的大小上限。满是表格的 Word、Excel 正文压缩率很高，几百 KB 的文件解开常有十几 MB。 */
const ENTRY = 64*1024**2, TOTAL = 96*1024**2;
/** 一本书最多读的章节数。网络小说常有上千章。 */
const CHAPTERS = 5000;
/** 固定的原因说明，写进诊断日志；其他错误不带内容。 */
export const REASONS = ["内容解开后过大","文件结构不支持","没有可读取的文字"];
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
  let offset=u32(end+16), remaining=TOTAL, partial=count>limit;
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
    if (size>ENTRY || (remaining-=size)<0 || size>200*Math.max(packed,1)) throw Error(REASONS[0]);
    if (u32(local)!==0x04034b50 || u16(local+6)&1 || u16(local+8)!==method) throw Error();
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
const named=(node,name)=>Array.from(node.getElementsByTagNameNS("*",name));
/**
 * Office 正文：同一段里的排版片段直接相连（中文词常被拆在几个 w:t 里，不能插空格），段落和表格行换行，单元格用制表符隔开。
 * 真实文件的节点带命名空间前缀（w:t、a:t），按本地名匹配。
 */
function flow(node) {
  let out="";
  for (let i=0;i<node.childNodes.length;i++) {
    const child=node.childNodes[i];
    if (child.nodeType!==1) continue;
    switch (child.localName) {
      case "t": out+=child.textContent??""; break;
      case "tab": out+="\t"; break;
      case "br": case "cr": out+="\n"; break;
      case "p": case "tr": out+=flow(child).replace(/\s+$/,"")+"\n"; break;
      case "tc": out+=flow(child).trim().replace(/\s*\n\s*/g," ")+"\t"; break;
      // 新旧两份绘图内容重复，注音不是正文。
      case "Fallback": case "rPh": case "del": break;
      default: out+=flow(child);
    }
  }
  return out;
}
/** 按主文件里的顺序返回幻灯片或工作表：文件编号只反映创建先后，不能当作页码。 */
async function ordered(entries,read,main,tag,pattern) {
  const fallback=[...entries.keys()].filter(n=>pattern.test(n)).sort((a,b)=>parseInt(/\d+/.exec(a.split("/").pop())[0],10)-parseInt(/\d+/.exec(b.split("/").pop())[0],10)).map(path=>({path}));
  const slash=main.lastIndexOf("/"), folder=main.slice(0,slash+1), rels=folder+"_rels/"+main.slice(slash+1)+".rels";
  if (!entries.has(main) || !entries.has(rels)) return fallback;
  const targets=new Map(named(xml(await read(rels)),"Relationship").map(n=>[n.getAttribute("Id"),n.getAttribute("Target")??""]));
  const out=[];
  for (const node of named(xml(await read(main)),tag)) {
    const id=Array.from(node.attributes).find(a=>a.localName==="id" && a.name.includes(":"))?.value, target=targets.get(id);
    if (!target) continue;
    const path=target.startsWith("/") ? target.slice(1) : resolvePath(main,target);
    // 图表工作表等没有文字的条目保留位置，后面的序号才不会错位。
    out.push({path:pattern.test(path) && entries.has(path) ? path : undefined, name:node.getAttribute("name")||undefined});
  }
  return out.length ? out : fallback;
}
async function office(kind,entries,read) {
  if (kind==="document") {
    const pages=[flow(xml(await read("word/document.xml"))).trim()];
    // 脚注、页眉和页脚读不出来不影响正文。
    for (const name of ["word/footnotes.xml","word/header1.xml","word/footer1.xml"])
      if (entries.has(name)) try { pages.push(flow(xml(await read(name))).trim()); } catch { pages.partial=true; }
    return pages;
  }
  if (kind==="presentation") {
    const pages=[];
    for (const {path} of await ordered(entries,read,"ppt/presentation.xml","sldId",/^ppt\/slides\/slide\d+\.xml$/))
      pages.push(path ? flow(xml(await read(path))).trim() : "");
    return pages;
  }
  const shared=entries.has("xl/sharedStrings.xml") ? named(xml(await read("xl/sharedStrings.xml")),"si").map(flow) : [];
  const pages=[];
  let chars=0;
  for (const {path,name} of await ordered(entries,read,"xl/workbook.xml","sheet",/^xl\/worksheets\/sheet\d+\.xml$/)) {
    const rows=path ? named(xml(await read(path)),"row").map(row=>named(row,"c").map(cell=>{
      const type=cell.getAttribute("t"), value=named(cell,"v")[0]?.textContent??"";
      return (type==="s" ? shared[Number(value)] ?? "" : type==="inlineStr" ? flow(cell) : value).replace(/\s+/g," ").trim();
    }).join("\t").trim()).filter(Boolean) : [];
    if (rows.length && name) rows.unshift("工作表："+name);
    const text=rows.join("\n");
    if ((chars+=text.length)>2_000_000) throw Error();
    pages.push(text);
  }
  return pages;
}
const VOID=/<(title|script|style|iframe|textarea|noscript)\b([^>]*)\/>/gi;
/** 一章的正文。不少书的章节不是规范的 XML（用了 &nbsp;、标签没闭合），改按网页解析，不整章丢掉。 */
function chapterText(source) {
  let body;
  try { body=xml(source).querySelector("body"); } catch {}
  // 自闭合的 <title/> 按网页解析会吞掉后面的正文，先补上结束标签。DOMParser 不执行脚本，也不加载资源。
  body??=new DOMParser().parseFromString(source.replace(VOID,"<$1$2></$1>"),"text/html").body;
  if (!body) throw Error();
  for (const el of body.querySelectorAll("script,style,form,iframe,svg,object,template,[hidden]")) el.remove();
  for (const el of body.querySelectorAll("p,br,li,div,h1,h2,h3")) el.after("\n");
  return body.textContent.trim();
}
export async function documentText(kind,bytes) {
  if (kind==="archive" && !(bytes[0]===80&&bytes[1]===75)) return tar(bytes);
  const {entries,read,partial}=zip(bytes);
  if (kind==="archive") return {pages:[...entries.keys()].filter(n=>!n.endsWith("/")),partial};
  if (partial) throw Error(REASONS[1]);
  if (["document","spreadsheet","presentation"].includes(kind)) {
    const pages=await office(kind,entries,read);
    if(!pages.some(Boolean)) throw Error(REASONS[2]);
    return {pages:[...pages],partial:!!pages.partial};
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
  for (const name of spine.slice(0,CHAPTERS)) {
    try {
      // 封面、插图页本来就没有文字，不算没读完。
      const text=chapterText(await read(name));
      if ((chars+=text.length)>2_000_000) break;
      pages.push(text);
    } catch { clipped=true; pages.push(""); }
  }
  if (!pages.some(Boolean)) throw Error(REASONS[2]);
  return {pages,partial:clipped||pages.length!==spine.length,title:book.querySelector("title")?.textContent?.slice(0,512)};
}
