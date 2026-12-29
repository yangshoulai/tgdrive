// 旧版 Office（97–2003 的 .doc、.xls、.ppt，以及 WPS 的 .wps、.et、.dps）：复合文档里的二进制记录，只读文字，不执行宏。
// 文件可能损坏或被故意构造：偏移一律经 DataView 检查边界，链表限制步数，读不下去就抛错。
import { BATCH, BUILTIN, COLUMNS, ENTRY, REASONS, cellNumber, formatKind, numberer } from "./shared.js";
const view=b=>new DataView(b.buffer,b.byteOffset,b.length);
const utf16=new TextDecoder("utf-16le"), latin=new TextDecoder("windows-1252");
const FREE=0xfffffffa;
/** 复合文档：只取最外层的数据流，嵌入的对象里同名的不算。没有这个流时返回 undefined。 */
export async function compound(file) {
  const h=view(await file.read(0,512));
  if (h.getUint32(0)!==0xd0cf11e0 || h.getUint32(4)!==0xa1b11ae1) throw Error(REASONS[1]);
  const shift=h.getUint16(30,true), small=h.getUint16(32,true), cutoff=h.getUint32(56,true), size=1<<shift, mini=1<<small;
  if (shift!==9 && shift!==12 || small>=shift) throw Error(REASONS[1]);
  const most=Math.ceil(file.size/size);
  /** 相连的扇区合并成一次读取。文件末尾不足一个扇区时补零。 */
  async function sectors(list) {
    if (list.length*size>ENTRY) throw Error(REASONS[0]);
    const out=new Uint8Array(list.length*size);
    for (let i=0;i<list.length;) {
      let n=1;
      while (i+n<list.length && list[i+n]===list[i]+n && n*size<4*1024**2) n++;
      const from=(list[i]+1)*size;
      if (from>=file.size) throw Error();
      out.set(await file.read(from,Math.min(file.size,from+n*size)),i*size);
      i+=n;
    }
    return out;
  }
  const words=b=>{ const v=view(b); return Array.from({length:b.length>>2},(_,i)=>v.getUint32(i*4,true)); };
  const difat=words(new Uint8Array(h.buffer,h.byteOffset+76,436));
  for (let at=h.getUint32(68,true), n=0;at<FREE;n++) {
    if (n>most) throw Error();
    const more=words(await sectors([at]));
    at=more.pop(); difat.push(...more);
  }
  const fat=words(await sectors(difat.filter(n=>n<FREE)));
  const chain=(table,at)=>{
    const out=[];
    for (;at<FREE;at=table[at]) { if (out.length>table.length || at>=table.length) throw Error(); out.push(at); }
    return out;
  };
  const dir=await sectors(chain(fat,h.getUint32(48,true))), d=view(dir), entry=id=>{
    const at=id*128, named=Math.min(64,d.getUint16(at+64,true));
    return {name:utf16.decode(dir.subarray(at,at+Math.max(0,named-2))),type:dir[at+66],left:d.getUint32(at+68,true),right:d.getUint32(at+72,true),
      child:d.getUint32(at+76,true),start:d.getUint32(at+116,true),size:d.getUint32(at+120,true)};
  };
  const root=entry(0), streams=new Map(), queue=[root.child], seen=new Set();
  while (queue.length) {
    const id=queue.pop();
    if (id>=dir.length/128 || seen.has(id)) continue;
    seen.add(id);
    const one=entry(id);
    if (one.type===2) streams.set(one.name.toLowerCase(),one);
    queue.push(one.left,one.right);
  }
  let pool;
  async function read(name) {
    const one=streams.get(name.toLowerCase());
    if (!one) return undefined;
    if (one.size>=cutoff) return (await sectors(chain(fat,one.start))).subarray(0,one.size);
    pool??=(async()=>({table:words(await sectors(chain(fat,h.getUint32(60,true)))),data:await sectors(chain(fat,root.start))}))();
    const {table,data}=await pool, out=new Uint8Array(one.size);
    for (const [i,at] of chain(table,one.start).entries()) if (i*mini<one.size) out.set(data.subarray(at*mini,at*mini+Math.min(mini,one.size-i*mini)),i*mini);
    return out;
  }
  return {has:name=>streams.has(name.toLowerCase()),read};
}

