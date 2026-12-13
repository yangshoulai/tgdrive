// 在仓库根目录运行 npm --prefix desktop run icons。使用项目已有的 Electron 绘制 SVG，无需额外安装字体或图形库。
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const root = path.resolve(__dirname, "../..");
const write = (file, data) => fs.writeFileSync(path.join(root, file), data);
app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "tessera-icons-")));
app.disableHardwareAcceleration();

// ICO 可直接内嵌 PNG。每档独立渲染，避免让系统从同一张大图缩放。
function ico(images) {
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  for (const [index, data] of images.entries()) {
    const entry = 6 + index * 16, size = data.readUInt32BE(16);
    header[entry] = header[entry + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(data.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += data.length;
  }
  return Buffer.concat([header, ...images]);
}

async function render() {
  const { markSvg, markArt, tiles, plane } = await import(pathToFileURL(path.join(root, "web/src/brand-mark.js")).href);
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  await window.loadURL("about:blank");
  async function png(svg, width, height = width) {
    const source = "data:image/svg+xml," + encodeURIComponent(svg);
    const data = await window.webContents.executeJavaScript(`(async () => {
      const img = new Image();
      img.src = ${JSON.stringify(source)};
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = ${width}; canvas.height = ${height};
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL();
    })()`);
    return Buffer.from(data.split(",")[1], "base64");
  }

  // macOS 启动台保留原有 100px 安全边距；菜单栏由系统按明暗外观着色。
  const mac = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
<g transform="translate(100 100) scale(8.24)">${markArt}</g>
</svg>\n`;
  // 单色图标取消底座，三片各占 6px，中缝对齐到两个整像素。
  const template = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="32" height="32">
    <path d="${tiles[0]}" transform="translate(1 1) scale(.1875) translate(-15 -15)"/>
    <path d="${tiles[1]}" transform="translate(1 9) scale(.1875) translate(-15 -53)"/>
    <path d="${tiles[2]}" transform="translate(9 9) scale(.1875) translate(-53 -53)"/>
    <path d="${plane}" transform="translate(9 1) scale(.2) translate(-54 -16)"/>
  </svg>`;
  write("desktop/build/icon.svg", mac);
  write("desktop/build/icon.png", await png(mac, 1024));
  write("desktop/assets/trayTemplate.png", await png(template, 16));
  write("desktop/assets/trayTemplate@2x.png", await png(template, 32));

  const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
  const images = await Promise.all(sizes.map(size => png(markSvg, size)));
  write("desktop/assets/tray-win.ico", ico(images.slice(0, 6)));
  write("desktop/build/icon.ico", ico(images));
  write("docs/logo.svg", markSvg + "\n");

  const card = "web/assets/social-card.svg";
  const svg = fs.readFileSync(path.join(root, card), "utf8");
  const composed = svg.replace(/<!-- mark:start -->[\s\S]*?<!-- mark:end -->/, () => `<!-- mark:start -->\n${markArt}\n<!-- mark:end -->`);
  if (!composed.includes(markArt)) throw new Error("分享卡片缺少标志区域");
  write(card, composed);
  write("web/assets/social-card.png", await png(composed, 1200, 630));
  window.destroy();
}

app.whenReady().then(render).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
