// 几种文档解析器共用的部分：上限、原因说明、自动编号和单元格的显示方式。
/** 整个条目一次读进内存的上限（电子书的一章、一张幻灯片）。Word 正文、工作表和共享文字分段解析，不受它限制。 */
export const ENTRY = 256*1024**2;
/** 攒到这么多字就先交出一批，调用方存好后再接着要。 */
export const BATCH = 1_000_000;
/** 固定的原因说明，写进诊断日志；其他错误不带内容。 */
export const REASONS = ["内容解开后过大","文件结构不支持","没有可读取的文字","文件已加密"];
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
export function ordinal(value,style) {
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
 * 自动编号的计数。abstract 是编号定义（级别 → {style,pattern,begin,legal}，pattern 里的 %1 是第一级的号），
 * numbers 是列表 → 定义，starts 是「列表|级别」→ 自己指定的起始值，restarted 是指定过起始值的列表。
 */
export function numberer(abstract,numbers,starts,restarted) {
  const counters=new Map();
  return (number,level)=>{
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
}
/** 超过这一列的内容不读，与服务端 doctext_worker.py 的 MAX_COLUMNS 相同。 */
export const COLUMNS=200;
export const BUILTIN=new Map([...["14","15","16","17","27","28","29","30","31","36","50","51","52","53","54","57","58"].map(id=>[id,"date"]),
  ...["18","19","20","21","32","33","45","46","47"].map(id=>[id,"time"]),["22","datetime"],["9","percent:0"],["10","percent:2"]]);
/** 自定义格式的显示方式：date、time、datetime、percent:位数 或空。 */
export function formatKind(format) {
  const code=format.replace(/"[^"]*"|\\.|_.|\*.|\[(?!h+\]|m+\]|s+\])[^\]]*\]/g,"").split(";")[0].toLowerCase();
  if (code.includes("%")) return "percent:"+(/\.([0#]+)/.exec(code)?.[1].length??0);
  if (code.includes("general") || !/[ymdhs]/.test(code)) return "";
  const clock=/[hs]/.test(code), day=/[yd]/.test(code) || code.includes("m") && !clock;
  return day&&clock ? "datetime" : day ? "date" : "time";
}
/** 日期在表格里存成天数。epoch 是第 0 天，多数文件从 1899-12-30 起，旧版 Mac 的文件从 1904 年起。 */
export function cellNumber(text,display,epoch) {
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
