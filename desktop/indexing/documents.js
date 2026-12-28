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
const DIGITS="零一二三四五六七八九";
function chineseNumber(value) {
  if (value>=10000) return String(value);
  let out="", zero=false;
  for (const [unit,mark] of [[1000,"千"],[100,"百"],[10,"十"],[1,""]]) {
    const digit=Math.floor(value/unit); value%=unit;
    if (digit) { out+=(zero&&out?"零":"")+DIGITS[digit]+mark; zero=false; } else zero=true;
  }
  return out.startsWith("一十") ? out.slice(1) : out||"零";
}
function romanNumber(value) {
  let out="";
  for (const [n,mark] of [[1000,"m"],[900,"cm"],[500,"d"],[400,"cd"],[100,"c"],[90,"xc"],[50,"l"],[40,"xl"],[10,"x"],[9,"ix"],[5,"v"],[4,"iv"],[1,"i"]]) while (value>=n) { out+=mark; value-=n; }
  return out;
}
/** 编号的写法，与服务端 doctext_worker.py 的 ordinal 一致。 */
function ordinal(value,style) {
  if (value>0) {
    const lower=/^(lower|upper)(Letter|Roman)$/.exec(style);
    if (lower && (lower[2]==="Letter" || value<4000)) {
      const text=lower[2]==="Roman" ? romanNumber(value) : String.fromCharCode(97+(value-1)%26).repeat(Math.floor((value-1)/26)+1);
      return lower[1]==="upper" ? text.toUpperCase() : text;
    }
    if (/^(chinese|ideographDigital|japaneseCounting|taiwaneseCounting)/.test(style)) return chineseNumber(value);
    if (style.startsWith("decimalEnclosedCircle") && value<=20) return String.fromCharCode(0x2460+value-1);
  }
  return String(value);
}
/**
 * Word 正文：标题写成 Markdown 的 #，自动编号（「第三条」「2.1」不在正文里）按编号定义算出来。
 * 规则与服务端 doctext_worker.py 的 Word 一致，两边一起改。样式或编号表读不出来时只当作普通段落。
 */
