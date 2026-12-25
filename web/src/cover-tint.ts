/** 没有封面的歌曲、专辑与歌单共用的底色 */



/** 没有封面时的色调：按文件名固定选一种图表色（--series-1…6），同一首歌每次一样，不同歌曲各不相同。 */
export function coverTint(name: string) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `var(--series-${hash % 6 + 1})`;
}
