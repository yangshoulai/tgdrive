// 在没有 Node 和外网权限的阅读器中运行。普通归档只看目录，绝不递归解析条目。
import { BATCH, BUILTIN, COLUMNS, ENTRY, REASONS, cellNumber, formatKind, numberer } from "./shared.js";
import { legacy } from "./legacy.js";
import { rtf, webText } from "./plain.js";
export { REASONS };
const utf8 = new TextDecoder("utf-8", { fatal: true });
/** 分段解析时，不能再拆开的一个元素最大多少字符。只用来挡住故意构造的文件。 */
const PIECE = 128*1024**2;
function safe(name) {
  return !!name && name.length <= 1024 && !/^[\\/]|[\\\x00-\x1f]|^[a-z]:/i.test(name)
    && !name.split("/").includes("..");
}
/** 解析器读取文件的方式：整份字节，或按范围读取（reader.js）。 */
export const inBytes = bytes => ({ size:bytes.length, read:async(from,to)=>bytes.subarray(from,to) });
const view = b=>new DataView(b.buffer,b.byteOffset,b.length);
/** 只读目录，条目用到时再读。支持 ZIP64（超过 4 GB 或 65535 个条目）。 */
export async function zip(file) {
  const base=Math.max(0,file.size-65557), tail=await file.read(base,file.size), v=view(tail);
  let end=tail.length-22;
  for (;end>=0;end--) if (v.getUint32(end,true)===0x06054b50 && end+22+v.getUint16(end+20,true)===tail.length) break;
  if (end<0 || v.getUint16(end+4,true) || v.getUint16(end+6,true) || v.getUint16(end+8,true)!==v.getUint16(end+10,true)) throw Error();
  let count=v.getUint16(end+10,true), length=v.getUint32(end+12,true), start=v.getUint32(end+16,true), close=base+end;
  if (count===0xffff || length===0xffffffff || start===0xffffffff) {
    if (end<20 || v.getUint32(end-20,true)!==0x07064b50) throw Error();
    close=Number(v.getBigUint64(end-12,true));
    const wide=view(await file.read(close,close+56));
    if (wide.getUint32(0,true)!==0x06064b50) throw Error();
    [count,length,start]=[32,40,48].map(at=>Number(wide.getBigUint64(at,true)));
  }
  if (start+length!==close) throw Error();
  const list=await file.read(start,close), d=view(list), entries=new Map();
  let offset=0, partial=false;
  for (let i=0;i<count;i++) {
    if (d.getUint32(offset,true)!==0x02014b50) throw Error();
    const named=d.getUint16(offset+28,true), extra=d.getUint16(offset+30,true), next=offset+46+named+extra+d.getUint16(offset+32,true);
    if (next>list.length) throw Error();
    let name;
    try { name=utf8.decode(list.subarray(offset+46,offset+46+named)); } catch { partial=true; break; }
    if (!safe(name) || entries.has(name) || d.getUint16(offset+8,true)&1) { partial=true; break; }
    const entry={method:d.getUint16(offset+10,true),packed:d.getUint32(offset+20,true),size:d.getUint32(offset+24,true),at:d.getUint32(offset+42,true)};
    if ([entry.size,entry.packed,entry.at].includes(0xffffffff)) {
      for (let p=offset+46+named, stop=p+extra; p+4<=stop; p+=4+d.getUint16(p+2,true)) {
        if (d.getUint16(p,true)!==1) continue;
        let q=p+4;
        for (const key of ["size","packed","at"]) if (entry[key]===0xffffffff) { entry[key]=Number(d.getBigUint64(q,true)); q+=8; }
      }
    }
    entries.set(name,entry);
    offset=next;
  }
  if (!partial && offset!==list.length) throw Error();
  /** 一个条目解开后的内容，逐块给出。 */
  async function* open(name) {
    const entry=entries.get(name);
    if (!entry) throw Error();
    const {method,packed,size,at}=entry, header=await file.read(at,at+30), h=view(header);
    if (header.length!==30 || h.getUint32(0,true)!==0x04034b50 || h.getUint16(6,true)&1 || h.getUint16(8,true)!==method) throw Error();
    const named=h.getUint16(26,true), from=at+30+named+h.getUint16(28,true), to=from+packed;
    if (to>start || utf8.decode(await file.read(at+30,at+30+named))!==name || method!==8 && (method || size!==packed)) throw Error();
    let pos=from, total=0;
    const raw=new ReadableStream({async pull(c) {
      if (pos>=to) { c.close(); return; }
      const part=await file.read(pos,Math.min(to,pos+1024**2));
      if (!part.length) throw Error();
      pos+=part.length; c.enqueue(part);
    }},{highWaterMark:0});
    for await (const chunk of method ? raw.pipeThrough(new DecompressionStream("deflate-raw")) : raw) {
      if ((total+=chunk.length)>size) throw Error();
      yield chunk;
    }
    if (total!==size) throw Error();
  }
  async function read(name) {
    const {size,packed}=entries.get(name)??{};
    if (size>ENTRY || size>64*1024**2 && size>200*packed) throw Error(REASONS[0]);
    const out=new Uint8Array(size??0);
    let pos=0;
    for await (const chunk of open(name)) { out.set(chunk,pos); pos+=chunk.length; }
    return utf8.decode(out);
  }
  async function* text(name) {
    const decoder=new TextDecoder("utf-8",{fatal:true});
    let out="";
    for await (const chunk of open(name)) { out+=decoder.decode(chunk,{stream:true}); if (out.length>=1024**2) { yield out; out=""; } }
    yield out+decoder.decode();
  }
  return {entries,read,text,partial};
}