async function word(entries,read) {
  const optional=async name=>{ try { return entries.has(name) ? xml(await read(name)).documentElement : undefined; } catch { return undefined; } };
  const levels=new Map(), numbered=new Map(), parents=new Map(), abstract=new Map(), numbers=new Map(), starts=new Map(), counters=new Map(), restarted=new Set();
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
  const label=(number,level)=>{
    const defined=abstract.get(numbers.get(number)), rule=defined?.get(level);
    if (!rule) return "";
    if (rule.style==="bullet" || rule.style==="none") return rule.style==="bullet" ? "- " : "";
    // 同一编号定义的多个列表接着往下数，除非这个列表自己指定了起始值。
    const shared=restarted.has(number) ? "n"+number : "a"+numbers.get(number);
    const count=counters.get(shared) ?? new Map(); counters.set(shared,count);
    count.set(level,count.has(level) ? count.get(level)+1 : starts.get(number+"|"+level)??rule.begin);
    for (const deeper of [...count.keys()]) if (deeper>level) count.delete(deeper);
    const text=rule.pattern.replace(/%([1-9])/g,(_,n)=>{
      const at=Number(n)-1, one=defined.get(at) ?? {style:"decimal",begin:1};
      if (!count.has(at)) count.set(at,one.begin);
      return ordinal(count.get(at),rule.legal && at<level ? "decimal" : one.style);
    });
    return text ? text+" " : "";
  };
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
/** 超过这一列的内容不读，与服务端 doctext_worker.py 的 MAX_COLUMNS 相同。 */
const COLUMNS=200;
const children=(node,name)=>Array.from(node?.childNodes??[]).filter(n=>n.nodeType===1 && n.localName===name);
const BUILTIN=new Map([...["14","15","16","17","27","28","29","30","31","36","50","51","52","53","54","57","58"].map(id=>[id,"date"]),
  ...["18","19","20","21","32","33","45","46","47"].map(id=>[id,"time"]),["22","datetime"],["9","percent:0"],["10","percent:2"]]);
/** 每个单元格样式对应的显示方式：date、time、datetime、percent:位数 或空。规则与服务端 doctext_worker.py 的 Sheets._formats 一致，改动时两边一起改。 */
function cellFormats(styles) {
  const custom=new Map(named(styles,"numFmt").map(n=>[n.getAttribute("numFmtId"),n.getAttribute("formatCode")??""]));
  const kind=id=>{
    if (!custom.has(id)) return BUILTIN.get(id)??"";
    const code=custom.get(id).replace(/"[^"]*"|\\.|_.|\*.|\[(?!h+\]|m+\]|s+\])[^\]]*\]/g,"").split(";")[0].toLowerCase();
    if (code.includes("%")) return "percent:"+(/\.([0#]+)/.exec(code)?.[1].length??0);
    if (code.includes("general") || !/[ymdhs]/.test(code)) return "";
    const clock=/[hs]/.test(code), day=/[yd]/.test(code) || code.includes("m") && !clock;
    return day&&clock ? "datetime" : day ? "date" : "time";
  };
  return children(named(styles,"cellXfs")[0],"xf").map(n=>kind(n.getAttribute("numFmtId")??"0"));
}
/** 日期在表格里存成天数。epoch 是第 0 天，多数文件从 1899-12-30 起，旧版 Mac 的文件从 1904 年起。 */
function cellNumber(text,display,epoch) {
  const number=Number(text);
  if (!text.trim() || !Number.isFinite(number)) return text;
  if (display.startsWith("percent")) return (number*100).toFixed(Math.min(6,Number(display.slice(8))))+"%";
  if (display==="time" ? number>=0 && number<1 : display && number>=0 && number<2958466) {
    const iso=new Date(epoch+Math.round(number*86400)*1000).toISOString();
    return display==="date" ? iso.slice(0,10) : display==="time" ? iso.slice(11,19) : iso.slice(0,10)+" "+iso.slice(11,19);
  }
  // 二进制小数的尾数（0.1+0.2）按 15 位有效数字收起来，很大或很小的数保留原样。
  const short=String(Number(number.toPrecision(15)));
  return short.includes("e") ? text : short;
}
/** 工作表：每行以行号开头，各列从 A 列起用制表符隔开，空单元格保留位置（文件里省略的也补上），后面的列才不会错位。 */
async function workbook(entries,read) {
  const shared=entries.has("xl/sharedStrings.xml") ? named(xml(await read("xl/sharedStrings.xml")),"si").map(flow) : [];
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
  const pages=[];
  let chars=0;
  for (const {path,name} of await ordered(entries,read,"xl/workbook.xml","sheet",/^xl\/worksheets\/sheet\d+\.xml$/)) {
    const lines=[];
    let number=0;
    for (const row of path ? named(xml(await read(path)),"row") : []) {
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
      if (cells.length) lines.push(number+"\t"+cells.join("\t"));
    }
    if (lines.length && name) lines.unshift("工作表："+name);
    const text=lines.join("\n");
    if ((chars+=text.length)>2_000_000) throw Error();
    pages.push(text);
  }
  return pages;
}
async function office(kind,entries,read) {
  if (kind==="document") {
    const text=await word(entries,read), pages=[text(xml(await read("word/document.xml"))).trim()];
    // 脚注、页眉和页脚读不出来不影响正文。
    for (const name of ["word/footnotes.xml","word/header1.xml","word/footer1.xml"])
      if (entries.has(name)) try { pages.push(text(xml(await read(name))).trim()); } catch { pages.partial=true; }
    return pages;
  }
  if (kind==="presentation") {
    const pages=[];
    for (const {path} of await ordered(entries,read,"ppt/presentation.xml","sldId",/^ppt\/slides\/slide\d+\.xml$/))
      pages.push(path ? flow(xml(await read(path))).trim() : "");
    return pages;
  }
  return workbook(entries,read);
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
 * pages 是每页的文字块 {str,x,y,width,size,eol}，顺序沿用文件里的顺序，不重新排列（多栏排版重排容易串行）。
 */
export function pdfText(pages) {
  const sizes=new Map(), out=pages.map(items=>{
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
    // 「合　　同」这样拉开字距的标题不是表格。
    for (const l of lines) if (/^\S(?:\t\S)+$/u.test(l.text)) l.text=l.text.replaceAll("\t","");
    for (const {text,size} of lines) { const key=Math.round(size*2)/2; sizes.set(key,(sizes.get(key)??0)+text.length); }
    return lines;
  });
  const body=[...sizes].sort((a,b)=>b[1]-a[1])[0]?.[0] ?? 0;
  const heading=l=>body>0 && l.size>=body*1.15 && l.text.trim().length<=60 && !l.text.includes("\t") && /[\p{L}]/u.test(l.text) && !/[。；;，,]$/.test(l.text.trim());
  const large=[...new Set(out.flat().filter(heading).map(l=>Math.round(l.size)))].sort((a,b)=>b-a);
  return out.map(lines=>lines.map(l=>(heading(l) ? "#".repeat(Math.min(4,large.indexOf(Math.round(l.size))+1))+" " : "")+l.text.trim()).join("\n"));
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
