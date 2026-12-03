import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
const source=readFileSync(new URL('../src/ui/spa.ts',import.meta.url),'utf8');
const nav=readFileSync(new URL('../src/ui/navigationParams.ts',import.meta.url),'utf8');
const code=(nav+'\n'+source.slice(source.indexOf('export type PayrollPage'),source.indexOf('type Mount='))).replaceAll('export ','');
let consent=false,dialog=false,confirmations=0;
const navButton={disabled:false},preDisabled={disabled:true},newButton={disabled:false},buttons=[navButton,preDisabled];
const context={URL,URLSearchParams,Event,EventTarget,AbortController,window:{confirm(){confirmations++;return consent;}},document:{querySelector(){return dialog?{}:null;},querySelectorAll(){return buttons;}}};
const {payrollRoute,screenRouteUrl,screenHistoryRoute,homeRouteFor,rememberedHome,ScreenScope}=runInNewContext(stripTypeScriptTypes(code,{mode:'transform'})+'\n;({payrollRoute,screenRouteUrl,screenHistoryRoute,homeRouteFor,rememberedHome,ScreenScope})',context);
const root=new URL('https://example.test/payroll/');
for(const [relative,screen] of [['','main'],['index.html','main'],['index.html?screen=upload','upload'],['index.html?screen=edit#id=1','edit'],['index.html?screen=backup','backup'],['index.html?screen=year-end-assist','year-end-assist'],['upload/',undefined],['edit/index.html',undefined],['backup/index.html',undefined],['year-end-assist/index.html',undefined],['index.html?screen=unknown',undefined],['index.html?screen=edit&screen=backup',undefined],['view/index.html',undefined],['auth/redirect.html',undefined],['../other/index.html',undefined],['https://other.test/payroll/index.html',undefined]])assert.equal(payrollRoute(root,new URL(relative,root)),screen,relative);
const fixed=new URL('index.html',root);
assert.equal(screenRouteUrl(root,new URL('index.html?screen=edit&id=7&unknown=ignored#mode=calendar&year=2026&handoff=never',root)).href,'https://example.test/payroll/index.html?screen=edit&id=7#mode=calendar&year=2026');
assert.equal(screenRouteUrl(root,new URL('index.html?screen=backup#employers',root)).href,'https://example.test/payroll/index.html?screen=backup#employers');
assert.equal(screenHistoryRoute(root,fixed,{payrollRoute:'/payroll/index.html?screen=edit#id=7'}).href,'https://example.test/payroll/index.html?screen=edit#id=7');
for(const route of ['//other.test/payroll/index.html','/other/index.html','/payroll/view/index.html','/payroll/auth/redirect.html'])assert.equal(screenHistoryRoute(root,fixed,{payrollRoute:route}),undefined);
assert.equal(screenHistoryRoute(root,new URL('index.html?screen=upload',root),{payrollRoute:'/payroll/index.html?screen=backup'}),undefined);
const filters='mode=calendar&year=2024&bonus=0&forecast=1&kind=salary';
const home=homeRouteFor(root,new URL('index.html?screen=edit#id=7&hintYear=2023&'+filters,root));
assert.equal(home.href,new URL('index.html#'+filters,root).href);
assert.equal(homeRouteFor(root,new URL('index.html?screen=backup#employers',root),home).href,home.href);
assert.equal(homeRouteFor(root,new URL('index.html?screen=upload',root),home).href,home.href);
assert.equal(homeRouteFor(root,new URL('index.html?screen=edit&id=7&fy=2025',root),home).href,new URL('index.html#fy=2025',root).href);
assert.equal(rememberedHome(root,{payrollHomeRoute:home.pathname+home.hash}).href,home.href);
assert.equal(rememberedHome(root,{payrollHomeRoute:'/payroll/index.html?screen=edit#id=7'}),undefined);
assert.equal(rememberedHome(root,{payrollHomeRoute:'//other.test/payroll/index.html'}),undefined);
assert.match(source,/void this\.go\(this\.destination\(url,page\),page,false,true\)/,'operation completion uses the same home route as header navigation');
const scope=new ScreenScope(),target=new EventTarget();let calls=0,exits=0;
scope.on(target,'storage',()=>calls++);scope.on(target,'pagehide',()=>exits++);scope.onExit(()=>exits++);
target.dispatchEvent(new Event('storage'));assert.equal(calls,1);
target.dispatchEvent(new Event('storage'));assert.equal(calls,2,'current screen remains live until committed navigation');
let busy=true;scope.blockWhile(()=>busy);assert.equal(scope.canLeave(),false);assert.equal(navButton.disabled,true);
buttons.push(newButton);scope.syncNavigation();assert.equal(newButton.disabled,true);
busy=false;scope.syncNavigation();assert.equal(navButton.disabled,false);assert.equal(newButton.disabled,false);assert.equal(preDisabled.disabled,true);
assert.equal(scope.canLeave(),true);
dialog=true;assert.equal(scope.canLeave(),false);dialog=false;
scope.on(target,'beforeunload',event=>event.preventDefault());
assert.equal(scope.canLeave(),false);consent=true;assert.equal(scope.canLeave(),true);assert.equal(confirmations,2);
busy=true;scope.syncNavigation();assert.equal(navButton.disabled,true);
scope.close();scope.close();scope.syncNavigation();assert.equal(exits,2);assert.equal(scope.active,false);assert.equal(navButton.disabled,false);assert.equal(preDisabled.disabled,true);
target.dispatchEvent(new Event('storage'));assert.equal(calls,2);
console.log('PASS: SPA route allowlist, lifecycle, busy/dirty guards and listener disposal');
// The HTML bundled into a release is the same reviewed HTML used by direct entries.
const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
for(const path of ['index.html','upload/index.html','edit/index.html','backup/index.html','year-end-assist/index.html']){
 assert.ok(source.includes(`../../public/${path}`),`missing bundled screen: ${path}`);
 const html=read('public/'+path);
 assert.equal((html.match(/<header class="site-header">/g)||[]).length,1,path);
 assert.equal((html.match(/<main\b/g)||[]).length,1,path);
}
assert.match(read('scripts/build.mjs'),/loader:\s*\{\s*"\.html":\s*"text"\s*,\s*"\.css":\s*"text"\s*\}/);
assert.match(read('scripts/audit-dist.mjs'),/loader:\s*\{\s*'\.html':\s*'text'\s*,\s*'\.css':\s*'text'\s*\}/);
assert.doesNotMatch(source,/fetch\(templateUrl|oldBody\.replaceWith/);
assert.match(source,/replaceScreen\(oldBody,body,page\)/);
console.log('PASS: all five local templates are embedded and verified by the same build loader');
assert.match(source,/history\.pushState\(state,'',visible\.href\)/);
assert.match(source,/history\.replaceState\(state,'',visible\.href\)/);
assert.doesNotMatch(source,/normalizeScreenLinks|closest<HTMLAnchorElement>/);
assert.match(source,/closest<HTMLButtonElement>\('button\[data-payroll-screen\]'\)/);

// Former public entry templates are excluded from the published artifact.
assert.match(read('scripts/build.mjs'),/filter:source=>!isTemplate\(source\)/);
assert.match(read('scripts/audit-dist.mjs'),/if\(templateFiles.has\(rel\)\)continue/);
assert.doesNotMatch(source,/data-payroll-legacy-entry/);
for(const name of ['index.html','upload/index.html','edit/index.html','backup/index.html','year-end-assist/index.html']){
 const html=read('public/'+name);
 assert.doesNotMatch(html,/href="[^"\n]*(?:upload|edit|backup|year-end-assist)\/index\.html/);
 assert.match(html,/data-payroll-screen="year-end-assist"/);
 for(const anchor of html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>/g))assert.match(anchor[0],/target="_blank"[^>]*rel="noopener noreferrer"/,name+": only separate-tab anchors may remain");
}
assert.match(source,/if\(wanted.length\)activateStyles\(wanted\)/);
console.log('PASS: canonical navigation, unpublished templates and stylesheet reuse');

assert.doesNotMatch(source,/body\.inert|oldBody\.inert|loadStyle\(|\.pause\(/);
assert.match(source,/if\(request!==this.request\)return/);
assert.match(read('src/main.ts'),/import ['"]\.\/edit['"]/);

// The settings guard permits pending read-only preparation but still protects explicit operations.
{
 const backup=read('src/backup.ts');
 const line=backup.match(/scope\.blockWhile\([^\n]+\);/)[0];
 const settingsScope=new ScreenScope(),state={scope:settingsScope,busy:false,directoryReading:false,authPreparation:new Promise(()=>{})};
 runInNewContext(line,state);assert.equal(settingsScope.canLeave(),true);
 state.busy=true;assert.equal(settingsScope.canLeave(),false);state.directoryReading=true;assert.equal(settingsScope.canLeave(),true);settingsScope.close();
 assert.match(backup,/const state=await cloudConnectionState\(\);\s*if\(!scope\.active\)return false/);
 assert.match(backup,/const state=await currentBrowserRememberState\(\);\s*if\(!scope\.active\)return/);
}