const TAG=/<(?:!--[\s\S]*?-->|!\[CDATA\[[\s\S]*?\]\]>|\?[\s\S]*?\?>|(\/?)([^\s\/>!?][^\s\/>]*)((?:"[^"]*"|'[^']*'|[^"'>])*?)(\/?)>)/g;
const local=name=>name.slice(name.indexOf(":")+1);
/**
 * 把一份很大的 XML 按 holder 的下级元素分段解析，每段约 size 字符，包上原来的根元素（命名空间在上面）后交给 DOMParser。
 * 内存只放得下当前这一段，正文多大都能读完。Word 里一张表格可能占满整份文件，允许在它的行之间断开。没有 holder 时什么也不给出。
 */
export async function* sections(source,holder,size=2*1024**2) {
  let text="", at=0, from=0, depth=0, root, name="", inside=false, table="", ended=false;
  for (;;) {
    const {value,done}=await source.next();
    text+=value??"";
    for (;;) {
      TAG.lastIndex=at;
      const found=TAG.exec(text), gap=text.indexOf("<",at);
      // 前面还有没读完整的标记，等下一块。
      if (!found || gap<found.index) { if (done && gap>=0) throw Error(); break; }
      at=TAG.lastIndex;
      const [,closing,tag,,empty]=found;
      if (!tag) continue;
      if (!root) { if (closing) throw Error(); root=found[0].replace(/\/>$/,">"); name=tag; }
      if (!inside) {
        if (local(tag)===holder && !closing) { if (empty) return; inside=true; from=at; }
        continue;
      }
      if (closing) depth--; else if (!empty) { if (!depth) table=local(tag)==="tbl" ? tag : ""; depth++; }
      if (depth<0) { ended=true; at=found.index; }
      if (ended || !depth && at-from>=size || depth===1 && table && closing && at-from>=size) {
        const split=!ended && depth===1, part=text.slice(from,at);
        if (part.trim()) yield xml(root+part+(split ? `</${table}>` : "")+`</${name}>`);
        if (ended) return;
        text=(split ? `<${table}>` : "")+text.slice(at); from=0; at=split ? table.length+2 : 0;
      }
    }
    if (done) { if (inside) throw Error(); return; }
    // 已经看过的部分不用留着；还没找到正文时同样。
    if (!inside) { text=text.slice(at); at=0; }
    if (text.length>PIECE) throw Error(REASONS[0]);
  }
}

/** 分段解析一个条目。没有 holder 的简化文件整份解析。 */
async function* pieces({read,text},name,holder) {
  let some=false;
  for await (const part of sections(text(name),holder)) { some=true; yield part; }
  if (!some) yield xml(await read(name));
}

/** 归档的目录可能很长，一次读一段，逐个跳到下一个文件头。 */
async function* tar(file) {
  let names=[], chars=0, pos=0, window=new Uint8Array(0), base=0;
  const field=(b,p,n)=>utf8.decode(b.subarray(p,p+n)).split("\0")[0].trim();
  while (pos+512<=file.size) {
    if (pos<base || pos+512>base+window.length) { base=pos; window=await file.read(pos,Math.min(file.size,pos+64*1024)); }
    const header=window.subarray(pos-base,pos-base+512);
    if (!header.some(Boolean)) return {pages:names,partial:false};
    const checksum=header.reduce((sum,b,i)=>sum+(i>=148&&i<156?32:b),0);
    if (checksum!==parseInt(field(header,148,8),8)) throw Error();
    const size=parseInt(field(header,124,12),8), prefix=field(header,345,155);
    const name=(prefix?prefix+"/":"")+field(header,0,100);
    if (!safe(name)||!Number.isSafeInteger(size)||size<0||pos+512+size>file.size) break;
    if ([0,48].includes(header[156])) names.push(name);
    else if (header[156]!==53) break;
    pos+=512+Math.ceil(size/512)*512;
    if ((chars+=name.length)>=BATCH) { yield {pages:names}; names=[]; chars=0; }
  }
  return {pages:names,partial:true};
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
function flow(node,prefix) {
  let out="";
  for (let i=0;i<node.childNodes.length;i++) {
    const child=node.childNodes[i];
    if (child.nodeType!==1) continue;
    switch (child.localName) {
      case "t": out+=child.textContent??""; break;
      case "tab": out+="\t"; break;
      case "br": case "cr": out+="\n"; break;
      case "p": {
        // 没有文字的段落不占编号。
        const text=flow(child,prefix).replace(/\s+$/,"");
        out+=(text.trim() && prefix ? prefix(child)+text.trimStart() : text)+"\n"; break;
      }
      case "tr": out+=flow(child,prefix).replace(/\s+$/,"")+"\n"; break;
      // 幻灯片的标题占位符。
      case "sp": {
        const text=flow(child,prefix).trim(), kind=named(child,"ph")[0]?.getAttribute("type");
        out+=text ? (/^(?:ctrT|t)itle$/.test(kind??"") ? "# "+text.replace(/\s*\n\s*/g," ") : text)+"\n" : ""; break;
      }
      case "pPr": case "rPr": break;
      case "tc": out+=flow(child,prefix).trim().replace(/\s*\n\s*/g," ")+"\t"; break;
      // 新旧两份绘图内容重复，注音不是正文。
      case "Fallback": case "rPh": case "del": break;
      default: out+=flow(child,prefix);
    }
  }
  return out;
}
const kids=(node,name)=>node ? Array.from(node.childNodes).filter(n=>n.nodeType===1 && (!name || n.localName===name)) : [];
const kid=(node,name)=>kids(node,name)[0];
/** 属性带不带命名空间前缀都认（w:val、val）。 */
const val=(node,name="val")=>node ? Array.from(node.attributes).find(a=>(a.localName??a.name.split(":").pop())===name)?.value : undefined;
/**
 * Word 正文：标题写成 Markdown 的 #，自动编号（「第三条」「2.1」不在正文里）按编号定义算出来。
 * 规则与服务端 doctext_worker.py 的 Word 一致，两边一起改。样式或编号表读不出来时只当作普通段落。
 */
async function word(entries,read) {
  const optional=async name=>{ try { return entries.has(name) ? xml(await read(name)).documentElement : undefined; } catch { return undefined; } };
  const levels=new Map(), numbered=new Map(), parents=new Map(), abstract=new Map(), numbers=new Map(), starts=new Map(), restarted=new Set();
  const numPr=node=>node && {number:val(kid(node,"numId")),level:Number(val(kid(node,"ilvl"))??0)};
  for (const style of kids(await optional("word/styles.xml"),"style")) {
    const key=val(style,"styleId")??"", name=(val(kid(style,"name"))??"").toLowerCase(), heading=/^heading ([1-9])$/.exec(name);
    if (heading) levels.set(key,Number(heading[1])); else if (name==="title") levels.set(key,1);
    const base=val(kid(style,"basedOn")); if (base) parents.set(key,base);
    const own=numPr(kid(kid(style,"pPr"),"numPr")); if (own) numbered.set(key,own);
  }
  for (const key of parents.keys()) {
    const seen=new Set();
    for (let step=key; parents.has(step) && !seen.has(step);) {
      seen.add(step); step=parents.get(step);
      if (!levels.has(key) && levels.has(step)) levels.set(key,levels.get(step));
      if (!numbered.has(key) && numbered.has(step)) numbered.set(key,numbered.get(step));
    }
  }
  const numbering=await optional("word/numbering.xml");
  for (const item of kids(numbering,"abstractNum")) abstract.set(val(item,"abstractNumId"),new Map(kids(item,"lvl").map(level=>[Number(val(level,"ilvl")??0),
    {style:val(kid(level,"numFmt"))??"decimal",pattern:val(kid(level,"lvlText"))??"",begin:Number(val(kid(level,"start"))??1),legal:!!kid(level,"isLgl")}])));
  for (const item of kids(numbering,"num")) {
    const key=val(item,"numId"), link=val(kid(item,"abstractNumId"));
    if (link!==undefined) numbers.set(key,link);
    for (const override of kids(item,"lvlOverride")) {
      const begin=val(kid(override,"startOverride"));
      if (begin!==undefined) { starts.set(key+"|"+(val(override,"ilvl")??0),Number(begin)); restarted.add(key); }
    }
  }
  const label=numberer(abstract,numbers,starts,restarted);
  const prefix=node=>{
    const own=kid(node,"pPr"), key=val(kid(own,"pStyle"))??"", direct=numPr(kid(own,"numPr")), styled=numbered.get(key);
    const number=direct?.number ?? styled?.number, level=direct?.level || styled?.level || 0;
    const outline=val(kid(own,"outlineLvl")), heading=levels.get(key) ?? (outline===undefined ? 0 : Number(outline)+1);
    return (heading>0 && heading<=9 ? "#".repeat(Math.min(6,heading))+" " : "")+(number && number!=="0" ? label(number,level) : "");
  };
  return xml=>flow(xml,prefix);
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
const children=(node,name)=>Array.from(node?.childNodes??[]).filter(n=>n.nodeType===1 && n.localName===name);
/** 每个单元格样式对应的显示方式：date、time、datetime、percent:位数 或空。规则与服务端 doctext_worker.py 的 Sheets._formats 一致，改动时两边一起改。 */
function cellFormats(styles) {
  const custom=new Map(named(styles,"numFmt").map(n=>[n.getAttribute("numFmtId"),n.getAttribute("formatCode")??""]));
  const kind=id=>{
    if (!custom.has(id)) return BUILTIN.get(id)??"";
    return formatKind(custom.get(id));
  };
  return children(named(styles,"cellXfs")[0],"xf").map(n=>kind(n.getAttribute("numFmtId")??"0"));
}
/** 工作表：每行以行号开头，各列从 A 列起用制表符隔开，空单元格保留位置（文件里省略的也补上），后面的列才不会错位。 */
async function* workbook(archive) {
  const {entries,read}=archive, shared=[];
  if (entries.has("xl/sharedStrings.xml")) for await (const part of pieces(archive,"xl/sharedStrings.xml","sst")) for (const item of named(part,"si")) shared.push(flow(item));
  let formats=[], epoch=Date.UTC(1899,11,30);
  // 样式或工作簿设置读不出来时只影响日期的显示，正文照常读取。
  try { if (entries.has("xl/styles.xml")) formats=cellFormats(xml(await read("xl/styles.xml"))); } catch {}
  try { if (["1","true"].includes(named(xml(await read("xl/workbook.xml")),"workbookPr")[0]?.getAttribute("date1904"))) epoch=Date.UTC(1904,0,1); } catch {}
  const value=cell=>{
    const type=cell.getAttribute("t")||"n";
    if (type==="inlineStr") return flow(cell);
    const text=children(cell,"v")[0]?.textContent??"";
    // 程序生成的表格可能只有公式、没有算好的结果。
    if (!text) { const formula=children(cell,"f")[0]?.textContent; return formula ? "="+formula : ""; }
    if (type==="s") return shared[Number(text)]??"";
    if (type==="b") return text==="1" ? "TRUE" : "FALSE";
    return type==="n" ? cellNumber(text,formats[Number(cell.getAttribute("s")??0)]??"",epoch) : text;
  };
  for (const [at,{path,name}] of (await ordered(entries,read,"xl/workbook.xml","sheet",/^xl\/worksheets\/sheet\d+\.xml$/)).entries()) {
    let number=0, lines=[], chars=0, titled=false;
    for await (const part of path ? pieces(archive,path,"sheetData") : []) for (const row of named(part,"row")) {
      number=Number(row.getAttribute("r"))||number+1;
      const cells=[];
      for (const cell of children(row,"c")) {
        const text=value(cell).replace(/\s+/g," ").trim();
        if (!text) continue;
        const mark=/^[A-Z]+/.exec(cell.getAttribute("r")??"")?.[0];
        const column=mark ? [...mark].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0)-1 : cells.length;
        if (column>=COLUMNS) break;
        while (cells.length<column) cells.push("");
        cells[column]=text;
      }
      if (!cells.length) continue;
      if (name && !titled) { lines.push("工作表："+name); titled=true; }
      lines.push(number+"\t"+cells.join("\t"));
      if ((chars+=lines.at(-1).length)>=BATCH) { yield {at,text:lines.join("\n")+"\n"}; lines=[]; chars=0; }
    }
    // 没有文字的工作表也占一个位置，后面的序号才不会错位。
    yield {at,text:lines.join("\n")};
  }
}
/** 重复的列写成一个单元格加次数。 */
const times=(node,name)=>Math.max(1,Number(val(node,name))||1);
/** OpenDocument（.odt、.ods、.odp）的正文。编号由软件自动生成，文件里没有，这里不补。 */
function openFlow(node,notes) {
  let out="";
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType===3) { out+=child.data.replace(/\s+/g," "); continue; }
    if (child.nodeType!==1) continue;
    switch (child.localName) {
      case "s": out+=" ".repeat(Math.min(1000,times(child,"c"))); break;
      case "tab": out+="\t"; break;
      case "line-break": out+="\n"; break;
      case "p": out+=openFlow(child,notes).trimEnd()+"\n"; break;
      case "h": { const text=openFlow(child,notes).trim(); out+=(text ? "#".repeat(Math.min(6,times(child,"outline-level")))+" "+text.replace(/\s*\n\s*/g," ") : "")+"\n"; break; }
      case "table-row": out+=kids(child).filter(c=>/table-cell$/.test(c.localName)).map(c=>openFlow(c,notes).trim().replace(/\s*\n\s*/g," ")).join("\t").trimEnd()+"\n"; break;
      case "note": notes.push(kids(child,"note-body").map(n=>openFlow(n,[]).trim()).join(" ")); break;
      case "frame": { const text=openFlow(child,notes).trim(); out+=text ? (val(child,"class")==="title" ? "# "+text.replace(/\s*\n\s*/g," ") : text)+"\n" : ""; break; }
      // 批注、已删除的修订、讲稿备注和图片说明不是正文。
      case "annotation": case "tracked-changes": case "notes": case "forms": case "title": case "desc": case "sequence-decls": case "variable-decls": case "table-column": break;
      default: out+=openFlow(child,notes);
    }
  }
  return out;
}
async function* openDocument({read}) {
  const body=kid(xml(await read("content.xml")).documentElement,"body"), main=kids(body)[0], notes=[];
  if (!main) throw Error(REASONS[1]);
  if (main.localName==="presentation") { for (const [at,page] of kids(main,"page").entries()) yield {at,text:openFlow(page,notes).trim()}; return; }
  if (main.localName!=="spreadsheet") {
    yield {at:0,text:openFlow(main,notes).trim()};
    if (notes.length) yield {at:1,text:notes.join("\n")};
    return;
  }
  for (const [at,sheet] of kids(main,"table").entries()) {
    const lines=[];
    let number=0;
    for (const row of named(sheet,"table-row")) {
      const cells=[];
      let column=0;
      for (const cell of kids(row)) {
        const repeat=times(cell,"number-columns-repeated"), type=val(cell,"value-type"), date=type==="date" && val(cell,"date-value");
        // 日期按统一写法，与新版表格一致；数字去掉千分位，按值查得到。
        const text=(date ? date.replace("T"," ") : type==="float" && val(cell,"value") ? cellNumber(val(cell,"value"),"",0) : openFlow(cell,notes)).replace(/\s+/g," ").trim();
        if (text) for (let k=0;k<repeat && column+k<COLUMNS;k++) { while (cells.length<column+k) cells.push(""); cells[column+k]=text; }
        column+=repeat;
      }
      if (cells.length) lines.push(number+1+"\t"+cells.join("\t"));
      number+=times(row,"number-rows-repeated");
    }
    yield {at,text:lines.length ? ["工作表："+(val(sheet,"name")??""),...lines].join("\n") : ""};
  }
}
/** 2003 年的 XML 格式，和扩展名是 .doc／.xls、内容其实是网页的文件（不少系统这样导出）。 */
async function* markup(file) {
  const source=(await webText(file)).replace(/^\uFEFF/,"");
  if (/<(?:\w+:)?wordDocument[\s>]/.test(source.slice(0,65536))) { yield {at:0,text:flow(named(xml(source),"body")[0]).trim()}; return; }
  if (/<(?:\w+:)?Workbook[\s>]/.test(source.slice(0,65536))) {
    for (const [at,sheet] of named(xml(source),"Worksheet").entries()) {
      const lines=[];
      let number=0;
      for (const row of named(sheet,"Row")) {
        const cells=[];
        number=Number(val(row,"Index"))||number+1;
        for (const cell of kids(row,"Cell")) {
          const column=(Number(val(cell,"Index"))||cells.length+1)-1, data=kid(cell,"Data");
          if (column>=COLUMNS) break;
          while (cells.length<column) cells.push("");
          cells[column]=(data?.textContent??"").replace(/T00:00:00\.000$/,"").replace(/\s+/g," ").trim();
        }
        if (cells.some(Boolean)) lines.push(number+"\t"+cells.join("\t").trimEnd());
      }
      yield {at,text:lines.length ? ["工作表："+(val(sheet,"Name")??""),...lines].join("\n") : ""};
    }
    return;
  }
  if (!/<(?:html|body|table|p|div|meta|!doctype html)[\s>]/i.test(source.slice(0,65536))) throw Error(REASONS[1]);
  yield {at:0,text:chapterText(source)};
}
/** 按文件开头判断实际格式，扩展名写错的也能读。压缩包返回 undefined。 */
function direct(start,file) {
  const text=String.fromCharCode(...start).replace(/^\xef\xbb\xbf|^\xff\xfe/,"").replaceAll("\0","").trimStart();
  if (start[0]===0xd0 && start[1]===0xcf) return legacy(file);
  if (text.startsWith("{\\rtf")) return rtf(file);
  return text.startsWith("<") ? markup(file) : undefined;
}
/** 压缩包里实际是哪一种；.xltx、.potx 等在旧服务器上会归到文档。 */
const actual=(entries,kind)=>entries.has("xl/workbook.xml") ? "spreadsheet" : entries.has("ppt/presentation.xml") ? "presentation" : entries.has("word/document.xml") ? "document" : kind;
/** Office 正文，按页（工作表、幻灯片）给出，一页很长时分几次。 */
async function* office(kind,archive) {
  const {entries,read}=archive;
  if (kind==="document") {
    const plain=await word(entries,read);
    let some=false, body="";
    for await (const part of pieces(archive,"word/document.xml","body")) {
      body+=plain(part);
      if (!some) body=body.trimStart();
      // 末尾的换行留给下一批，全文结尾才能去干净。
      if (body.length>=BATCH) { const cut=body.trimEnd().length; yield {at:0,text:body.slice(0,cut)}; body=body.slice(cut); some=true; }
    }
    yield {at:0,text:body.trimEnd()};
    // 脚注、页眉和页脚读不出来不影响正文。
    let at=1;
    for (const name of ["word/footnotes.xml","word/header1.xml","word/footer1.xml"])
      if (entries.has(name)) try { yield {at,text:plain(xml(await read(name))).trim()}; at++; } catch { yield {failed:true}; }
    return;
  }
  if (kind==="presentation") {
    for (const [at,{path}] of (await ordered(entries,read,"ppt/presentation.xml","sldId",/^ppt\/slides\/slide\d+\.xml$/)).entries()) {
      // 个别幻灯片损坏时记下页码，其余照常读取。
      let page="", bad;
      if (path) try { page=flow(xml(await read(path))).trim(); } catch { bad=at+1; }
      yield {at,text:page,bad};
    }
    return;
  }
  yield* workbook(archive);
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
  for (const el of body.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
    const text=el.textContent.replace(/\s+/g," ").trim();
    if (text) el.textContent="\n"+"#".repeat(Number(el.localName[1]))+" "+text+"\n";
  }
  for (const el of body.querySelectorAll("td,th")) el.after("\t");
  for (const el of body.querySelectorAll("p,br,li,div,tr")) if (!el.closest("td,th")) el.after("\n");
  return body.textContent.trim();
}
/**
 * 按版面还原 PDF 的文字：同一行里隔得很开的几块是表格的列，用制表符隔开；字号明显大于正文的短行是标题，写成 Markdown 的 #。
 * pages 是每页的文字块 {str,x,y,width,size,eol,turned}。顺序沿用文件里的顺序；只有同一行的文字被打散时才按位置重排（设计 §44）。
 */
export function pdfText(pages,style) {
  const out=pages.map(pdfLines), {body,large}=style??styleOf(out);
  return out.map(lines=>lines.map(l=>(heading(l,body) ? "#".repeat(Math.min(4,large.filter(size=>size>Math.round(l.size)).length+1))+" " : "")+l.text.trim()).join("\n"));
}
/** 从抽取的几十页判断正文与标题的字号。很长的文档分批读取，各批要用同一套标准。 */
export const pdfStyle=pages=>styleOf(pages.map(pdfLines));
// 带网址的行不当标题：链接常比正文大一号，当成标题会接在后面所有片段的前面，看起来像是每一段都写了它。
const heading=(l,body)=>body>0 && l.size>=body*1.15 && l.text.trim().length<=60 && !l.text.includes("\t") && /[\p{L}]/u.test(l.text) && !/[。；;，,]$/.test(l.text.trim())
  && !/:\/\/|\bwww\./i.test(l.text);
function styleOf(pages) {
  const sizes=new Map();
  for (const {text,size} of pages.flat()) { const key=Math.round(size*2)/2; sizes.set(key,(sizes.get(key)??0)+text.length); }
  const body=[...sizes].sort((a,b)=>b[1]-a[1])[0]?.[0] ?? 0;
  return {body,large:[...new Set(pages.flat().filter(l=>heading(l,body)).map(l=>Math.round(l.size)))].sort((a,b)=>b-a)};
}
function pdfLines(items) {
  const lines=items.length<=20_000 && scattered(items) ? placed(items) : written(items);
  // 「合　　同」这样拉开字距的标题不是表格。
  for (const l of lines) if (/^\S(?:\t\S)+$/u.test(l.text)) l.text=l.text.replaceAll("\t","");
  return lines;
}
/** 按文件里的先后还原各行。 */
function written(items) {
  const lines=[]; let line;
  for (const {str,x,y,width,size,eol} of items) {
    if (str.trim()) {
      const gap=line ? x-line.end : 0, near=line && Math.abs(y-line.y)<=Math.max(size,line.size)*0.5;
      // 一行里的各列常分开写，文件里标了换行，但基线相同又接着往右。
      if (line && near && (!line.done || gap>size*1.2)) {
        line.text=gap>size*1.6 ? line.text.trimEnd()+"\t"+str.trimStart() : line.text+(line.blank && !/\s$/.test(line.text) && !/^\s/.test(str) ? " " : "")+str;
        line.end=Math.max(line.end,x+width); line.size=Math.max(line.size,size);
      } else lines.push(line={text:str,y,end:x+width,size});
      line.done=line.blank=false;
    } else if (line && str) line.blank=true;
    if (eol && line) line.done=true;
  }
  return lines;
}
/** 被打散的地方占全页行数的这个比例以上，才按位置重排；公式、图表里零星的几处不算。 */
const SCATTERED=0.12;
const RTL=/[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
/** 把文字块归到各自的行。大字先占行，上标、角注再归到最近的一行。 */
function rowsOf(runs) {
  const rows=[];
  for (const run of [...runs].sort((a,b)=>b.size-a.size || b.y-a.y)) {
    let best, far=Infinity;
    for (const row of rows) { const d=Math.abs(row.y-run.y); if (d<far && d<=row.size*0.5) { best=row; far=d; } }
    if (best) best.runs.push(run); else rows.push({y:run.y,size:run.size,runs:[run]});
  }
  for (const row of rows) row.runs.sort((a,b)=>a.x-b.x);
  return rows.sort((a,b)=>b.y-a.y);
}
/**
 * 同一行的文字是不是被打散了：有的导出程序按字体分组写，先写完英文和数字，再回头补中文。
 * 只认「紧贴着补在已写文字前面」的块；多栏隔着栏距，旋转的文字和从右往左的文字不算。
 */
function scattered(items) {
  const runs=items.filter(i=>i.str.trim() && !i.turned), order=new Map(runs.map((run,i)=>[run,i]));
  const rows=rowsOf(runs), enough=Math.max(1,rows.length*SCATTERED);
  let count=0;
  for (const {runs:row} of rows) for (let i=1;i<row.length;i++) {
    const [a,b]=[row[i-1],row[i]], gap=b.x-a.x-a.width, size=Math.max(a.size,b.size);
    if (order.get(a)>order.get(b) && Math.abs(gap)<=size*1.2 && Math.abs(a.y-b.y)<=size*0.1 && !RTL.test(a.str+b.str) && ++count>=enough) return true;
  }
  return false;
}
/** 一行里隔得很开的几段。 */
function segments(runs) {
  const out=[];
  for (const run of runs) {
    const last=out.at(-1), end=run.x+run.width;
    if (last && run.x-last.end<=Math.max(last.size,run.size)) { last.end=Math.max(last.end,end); last.size=Math.max(last.size,run.size); last.chars+=run.str.trim().length; }
    else out.push({x:run.x,end,size:run.size,chars:run.str.trim().length});
  }
  return out;
}
const middle=list=>[...list].sort((a,b)=>a-b)[list.length>>1];
/**
 * 按位置排出各行的先后。连续几行都在同一处断开、两边又都写满时是分栏，先读完左栏再读右栏；
 * 表格的单元格写不满，仍按行读。
 */
function inOrder(rows) {
  if (rows.length<4) return rows;
  const split=rows.map(row=>segments(row.runs)), tried=new Set();
  let best;
  for (const parts of split) for (let i=1;i<parts.length;i++) {
    const at=(parts[i-1].end+parts[i].x)/2, key=Math.round(at/4);
    if (tried.has(key)) continue;
    tried.add(key);
    for (let from=0;from<rows.length;from++) {
      let to=from, both=[];
      for (;to<rows.length && !split[to].some(p=>p.x<at && p.end>at);to++) {
        const left=split[to].filter(p=>p.end<=at), right=split[to].filter(p=>p.x>=at);
        if (left.length && right.length) both.push([left,right]);
      }
      if (both.length>=4 && both.length>(best?.count??0)) {
        const band=split.slice(from,to).flat(), sides=[band.filter(p=>p.end<=at),band.filter(p=>p.x>=at)];
        const full=sides.every((side,k)=>{
          const width=Math.max(...side.map(p=>p.end))-Math.min(...side.map(p=>p.x)), lines=both.map(pair=>pair[k]);
          return middle(lines.map(l=>l.length===1 ? (l[0].end-l[0].x)/width : 0))>=0.6 && middle(lines.map(l=>l.reduce((n,p)=>n+p.chars,0)))>=10;
        });
        if (full) best={at,from,to,count:both.length};
      }
      from=to;
    }
  }
  if (!best) return rows;
  const band=rows.slice(best.from,best.to), side=keep=>band.map(row=>({...row,runs:row.runs.filter(keep)})).filter(row=>row.runs.length);
  return [...inOrder(rows.slice(0,best.from)),...inOrder(side(r=>r.x<best.at)),...inOrder(side(r=>r.x>=best.at)),...inOrder(rows.slice(best.to))];
}
/**
 * 「商品类/套餐」里的斜杠单独写时，解析器把两边的字连成一块，中间补一个空格。从那个空格处断开，让出位置。
 * 块里各字的位置不知道，按中日韩文字宽、其他窄一半估算。
 */
function opened(runs) {
  const out=[...runs], wide=text=>[...text].reduce((n,c)=>n+(/[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(c) ? 1 : 0.5),0);
  for (const run of runs) {
    const at=out.findIndex(o=>o!==run && o.x<run.x && o.x+o.width>run.x+run.width && Math.abs(o.y-run.y)<=run.size*0.1 && o.str.trim().includes(" "));
    if (at<0) continue;
    const box=out[at], unit=box.width/wide(box.str), middle=run.x+run.width/2;
    let cut=-1, far=run.size;
    for (let i=box.str.indexOf(" ");i>=0;i=box.str.indexOf(" ",i+1)) {
      const d=Math.abs(box.x+(wide(box.str.slice(0,i))+0.25)*unit-middle);
      if (d<far) { cut=i; far=d; }
    }
    if (cut>0) out.splice(at,1,{...box,str:box.str.slice(0,cut),width:run.x-box.x},{...box,after:undefined,str:box.str.slice(cut+1),x:run.x+run.width,width:box.x+box.width-run.x-run.width});
  }
  return out.sort((a,b)=>a.x-b.x);
}
/** 按位置还原整页，每行从左到右拼起来。旋转的文字放在最后，保持原来的顺序。 */
function placed(items) {
  const runs=[], turned=[];
  let blank=false, last;
  for (const item of items) {
    if (item.turned) { turned.push(item); continue; }
    if (!item.str.trim()) { blank||=!!item.str; continue; }
    runs.push(last={...item,after:blank ? last : undefined}); blank=false;
  }
  const lines=inOrder(rowsOf(runs).map(row=>({...row,runs:opened(row.runs)}))).map(({y,runs})=>{
    let text="", prev, size=0, most=0;
    for (const run of runs) {
      // 用重复描字做出来的粗体只留一份。
      if (prev && run.str===prev.str && Math.abs(run.x-prev.x)<=run.size*0.2) continue;
      const gap=prev ? run.x-prev.x-prev.width : 0, unit=prev ? Math.max(prev.size,run.size) : 0;
      if (prev && gap>unit*1.6) text=text.trimEnd()+"\t"+run.str.trimStart();
      else text+=(prev && (gap>unit*0.22 || run.after===prev) && !/\s$/.test(text) && !/^\s/.test(run.str) ? " " : "")+run.str;
      if (run.width>most) { most=run.width; size=run.size; }
      prev=run;
    }
    return {text,y,size};
  });
  return turned.length ? [...lines,...written(turned)] : lines;
}
/**
 * 逐批给出一份文档的文字：pages 是文字，at 是它们各自的页（章、工作表）序号，从 0 开始；同一页太长时会分在几批里。
 * bad 是读不出来的页码，从 1 开始。最后一批用 return 给出。
 */
export async function* documentBatches(kind,file) {
  const start=await file.read(0,4);
  if (kind==="archive" && !(start[0]===80&&start[1]===75)) return yield* tar(file);
  const isOffice=["document","spreadsheet","presentation"].includes(kind);
  const other=isOffice ? direct(await file.read(0,Math.min(file.size,512)),file) : undefined;
  const archive=other ? {} : await zip(file), {entries,read,text,partial}=archive;
  if (kind==="archive") return {pages:[...entries.keys()].filter(n=>!n.endsWith("/")),partial};
  if (partial) throw Error(REASONS[1]);
  let batch={pages:[],at:[],bad:[]}, chars=0, failed=false, some=false;
  const add=(at,text)=>{ batch.pages.push(text); batch.at.push(at); chars+=text.length; some||=!!text; };
  const full=()=>chars>=BATCH || batch.pages.length>=2000;
  const take=()=>{ const out=batch; batch={pages:[],at:[],bad:[]}; chars=0; return out; };
  const last=()=>{ if (!some) throw Error(REASONS[2]); return {...batch,partial:failed}; };
  if (isOffice) {
    const steps=other ?? (entries.has("content.xml") && !entries.has("[Content_Types].xml") ? openDocument(archive) : office(actual(entries,kind),archive));
    for await (const {at,text,bad,failed:missed} of steps) {
      if (missed) { failed=true; continue; }
      add(at,text);
      if (bad) { batch.bad.push(bad); failed=true; }
      if (full()) yield take();
    }
    return last();
  }
  if (kind==="snapshot") {
    const manifest=JSON.parse(await read("manifest.json"));
    if (manifest.format!=="tessera-web-snapshot" || manifest.version!==1) throw Error();
    add(0,String(manifest.title??"").slice(0,512));
    let rest="";
    for await (const part of text("article.md")) {
      rest+=part;
      const cut=rest.lastIndexOf("\n")+1;
      if (rest.length>=BATCH && cut) { add(1,rest.slice(0,cut)); rest=rest.slice(cut); yield take(); }
    }
    add(1,rest);
    return {...batch,partial:false};
  }
  const container=xml(await read("META-INF/container.xml"));
  const opfPath=container.querySelector("rootfile")?.getAttribute("full-path");
  const book=xml(await read(opfPath)), items=new Map();
  for (const node of book.querySelectorAll("item[id][href]"))
    items.set(node.getAttribute("id"),resolvePath(opfPath,node.getAttribute("href")));
  const spine=[...book.querySelectorAll("itemref")].map(n=>items.get(n.getAttribute("idref"))).filter(n=>entries.has(n));
  if (!spine.length) throw Error();
  for (const [at,name] of spine.entries()) {
    // 封面、插图页本来就没有文字，不算没读完。
    try { add(at,chapterText(await read(name))); } catch { add(at,""); batch.bad.push(at+1); failed=true; }
    if (full()) yield take();
  }
  return last();
}
/** 一次读完。只供测试和很小的文件使用。 */
export async function documentText(kind,bytes) {
  const pages=[], bad=[], steps=documentBatches(kind,inBytes(bytes));
  for (;;) {
    const {value,done}=await steps.next();
    value.pages.forEach((text,i)=>{ const at=value.at?.[i] ?? pages.length; pages[at]=(pages[at]??"")+text; });
    bad.push(...value.bad??[]);
    if (done) return {pages,partial:value.partial,bad};
  }
}
