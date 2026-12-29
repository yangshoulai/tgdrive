// 中文搜图的相关性判断：只有相对顺序的相似分数换成「比通用描述更贴切多少」，低于门槛的不算结果（docs/smart-index-design.md §22）。

/** 512 维向量，按 int8 保存：[比例, base64]。只适用于 chinese-clip-b16-v1，换模型时要重新计算并重新定门槛。 */
const unpack = ([scale, text]: [number, string]) => { const bytes = Buffer.from(text, "base64"); return Float32Array.from(new Int8Array(bytes.buffer, bytes.byteOffset, bytes.length), v => v * scale); };
/** 16 句通用描述（一张照片、风景、人像、室内……）的平均文字向量。 */
const GENERIC = unpack([0.00302428, "I/4DAQD/BvQF/gX4AwH5EQPtGwj9DfL9AwH7/vgQ/AgAEQEFAPH78gUF/fkL9R7/CAMR+wMCAfL1Cvr5Avn4+Aj49Q0WDgDtEQUC/frr/AYDBPwG+/oF5fL4+gYYC/b/gfn+/f37CP74APwKAwD+Bgf3+fkWAv0CGQQH8QgEBur4+/71AvsU//8C//8NAfoBAxYG+wQABQD8BPj6Avr9+f4C/QAW+fD66wP4AAgLDAgCBAX/AwgEC/gCEgP8BvvnCfISEPcKBv0G/fPwAvb57QMXBPgH8AYI/wH5AQACB/r5Dvn8/vfxBPzsBAMDBf0FBQL8CAMCE/UA/AHzCPr8BvIAEgv8A/wKBvkC+u30/A3u+fb7AP/29PQEFPj5DAIBAQ4DEfgIC/j8Avn++hH1+PEO/ggHAw8N6f/8AQACBfcN9wMQBwXrAv8C/A7+/QYD+/oB+ezwEv4CBATv/xAB6voBA+4BARL1Bfl8+v8B7f3mDwAHAP77AgkG/wT08Qn8A/j9+fYU/QPvAwL5/g0V/APzBPz3B/YOAAID+fsBAfgQCh3+/gz66BT8BAD3IPEDBvkEBwv96/7w8WH4AvwGBgIB+uz5AP4EDfz8/wIPA//8CgsKABT+8+/7BewGAfv/AskK/QIH9vEH+QnxAwsDAfjB+P33EvL8+QEHAQX+/f0="]);
/** 1100 张公开照片（COCO val2017）的平均图片向量。 */
const TYPICAL = unpack([0.00460913, "Ce76/P3/Af0B/gAAAfkDAP3/BAAAAv8CBAH7Bv/+A//+Aff8Av/8/v4BAwAC+w8CAv34BAf///QDAwEDB/3/AgICAv0CAQMCBQAKAgL+//sC+P/+/gEF+AICAQACAwEA8P3//QQAA/b+/QUKAAD//AUC/wAE9gX9BgH/BwIDAgAG/wAD/gIGAv4AAAcD+wcD/f8E/v8D/v8B/wIAAAgD+/4CBPb9/gL4Afz8AgICAf/+Av3/AgIBBAH8AP/9AvsAAfv1AfoEAgL9AgACBAP//QQG/wP/AQAD/QD9/vgAAgH//QIHBgUA9wMCAAD7AP/9BfwB/wUAAAIHAAPpAgAEBfoEAv8A/wABAQACAQL7AQP+/wH1AQMCAv39AwYAAQD5/v8BAPv/Af8B/vwBA/4E/gL+/v8DBAL/9f///gEAAv36CP8GAf/+/AH+/wH8AgQA/vwDAgAA/gACBv//AP0S/gIDAP/8/wkABf4jAgAD/AT8BQL9/gD4Agn9Bf77+wT9/gABAwECBQEBBfgC/wYD+f79/wEBAgEK+wEB/AH8Av0LAwT+/QEA/QL7AP77E/z/+QL9AfsEAf77AX8BAP8AAf8B/wMD/v37/gUFAgIB/v0AAAL+//sE/v8C//0F/QP9AfkE/f0HAQQB+v0A/gIFA/vwBAAAAv0A/wgDAQEAAwI="]);

/** 达到 CLEAR 直接显示，介于两者之间的列为「可能相关」，低于 MAYBE 的不返回。 */
export const CLEAR = 0.032, MAYBE = 0.018;
/** 有的词和什么图片都像，扣掉它在普通照片上得分的四分之一。 */
const BIAS = 0.25;

/** 查询向量 → 用来和图片向量相乘的方向，以及要扣掉的固定值。 */
export function direction(query: Float32Array) {
  const vector = query.map((v, i) => v - GENERIC[i]);
  return { vector, offset: BIAS * vector.reduce((sum, v, i) => sum + v * TYPICAL[i], 0) };
}

/** 两张图片的相似程度：扣掉「普通照片」的共同部分后再比较。直接比较时发票和风景照也有五成相似，扣掉后只有两三成。 */
export const ALIKE = 0.6, LIKELY = 0.5;
const TYPICAL_SIZE = TYPICAL.reduce((sum, v) => sum + v * v, 0);
/** 返回 (与参考图的点积, 与 TYPICAL 的点积) → 相似程度；传入的都是单位向量的点积。 */
export function likeness(reference: Float32Array) {
  const shared = reference.reduce((sum, v, i) => sum + v * TYPICAL[i], 0), size = Math.sqrt(Math.max(1e-6, 1 - 2 * shared + TYPICAL_SIZE));
  return (dot: number, typical: number) => (dot - shared - typical + TYPICAL_SIZE) / (size * Math.sqrt(Math.max(1e-6, 1 - 2 * typical + TYPICAL_SIZE)));
}
export { TYPICAL };
