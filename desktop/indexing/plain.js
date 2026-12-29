// 不是压缩包、也不是旧版 Office 的文档：RTF，以及很多系统导出的「假」.doc／.xls（内容其实是网页）。
import { BATCH, ENTRY, REASONS } from "./shared.js";
import { codepage } from "./legacy.js";
const CHARSETS={128:932,129:949,134:936,136:950,161:1253,162:1254,163:1258,177:1255,178:1256,186:1257,204:1251,222:874,238:1250};
/** 这些分组不是正文。listtext 是自动编号的文字，要保留。 */
const SKIP=new Set(["colortbl","info","pict","object","generator","themedata","colorschememapping","datastore","latentstyles","listtable","listoverridetable","revtbl","rsidtbl","xmlnstbl",
  "header","headerl","headerr","headerf","footer","footerl","footerr","footerf","filetbl","fldinst","nonshppict","shpinst","sp","sn","sv","bkmkstart","bkmkend","annotation","atnid","atnauthor","atrfstart","atrfend","private","mmathPr"]);
const KEEP=new Set(["shpinst","shptxt","fldrslt"]);
const MARKS={par:"\n",line:"\n",sect:"\n",page:"\n",tab:"\t",emdash:"—",endash:"–",bullet:"•",lquote:"‘",rquote:"’",ldblquote:"“",rdblquote:"”",emspace:" ",enspace:" ",qmspace:" "};
/** RTF：逐个标记往下读，正文直接写进结果；字体表决定单字节文字的编码。 */
export async function* rtf(file) {
  if (file.size>ENTRY) throw Error(REASONS[0]);
  const b=await file.read(0,file.size), fonts=new Map(), headings=new Map();
  let state={skip:false,hidden:false,font:-1,uc:1,where:"",outline:-1,table:false}, stack=[], fallback=codepage(1252), out="", line="", bytes=[], drop=0, some=false, defined, named="", notes="", mark="";
  const text=value=>{
    if (state.skip || state.hidden) return;
    if (state.where==="note") { notes+=value; return; }
    if (state.where==="mark") { mark+=value; return; }
    if (state.where==="style") { named+=value; return; }
    if (state.where) return;
    line+=value;
  };
  // 字体没有标明字符集时先按系统代码页严格解码，解不出来的（夹在中文里的 é）按西文处理。
  const decode=raw=>{
    const own=fonts.get(state.font);
    if (own) return own.decode(raw);
    try { return new TextDecoder(fallback.encoding,{fatal:true}).decode(raw); } catch { return codepage(1252).decode(raw); }
  };
  const flush=()=>{ if (bytes.length) { const raw=bytes; bytes=[]; text(decode(new Uint8Array(raw))); } };
  const finish=()=>{
    const body=line.replace(/\s+$/,"");
    out+=(state.outline>=0 && state.outline<9 && body.trim() ? "#".repeat(Math.min(6,state.outline+1))+" "+body.trimStart() : body)+"\n";
    line="";
  };
  // 单元格里的几段并成一行。
  const end=()=>{ if (state.table) line+=" "; else finish(); };
  let i=0;
  while (i<b.length) {
    const c=b[i++];
    if (c===123) { flush(); stack.push(state); state={...state}; drop=0; continue; }
    if (c===125) {
      flush(); drop=0;
      if (state.where==="style" && defined!==undefined && stack.at(-1)?.where!=="style") {
        const level=/^\s*heading ([1-9])/i.exec(named)?.[1] ?? (/^\s*标题 ([1-9])/.exec(named)?.[1]);
        if (level) headings.set(defined,Number(level)-1); else if (/^\s*(?:title|标题)\s*;/i.test(named)) headings.set(defined,0); else if (state.outline>=0) headings.set(defined,state.outline);
      }
      const listed=state.where==="mark" && stack.at(-1)?.where!=="mark";
      state=stack.pop() ?? state;
      // 列表前面的编号已经写成文字；项目符号常是符号字体里的字符，统一写成短横。
      if (listed) { mark=mark.trim(); text(mark ? (/[\p{L}\p{N}]/u.test(mark) ? mark : "-")+" " : ""); }
      continue;
    }
    if (c===13 || c===10 || c===0) continue;
    if (c!==92) { if (drop) drop--; else bytes.push(c); continue; }
    const n=b[i];
    if (n===39) {
      const code=parseInt(String.fromCharCode(b[i+1],b[i+2]),16);
      i+=3;
      if (drop) drop--; else if (code>=0) bytes.push(code);
      continue;
    }
    if (!(n>=97 && n<=122 || n>=65 && n<=90)) {
      i++;
      if (n===92 || n===123 || n===125) { if (drop) drop--; else bytes.push(n); continue; }
      flush();
      if (n===126) text(" "); else if (n===95) text("-"); else if (n===13 || n===10) { if (!state.skip && !state.where) end(); }
      // 带星号的分组不认识时整组跳过。
      else if (n===42) state.star=true;
      continue;
    }
    let from=i;
    while (b[i]>=97 && b[i]<=122 || b[i]>=65 && b[i]<=90) i++;
    const name=String.fromCharCode(...b.subarray(from,Math.min(i,from+32)));
    from=i;
    if (b[i]===45) i++;
    while (b[i]>=48 && b[i]<=57) i++;
    const value=i>from ? Number(String.fromCharCode(...b.subarray(from,Math.min(i,from+12)))) : undefined;
    if (b[i]===32) i++;
    if (name==="bin") { i+=Math.max(0,value??0); continue; }
    if (name==="u" && value!==undefined) { flush(); text(String.fromCharCode(value&0xffff)); drop=state.uc; continue; }
    flush(); drop=0;
    const star=state.star;
    state.star=false;
    if (KEEP.has(name)) { if (name==="shptxt" && line.trim() && !state.skip) text(" "); continue; }
    if (SKIP.has(name) || star && !["cs","ts","ds","shppict"].includes(name)) { state.skip=true; continue; }
    switch (name) {
      case "fonttbl": state.where="font"; break;
      case "stylesheet": state.where="sheet"; break;
      case "listtext": case "pntext": state.where="mark"; mark=""; break;
      case "shppict": state.skip=true; break;
      case "footnote": state.where="note"; notes+="\n"; break;
      case "ansicpg": fallback=codepage(value); break;
      case "mac": case "pc": case "pca": fallback=codepage(1252); break;
      case "uc": state.uc=Math.max(0,value??1); break;
      case "f": state.font=value; break;
      case "fcharset": if (state.where==="font" && CHARSETS[value]) fonts.set(state.font,codepage(CHARSETS[value])); break;
      case "s": if (state.where==="sheet" || state.where==="style") { state.where="style"; defined=value; named=""; } else if (!state.where) state.outline=headings.get(value)??-1; break;
      case "cs": case "ts": case "ds": if (state.where==="sheet") state.skip=true; break;
      case "outlinelevel": state.outline=value??-1; break;
      case "pard": if (!state.where) state.outline=-1; break;
      case "plain": break;
      case "v": case "deleted": state.hidden=value!==0; break;
      case "cell": case "nestcell": if (!state.skip && !state.where) line=line.replace(/\s*\n\s*/g," ").replace(/ +$/,"")+"\t"; break;
      case "row": case "nestrow": if (!state.skip && !state.where) { state.outline=-1; out+=line.trim() ? line.replace(/\s+$/,"")+"\n" : ""; line=""; } break;
      case "intbl": state.table=true; break;
      case "trowd": break;
      default: if (Object.hasOwn(MARKS,name) && !state.skip && !state.where) { if (MARKS[name]==="\n" && name!=="line") { end(); } else text(MARKS[name]); }
    }
    if (name==="pard") state.table=false;
    if (out.length>=BATCH) { const cut=out.trimEnd().length; yield {at:0,text:some ? out.slice(0,cut) : out.slice(0,cut).trimStart()}; out=out.slice(cut); some=true; }
  }
  flush(); if (line.trim()) finish();
  yield {at:0,text:some ? out.trimEnd() : out.trim()};
  if (notes.trim()) yield {at:1,text:notes.trim()};
}
/** 网页内容的编码：先看开头的标记，再看声明，最后按能不能完整解码判断。 */
export async function webText(file) {
  if (file.size>ENTRY) throw Error(REASONS[0]);
  const b=await file.read(0,file.size);
  if (b[0]===0xff && b[1]===0xfe) return new TextDecoder("utf-16le").decode(b);
  const declared=/charset\s*=\s*["']?([\w-]+)/i.exec(String.fromCharCode(...b.subarray(0,4096)))?.[1];
  for (const name of ["utf-8",declared,"gb18030"]) if (name) try { return new TextDecoder(name,{fatal:true}).decode(b); } catch {}
  return new TextDecoder(declared && /^(gb|big5|shift|euc)/i.test(declared) ? declared : "utf-8").decode(b);
}
