/** Round B: actual route helpers and single-PDF storage paths, using synthetic data only. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const strip=s=>stripTypeScriptTypes(s.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,''),{mode:'strip'});
const loc=new URL('https://example.test/index.html?screen=edit&id=7&fy=2025&hintYear=2024');
const window={location:loc,history:{state:null,replaceState(_state,_unused,url){loc.href=url;}}};
const routes=runInNewContext(strip(read('src/ui/navigationParams.ts'))+'\n({readNavigationParams,replaceNavigationParams,migrateLegacyNavigation,activateScreenLocation,navigationLocation,resolveScreenHref,replaceScreenFragment})',{URL,URLSearchParams,window});
const editKeys=['id','mode','year','fy','hintYear'];
let params=routes.readNavigationParams(loc,editKeys);
assert.equal(params.get('id'),'7');assert.equal(params.get('fy'),'2025');assert.equal(params.get('hintYear'),'2024');
routes.migrateLegacyNavigation(params,editKeys);
assert.equal(loc.search,'?screen=edit');assert.equal(loc.hash,'#id=7&fy=2025&hintYear=2024');
assert.equal(routes.readNavigationParams(loc,editKeys).get('id'),'7');
loc.href='https://example.test/index.html?mode=fiscal&fy=2024#mode=calendar&year=2026';
params=routes.readNavigationParams(loc,['mode','year','fy']);
assert.equal(params.get('mode'),'calendar');assert.equal(params.get('year'),'2026');
routes.replaceNavigationParams(new URLSearchParams({mode:'calendar',year:'2026'}),['mode','year','fy']);
assert.equal(loc.href,'https://example.test/index.html#mode=calendar&year=2026');
const viewKeys=['id','yearend','handoff'];
for(const input of ['?id=7#handoff=fixture','#id=7&handoff=fixture']){
 loc.href='https://example.test/view/index.html'+input;
 params=routes.readNavigationParams(loc,viewKeys);assert.equal(params.get('id'),'7');assert.equal(params.get('handoff'),'fixture');
 params.delete('handoff');routes.replaceNavigationParams(params,viewKeys);assert.equal(loc.href,'https://example.test/view/index.html#id=7');
}
loc.href='https://example.test/view/index.html?yearend=old&handoff=untrusted#id=7';
params=routes.readNavigationParams(loc,viewKeys);assert.equal(params.get('id'),'7');assert.equal(params.has('yearend'),false);assert.equal(params.has('handoff'),false);
loc.href='https://example.test/view/index.html#id=7&id=8';assert.equal(routes.readNavigationParams(loc,viewKeys).getAll('id').length,2);
const main=read('src/main.ts'),edit=read('src/edit.ts'),view=read('src/view.ts');
assert.doesNotMatch(main+edit+read('src/pdf/yearEndHandoff.ts'),/index\.html\?(?:id|yearend|mode|year)=/);
assert.match(main,/pdf: await getOriginalForVerifiedEdit\(record\.id, recordSignature\(record\)\)/);
assert.match(edit,/pdf:await getOriginalForVerifiedEdit/);
assert.doesNotMatch(view,/(?:document|reader)\.title\s*=\s*(?:record|payload)\.fileName/);
assert.ok(view.indexOf("params.delete('handoff')")<view.indexOf('await receiveYearEndPdf'));
// Normal SPA route metadata is not written into the displayed address.
loc.href='https://example.test/payroll/index.html';
window.history.state={payrollRouteIndex:3,payrollRoute:'/payroll/index.html?screen=edit&id=9&fy=2025'};
window.history.replaceState=(state,_unused,url)=>{window.history.state=state;if(url)loc.href=url;};
routes.activateScreenLocation(new URL('https://example.test/payroll/index.html?screen=edit&id=9&fy=2025'),3);
params=routes.readNavigationParams(loc,editKeys);assert.equal(params.get('id'),'9');
routes.migrateLegacyNavigation(params,editKeys);
assert.equal(loc.href,'https://example.test/payroll/index.html');
assert.equal(window.history.state.payrollRoute,'/payroll/index.html?screen=edit#id=9&fy=2025');
assert.equal(routes.resolveScreenHref('./view/index.html#id=9'),'https://example.test/payroll/view/index.html#id=9');
window.history.state={payrollRouteIndex:2,payrollRoute:'/payroll/index.html?screen=backup'};
routes.replaceNavigationParams(new URLSearchParams({id:'8'}),editKeys);
assert.equal(window.history.state.payrollRoute,'/payroll/index.html?screen=backup','old async screen cannot overwrite destination history');
routes.activateScreenLocation(new URL('https://example.test/payroll/index.html?screen=backup'),2);
routes.replaceScreenFragment('#employers');assert.equal(loc.href,'https://example.test/payroll/index.html');
assert.equal(routes.navigationLocation().hash,'#employers');assert.equal(window.history.state.payrollRoute,'/payroll/index.html?screen=backup#employers');
assert.equal(routes.resolveScreenHref('./release-notes.json'),'https://example.test/payroll/release-notes.json');
console.log('PASS: fragment routes, legacy migration, untrusted query ticket rejection, fixed address and verified UI path');
const pdf=new Blob(['%PDF-1.7 synthetic-only'],{type:'application/pdf'});
const rec={id:7,savedAt:'2026-01-01',revision:1,fileName:'synthetic-only.pdf',form:{targetMonth:'2026-01'},pages:1,pdfSize:pdf.size,pdfType:pdf.type,fileHash:'a'.repeat(64),warningsAcknowledged:true,originalId:'fixture-one',originalMonth:'2026-01'};
let cached,remote,reads,downloads,failLookup,failOriginal;
const vault={
 pdfDisplayRecord(){return cached;},
 async refresh(opts){assert.equal(opts.forceFresh,true);assert.equal(opts.reuseVerifiedYears,true);assert.equal(opts.bulkYearMetadata,true);reads++;if(failLookup)throw Error('fixture network failure');return structuredClone(remote);},
 async readDisplayOriginal(record){downloads++;assert.equal(record.id,7);if(failOriginal)throw Error('fixture original failure');return pdf;},
};
const api=runInNewContext(strip(read('src/storage/payrollStore.ts'))+'\n({getOriginalForVerifiedEdit,getRecord,recordSignature})',{cloudVault:async()=>vault,Blob,structuredClone,beginPerfOperation:()=>({measure:async(_,work)=>work(),finish(){}})});
const signature=api.recordSignature(rec);
const setup=(a,b)=>{cached=a;remote=b;reads=downloads=0;failLookup=failOriginal=false;};
for(const get of [()=>api.getOriginalForVerifiedEdit(7,signature),()=>api.getRecord(7)]){
 setup(rec,[]);failLookup=true;const got=await get();assert.equal(got instanceof Blob?got:got.pdf,pdf);assert.equal(reads,0);assert.equal(downloads,1);
 setup(undefined,[rec]);await get();assert.equal(reads,1);assert.equal(downloads,1);
 setup(undefined,[rec]);failLookup=true;await assert.rejects(get,/network failure/);assert.equal(downloads,0);
 setup(rec,[]);failOriginal=true;await assert.rejects(get,/original failure/);assert.equal(reads,0);assert.equal(downloads,1);
}
setup(undefined,[]);await assert.rejects(api.getOriginalForVerifiedEdit(7,signature),/更新/);assert.equal(downloads,0);
setup(undefined,[]);assert.equal(await api.getRecord(7),undefined);assert.equal(downloads,0);
setup({...rec,revision:2},[rec]);await assert.rejects(api.getOriginalForVerifiedEdit(7,signature),/更新/);assert.equal(downloads,0);
console.log('PASS: cached reference uses no inventory, cold lookup uses one, missing or mismatched record and original failure reject');