/* ---------- Word ---------- */
/** 逐条给出属性修改（sprm）：[编号, 参数所在的位置]。遇到不认识的长度就停。 */
function* sprms(b) {
  const v=view(b);
  for (let at=0;at+2<=b.length;) {
    const op=v.getUint16(at,true), kind=op>>13;
    at+=2;
    if (at>=b.length) return;
    let n=[1,1,2,4,2,2,0,3][kind];
    if (kind===6) n=op===0xd608 ? (at+2<=b.length ? v.getUint16(at,true)+1 : 1) : b[at]===255 && op===0xc615 ? b.length : b[at]+1;
    if (at+n>b.length) return;
    yield [op,at];
    at+=n;
  }
}
/** 段落属性里用得到的几项。 */
function paragraph(b,into={}) {
  const v=view(b);
  for (const [op,at] of sprms(b)) {
    if (op===0x2417) into.rowEnd=!!b[at];
    else if (op===0x2416) into.table=!!b[at];
    else if (op===0x260a) into.level=b[at];
    else if (op===0x460b) into.list=v.getUint16(at,true);
    else if (op===0x2640) into.outline=b[at];
  }
  return into;
}
/** 样式表：标题级别、大纲级别和样式自带的编号，沿「基于」逐级继承。 */
function styles(b) {
  const out=[];
  if (b.length<6) return out;
  const v=view(b), head=v.getUint16(0,true), count=v.getUint16(2,true), base=v.getUint16(4,true);
  for (let i=0, at=2+head;i<count && at+2<=b.length;i++) {
    const n=v.getUint16(at,true), from=at+2;
    at=from+n;
    if (n<base || base<10 || at>b.length) continue;
    const sti=v.getUint16(from,true)&0xfff, kind=v.getUint16(from+2,true), one={parent:kind>>4,own:{}};
    if (sti>=1 && sti<=9) one.own.outline=sti-1; else if (sti===62) one.own.outline=0;
    // 名称后面依次是各组属性，段落样式的第一组就是段落属性。
    let p=from+base;
    if ((kind&15)===1 && p+2<=at) {
      p+=2+v.getUint16(p,true)*2+2; p+=(p-from)&1;
      const size=p+2<=at ? v.getUint16(p,true) : 0;
      if (size>2 && p+2+size<=at) paragraph(b.subarray(p+4,p+2+size),one.own);
    }
    out[i]=one;
  }
  const done=[];
  const resolve=(id,depth=0)=>done[id]??=out[id] && depth<20 ? {...resolve(out[id].parent,depth+1),...out[id].own} : {};
  return out.map((_,id)=>resolve(id));
}
const LEVELS={0:"decimal",1:"upperRoman",2:"lowerRoman",3:"upperLetter",4:"lowerLetter",10:"ideographDigital",11:"japaneseCounting",18:"decimalEnclosedCircle",23:"bullet",
  28:"decimalEnclosedCircle",33:"taiwaneseCounting",35:"taiwaneseCountingThousand",37:"chineseCounting",38:"chineseCounting",39:"chineseCountingThousand",255:"none"};
