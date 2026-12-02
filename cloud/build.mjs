import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { exercises } from '../catalog.js';

const read = name => readFile(new URL(name, import.meta.url), 'utf8');
const [apiSource, practiceSource, routeSource, html, script, styles] = await Promise.all([
  read('worker.mjs'), read('practice-api.mjs'), read('route.mjs'), read('teacher.html'), read('teacher.js'), read('teacher.css')
]);
if (!apiSource.includes('export default {') || !practiceSource.includes('export const practiceApi')) throw new Error('未找到收听或练习服务入口。');
const ownerFiles = ['index.html','styles.css','app.js','recorder.js','storage.js','sharing.js','practice-sync.js'];
const ownerAssets = Object.fromEntries(await Promise.all(ownerFiles.map(async name => [name,await read(`../${name}`)])));
ownerAssets['catalog.js'] = 'export const exercises = [];';
const privateCatalog = exercises.map(({id,name,audioName,duration}) => ({id,name,audioName,duration}));
const output = new URL('dist/server/', import.meta.url);
await mkdir(output, {recursive:true});
const worker = [
  apiSource.replace('export default {','const api = {'),
  practiceSource.replace('export const practiceApi','const practiceApi').replace('export default practiceApi;',''),
  `const teacherAssets = ${JSON.stringify({html,script,styles})};`,
  `const ownerAssets = ${JSON.stringify(ownerAssets)};`,
  `const privateCatalog = ${JSON.stringify(privateCatalog)};`,
  routeSource
].join('\n');
await writeFile(new URL('index.js',output),worker,'utf8');
console.log('练习和收听服务入口已生成：cloud/dist/server/index.js');
