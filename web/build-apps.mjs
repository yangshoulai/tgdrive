import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { build, transform } from 'esbuild';
import { rollup } from 'rollup';
import { markUrl as favicon } from './src/brand-mark.js';
const root=path.dirname(fileURLToPath(import.meta.url));
const previewAssets={};
/** 写出构建结果。文件名都带内容哈希，已存在的不重写，保留原来的预压缩文件。 */
const current=new Set();
const hashed=/-(?:[0-9a-f]{8}|[0-9a-f]{12}|[0-9A-Z]{8})\.(?:js|css|png)(?:\.br|\.gz)?$/;
function writeFile(file,contents) {
 current.add(file);
 if(!fs.existsSync(file)) fs.writeFileSync(file,contents);
}
// 按需加载的引擎（预览、助手输入框、二维码）用 esbuild 打包，主应用在下面用 Rollup 分块。
if(!process.argv[2] || process.argv[2]==='user') {
 const dist=path.join(root,'dist');fs.mkdirSync(dist,{recursive:true});
 // 引擎之间共用的依赖（CodeMirror、DOMPurify 等）只打包一份：先打开文本预览再打开文件助手时不重复下载。
 const engines={text:'preview-text',media:'preview-media',composer:'composer',pdf:'preview-pdf',book:'preview-book',qr:'qr-code'};
 // ArtPlayer 把全屏监听直接加在 document 上，销毁时不移除，整个播放器都被它留在内存里；改用它自己会随销毁清理的 proxy。
 const artplayerCleanup={name:'artplayer-cleanup',setup({onLoad}) {
  onLoad({filter:/[\\/]artplayer[\\/]dist[\\/]artplayer\.mjs$/},({path:file})=>{
   let contents=fs.readFileSync(file,'utf8');
   for(const [event,callback] of [['change','() => {'],['error','(event) => {']]) {
    const parts=contents.split(`screenfull.on("${event}", ${callback}`);
    if(parts.length!==2) throw Error('ArtPlayer 的全屏监听写法已变化，请重新确认销毁时是否移除（build-apps.mjs 的 artplayerCleanup）');
    contents=parts.join(`art2.proxy(document, eventNameMap.${event}, ${callback}`);
   }
   // 倍速按原值显示：自带的写法四舍五入到一位小数，0.75 与 1.25 会变成 0.8、1.3。
   for(const name of ['item','value']) {
    const parts=contents.split(`: ${name}.toFixed(1)`);
    if(parts.length!==2) throw Error('ArtPlayer 的倍速文字写法已变化，请重新确认（build-apps.mjs 的 artplayerCleanup）');
    contents=parts.join(`: ${name} + "×"`);
   }
   return {contents,loader:'js'};
  });
 }};
 const result=await build({plugins:[artplayerCleanup],entryPoints:Object.fromEntries(Object.values(engines).map(base=>[base,path.join(root,`src/${base}-engine.ts`)])),
  bundle:true,splitting:true,write:false,metafile:true,format:'esm',outdir:dist,minify:true,target:'es2022',legalComments:'inline',
  entryNames:'[name]-[hash]',chunkNames:'engine-[hash]'});
 // 入口改用 12 位十六进制哈希命名：1.0.0-beta.73 及更早的桌面外壳只认这种名字，认得的才会留在本机重复使用。
 const entryNames={};
 for(const [name,output] of Object.entries(result.metafile.outputs)) for(const file of output.entryPoint?[name,output.cssBundle].filter(Boolean):[]) {
  const base=path.basename(file);const contents=result.outputFiles.find(item=>path.basename(item.path)===base).contents;
  entryNames[base]=base.replace(/-[0-9A-Z]{8}(?=\.)/,`-${crypto.createHash('sha256').update(contents).digest('hex').slice(0,12)}`);
 }
 for(const file of result.outputFiles) writeFile(path.join(dist,entryNames[path.basename(file.path)]??path.basename(file.path)),file.contents);
 for(const [kind,base] of Object.entries(engines)) {
  const [name,output]=Object.entries(result.metafile.outputs).find(([,item])=>item.entryPoint?.endsWith(`src/${base}-engine.ts`));
  previewAssets[kind]={js:`/${entryNames[path.basename(name)]}`,...(output.cssBundle?{css:`/${entryNames[path.basename(output.cssBundle)]}`}:{})};
 }
 // PDF：pdf.js 的 Worker 与字符映射、标准字体、解码器按版本放在 dist/pdfjs/<版本>/，引擎按需加载时才请求。
 {
  const source=path.join(root,'node_modules/pdfjs-dist');const version=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8')).version;
  const target=path.join(dist,'pdfjs',version);
  for(const folder of ['cmaps','standard_fonts','wasm','iccs']) if(fs.existsSync(path.join(source,folder))) fs.cpSync(path.join(source,folder),path.join(target,folder),{recursive:true});
  fs.copyFileSync(path.join(source,'build/pdf.worker.min.mjs'),path.join(target,'pdf.worker.js'));
  previewAssets.pdf={...previewAssets.pdf,worker:`/pdfjs/${version}/pdf.worker.js`,base:`/pdfjs/${version}/`};
 }
 // HEIC：libheif 的 WebAssembly 在 Worker 里解码；wasm 按版本放在 dist/heif/<版本>/，第一次打开 HEIC 时才下载。
 {
  const source=path.join(root,'node_modules/libheif-js');const version=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8')).version;
  fs.mkdirSync(path.join(dist,'heif',version),{recursive:true});
  fs.copyFileSync(path.join(source,'libheif-wasm/libheif.wasm'),path.join(dist,'heif',version,'libheif.wasm'));
  const result=await build({entryPoints:[path.join(root,'src/heif-worker.ts')],bundle:true,write:false,outfile:path.join(dist,'heif-worker.js'),format:'iife',minify:true,target:'es2022',
   legalComments:'inline',platform:'browser',define:{'process':'undefined','__filename':'undefined'},external:['fs','path','crypto']});
  const contents=result.outputFiles[0].contents;const name=`heif-worker-${crypto.createHash('sha256').update(contents).digest('hex').slice(0,12)}.js`;
  fs.writeFileSync(path.join(dist,name),contents);
  previewAssets.heif={worker:`/${name}`,wasm:`/heif/${version}/libheif.wasm`};
 }
 // 浏览器本地缓存的 Service Worker（docs/client-cache-design.md）：地址固定为 /sw.js（作用域 /），服务端按 no-cache 返回。
 const worker=await build({entryPoints:[path.join(root,'src/sw/cache-worker.ts')],bundle:true,write:false,outfile:path.join(dist,'sw.js'),format:'iife',minify:true,target:'es2022'});
 fs.writeFileSync(path.join(dist,'sw.js'),worker.outputFiles[0].contents);
 const licenses=[];const seen=new Set();
 function collectLicense(name) {
  if(seen.has(name)) return;seen.add(name);
  const directory=path.join(root,'node_modules',name);const manifestPath=path.join(directory,'package.json');
  if(!fs.existsSync(manifestPath)) return;
  const manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
  for(const file of fs.readdirSync(directory).filter(file=>/^licen[cs]e(?:\.|$)/i.test(file))) {
   if(fs.statSync(path.join(directory,file)).isFile()) licenses.push(`${name} ${manifest.version}\n${fs.readFileSync(path.join(directory,file),'utf8')}`);
  }
  for(const dependency of Object.keys(manifest.dependencies||{})) collectLicense(dependency);
 }
 for(const name of ['artplayer','codemirror','@codemirror/legacy-modes','markdown-it','dompurify','pdfjs-dist','js-yaml','fflate','libheif-js']) collectLicense(name);
 // qrcode-generator 的 npm 包只在源码头部声明 MIT，随构建产物附上完整许可。
 const qrPackage=JSON.parse(fs.readFileSync(path.join(root,'node_modules/qrcode-generator/package.json'),'utf8'));
 licenses.push(`${qrPackage.name} ${qrPackage.version}\n${fs.readFileSync(path.join(root,'assets/qrcode-generator.LICENSE.txt'),'utf8')}`);
 fs.writeFileSync(path.join(dist,'preview-licenses.txt'),licenses.join('\n\n'));
}
const configs={
 // 整个站点是同一个应用，包含文件空间、按角色显示的系统管理与完整的公开文档。
 user:{entry:'user',exportName:'App',outputDir:'',assetPrefix:'/'},
 // 脚本内嵌的安全解锁页：独立入口，不初始化网页登录会话，不依赖第三方 Cookie。
 private:{entry:'grabber-private',exportName:'App',outputDir:'grabber',assetPrefix:'/grabber/'},
 // 桌面端界面（docs/desktop-client-design.md §7.5）：只在 Electron 应用里经 https://tessera.localhost/desktop/ 加载。
 // 样式先拼网页样式（复用的网页组件需要），再拼 src/desktop/styles/（桌面令牌与骨架，层叠在后）。
 desktop:{entry:'desktop/main',exportName:'App',outputDir:'desktop',assetPrefix:'/desktop/',extraStyles:'src/desktop/styles',title:'Tessera'},
};
// React 只发布 CommonJS：先用 esbuild 转成一份 ESM，三个入口共用同一个运行时。
const reactModules={};
{
 const names={react:['Children','Component','Fragment','PureComponent','Suspense','cloneElement','createContext','createElement','createRef','forwardRef','isValidElement','lazy','memo','startTransition','useCallback','useContext','useDebugValue','useDeferredValue','useEffect','useId','useImperativeHandle','useInsertionEffect','useLayoutEffect','useMemo','useReducer','useRef','useState','useSyncExternalStore','useTransition','version'],
  'react-dom':['createPortal','flushSync'],'react-dom/client':['createRoot'],'react/jsx-runtime':['Fragment','jsx','jsxs']};
 const contents=Object.keys(names).map((name,index)=>`import * as m${index} from ${JSON.stringify(name)};`).join('')+`export default [${Object.keys(names).map((_,index)=>`m${index}`)}];`;
 const result=await build({stdin:{contents,resolveDir:root,loader:'js'},bundle:true,write:false,format:'esm',target:'es2022',define:{'process.env.NODE_ENV':'"production"'},legalComments:'none'});
 reactModules['tessera:react']=result.outputFiles[0].text;
 Object.entries(names).forEach(([name,exports],index)=>{ reactModules[name]=`import all from "tessera:react";const m=all[${index}];export default m;${exports.map(item=>`export const ${item}=m.${item};`).join('')}`; });
}
// 单一站点：全部产物都在 dist/，由同一个服务进程托管；不带参数时全部构建。
for(const app of process.argv[2] ? [process.argv[2]] : ['user','private','desktop']) {
 const config=configs[app];
 if(!config) throw Error('未知应用');
 const dist=path.join(root,'dist',config.outputDir);fs.mkdirSync(dist,{recursive:true});
 // 入口只负责挂载；预览资源清单作为第一个模块执行，后面的模块随时可读。
 // 主应用用 Rollup 分块（主包已有的模块不会再拆成单独文件，首屏请求少），转译与压缩仍交给 esbuild。
 const entry='\0entry.js', assets='\0preview-assets.js';
 const bundle=await rollup({
  input:entry,logLevel:'warn',
  onwarn(warning,warn) { if(!['MODULE_LEVEL_DIRECTIVE','CIRCULAR_DEPENDENCY'].includes(warning.code)) warn(warning); },
  plugins:[{
   name:'tessera',
   resolveId(source,importer) {
    if(source===entry||source===assets) return source;
    if(source.startsWith('.')) {
     const base=path.resolve(importer===entry?path.join(root,'src'):path.dirname(importer),source);
     return [base,`${base}.tsx`,`${base}.ts`].find(file=>fs.existsSync(file)&&fs.statSync(file).isFile())??null;
    }
    // 主应用只用 React 一个运行时依赖，指向 esbuild 预先转成 ESM 的那一份（见 reactBundle）。
    return source in reactModules?`\0react:${source}`:null;
   },
   async load(id) {
    // 预览资源清单作为第一个模块执行，后面的模块随时可读。
    if(id===assets) return `window.tesseraPreviewAssets=${JSON.stringify(previewAssets)};`;
    if(id===entry) return `import ${JSON.stringify(assets)};import {createElement} from "react";import {createRoot} from "react-dom/client";import {${config.exportName}} from "./${config.entry}";createRoot(document.getElementById("root")).render(createElement(${config.exportName}));`;
    if(id.startsWith('\0react:')) return reactModules[id.slice(7)];
    if(/\.tsx?$/.test(id)) return (await transform(fs.readFileSync(id,'utf8'),{loader:id.endsWith('x')?'tsx':'ts',jsx:'automatic',target:'es2022',sourcefile:id})).code;
    return null;
   },
   async renderChunk(code) { return {code:(await transform(code,{loader:'js',format:'esm',minify:true,target:'es2022',legalComments:'none'})).code,map:null}; },
  }],
 });
 const {output}=await bundle.generate({format:'es',entryFileNames:'app-[hash:12].js',chunkFileNames:'chunk-[name]-[hash:12].js',hashCharacters:'hex',experimentalMinChunkSize:8000,generatedCode:'es2015'});
 await bundle.close();
 for(const old of fs.readdirSync(dist)) if(/^app-[^.]+\.(js|css)(\.br|\.gz)?$/.test(old)) fs.unlinkSync(path.join(dist,old));
 for(const chunk of output) writeFile(path.join(dist,chunk.fileName),chunk.code);
 const main=output.find(chunk=>chunk.isEntry);
 // 首屏需要的全部静态分块：写进 modulepreload，浏览器一次并行下载，不必逐层发现。
 const chunks=Object.fromEntries(output.map(chunk=>[chunk.fileName,chunk]));const staticChunks=[];
 const closure=(start,list=[])=>{ for(const queue=[start];queue.length;) for(const name of chunks[queue.pop()].imports) if(!list.includes(name)) { list.push(name);queue.push(name); } return list; };
 closure(main.fileName,staticChunks);
 const scripts=prefix=>staticChunks.map(name=>`<link rel="modulepreload" href="${prefix}${name}">`).join('')+`<script type="module" src="${prefix}${main.fileName}"></script>`;
 // 样式按领域拆在 src/styles/ 下，按文件名顺序拼接成一个样式表（编号决定层叠顺序：令牌在最前，新增页面放在末尾）。
 const readStyles=dir=>fs.readdirSync(dir).filter(name=>name.endsWith('.css')).sort().map(name=>fs.readFileSync(path.join(dir,name),'utf8')).join('');
 const css=(await transform(readStyles(path.join(root,'src/styles'))+(config.extraStyles?readStyles(path.join(root,config.extraStyles)):''),{loader:'css',minify:true,target:'esnext'})).code;
 const hash=crypto.createHash('sha256').update(css).digest('hex').slice(0,12);
 fs.writeFileSync(path.join(dist,`app-${hash}.css`),css);
 const kb=size=>Math.round(size/1024);
 console.log(`${app}：首屏脚本 ${kb([main.fileName,...staticChunks].reduce((sum,name)=>sum+chunks[name].code.length,0))} KB（${staticChunks.length+1} 个文件），样式 ${kb(css.length)} KB，按需分块 ${output.length-staticChunks.length-1} 个`);
 if(process.env.ANALYZE) for(const name of [main.fileName,...staticChunks]) console.log(name+'\n'+Object.entries(chunks[name].modules).map(([id,item])=>[item.renderedLength,path.relative(root,id)]).sort((a,b)=>b[0]-a[0]).slice(0,45).map(([size,id])=>`${String(kb(size)).padStart(5)} KB ${id}`).join('\n'));
 // 外观主题在首帧前应用（CSP 不允许内联脚本，所以单独成文件放在 head）；存储键与解析规则需和 src/theme.ts 一致。
 const colorThemes=['brand','white','lapis','teal','sand','iris','rosewood','osmanthus'];
 const themeInit=`(()=>{let mode,color;try{mode=localStorage.getItem("tessera-theme");color=localStorage.getItem("tessera-color-theme")}catch{}const {dataset}=document.documentElement;dataset.theme=mode==="dark"||(mode!=="light"&&matchMedia("(prefers-color-scheme: dark)").matches)?"dark":"light";dataset.colorTheme=${JSON.stringify(colorThemes)}.includes(color)?color:"brand";if(dataset.theme==="dark")document.querySelector('meta[name="theme-color"]')?.setAttribute("content","#141820")})();`;
 const themeHash=crypto.createHash('sha256').update(themeInit).digest('hex').slice(0,12);
 for(const old of fs.readdirSync(dist)) if(/^theme-[0-9a-f]+\.js$/.test(old)) fs.unlinkSync(path.join(dist,old));
 fs.writeFileSync(path.join(dist,`theme-${themeHash}.js`),themeInit);
 const prefix=config.assetPrefix;
 // 品牌名、标语与说明直接读取 src/brand.ts（唯一来源）；图标是内联 SVG，不依赖任何外部资源。
 const brandSource=fs.readFileSync(path.join(root,'src/brand.ts'),'utf8');
 const brandText=name=>{const match=brandSource.match(new RegExp(`export const ${name} = "([^"]+)";`));if(!match)throw new Error(`src/brand.ts 缺少 ${name}`);return match[1].replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');};
 const title=brandText('BRAND'), tagline=brandText('TAGLINE'), description=brandText('STORY');
 const socialImage=fs.readFileSync(path.join(root,'assets/social-card.png'));
 const socialHash=crypto.createHash('sha256').update(socialImage).digest('hex').slice(0,12);
 const socialPath=`${prefix}social-card-${socialHash}.png`;
 fs.writeFileSync(path.join(dist,`social-card-${socialHash}.png`),socialImage);
 // 部署地址由服务端在返回 HTML 时补全，Telegram 等爬虫无需运行 JavaScript。
 const socialMeta=`<meta name="description" content="${description}"><meta property="og:type" content="website"><meta property="og:site_name" content="${title}"><meta property="og:title" content="${title} · ${tagline}"><meta property="og:description" content="${description}"><meta property="og:locale" content="zh_CN"><meta property="og:url" content="/"><meta property="og:image" content="${socialPath}"><meta property="og:image:type" content="image/png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="${title}：${tagline}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${title} · ${tagline}"><meta name="twitter:description" content="${description}"><meta name="twitter:image" content="${socialPath}"><meta name="twitter:image:alt" content="${title}：${tagline}">`;
 if(app==='desktop') {
  // 每种窗口的界面是一个按需分块：和入口脚本同时下载，不必等入口执行后再一层层发现（服务器较远时每层多一次往返）。
  const windowChunks=()=>{
   const of=module=>{const chunk=output.find(item=>item.moduleIds.includes(path.join(root,'src/desktop',module)));if(!chunk)throw Error(`桌面窗口没有对应的分块：${module}`);return [chunk.fileName,...closure(chunk.fileName)].filter(name=>name!==main.fileName&&!staticChunks.includes(name));};
   const file=of('file-preview-window.tsx'),player=of('player.tsx');
   return {'':of('shell.tsx'),video:of('video.tsx'),image:file,document:file,music:player,mini:player,settings:of('settings.tsx')};
  };
  // 桌面端：外观由应用外壳（preload）决定，首帧前由 desktop-init 脚本写入 data-theme／data-platform；不需要链接预览信息。
  const init=`(()=>{const d=document.documentElement.dataset,n=window.tesseraDesktop;d.platform=n?.platform==="darwin"?"mac":n?.platform==="win32"?"win":"other";d.theme=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";d.shell=n?"desktop":"browser";
   const load=${JSON.stringify(windowChunks())};for(const name of load[new URLSearchParams(location.search).get("window")??""]??[]){const link=document.createElement("link");link.rel="modulepreload";link.href=${JSON.stringify(prefix)}+name;document.head.append(link)}})();`;
  const initHash=crypto.createHash('sha256').update(init).digest('hex').slice(0,12);
  for(const old of fs.readdirSync(dist)) if(/^desktop-init-[0-9a-f]+\.js$/.test(old)) fs.unlinkSync(path.join(dist,old));
  fs.writeFileSync(path.join(dist,`desktop-init-${initHash}.js`),init);
  fs.writeFileSync(path.join(dist,'index.html'),`<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="icon" type="image/svg+xml" href="${favicon}"><script src="${prefix}desktop-init-${initHash}.js"></script><link rel="stylesheet" href="${prefix}app-${hash}.css">${scripts(prefix)}</head><body><div id="root"></div></body></html>`);
 } else fs.writeFileSync(path.join(dist,'index.html'),`<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>${socialMeta}<meta name="theme-color" content="#f2f5fa"><link rel="icon" type="image/svg+xml" href="${favicon}"><script src="${prefix}theme-${themeHash}.js"></script><link rel="stylesheet" href="${prefix}app-${hash}.css">${scripts(prefix)}</head><body><div id="root"></div></body></html>`);
 // 预压缩：服务端按 Accept-Encoding 直接返回 .br／.gz（static.py），不在请求时压缩。index.html 由服务端改写，不预压缩。
 const compressible=/\.(js|mjs|css|wasm|json|svg|txt)$/;
 (function compress(folder) {
  for(const name of fs.readdirSync(folder)) {
   const file=path.join(folder,name);const stat=fs.statSync(file);
   if(stat.isDirectory()) { compress(file); continue; }
   if(/\.(br|gz)$/.test(name)) { if(!fs.existsSync(file.slice(0,-3))) fs.unlinkSync(file); continue; }
   if(!compressible.test(name)||stat.size<1024) continue;
   // 文件名带内容哈希或位于版本目录（pdfjs/<版本>/ 等）的只压缩一次；其余（sw.js、react.js 等）按修改时间判断。
   const fresh=suffix=>fs.existsSync(file+suffix)&&(hashed.test(name)||/[\\/]\d+\.\d+\.\d+[\\/]/.test(file)||fs.statSync(file+suffix).mtimeMs>=stat.mtimeMs);
   if(fresh('.br')&&fresh('.gz')) continue;
   const data=fs.readFileSync(file);
   fs.writeFileSync(file+'.br',zlib.brotliCompressSync(data,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:11,[zlib.constants.BROTLI_PARAM_SIZE_HINT]:data.length}}));
   fs.writeFileSync(file+'.gz',zlib.gzipSync(data,{level:9}));
  }
 })(dist);
}
// 旧分块保留两周，已打开的旧页面仍能按原地址加载；更早的构建产物清掉，本机反复构建不会无限增长。
{
 const limit=Date.now()-14*86400_000;
 for(const folder of ['','desktop','grabber'].map(name=>path.join(root,'dist',name))) for(const name of fs.existsSync(folder)?fs.readdirSync(folder):[]) {
  const file=path.join(folder,name);
  if(hashed.test(name)&&!/^(?:theme|desktop-init|app)-/.test(name)&&!current.has(file.replace(/\.(?:br|gz)$/,''))&&fs.statSync(file).mtimeMs<limit) fs.unlinkSync(file);
 }
}
