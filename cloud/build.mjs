import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { exercises } from '../catalog.js';
import { mobileTracks } from '../mobile-tracks.js';

const read = name => readFile(new URL(name, import.meta.url), 'utf8');
const [apiSource, practiceSource, routeSource, html, script, styles] = await Promise.all([
  read('worker.mjs'), read('practice-api.mjs'), read('route.mjs'), read('teacher.html'), read('teacher.js'), read('teacher.css')
]);
if (!apiSource.includes('export default {') || !practiceSource.includes('export const practiceApi')) throw new Error('未找到收听或练习服务入口。');
const ownerFiles = ['index.html','styles.css','app.js','recorder.js','storage.js','sharing.js','practice-sync.js'];
const ownerAssets = Object.fromEntries(await Promise.all(ownerFiles.map(async name => [name,await read(`../${name}`)])));
ownerAssets['catalog.js'] = 'export const exercises = [];';
const privateCatalog = exercises.map(({id,name,audioName,duration}) => ({id,name,audioName,duration}));

function defineClientModule(name,source) {
  if (/^import\s/m.test(source)) throw new Error(`需要更新 ${name} 的页面构建方式。`);
  const exported = [...source.matchAll(/^export (?:async )?(?:function|const|class) (\w+)/gm)].map(match=>match[1]);
  return `const ${name} = (() => {\n${source.replace(/^export /gm,'')}\nreturn {${exported.join(',')}};\n})();`;
}

const clientModuleNames = {'storage.js':'clientStorage','catalog.js':'clientCatalog','recorder.js':'clientRecorder','sharing.js':'clientSharing','practice-sync.js':'clientSync'};
const clientModules = Object.entries(clientModuleNames).map(([file,name])=>defineClientModule(name,ownerAssets[file]));
const clientEntry = ownerAssets['app.js'].replace(/^import (.+) from '\.\/([\w.-]+)';$/gm,(_original,bindings,file)=>{
  const module = clientModuleNames[file];
  if (!module) throw new Error(`页面入口引用了未知模块 ${file}。`);
  if (bindings.startsWith('* as ')) return `const ${bindings.slice(5)} = ${module};`;
  return `const ${bindings.replace(/\s+as\s+/g,': ')} = ${module};`;
});
if (/^import\s/m.test(clientEntry)) throw new Error('页面入口仍含外部导入。');

function embedPage(page,css,js,stylesheet,scriptFile) {
  const inline = js.replace(/\r\n?/g,'\n').replace(/<\/script/gi,'<\\/script');
  const cssText = css.replace(/\r\n?/g,'\n');
  const sha = data => `sha256-${createHash('sha256').update(data).digest('base64')}`;
  const originalScript = `<script type="module" src="${scriptFile}"></script>`;
  const originalStylesheet = `<link rel="stylesheet" href="${stylesheet}">`;
  if (!page.includes(originalScript) || !page.includes(originalStylesheet)) throw new Error('未找到 HTML 的脚本或样式入口。');
  return {
    html:page.replace(originalStylesheet,()=>`<style>${cssText}</style>`).replace(originalScript,()=>`<script type="module">${inline}</script>`),
    scriptHash:sha(inline),styleHash:sha(cssText)
  };
}

const practicePage = embedPage(ownerAssets['index.html'],ownerAssets['styles.css'],[...clientModules,clientEntry].join('\n'),'styles.css','app.js');
const teacherPage = embedPage(html,styles,script,'/teacher.css','/teacher.js');
const output = new URL('dist/server/', import.meta.url);
await mkdir(output, {recursive:true});
const worker = [
  apiSource.replace('export default {','const api = {'),
  practiceSource.replace('export const practiceApi','const practiceApi').replace('export default practiceApi;',''),
  `const teacherAssets = ${JSON.stringify({html,script,styles})};`,
  `const ownerAssets = ${JSON.stringify(ownerAssets)};`,
  `const embeddedPages = ${JSON.stringify({practicePage,teacherPage})};`,
  `const privateCatalog = ${JSON.stringify(privateCatalog)};`,
  `const privateMobileTracks = ${JSON.stringify(mobileTracks)};`,
  routeSource
].join('\n');
await writeFile(new URL('index.js',output),worker,'utf8');
console.log('练习和收听服务入口已生成：cloud/dist/server/index.js');
