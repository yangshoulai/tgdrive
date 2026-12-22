// 本机图片文字识别（PP-OCR，docs/smart-index-design.md §19）：找出文字区域、裁正后逐行识别。
// 只有像素和数组运算，模型由调用方运行；不依赖 Electron 与 onnxruntime。

/** RGBA 像素。 */
export type Pixels = { data: Uint8Array | Uint8ClampedArray; width: number; height: number };
type Tensor = { data: Float32Array; dims: readonly number[] };
export type Run = (data: Float32Array, dims: number[]) => Promise<Tensor>;
type Point = [number, number];
export type Line = { text: string; x: number; y: number; w: number; h: number; confidence: number };

const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
/** 检测时的最长边。官方默认 960，屏幕截图里的小字会糊成一片，放宽到 1600 仍只需零点几秒。宽屏和手机截图按面积算，不因为一边长而缩得太小。 */
export const DETECT_SIDE = 1600;
const DETECT_AREA = 1600 * 1200;
const PIXEL = 0.3, BOX = 0.6, UNCLIP = 1.5, CONFIDENT = 0.5, DOUBTFUL = 0.8, MAX_BOXES = 1000;

/** 模型说明里的字表。YAML 只用到不加引号、单引号和双引号三种写法。类别依次是空白、字表、空格。 */
export function characters(yaml: string) {
  const at = yaml.indexOf("character_dict:");
  if (at < 0) throw new Error("模型字表不正确");
  const out = [""];
  for (const line of yaml.slice(at).split("\n").slice(1)) {
    const match = /^\s*- (.*)$/.exec(line.replace(/\r$/, ""));
    if (!match) break;
    const raw = match[1];
    out.push(raw.length > 1 && raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1).replace(/''/g, "'")
      : raw.length > 1 && raw.startsWith('"') && raw.endsWith('"') ? JSON.parse(raw.replace(/\\U([0-9A-Fa-f]{8})/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16))).replace(/\\x([0-9A-Fa-f]{2})/g, "\\u00$1")) as string : raw);
  }
  out.push(" ");
  return out;
}

/** 目标像素 (x, y) 对应原图的位置：(ox + x·xx + y·yx, oy + x·xy + y·yy)。缩放、旋转和裁剪都能这样表示。 */
type Affine = { ox: number; oy: number; xx: number; xy: number; yx: number; yy: number };
type Scale = { gain: readonly number[]; bias: readonly number[] };
/** 双线性取样，输出 BGR 平面排列的浮点数。逐像素执行，这里不分配对象。 */
function sample(image: Pixels, width: number, height: number, { ox, oy, xx, xy, yx, yy }: Affine, { gain, bias }: Scale, out: Float32Array, offset = 0, stride = width) {
  const { data, width: W, height: H } = image, plane = stride * height, right = W - 1, bottom = H - 1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let fx = ox + x * xx + y * yx, fy = oy + x * xy + y * yy;
    fx = fx < 0 ? 0 : fx > right ? right : fx; fy = fy < 0 ? 0 : fy > bottom ? bottom : fy;
    const x0 = fx | 0, y0 = fy | 0, ax = fx - x0, ay = fy - y0, across = x0 < right ? 4 : 0, down = y0 < bottom ? W * 4 : 0;
    const at = (y0 * W + x0) * 4, to = offset + y * stride + x;
    const a = (1 - ax) * (1 - ay), b = ax * (1 - ay), c = (1 - ax) * ay, d = ax * ay;
    // 模型按 BGR 训练，通道倒过来取。
    for (let k = 0; k < 3; k++) {
      const s = at + 2 - k;
      out[to + k * plane] = (data[s] * a + data[s + across] * b + data[s + down] * c + data[s + down + across] * d) * gain[k] + bias[k];
    }
  }
}
const DETECT: Scale = { gain: STD.map(v => 1 / 255 / v), bias: STD.map((v, k) => -MEAN[k] / v) };
const READ: Scale = { gain: [1 / 127.5, 1 / 127.5, 1 / 127.5], bias: [-1, -1, -1] };

