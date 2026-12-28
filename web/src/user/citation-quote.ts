/** 引用悬停卡片的原文（docs/assistant-design.md §54）：在保存下来的片段里找出与结论最接近的一句，前后各带一点上下文。只有纯函数。 */
export type Quote = { before: string; hit: string; after: string };
const HAN = /\p{Script=Han}/u;

/** 中文按两字词、其他文字按单词比较。数字单独成词，「7 日」「30%」对得上时更可信。 */
export function grams(text: string) {
  const out = new Set<string>();
  for (const run of text.normalize("NFKC").toLowerCase().match(/\p{Script=Han}+|\d+(?:[.,]\d+)*|[\p{L}_]+/gu) ?? []) {
    if (!HAN.test(run)) { out.add(run); continue; }
    if (run.length === 1) out.add(run);
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  }
  return out;
}

/** claim 是引用编号前面的结论。对不上任何一句时从头显示，不标出。 */
export function quoteFocus(quote: string, claim: string, room = 260): Quote {
  const text = quote.replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").trim();
  const sentences: { at: number; text: string }[] = [];
  for (const match of text.matchAll(/[^。！？!?；;\n]+[。！？!?；;]*\n?/g)) if (match[0].trim()) sentences.push({ at: match.index, text: match[0] });
  const wanted = grams(claim);
  let best = -1, score = 0;
  sentences.forEach((sentence, i) => {
    const own = grams(sentence.text);
    let same = 0;
    for (const gram of own) if (wanted.has(gram)) same += /\d/.test(gram) ? 2 : 1;
    // 除以长度的平方根：不让很长的一句只靠字多取胜。
    const value = same / Math.sqrt(own.size + 4);
    if (same > 1 && value > score) { best = i; score = value; }
  });
  if (best < 0) return { before: text.slice(0, room) + (text.length > room ? "…" : ""), hit: "", after: "" };
  const { at, text: line } = sentences[best], hit = line.trimEnd().slice(0, room), end = at + hit.length;
  const left = Math.max(0, room - hit.length), from = Math.max(0, at - Math.floor(left * 0.4)), to = Math.min(text.length, end + left - (at - from));
  return { before: (from ? "…" : "") + text.slice(from, at), hit, after: text.slice(end, to) + (to < text.length ? "…" : "") };
}
