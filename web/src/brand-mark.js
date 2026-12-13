// Tessera 的标志母版。界面、浏览器标签和桌面资源共用坐标，避免多份瓦片在小尺寸上对不齐。
export const base = "M50 0C68 0 78 0 85.5 4.1A25 25 0 0 1 95.9 14.5C100 22 100 32 100 50S100 78 95.9 85.5A25 25 0 0 1 85.5 95.9C78 100 68 100 50 100S22 100 14.5 95.9A25 25 0 0 1 4.1 85.5C0 78 0 68 0 50S0 22 4.1 14.5A25 25 0 0 1 14.5 4.1C22 0 32 0 50 0Z";
export const tiles = [
  "M15 32C15 21.5 21.5 15 32 15H39C44.3 15 47 17.8 47 23V43Q47 47 43 47H23C17.8 47 15 44.3 15 39Z",
  "M15 61C15 55.8 17.8 53 23 53H43Q47 53 47 57V77C47 82.2 44.3 85 39 85H32C21.5 85 15 78.5 15 68Z",
  "M53 57Q53 53 57 53H77C82.2 53 85 55.8 85 61V68C85 78.5 78.5 85 68 85H61C55.8 85 53 82.2 53 77Z",
];
// 纸飞机左翼与下翼之间留出折痕，在小尺寸下也保留朝向。
export const plane = "M57.3 21.2 75.3 16.3C80.8 14.8 85.2 19.2 83.7 24.7L78.8 42.7C77.7 46.8 72.1 47.2 70.1 43.6L66.6 37.1Q65.4 35 62.9 33.4L56.4 29.9C52.8 27.9 53.2 22.3 57.3 21.2Z";
export const wing = "M57.3 21.2 75.3 16.3C78 15.6 80.5 16.3 82 18L65 35Q64 34 62.9 33.4L56.4 29.9C52.8 27.9 53.2 22.3 57.3 21.2Z";
export const fold = "M65 35 77 23 66.8 37.4Z";

export const markArt = `<defs>
  <linearGradient id="sea" x1=".08" y1="0" x2=".83" y2="1">
    <stop stop-color="#49BCD2"/><stop offset=".45" stop-color="#387EE5"/><stop offset="1" stop-color="#444DB8"/>
  </linearGradient>
  <radialGradient id="light" cx=".16" cy="0" r=".85">
    <stop stop-color="#A3F9EE" stop-opacity=".35"/><stop offset="1" stop-color="#BCEAFF" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="pearl" x2=".34" y2="1">
    <stop stop-color="#FFFFFF"/><stop offset="1" stop-color="#E2F3FF"/>
  </linearGradient>
  <linearGradient id="mint" x1=".18" x2=".78" y2="1">
    <stop stop-color="#B4F8F0"/><stop offset="1" stop-color="#61DFD7"/>
  </linearGradient>
  <linearGradient id="sky" x2=".84" y2="1">
    <stop stop-color="#CBEBFF"/><stop offset="1" stop-color="#91B9FF"/>
  </linearGradient>
  <linearGradient id="apricot" x1=".5" y1=".1" x2=".65" y2=".9">
    <stop stop-color="#FFEDB2"/><stop offset="1" stop-color="#FFAE63"/>
  </linearGradient>
</defs>
<path fill="url(#sea)" d="${base}"/>
<path fill="url(#light)" d="${base}"/>
<path d="${base}" transform="translate(.6 .6) scale(.988)" fill="none" stroke="#fff" stroke-opacity=".18" stroke-width="1.2"/>
<g fill="#123C91" opacity=".16" transform="translate(0 1.5)"><path d="${tiles.join(" ")} ${plane}"/></g>
${tiles.map((d, i) => `<path d="${d}" fill="url(#${["pearl", "mint", "sky"][i]})"/>`).join("\n")}
<path fill="url(#apricot)" d="${plane}"/>
<path fill="#FFF3CE" d="${wing}"/>
<path fill="#DB783A" opacity=".65" d="${fold}"/>`;

export const markSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="128" height="128" role="img" aria-label="Tessera">
${markArt}
</svg>`;
export const markUrl = "data:image/svg+xml," + encodeURIComponent(markSvg);