/** 缩小时先按整数倍取平均，否则细笔画会被跳过。 */
function shrink(image: Pixels, factor: number): Pixels {
  if (factor < 2) return image;
  const width = Math.floor(image.width / factor), height = Math.floor(image.height / factor), out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let k = 0; k < 3; k++) {
    let sum = 0;
    for (let j = 0; j < factor; j++) for (let i = 0; i < factor; i++) sum += image.data[((y * factor + j) * image.width + x * factor + i) * 4 + k];
    out[(y * width + x) * 4 + k] = sum / (factor * factor);
  }
  return { data: out, width, height };
}

function hull(points: Point[]) {
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: Point, a: Point, b: Point) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list: Point[]) => { const out: Point[] = []; for (const p of list) { while (out.length > 1 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop(); out.push(p); } out.pop(); return out; };
  return [...half(points), ...half([...points].reverse())];
}
/** 最小外接矩形：中心、沿文字方向的单位向量、长和宽。 */
type Rect = { cx: number; cy: number; ux: number; uy: number; w: number; h: number };
function minRect(points: Point[]): Rect {
  const shape = hull(points);
  let best: Rect | undefined, area = Infinity;
  for (let i = 0; i < shape.length; i++) {
    const [ax, ay] = shape[i], [bx, by] = shape[(i + 1) % shape.length], length = Math.hypot(bx - ax, by - ay);
    if (!length) continue;
    const ux = (bx - ax) / length, uy = (by - ay) / length;
    let l = Infinity, r = -Infinity, t = Infinity, b = -Infinity;
    for (const [x, y] of shape) { const p = x * ux + y * uy, q = -x * uy + y * ux; l = Math.min(l, p); r = Math.max(r, p); t = Math.min(t, q); b = Math.max(b, q); }
    if ((r - l) * (b - t) < area) { area = (r - l) * (b - t); const p = (l + r) / 2, q = (t + b) / 2; best = { cx: p * ux - q * uy, cy: p * uy + q * ux, ux, uy, w: r - l, h: b - t }; }
  }
  return best ?? { cx: points[0][0], cy: points[0][1], ux: 1, uy: 0, w: 0, h: 0 };
}

/** 从文字概率图取出文字行。坐标是概率图里的像素。 */
export function regions(map: Float32Array, width: number, height: number): Rect[] {
  const seen = new Uint8Array(width * height), stack: number[] = [], out: Rect[] = [];
  for (let start = 0; start < map.length && out.length < MAX_BOXES; start++) {
    if (seen[start] || map[start] <= PIXEL) continue;
    seen[start] = 1; stack.push(start);
    const edge: Point[] = [];
    let sum = 0, n = 0;
    while (stack.length) {
      const at = stack.pop()!, x = at % width, y = (at - x) / width;
      sum += map[at]; n++;
      let border = false;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) { border = true; continue; }
        const next = ny * width + nx;
        if (map[next] <= PIXEL) { border = true; continue; }
        if (!seen[next]) { seen[next] = 1; stack.push(next); }
      }
      if (border) edge.push([x, y]);
    }
    if (n < 6 || sum / n < BOX) continue;
    const rect = minRect(edge);
    rect.w++; rect.h++;
    if (Math.min(rect.w, rect.h) < 3) continue;
    // 模型预测的是缩小后的文字核心，按面积与周长之比向外扩。
    const grow = rect.w * rect.h * UNCLIP / (rect.w + rect.h);
    rect.w += grow; rect.h += grow;
    // 让方向向量指向阅读方向：横排向右；明显竖长的按竖排，自上而下。
    if (Math.abs(rect.ux) < Math.abs(rect.uy)) { [rect.ux, rect.uy, rect.w, rect.h] = [-rect.uy, rect.ux, rect.h, rect.w]; }
    if (rect.ux < 0) { rect.ux = -rect.ux; rect.uy = -rect.uy; }
    out.push(rect);
  }
  return out;
}