/** 编号定义（PlfLst）和用到它们的列表（PlfLfo），换成与新版 Word 相同的结构。 */
function lists(lst,rest,lfo) {
  const abstract=new Map(), numbers=new Map(), starts=new Map(), restarted=new Set();
  const label=numberer(abstract,numbers,starts,restarted);
  if (lst.length<2 || lfo.length<4) return label;
  const l=view(lst), r=view(rest), f=view(lfo), count=l.getUint16(0,true);
  let at=lst.length;
  for (let i=0;i<count;i++) {
    const id=l.getInt32(2+i*28,true), simple=lst[2+i*28+26]&1, levels=new Map();
    for (let level=0;level<(simple?1:9);level++) {
      const begin=r.getInt32(at,true), style=LEVELS[rest[at+4]]??"decimal", legal=!!(rest[at+5]&4);
      at+=28+rest[at+24]+rest[at+25];
      const chars=r.getUint16(at,true), text=utf16.decode(rest.subarray(at+2,at+2+chars*2));
      at+=2+chars*2;
      // 小于 9 的字符是「第几级的号」的占位。
      levels.set(level,{style,begin,legal,pattern:[...text].map(c=>c.charCodeAt(0)<9 ? "%"+(c.charCodeAt(0)+1) : c).join("")});
    }
    abstract.set(id,levels);
  }
  const used=f.getUint32(0,true);
  for (let i=0, p=4+used*16;i<used;i++) {
    const overrides=lfo[4+i*16+12];
    numbers.set(i+1,f.getInt32(4+i*16,true));
    if (p+4>lfo.length) continue;
    p+=4;
    for (let k=0;k<overrides && p+8<=lfo.length;k++) {
      const flags=f.getUint32(p+4,true);
      if (flags&16) { starts.set(i+1+"|"+(flags&15),f.getInt32(p,true)); restarted.add(i+1); }
      p+=8;
      if (flags&32) { p+=28+lfo[p+24]+lfo[p+25]; p+=2+f.getUint16(p,true)*2; }
    }
  }
  return label;
}
/** 属性按 512 字节一页存放，每页记着各段在文件里的起止位置。give 取出第 i 段的属性。 */
function runs(table,main,give) {
  const out=[], t=view(table), n=Math.floor((table.length-4)/8);
  for (let i=0;i<n;i++) {
    const at=(t.getUint32((n+1)*4+i*4,true)&0x3fffff)*512;
    if (at+512>main.length) continue;
    const page=main.subarray(at,at+512), p=view(page), count=page[511];
    if (count*4+4>511) continue;
    for (let k=0;k<count;k++) out.push({from:p.getUint32(k*4,true),to:p.getUint32(k*4+4,true),value:give(page,count,k)});
  }
  return out.sort((a,b)=>a.from-b.from);
}
/** 落在哪一段。相邻的位置多半在同一段里，先看上一次的结果。 */
function finder(list) {
  let i=0;
  return at=>{
    if (!list[i] || at<list[i].from || at>=list[i].to) {
      let low=0, high=list.length;
      while (low<high) { const mid=(low+high)>>1; if (list[mid].to<=at) low=mid+1; else high=mid; }
      i=low;
    }
    return list[i] && list[i].from<=at ? list[i].value : undefined;
  };
}
async function* word(ole) {
  const main=await ole.read("WordDocument"), v=view(main), flags=v.getUint16(10,true);
  if (v.getUint16(0,true)!==0xa5ec || v.getUint16(2,true)<193) throw Error(REASONS[1]);
  if (flags&0x100) throw Error(REASONS[3]);
  const table=await ole.read(flags&0x200 ? "1Table" : "0Table");
  if (!table) throw Error(REASONS[1]);
  const t=view(table), part=i=>{ const at=154+i*8, from=v.getUint32(at,true), n=v.getUint32(at+4,true); return {from,data:table.subarray(from,from+n)}; };
  // 正文由若干片段拼成，每段要么是双字节，要么是西文单字节。
  const pieces=[], {from:start,data:clx}=part(33);
  let p=start;
  const stop=start+clx.length;
  while (p<stop && table[p]===1) p+=3+t.getUint16(p+1,true);
  if (table[p]!==2) throw Error(REASONS[1]);
  const n=(t.getUint32(p+1,true)-4)/12, base=p+5;
  for (let i=0;i<n;i++) {
    const cp=t.getUint32(base+i*4,true), end=t.getUint32(base+i*4+4,true), fc=t.getUint32(base+(n+1)*4+i*8+2,true), wide=!(fc&0x40000000);
    const from=wide ? fc : (fc&0x3fffffff)>>>1;
    if (end<cp || from+(end-cp)*(wide?2:1)>main.length) throw Error();
    pieces.push({cp,end,from,wide});
  }
  // 样式、编号或属性读不出来时只当作普通段落，正文照常。
  const quiet=(work,other)=>{ try { return work(); } catch { return other; } };
  const sheet=quiet(()=>styles(part(1).data),[]);
  const label=quiet(()=>{ const {from,data}=part(73); return lists(data,table.subarray(from),part(74).data); },()=>"");
  const props=finder(quiet(()=>runs(part(13).data,main,(page,count,k)=>{
    const at=page[count*4+4+k*13]*2;
    if (!at) return undefined;
    const from=page[at] ? at+1 : at+2, size=page[at] ? page[at]*2-1 : page[at+1]*2, b=page.subarray(from,Math.min(512,from+size));
    if (b.length<2) return undefined;
    const style=sheet[b[0]|b[1]<<8]??{}, own=paragraph(b.subarray(2));
    return {...style,...own};
  }),[]));
  // 修订中已删除的文字不是正文。
  const revised=quiet(()=>runs(part(12).data,main,(page,count,k)=>{
    const at=page[count*4+4+k]*2;
    if (!at) return false;
    for (const [op,q] of sprms(page.subarray(at+1,Math.min(512,at+1+page[at])))) if (op===0x0800) return !!page[at+1+q];
    return false;
  }),[]);
  const removed=revised.some(x=>x.value) ? finder(revised) : undefined;
  /** 从 from 到 to 的文字，按段给出。 */
  function* lines(from,to) {
    let text="", row=[], inner=[];
    const fields=[];
    for (const piece of pieces) {
      const a=Math.max(from,piece.cp), b=Math.min(to,piece.end);
      if (a>=b) continue;
      const width=piece.wide?2:1, begin=piece.from+(a-piece.cp)*width, raw=main.subarray(begin,begin+(b-a)*width), chars=(piece.wide?utf16:latin).decode(raw);
      let keep=0;
      const flush=i=>{ if (i>keep && !fields.includes(true)) text+=chars.slice(keep,i); };
      const gone=removed ? i=>removed(begin+i*width) : ()=>false;
      let cut=gone(0);
      for (let i=0;i<chars.length;i++) {
        const c=chars.charCodeAt(i);
        if (removed) { const now=gone(i); if (now!==cut) { if (!cut) flush(i); keep=i; cut=now; } if (cut) { keep=i+1; if (c!==13 && c!==7) continue; } }
        if (c>=32) { if (c===0xad) { flush(i); keep=i+1; } continue; }
        if (c===9) continue;
        flush(i); keep=i+1;
        const hidden=fields.includes(true);
        if (c===19) fields.push(true);
        else if (c===20) { if (fields.length) fields[fields.length-1]=false; }
        else if (c===21) fields.pop();
        else if (hidden) continue;
        else if (c===11) text+="\n";
        else if (c===30) text+="-";
        else if (c===7 || c===13 || c===12 || c===14) {
          const prop=props(begin+i*width)??{}, body=text.replace(/\s+$/,"");
          text="";
          if (c===7 && prop.rowEnd) { yield row.join("\t").replace(/\s+$/,""); row=[]; inner=[]; continue; }
          const heading=prop.outline>=0 && prop.outline<9 ? "#".repeat(Math.min(6,prop.outline+1))+" " : "";
          const out=body.trim() ? heading+(prop.list>0 && prop.list<0x7ff ? label(prop.list,prop.level??0) : "")+(heading||prop.list ? body.trimStart() : body) : body;
          // 单元格里的几段并成一行；嵌套的表格也摊平在同一行里。
          if (c===7) { inner.push(out); row.push(inner.join(" ").replace(/\s+/g," ").trim()); inner=[]; }
          else if (prop.table) inner.push(out);
          else yield out;
        }
      }
      if (!cut) flush(chars.length);
    }
    if (row.length || inner.length) yield [...row,inner.join(" ")].join("\t").trim();
    if (text.trim()) yield text.trimEnd();
  }
  const sizes=[76,80,84,88,92,96,100,104].map(at=>v.getUint32(at,true)), begins=sizes.map((_,i)=>sizes.slice(0,i).reduce((a,b)=>a+b,0));
  let body="", some=false;
  for (const line of lines(0,sizes[0])) {
    body+=line+"\n";
    if (!some) body=body.trimStart();
    if (body.length>=BATCH) { const cut=body.trimEnd().length; yield {at:0,text:body.slice(0,cut)}; body=body.slice(cut); some=true; }
  }
  yield {at:0,text:body.trimEnd()};
  // 脚注、尾注、文本框和页眉页脚另外放。每一节的页眉相同，只留一份。
  let at=1;
  for (const i of [1,5,6,2]) if (sizes[i]) {
    const text=quiet(()=>[...new Set(lines(begins[i],begins[i]+sizes[i]))].filter(x=>x.trim()).join("\n"),undefined);
    if (text===undefined) yield {failed:true}; else if (text) yield {at:at++,text};
  }
}

