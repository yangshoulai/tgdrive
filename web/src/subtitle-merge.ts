/** 双语字幕：把两条字幕按时间合成一条 WebVTT，第一字幕在上、第二字幕在下。
 *  两条字幕的断句往往不同：第二字幕挂到与它重叠过半的每一条第一字幕上，时间以第一字幕为准，避免同一句话来回闪动；
 *  没有对应的单独显示。第二字幕的行首加一个看不见的字符，播放器据此给它单独的样式。 */
export const SECOND_MARK = "\u2060";
export type Cue = { start: number; end: number; lines: string[] };

const seconds = (value: string) => {
  const parts = value.trim().replace(",", ".").split(":").map(Number);
  return parts.length < 2 || parts.length > 3 || parts.some(part => !Number.isFinite(part)) ? NaN : parts.reduce((total, part) => total * 60 + part, 0);
};
const stamp = (value: number) => {
  const ms = Math.round(value * 1000), pad = (part: number, size = 2) => String(part).padStart(size, "0");
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
};

export function parseCues(text: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/)) {
    const lines = block.split("\n"), at = lines.findIndex(line => line.includes("-->"));
    if (at < 0) continue;
    const [from, rest] = lines[at].split("-->"), start = seconds(from), end = seconds(rest.trim().split(/\s/)[0]);
    const body = lines.slice(at + 1).map(line => line.replace(/<[^>\n]{1,80}>/g, "").replace(/\{\\[^}\n]*\}/g, "").trim()).filter(Boolean);
    if (Number.isFinite(start) && end > start && body.length) cues.push({ start, end, lines: body });
  }
  return cues.sort((a, b) => a.start - b.start);
}

export function mergeSubtitles(first: string, second: string): string {
  const main = parseCues(first), extra = parseCues(second);
  const attached: Cue[][] = main.map(() => []), alone: Cue[] = [];
  // 第一字幕中最长的一条决定要往回看多远；一般只比较相邻几条。
  const longest = main.reduce((value, cue) => Math.max(value, cue.end - cue.start), 0);
  let from = 0;
  for (const cue of extra) {
    while (from < main.length && main[from].start < cue.start - longest) from++;
    let found = false;
    for (let index = from; index < main.length && main[index].start < cue.end; index++) {
      const target = main[index], overlap = Math.min(cue.end, target.end) - Math.max(cue.start, target.start);
      if (overlap >= Math.min(cue.end - cue.start, target.end - target.start) / 2) { attached[index].push(cue); found = true; }
    }
    if (!found) alone.push(cue);
  }
  const mark = (cue: Cue) => cue.lines.map(line => SECOND_MARK + line);
  // 第二字幕的多行并成一行：两种文字各占一行，画面下方不会堆成四五行。
  const joined = (cues: Cue[]) => cues.length ? [SECOND_MARK + cues.flatMap(cue => cue.lines).join(" ")] : [];
  return "WEBVTT\n\n" + [...main.map((cue, index) => ({ ...cue, lines: [...cue.lines, ...joined(attached[index])] })), ...alone.map(cue => ({ ...cue, lines: mark(cue) }))]
    .sort((a, b) => a.start - b.start)
    // WebVTT 会把 & 与 < 当成标记，这里按纯文字写出。
    .map(cue => `${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.lines.map(line => line.replace(/-->/g, "→")).join("\n")}`).join("\n\n") + "\n";
}

const KEY = "tessera-bilingual-captions";
/** 是否默认双语；具体哪一条按影片挑选（见 pickSecond）。 */
export const bilingualPreferred = () => { try { return localStorage.getItem(KEY) === "1"; } catch { return false; } };
export const preferBilingual = (value: boolean) => { try { localStorage.setItem(KEY, value ? "1" : "0"); } catch { /* 存储不可用时只在本次有效 */ } };

const family = (language: string | null) => (language ?? "").toLowerCase().split(/[-_]/)[0].replace(/^(chi|zho|cmn)$/, "zh").replace(/^eng$/, "en");
/** 第二字幕：语言与第一字幕不同的第一条；没有标语言的也算不同，两条都没标时取另一条。 */
export function pickSecond<T extends { path: string; language: string | null }>(items: T[], first: T | undefined): T | undefined {
  if (!first) return undefined;
  const others = items.filter(item => item.path !== first.path);
  return others.find(item => item.language && family(item.language) !== family(first.language)) ?? others.find(item => !item.language || !first.language);
}