export function decodeText(data: Float32Array, offset: number, steps: number, classes: number, words: string[]) {
  let text = "", sum = 0, n = 0, last = 0;
  for (let t = 0; t < steps; t++) {
    let best = 0, score = -Infinity;
    for (let c = 0, at = offset + t * classes; c < classes; c++) if (data[at + c] > score) { score = data[at + c]; best = c; }
    if (best && best !== last) { text += words[best] ?? ""; sum += score; n++; }
    last = best;
  }
  return { text, confidence: n ? sum / n : 0 };
}

const HEIGHT = 48, BATCH = 6, WIDEST = 4800;
/** 识别一张图。坐标归一化到 0–1，原点在左上角，按从上到下、从左到右排列。 */
export async function recognize(image: Pixels, detect: Run, read: Run, words: string[], cancelled: () => boolean = () => false): Promise<Line[]> {
  // 长截图从上到下分段检测，整张缩小会让文字只剩两三个像素高。相邻两段有重叠，重叠处的行归中心所在的一段。
  const span = image.height > image.width * 2.5 ? image.width * 2 : image.height, overlap = span < image.height ? Math.round(image.width * 0.3) : 0;
  const boxes: Awaited<ReturnType<typeof find>> = [];
  for (let top = 0; ; top += span - overlap) {
    if (cancelled()) throw new Error("已停止");
    const last = top + span >= image.height, height = Math.min(span, image.height - top);
    const from = top ? top + overlap / 2 : 0, to = last ? Infinity : top + span - overlap / 2;
    for (const box of await find(top, height)) if (box.cy >= from && box.cy < to) boxes.push(box);
    if (last) break;
  }
  const items = boxes.map(b => ({ b, across: b.tall ? b.h : b.w, down: b.tall ? b.w : b.h }))
    .map(v => ({ ...v, width: Math.min(WIDEST, Math.max(16, Math.ceil(HEIGHT * v.across / v.down))) })).sort((p, q) => p.width - q.width);
  const levels = new Map<number, Pixels>(), upright = await readAll(items, false);
  // 倒着拍的图找得到文字却读不通：把握不大的行转 180° 再读一次，取更有把握的结果。
  const flipped = new Map<(typeof items)[number], { text: string; confidence: number }>();
  const reread = async (list: typeof items) => (await readAll(list, true)).forEach((result, i) => flipped.set(list[i], result));
  await reread(items.filter((_, i) => upright[i].confidence < DOUBTFUL));
  const better = (item: (typeof items)[number], i: number, by: number) => (flipped.get(item)?.confidence ?? 0) > upright[i].confidence + by;
  // 多数行都是倒的，说明整张图倒着：其余的行也转过来读，取更有把握的一种。
  const turned = items.filter((item, i) => better(item, i, 0.1)).length * 2 > items.length;
  if (turned) await reread(items.filter(item => !flipped.has(item)));
  const lines = items.flatMap((item, i): Line[] => {
    const { b } = item, { text, confidence } = better(item, i, turned ? -0.1 : 0.1) ? flipped.get(item)! : upright[i];
    if (!text.trim() || confidence < CONFIDENT) return [];
    const hw = (Math.abs(b.ux) * b.w + Math.abs(b.uy) * b.h) / 2, hh = (Math.abs(b.uy) * b.w + Math.abs(b.ux) * b.h) / 2;
    const left = Math.max(0, b.cx - hw) / image.width, top = Math.max(0, b.cy - hh) / image.height;
    return [{ text: text.trim(), x: left, y: top, w: Math.min(1, (b.cx + hw) / image.width) - left, h: Math.min(1, (b.cy + hh) / image.height) - top, confidence }];
  });
  // 整张图倒着时，阅读顺序也是倒的。
  return order(lines, turned);

  /** 在从 top 开始、高 rows 的一段里找文字，坐标是原图像素。 */
  async function find(top: number, rows: number) {
    const part: Pixels = { data: image.data.subarray(top * image.width * 4, (top + rows) * image.width * 4), width: image.width, height: rows };
    const long = Math.max(part.width, rows), ratio = Math.min(1, Math.max(DETECT_SIDE / long, Math.min(Math.sqrt(DETECT_AREA / (part.width * rows)), DETECT_SIDE * 2.5 / long)));
    const small = shrink(part, Math.floor(1 / ratio));
    // 很小的图放大一倍，否则文字核心只有一两个像素。
    const zoom = long < 480 ? 2 : ratio;
    const width = Math.max(32, Math.round(part.width * zoom / 32) * 32), height = Math.max(32, Math.round(rows * zoom / 32) * 32);
    const input = new Float32Array(width * height * 3), sx = small.width / width, sy = small.height / height;
    sample(small, width, height, { ox: sx / 2 - 0.5, oy: sy / 2 - 0.5, xx: sx, xy: 0, yx: 0, yy: sy }, DETECT, input);
    const map = await detect(input, [1, 3, height, width]), kx = part.width / width, ky = rows / height;
    return regions(map.data, width, height).map(r => {
      // 换算回原图。横纵比例只差取整的零头，方向按比例重新归一。
      const ux = r.ux * kx, uy = r.uy * ky, n = Math.hypot(ux, uy), k = (kx + ky) / 2, w = r.w * k, h = r.h * k;
      return { cx: (r.cx + 0.5) * kx, cy: top + (r.cy + 0.5) * ky, ux: ux / n, uy: uy / n, w, h, tall: h > w * 1.5 };
    });
  }

  async function readAll(list: typeof items, turn: boolean) {
    const out: { text: string; confidence: number }[] = [];
    for (let i = 0; i < list.length;) {
      if (cancelled()) throw new Error("已停止");
      // 按宽度从小到大排列。很长的行单独识别，一批占用的内存才有上限。
      let size = 1;
      while (size < BATCH && i + size < list.length && list[i + size].width * (size + 1) <= WIDEST) size++;
      const batch = list.slice(i, i += size), widest = Math.max(320, Math.ceil(batch.at(-1)!.width / 16) * 16);
      const data = new Float32Array(batch.length * 3 * HEIGHT * widest);
      batch.forEach(({ b, across, down, width: w }, index) => {
        const source = shrink1(image, down / HEIGHT), sign = turn ? -1 : 1;
        // 竖长的区域逆时针转成横的再识别：旋转排版的横排文字能读，逐字竖排效果有限。
        const ux = sign * (b.tall ? -b.uy : b.ux), uy = sign * (b.tall ? b.ux : b.uy), vx = -uy, vy = ux;
        const px = across / w, py = down / HEIGHT, p = px / 2 - across / 2, q = py / 2 - down / 2, k = source.factor;
        sample(source.image, w, HEIGHT, { ox: (b.cx + p * ux + q * vx) / k - 0.5, oy: (b.cy + p * uy + q * vy) / k - 0.5,
          xx: px * ux / k, xy: px * uy / k, yx: py * vx / k, yy: py * vy / k }, READ, data, index * 3 * HEIGHT * widest, widest);
      });
      const { data: scores, dims } = await read(data, [batch.length, 3, HEIGHT, widest]);
      const [, steps, classes] = dims;
      if (classes !== words.length) throw new Error("模型字表不正确");
      batch.forEach((_, index) => out.push(decodeText(scores, index * steps * classes, steps, classes, words)));
    }
    return out;
  }

  function shrink1(source: Pixels, scale: number) {
    const factor = Math.max(1, Math.floor(scale));
    let hit = levels.get(factor);
    if (!hit) levels.set(factor, hit = shrink(source, factor));
    return { image: hit, factor };
  }
}

/** 高度相近的归为同一行，行内从左到右。turned 表示整张图是倒着的。 */
export function order(lines: Line[], turned = false) {
  const sign = turned ? -1 : 1, middle = (line: Line) => sign * (line.y + line.h / 2);
  const sorted = [...lines].sort((a, b) => middle(a) - middle(b)), out: Line[] = [];
  for (let i = 0; i < sorted.length;) {
    const first = sorted[i];
    let j = i + 1;
    while (j < sorted.length && middle(sorted[j]) - middle(first) < Math.min(first.h, sorted[j].h) / 2) j++;
    out.push(...sorted.slice(i, j).sort((a, b) => sign * (a.x - b.x)));
    i = j;
  }
  return out;
}