/* ---------- Excel ---------- */
const ERRORS={0:"#NULL!",7:"#DIV/0!",15:"#VALUE!",23:"#REF!",29:"#NAME?",36:"#NUM!",42:"#N/A"};
const CODEPAGES={936:"gb18030",950:"big5",932:"shift_jis",949:"euc-kr",874:"windows-874",65001:"utf-8",1200:"utf-16le"};
export const codepage=n=>{ try { return new TextDecoder(CODEPAGES[n]??(n>=1250&&n<=1258 ? "windows-"+n : "windows-1252")); } catch { return latin; } };
async function* excel(ole) {
  const b=await ole.read("Workbook")??await ole.read("Book"), v=view(b);
  const version=b.length>8 && v.getUint16(0,true)===0x809 ? v.getUint16(4,true) : 0, wide=version===0x600;
  if (!wide && version!==0x500) throw Error(REASONS[1]);
  let bytes=latin, epoch=Date.UTC(1899,11,30);
  const sheets=[], shared=[], custom=new Map(), cells=[];
  /** 一段文字：BIFF8 带一个标志字节（双字节还是压缩的单字节），更早的版本是系统代码页。 */
  const string=(at,small,limit)=>{
    const n=small ? b[at] : v.getUint16(at,true);
    at+=small?1:2;
    if (!wide) return bytes.decode(b.subarray(at,Math.min(limit,at+n)));
    const flags=b[at++];
    if (flags&8) at+=2;
    if (flags&4) at+=4;
    return flags&1 ? utf16.decode(b.subarray(at,Math.min(limit,at+n*2))) : narrow(b.subarray(at,Math.min(limit,at+n)));
  };
  // 工作簿总表
  let at=0;
  for (let depth=0;at+4<=b.length;) {
    const type=v.getUint16(at,true), size=v.getUint16(at+2,true), from=at+4, end=from+size;
    if (end>b.length) throw Error();
    at=end;
    if (type===0x809) depth++;
    else if (type===10) { if (!--depth) break; }
    else if (type===0x2f) throw Error(REASONS[3]);
    else if (type===0x42) bytes=codepage(v.getUint16(from,true));
    else if (type===0x22) { if (v.getUint16(from,true)===1) epoch=Date.UTC(1904,0,1); }
    else if (type===0x85) sheets.push({at:v.getUint32(from,true),kind:b[from+5],name:string(from+6,true,end)});
    else if (type===0x41e) custom.set(v.getUint16(from,true),formatKind(string(from+2,!wide,end)));
    else if (type===0xe0) cells.push(v.getUint16(from+2,true));
    else if (type===0xfc) {
      const parts=[[from+8,end]];
      while (at+4<=b.length && v.getUint16(at,true)===0x3c) { const n=v.getUint16(at+2,true); parts.push([at+4,at+4+n]); at+=4+n; }
      table(b,v,parts,v.getUint32(from+4,true),shared);
    }
  }
  const kinds=cells.map(id=>custom.get(id) ?? BUILTIN.get(String(id)) ?? "");
  const number=(value,xf)=>cellNumber(String(value),kinds[xf]??"",epoch);
  for (const [index,{at:begin,kind,name}] of sheets.entries()) {
    const rows=new Map();
    const put=(row,column,text)=>{
      if (column>=COLUMNS || !(text=text.replace(/\s+/g," ").trim())) return;
      let list=rows.get(row);
      if (!list) rows.set(row,list=[]);
      while (list.length<column) list.push("");
      list[column]=text;
    };
    let bad;
    // 图表和宏表没有单元格，仍占一个位置，后面的序号才不会错位。
    if (!kind) try {
      let pending;
      for (let p=begin, depth=0;p+4<=b.length;) {
        const type=v.getUint16(p,true), size=v.getUint16(p+2,true), from=p+4, end=from+size;
        if (end>b.length) throw Error();
        p=end;
        if (type===0x809) { depth++; continue; }
        if (type===10) { if (!--depth) break; continue; }
        // 工作表里嵌着的图表也有自己的数据。
        if (depth!==1) continue;
        const row=size>=6 ? v.getUint16(from,true) : 0, column=size>=6 ? v.getUint16(from+2,true) : 0, xf=size>=6 ? v.getUint16(from+4,true) : 0;
        if (type===0xfd) put(row,column,shared[v.getUint32(from+6,true)]??"");
        else if (type===0x203) put(row,column,number(v.getFloat64(from+6,true),xf));
        else if (type===0x27e) put(row,column,number(packed(v.getInt32(from+6,true)),xf));
        else if (type===0xbd) for (let q=from+4, c=column;q+6<=end-2;q+=6,c++) put(row,c,number(packed(v.getInt32(q+2,true)),v.getUint16(q,true)));
        else if (type===0x204 || type===0xd6) put(row,column,string(from+6,false,end));
        else if (type===0x205) put(row,column,b[from+7] ? ERRORS[b[from+6]]??"" : b[from+6] ? "TRUE" : "FALSE");
        else if (type===6) {
          pending=undefined;
          if (v.getUint16(from+12,true)!==0xffff) put(row,column,number(v.getFloat64(from+6,true),xf));
          else if (b[from+6]===0) pending=[row,column];
          else if (b[from+6]===1) put(row,column,b[from+8] ? "TRUE" : "FALSE");
          else if (b[from+6]===2) put(row,column,ERRORS[b[from+8]]??"");
        } else if (type===0x207 && pending) { put(...pending,string(from,false,end)); pending=undefined; }
      }
    } catch { bad=index+1; }
    let out=[], chars=0;
    if (rows.size) out.push("工作表："+name);
    for (const row of [...rows.keys()].sort((x,y)=>x-y)) {
      out.push(row+1+"\t"+rows.get(row).join("\t"));
      if ((chars+=out.at(-1).length)>=BATCH) { yield {at:index,text:out.join("\n")+"\n"}; out=[]; chars=0; }
    }
    yield {at:index,text:out.join("\n"),bad};
  }
}
/** 压缩的单字节文字就是 Unicode 的前 256 个字符。 */
function narrow(b) {
  let out="";
  for (let i=0;i<b.length;i+=8192) out+=String.fromCharCode(...b.subarray(i,i+8192));
  return out;
}
/** 30 位的数：整数或双精度的高位，可以再除以 100。 */
const bits=new DataView(new ArrayBuffer(8));
function packed(rk) {
  let value;
  if (rk&2) value=rk>>2; else { bits.setInt32(0,rk&~3); bits.setInt32(4,0); value=bits.getFloat64(0); }
  return rk&1 ? value/100 : value;
}
/** 共享文字表会跨记录，一段文字断开后，下一条记录开头重新给出是不是双字节。 */
function table(b,v,parts,count,out) {
  let i=0, [at,end]=parts[0];
  const next=()=>{ if (++i>=parts.length) throw Error(); [at,end]=parts[i]; };
  const skip=n=>{ while (n>end-at) { n-=end-at; next(); } at+=n; };
  for (let k=0;k<count;k++) {
    if (at>=end) { if (i+1>=parts.length) return; next(); }
    let n=v.getUint16(at,true), flags=b[at+2], extra=0;
    at+=3;
    if (flags&8) { extra+=v.getUint16(at,true)*4; at+=2; }
    if (flags&4) { extra+=v.getUint32(at,true); at+=4; }
    let text="";
    while (n>0) {
      if (at>=end) { next(); flags=b[at++]; }
      const width=flags&1 ? 2 : 1, take=Math.min(n,Math.floor((end-at)/width)), raw=b.subarray(at,at+take*width);
      if (!take) throw Error();
      text+=width===2 ? utf16.decode(raw) : narrow(raw);
      at+=take*width; n-=take;
    }
    skip(extra);
    out.push(text);
  }
}

