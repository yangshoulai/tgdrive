/** 按行比较两份文本，用于冲突对比。只依赖文本本身，便于用 Node 测试（tests/test_line_diff.cjs）。 */
export type DiffLine = { kind: "same" | "removed" | "added"; text: string; /** 在左、右两份里的行号，从 1 开始。 */ left?: number; right?: number };
/** 连续的一段改动及其上下文；skipped 是它前面省略的相同行数。 */
export type DiffHunk = { skipped: number; lines: DiffLine[] };

/** 差异超过这么多行时不再逐行寻找最短改法，中间整段按替换显示。 */
const LIMIT = 2000;

export function diffLines(left: string, right: string): DiffLine[] {
  const a = split(left), b = split(right);
  let head = 0, tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const out: DiffLine[] = [];
  const same = (i: number, j: number) => out.push({ kind: "same", text: a[i], left: i + 1, right: j + 1 });
  for (let i = 0; i < head; i++) same(i, i);
  for (const step of shortest(a.slice(head, a.length - tail), b.slice(head, b.length - tail))) {
    if (step.kind === "same") same(head + step.i, head + step.j);
    else if (step.kind === "removed") out.push({ kind: "removed", text: a[head + step.i], left: head + step.i + 1 });
    else out.push({ kind: "added", text: b[head + step.j], right: head + step.j + 1 });
  }
  for (let k = tail; k > 0; k--) same(a.length - k, b.length - k);
  return out;
}

/** 换行符不同不算差异：两台电脑的编辑器可能不一样。 */
const split = (text: string) => text === "" ? [] : text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");

type Step = { kind: DiffLine["kind"]; i: number; j: number };
/** Myers 最短编辑路径。 */
function shortest(a: string[], b: string[]): Step[] {
  const n = a.length, m = b.length, trace: Int32Array[] = [];
  const replace = (): Step[] => [...a.map((_, i): Step => ({ kind: "removed", i, j: 0 })), ...b.map((_, j): Step => ({ kind: "added", i: n, j }))];
  if (!n || !m) return replace();
  const max = Math.min(n + m, LIMIT), at = max + 1, v = new Int32Array(2 * max + 3);
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(at - d - 1, at + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[at + k - 1] < v[at + k + 1]) ? v[at + k + 1] : v[at + k - 1] + 1, y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[at + k] = x;
      if (x >= n && y >= m) return back(trace, n, m);
    }
  }
  return replace();
}
function back(trace: Int32Array[], n: number, m: number): Step[] {
  const steps: Step[] = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d], get = (k: number) => v[k + d + 1], k = x - y;
    const from = d === 0 ? 0 : k === -d || (k !== d && get(k - 1) < get(k + 1)) ? k + 1 : k - 1, px = d === 0 ? 0 : get(from), py = d === 0 ? 0 : px - from;
    while (x > px && y > py) { x--; y--; steps.push({ kind: "same", i: x, j: y }); }
    if (d > 0) { if (from === k + 1) { y--; steps.push({ kind: "added", i: x, j: y }); } else { x--; steps.push({ kind: "removed", i: x, j: y }); } }
  }
  return steps.reverse();
}

/** 只留改动附近的行。 */
export function hunks(lines: DiffLine[], context = 3): DiffHunk[] {
  const keep = new Uint8Array(lines.length);
  lines.forEach((line, i) => { if (line.kind !== "same") keep.fill(1, Math.max(0, i - context), i + context + 1); });
  const out: DiffHunk[] = [];
  for (let i = 0, skipped = 0; i < lines.length; i++) {
    if (!keep[i]) { skipped++; continue; }
    if (!i || !keep[i - 1]) { out.push({ skipped, lines: [] }); skipped = 0; }
    out[out.length - 1].lines.push(lines[i]);
  }
  return out;
}
