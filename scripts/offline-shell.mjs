/** Build a static-only, versioned offline shell. No runtime response is cached. */
import {createHash} from 'node:crypto';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export const shellWorkerName='payroll-app-sw.js';
const shellFile=rel=>/^(?:index\.html|[a-z][a-z0-9-]*\.js|styles\/[a-z0-9-]+\.css|manifest\.webmanifest|release-notes\.json|favicon\.(?:ico|svg)|apple-touch-icon\.png|icon-(?:192|512)\.png|vendor\/msal\/msal-browser\.bundle\.js)$/i.test(rel)&&rel!==shellWorkerName;
function files(dir,prefix=''){
 return readdirSync(dir,{withFileTypes:true}).flatMap(ent=>{
  const rel=prefix+ent.name;
  return ent.isDirectory()?files(path.join(dir,ent.name),rel+'/'):ent.isFile()?[rel]:[];
 });
}
// Generated from the actual static build, independently checked by audit-dist.
export function offlineShellSource(dist,paths=files(dist)){
 // Name the public checksum explicitly, rather than pairing a filename
 // (which can contain arbitrary chunk-hash letters) with an unlabeled digest.
 const entries=paths.filter(shellFile).sort().map(rel=>({path:rel,sha256:digest(readFileSync(path.join(dist,rel)))}));
 if(!entries.some(entry=>entry.path==='index.html')||!entries.some(entry=>entry.path==='main.js'))throw new Error('オフライン起動に必要なアプリ本体がありません。');
 const manifest=JSON.stringify(entries);
 const code=`/* Generated static Payroll shell. No Graph, PDF or authentication response caching. */
const entries=${manifest};
const root=new URL(self.registration.scope);
const prefix='payroll-static-shell-v1:'+root.pathname+':';
const name=prefix+"h__PAYROLL_BUILD_HASH__";
const assets=new Map(entries.map(({path,sha256})=>[new URL(path,root).href,sha256]));
const home=new URL('index.html',root).href;
async function verified(url,hash){
 const response=await fetch(url,{cache:'reload',credentials:'omit',redirect:'error'});
 if(!response.ok||response.type==='opaque'||response.url!==url)throw new Error('Static asset unavailable');
 const bytes=await response.clone().arrayBuffer();
 const actual=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
 if(actual!==hash)throw new Error('Static asset version mismatch');
 return response;
}
self.addEventListener('install',event=>event.waitUntil((async()=>{
 const cache=await caches.open(name);
 // Do not activate a partially downloaded or mixed-version release.
 const results=await Promise.allSettled([...assets].map(async([url,hash])=>cache.put(url,await verified(url,hash))));
 if(results.some(result=>result.status==='rejected')){await caches.delete(name);throw new Error('Static shell installation incomplete');}
})()));
// Normal browser lifecycle: no skipWaiting/claim on production updates.
self.addEventListener('activate',event=>event.waitUntil((async()=>{
 for(const key of await caches.keys())if(key.startsWith(prefix)&&key!==name)await caches.delete(key);
})()));
self.addEventListener('fetch',event=>{
 const request=event.request;
 if(request.method!=='GET'||request.headers.has('authorization')||request.headers.has('range'))return;
 const url=new URL(request.url);
 if(url.origin!==root.origin)return;
 let target=url.href;
 // Only canonical app navigation, never an OAuth callback or arbitrary URL.
 if(request.mode==='navigate'){
  if(url.pathname!==root.pathname&&url.pathname!==new URL(home).pathname)return;
  const allowed=['screen','mode','year','fy','bonus','forecast','kind','id','hintYear'];
  if([...url.searchParams].some(([key,value])=>!allowed.includes(key)||value.length>32))return;
  target=home;
 }
 if(!assets.has(target))return;
 event.respondWith((async()=>{
  const cached=await (await caches.open(name)).match(target);
  return cached??await verified(target,assets.get(target));
 })());
});
`;
 return code.replace('__PAYROLL_BUILD_HASH__',digest(code));
}
// Watch-mode builds must not pin stale JavaScript in the development browser.
export const devOfflineShellSource=`self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{
 const prefix='payroll-static-shell-v1:'+new URL(self.registration.scope).pathname+':';
 for(const key of await caches.keys())if(key.startsWith(prefix))await caches.delete(key);
 await self.registration.unregister();
})()));\n`;
export function writeOfflineShell(dist,watchMode=false){
 writeFileSync(path.join(dist,shellWorkerName),watchMode?devOfflineShellSource:offlineShellSource(dist));
}