/* ---------- PowerPoint ---------- */
async function* powerpoint(ole) {
  const b=await ole.read("PowerPoint Document"), user=await ole.read("Current User"), v=view(b);
  if (!user || user.length<20) throw Error(REASONS[1]);
  if (view(user).getUint32(12,true)===0xf3d1c4df) throw Error(REASONS[3]);
  const record=at=>({kind:v.getUint16(at,true)&15,instance:v.getUint16(at,true)>>4,type:v.getUint16(at+2,true),from:at+8,end:at+8+v.getUint32(at+4,true)});
  const inside=function*(from,end) { for (let at=from;at+8<=end;) { const one=record(at); if (one.end>end) return; yield one; at=one.end; } };
  // 每次保存都追加一份修改，新的在前，旧的只补没有改过的部分。
  const places=new Map(), seen=new Set();
  let document;
  for (let at=view(user).getUint32(16,true);at && !seen.has(at);) {
    seen.add(at);
    const edit=record(at);
    if (edit.type!==0xff5) throw Error(REASONS[1]);
    if (edit.end-edit.from>=32 && v.getUint32(edit.from+28,true)) throw Error(REASONS[3]);
    document??=v.getUint32(edit.from+16,true);
    const saved=record(v.getUint32(edit.from+12,true));
    if (saved.type!==0x1772) throw Error(REASONS[1]);
    for (let p=saved.from;p+4<=saved.end;) {
      const head=v.getUint32(p,true), first=head&0xfffff, n=head>>>20;
      p+=4;
      for (let k=0;k<n && p+4<=saved.end;k++,p+=4) if (!places.has(first+k)) places.set(first+k,v.getUint32(p,true));
    }
    at=v.getUint32(edit.from+8,true);
  }
  const text=({type,from,end})=>(type===0xfa0 ? utf16.decode(b.subarray(from,end)) : narrow(b.subarray(from,end))).replace(/\r/g,"\n").replace(/\v/g,"\n").trim();
  const isText=one=>one.type===0xfa0 || one.type===0xfa8, title=kind=>kind===0 || kind===6;
  // 大纲里按放映顺序列出各页，占位符里的文字通常也只存在这里。
  const root=record(places.get(document)), slides=[];
  for (const list of inside(root.from,root.end)) if (list.type===0xff0 && list.instance===0) for (const one of inside(list.from,list.end)) {
    if (one.type===0x3f3) slides.push({at:places.get(v.getUint32(one.from,true)),outline:[]});
    else if (one.type===0xf9f) slides.at(-1)?.outline.push({kind:v.getUint32(one.from,true),text:""});
    else if (isText(one)) { const last=slides.at(-1)?.outline.at(-1); if (last) last.text=text(one); }
  }
  for (const [index,{at,outline}] of slides.entries()) {
    const out=[], used=new Set(), add=(kind,value)=>{ if (value && value!=="*") out.push(title(kind) ? "# "+value.replace(/\s*\n\s*/g," ") : value); };
    let bad;
    const walk=(from,end,depth)=>{
      let kind=-1;
      for (const one of inside(from,end)) {
        if (one.type===0xf9f) kind=v.getUint32(one.from,true);
        else if (one.type===0xf9e) { const k=v.getUint32(one.from,true); used.add(k); if (outline[k]) add(outline[k].kind,outline[k].text); }
        else if (isText(one)) add(kind,text(one));
        else if (one.kind===15 && depth<40) walk(one.from,one.end,depth+1);
      }
    };
    try { const slide=record(at); if (slide.type!==0x3ee) throw Error(); walk(slide.from,slide.end,0); } catch { bad=index+1; }
    for (const [k,one] of outline.entries()) if (!used.has(k)) add(one.kind,one.text);
    yield {at:index,text:out.join("\n"),bad};
  }
}
/** 按实际内容选择读法：扩展名写错、WPS 改过扩展名的都能读。 */
export async function* legacy(file) {
  const ole=await compound(file);
  // 设了打开密码的新版文件也放在复合文档里。
  if (ole.has("EncryptedPackage")) throw Error(REASONS[3]);
  if (ole.has("WordDocument")) yield* word(ole);
  else if (ole.has("Workbook") || ole.has("Book")) yield* excel(ole);
  else if (ole.has("PowerPoint Document")) yield* powerpoint(ole);
  else throw Error(REASONS[1]);
}
