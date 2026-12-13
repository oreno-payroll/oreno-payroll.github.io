/** Cloud移行後は旧Service WorkerがIndexedDBへアクセスしないことを確認。 */
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../public/view/pdf-sw.js',import.meta.url),'utf8');
assert.ok(!source.includes('indexedDB'),'閲覧SWが旧IndexedDBを参照してはいけない');
assert.ok(!source.includes('respondWith'),'旧PDF URLを提供してはいけない');
let callback;let unregistered=false;
vm.runInNewContext(source,{
 self:{addEventListener(name,fn){if(name==='activate')callback=fn;},registration:{async unregister(){unregistered=true;}}},
});
assert.equal(typeof callback,'function');
let wait;callback({waitUntil(value){wait=value;}});await wait;
assert.equal(unregistered,true);
console.log('OK: 旧PDF Service Workerの自動解除・IndexedDBアクセス廃止');

// The new PWA shell is unrelated to the retired PDF worker. Execute its actual
// generated code against synthetic static files and CacheStorage, not PDF data.
const {offlineShellSource}=await import('./offline-shell.mjs');
const {mkdtempSync,mkdirSync,writeFileSync,rmSync}=await import('node:fs');
const {tmpdir}=await import('node:os');
const {join}=await import('node:path');
const {webcrypto,createHash}=await import('node:crypto');
const dir=mkdtempSync(join(tmpdir(),'payroll-shell-test-'));
try{
 const fixtures={'index.html':'<html>synthetic static shell</html>','main.js':'export {};','payroll-shared-ENEKEY2B.js':'export const chunk=1;','styles/style.css':'body{}','release-notes.json':'[]','auth/redirect.html':'<html>auth redirect</html>','view/index.html':'<html>pdf viewer</html>','sample.pdf':'not a static app file'};
 for(const [rel,content] of Object.entries(fixtures)){
  mkdirSync(join(dir,rel).replace(/\/[^/]+$/,''),{recursive:true});writeFileSync(join(dir,rel),content);
 }
 const manifest=JSON.parse(offlineShellSource(dir).match(/^const entries=(.*);$/m)[1]);
 assert.deepEqual(manifest.find(entry=>entry.path==='payroll-shared-ENEKEY2B.js'),{path:'payroll-shared-ENEKEY2B.js',sha256:createHash('sha256').update(fixtures['payroll-shared-ENEKEY2B.js']).digest('hex')});
 const scope='https://example.invalid/payroll/',handlers=new Map(),storage=new Map(),network=[];
 let offline=false,corrupt=false;
 const caches={async open(name){if(!storage.has(name))storage.set(name,new Map());const cache=storage.get(name);return {async put(key,value){cache.set(key,value);},async match(key){return cache.get(key)?.clone();}};},async keys(){return [...storage.keys()];},async delete(name){return storage.delete(name);}};
 const setup=()=>vm.runInNewContext(offlineShellSource(dir),{URL,crypto:webcrypto,Uint8Array,caches,
  self:{registration:{scope},addEventListener:(name,fn)=>handlers.set(name,fn)},
  fetch:async(url,options)=>{network.push([url,options]);if(offline)throw Error('offline');const rel=url.slice(scope.length);const response=new Response(corrupt&&rel==='main.js'?'changed':fixtures[rel]);Object.defineProperty(response,'url',{value:url});return response;}});
 const lifecycle=async name=>{let done;handlers.get(name)({waitUntil(value){done=value;}});return done;};
 const request=(url,mode='cors',method='GET',headers={})=>{let result;handlers.get('fetch')({request:{url:new URL(url,scope).href,method,mode,headers:new Headers(headers)},respondWith(value){result=value;}});return result;};
 setup();await lifecycle('install');
 const [cacheName]=await caches.keys();assert.equal(storage.get(cacheName).size,5);
 assert.equal(network.length,5);assert.ok(network.every(([,options])=>options.credentials==='omit'&&options.redirect==='error'));
 storage.set('other-app-cache',new Map());storage.set('payroll-static-shell-v1:/payroll/:old',new Map());await lifecycle('activate');
 assert.ok(storage.has('other-app-cache'));assert.ok(!storage.has('payroll-static-shell-v1:/payroll/:old'));
 offline=true;
 for(const route of ['./','index.html','index.html?screen=main'])assert.equal(await (await request(route,'navigate')).text(),fixtures['index.html']);
 assert.equal(await (await request('main.js')).text(),fixtures['main.js']);
 assert.equal(await (await request('payroll-shared-ENEKEY2B.js')).text(),fixtures['payroll-shared-ENEKEY2B.js']);
 assert.equal(await (await request('release-notes.json')).text(),fixtures['release-notes.json']);
 for(const [url,mode,method,headers] of [
  ['auth/redirect.html','navigate'],['index.html?code=synthetic','navigate'],['view/index.html','navigate'],['sample.pdf'],['main.js?unknown=1'],['https://graph.microsoft.com/v1.0/me'],['main.js','cors','POST'],['main.js','cors','GET',{authorization:'fixture'}],['main.js','cors','GET',{range:'bytes=0-1'}],
 ])assert.equal(request(url,mode,method,headers),undefined,url);
 assert.equal(network.length,5,'offline static display performs no runtime fetch');
 // A mixed-release download cannot become an active cache, nor remove the
 // previous good build or another app's cache.
 offline=false;corrupt=true;writeFileSync(join(dir,'main.js'),'export const revision=2;');setup();
 await assert.rejects(lifecycle('install'),/incomplete/);assert.ok(storage.has(cacheName));assert.equal(storage.size,2);
 console.log('PASS: static-only PWA shell, offline navigation, scope isolation and mixed-build rejection');
}finally{rmSync(dir,{recursive:true,force:true});}
