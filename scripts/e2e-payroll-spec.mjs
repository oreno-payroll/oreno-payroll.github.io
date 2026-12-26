import { test, expect } from '@playwright/test';
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { exerciseDisplayCache, seedDashboardDisplayCache } from "./display-cache-browser-fixture.mjs";

const uploadBundle = new URL('../dist/upload.js', import.meta.url);
const uploadStartupFailures = new WeakMap();
// Isolated business-handler fixtures supply the original native-browser navigation
// boundary; the actual built SPA is exercised independently below.
const screenScopeFixture=()=>{const s=readFileSync(new URL('../src/ui/spa.ts',import.meta.url),'utf8');return s.slice(s.indexOf('export class ScreenScope'),s.indexOf('type Mount=')).replace('export ','');};
// Handler-only home fixtures omit the production router, so consume its static startup notice.
const homeFixtureScript=source=>`document.getElementById('payroll-startup-status')?.remove();\n${source}`;
const standaloneScreenFixture=source=>source.replaceAll('navigatePage(','window.location.assign(').replaceAll('scope.on(window,','window.addEventListener(').replaceAll('scope.on(document,','document.addEventListener(');
// A handler fixture intentionally replaces the application's entry bundle.
// Serve its reviewed screen template rather than invoking the production SPA
// bootstrap with a mock that does not register a screen. Real app tests do
// not use this helper and exercise the canonical deployed entry.
async function standaloneScreenEntry(page,screen){
 const entry=`${screen}/index.html`;
 await page.route(url=>url.origin==='http://127.0.0.1:4177'&&url.pathname==='/index.html'&&url.searchParams.get('screen')===screen,route=>route.fulfill({contentType:'text/html; charset=utf-8',body:readFileSync(new URL('../public/'+entry,import.meta.url))}));
}


// Deterministic, synthetic-only smoke/E2E tests. Never sign in or contact OneDrive.
// Real payroll PDFs, tokens, account information, or saved browser profiles are not used.
test.beforeEach(async ({ page }) => {
  const failures = [];
  uploadStartupFailures.set(page, failures);
  page.on('pageerror', error => failures.push(error.message));
  page.on('requestfailed', request => {
    const url = new URL(request.url());
    if (url.origin === 'http://127.0.0.1:4177') failures.push(`${url.pathname}: ${request.failure()?.errorText ?? 'request failed'}`);
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1:4177') {
      await route.abort('blockedbyclient');
    } else if (url.pathname === '/upload.js' && route.request().method() === 'GET') {
      // Serve the exact built entry module, not a stub. Avoid an intermittent
      // loopback transfer failure leaving the initial HTML picker disabled.
      // Missing bundles and JavaScript failures still fail the readiness test.
      await route.fulfill({status:200, contentType:'application/javascript', body:readFileSync(uploadBundle)});
    } else {
      await route.continue();
    }
  });
});

test('encrypted display cache upgrades keys, publishes verified live observations and revokes stale revisions',async({page})=>{
 const bundle=await build({stdin:{contents:"export * from './src/cloud/crypto.ts'; export * from './src/cloud/rememberedBrowser.ts'; export * from './src/cloud/displayCache.ts'; export {PayrollVault} from './src/cloud/vault.ts';",resolveDir:fileURLToPath(new URL('../',import.meta.url))},bundle:true,format:'esm',platform:'browser',target:'es2022',write:false});
 await page.route('**/__payroll-display-cache-test.js',route=>route.fulfill({contentType:'application/javascript',body:bundle.outputFiles[0].text}));
 await page.route('**/__payroll-display-cache.html',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Cache test</title>'}));
 await page.goto('/__payroll-display-cache.html');
 expect(await page.evaluate(exerciseDisplayCache)).toBe('PASS');
});

test('remembered dashboard renders before delayed authentication, keeps local filters and locks cached data',async({page})=>{
 const bundle=await build({stdin:{contents:"export * from './src/cloud/crypto.ts'; export * from './src/cloud/rememberedBrowser.ts'; export * from './src/cloud/displayCache.ts';",resolveDir:fileURLToPath(new URL('../',import.meta.url))},bundle:true,format:'esm',platform:'browser',target:'es2022',write:false});
 await page.route('**/__payroll-display-cache-test.js',route=>route.fulfill({contentType:'application/javascript',body:bundle.outputFiles[0].text}));
 await page.route('**/__payroll-display-cache.html',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Synthetic cache seed</title>'}));
 await page.route('**/vendor/msal/msal-browser.bundle.js',route=>route.fulfill({contentType:'application/javascript',body:`
 const a={homeAccountId:'synthetic-account-a'};let active=null;
 window.syntheticCacheAuth={calls:0,redirects:0,fail:null,failRedirect:null};
 export class PublicClientApplication {
  async initialize(){} async handleRedirectPromise(){return null;}
  getAllAccounts(){return [a];} getActiveAccount(){return active;} setActiveAccount(user){active=user;}
  async acquireTokenSilent(){window.syntheticCacheAuth.calls++;return new Promise((_,reject)=>{window.syntheticCacheAuth.fail=(code='network_error')=>reject({errorCode:code});});}
  async loginRedirect(){throw Error('unexpected account selection');}
  async acquireTokenRedirect({account}){if(account.homeAccountId!==a.homeAccountId)throw Error('wrong account');window.syntheticCacheAuth.redirects++;return new Promise((_,reject)=>{window.syntheticCacheAuth.failRedirect=()=>reject(Error('synthetic redirect unavailable'));});}
 }
 `}));
 await page.clock.setFixedTime(new Date(2026,11,13,12));
 await page.goto('/__payroll-display-cache.html');await page.evaluate(seedDashboardDisplayCache);
 await page.goto('/index.html#mode=fiscal&year=2026');
 await expect(page.locator('#total-gross')).toHaveText('123,456円');
 await expect(page.locator('#main-records')).toContainText('synthetic-2026.pdf');
 await expect.poll(()=>page.evaluate(()=>typeof window.syntheticCacheAuth?.fail==='function')).toBe(true);
 await expect(page.locator('#payroll-data-freshness')).toHaveAttribute('data-freshness','rechecking');
 const readToast=page.locator('.app-status[data-state=loading]');
 await expect(readToast).toContainText('最新データを確認しています');
 await expect(page.locator('#payroll-cloud-gate')).toHaveCount(0);
 await expect(page.locator('#main-records [data-record-id]')).toBeDisabled();
 await expect(page.locator('#fiscal-year')).toBeEnabled();
 await page.locator('#include-forecast').check();
 await expect(page.locator('#total-gross')).toHaveText('123,456円');
 await expect(page.locator('#fiscal-period')).toContainText('見込みデータ未取得');
 expect(await page.evaluate(()=>window.syntheticCacheAuth.calls)).toBe(1);
 await page.locator('#include-forecast').uncheck();
 await expect(page.locator('#fiscal-period')).not.toContainText('見込みデータ未取得');
 await page.locator('#fiscal-year').selectOption('2024');
 await expect(page.locator('#total-gross')).toHaveText('65,432円');
 await page.locator('#fiscal-year').selectOption('2025');
 await expect(page.locator('#total-gross')).toHaveText('--');
 await expect(page.locator('#main-records')).toContainText('未取得');
 await page.locator('#fiscal-year').selectOption('2026');
 await expect(page.locator('#total-gross')).toHaveText('123,456円');
 await page.locator('#mode-calendar').click();
 await expect(page.locator('#total-gross')).toHaveText('--');
 await expect(readToast).toBeVisible();
 await page.locator('#mode-fiscal').click();
 await expect(page.locator('#total-gross')).toHaveText('123,456円');
 await page.evaluate(()=>window.syntheticCacheAuth.fail());
 await expect.poll(()=>page.evaluate(()=>window.syntheticCacheAuth.calls)).toBe(2);
 await page.evaluate(()=>window.syntheticCacheAuth.fail());
 await expect(page.locator('#payroll-data-freshness')).toHaveAttribute('data-freshness','stale');
 await expect(page.locator('#total-gross')).toHaveText('123,456円');
 await expect(page.locator('#payroll-cloud-gate')).toHaveCount(0);
 expect(await page.evaluate(()=>window.syntheticCacheAuth.redirects)).toBe(0);
 // Enabling an incomplete forecast after a failed sync starts a new read.
 // Foreground events must join it instead of creating duplicate requests.
 await expect(page.locator('.app-status[data-state=warning]')).toContainText('最新データを確認できませんでした');
 await page.locator('#include-forecast').check();
 await expect(readToast).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>window.syntheticCacheAuth.calls)).toBe(3);
 await page.evaluate(()=>{window.dispatchEvent(new Event('online'));window.dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));});
 await page.locator('#include-forecast').uncheck();
 expect(await page.evaluate(()=>window.syntheticCacheAuth.calls)).toBe(3);
 await expect(page.locator('#total-gross')).toHaveText('123,456円');
 // Save the identity of the displayed row and the current scroll position,
 // after the user's latest interaction, not the position at startup.
 await page.evaluate(()=>{
  document.querySelector('#monthly-registration').open=true;
  window.syntheticCacheRow=document.querySelector('#main-records .statement-item');
 });
 await page.locator('#main-records .statement-item').scrollIntoViewIfNeeded();
 const beforeAuthFailure=await page.evaluate(()=>window.scrollY);
 await page.evaluate(()=>window.syntheticCacheAuth.fail('login_required'));
 await expect.poll(()=>page.evaluate(()=>window.syntheticCacheAuth.redirects)).toBe(1);
 await expect(readToast).toBeVisible();
 await expect(page.locator('#total-gross')).toHaveText('123,456円');
 await page.evaluate(()=>window.syntheticCacheAuth.failRedirect());
 await expect(page.locator('#payroll-data-freshness')).toHaveAttribute('data-freshness','stale');
 await expect(page.locator('#total-gross')).toHaveText('123,456円');
 await expect(page.locator('#monthly-registration')).toHaveJSProperty('open',true);
 expect(await page.evaluate(()=>window.syntheticCacheRow===document.querySelector('#main-records .statement-item'))).toBe(true);
 expect(Math.abs(await page.evaluate(()=>window.scrollY)-beforeAuthFailure)).toBeLessThanOrEqual(2);
 await expect(page.locator('#payroll-refresh-data')).toHaveText('Microsoftアカウントを再接続');
 await expect(page.locator('.app-status[data-state=error]')).toContainText('Microsoftアカウントへの再接続が必要です');
 expect(await page.evaluate(()=>window.syntheticCacheAuth.redirects)).toBe(1);
 expect(await page.evaluate(()=>window.syntheticCacheAuth.calls)).toBe(3);
 await expect(page.locator('#total-gross')).toHaveText('123,456円');
 await page.reload();
 await expect(page.locator('#total-gross')).toHaveText('123,456円');
 await Promise.all([page.waitForNavigation(),page.locator('#payroll-cloud-lock').click()]);
 await expect(page.locator('#total-gross')).toHaveText('--');
 await expect(page.locator('#main-records')).not.toContainText('synthetic-2026.pdf');
 expect(await page.evaluate(()=>localStorage.getItem('payroll-browser-auto-unlock-epoch-v1'))).toBeNull();
});

// Keep interception-based fixtures in the default blocked-worker context;
// only this cold-start test allows the real production service worker.
test.describe('offline installed app shell',()=>{
 test.use({serviceWorkers:'allow'});
 test('cold start without network serves static shell and remembered salary cache',async({page,context})=>{
  const bundle=await build({stdin:{contents:"export * from './src/cloud/crypto.ts'; export * from './src/cloud/rememberedBrowser.ts'; export * from './src/cloud/displayCache.ts';",resolveDir:fileURLToPath(new URL('../',import.meta.url))},bundle:true,format:'esm',platform:'browser',target:'es2022',write:false});
  await page.route('**/__payroll-display-cache-test.js',route=>route.fulfill({contentType:'application/javascript',body:bundle.outputFiles[0].text}));
  await page.route('**/__payroll-display-cache.html',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Synthetic cache seed</title>'}));
  await page.goto('/__payroll-display-cache.html');await page.evaluate(seedDashboardDisplayCache,true);
  // First verify the remembered display independently of shell installation.
  // The loopback HTTP app does not auto-register. Avoid racing startup module
  // requests against the worker's precache requests for the same assets.
  await page.addInitScript(()=>Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>false}));
  await page.goto('/index.html#mode=fiscal&year=2026');
  try{
   await expect(page.locator('#total-gross')).toHaveText('123,456円');
  }catch(error){
   console.error('Synthetic offline startup diagnostics:',uploadStartupFailures.get(page)??[]);
   throw error;
  }
  // Install the real production worker only after the first display is ready.
  // The worker still uses the real loopback network; the next page is truly offline.
  await page.evaluate(async()=>{await navigator.serviceWorker.register('/payroll-app-sw.js',{updateViaCache:'none'});});
  await expect.poll(()=>page.evaluate(async()=>(await navigator.serviceWorker.getRegistration())?.active?.state==='activated'),{timeout:20_000}).toBe(true);
  const stored=await page.evaluate(async()=>{
   const names=(await caches.keys()).filter(name=>name.startsWith('payroll-static-shell-v1:'));
   return (await Promise.all(names.map(async name=>(await (await caches.open(name)).keys()).map(request=>new URL(request.url).pathname)))).flat();
  });
  expect(stored).toContain('/index.html');expect(stored).toContain('/main.js');expect(stored).toContain('/release-notes.json');
  expect(stored.every(name=>!/(?:\.pdf$|\.enc$|__payroll|\/auth\/|\/view\/)/.test(name))).toBe(true);
  await page.close();await context.setOffline(true);
  const cold=await context.newPage();
  await cold.clock.setFixedTime(new Date(2026,11,13,12));
  const response=await cold.goto('/index.html#mode=fiscal&year=2026');
  expect(response?.fromServiceWorker()).toBe(true);
  expect(await cold.evaluate(()=>navigator.onLine)).toBe(false);
  await expect(cold.locator('#total-gross')).toHaveText('123,456円');
  await expect(cold.locator('#payroll-data-freshness')).toHaveAttribute('data-freshness','stale');
  await cold.locator('#include-forecast').check();await expect(cold.locator('#total-gross')).toHaveText('617,280円');
  await cold.locator('#include-forecast').uncheck();await expect(cold.locator('#total-gross')).toHaveText('123,456円');
  await cold.locator('#mode-calendar').click();await expect(cold.locator('#total-gross')).toHaveText('123,456円');
  await cold.locator('#include-forecast').check();await expect(cold.locator('#total-gross')).toHaveText('246,912円');
  await cold.locator('#include-forecast').uncheck();await expect(cold.locator('#total-gross')).toHaveText('123,456円');
  await cold.locator('#mode-fiscal').click();
  await cold.locator('#fiscal-year').selectOption('2024');
  await expect(cold.locator('#total-gross')).toHaveText('65,432円');
  await expect(cold.locator('#payroll-cloud-gate')).toHaveCount(0);
  await expect(cold.locator('#main-records [data-record-id]')).toBeDisabled();
  await cold.close();
 });
});

test('PWA manifest and app icons resolve on all application pages',async({page})=>{
 // Check the actual built assets, not a mocked manifest or an OS install prompt.
 const origin='http://127.0.0.1:4177';
 for(const pathname of ['/index.html','/view/index.html']){
  // Read HTML through the request fixture: view/edit require a valid handoff,
  // and must not be opened with fake authorization just to inspect the head.
  const response=await page.request.get(pathname);
  expect(response.ok()).toBe(true);
  const html=await response.text();
  const links=[...html.matchAll(/<link rel="manifest" href="([^"]+)"/g)];
  expect(links).toHaveLength(1);
  expect(new URL(links[0][1],origin+pathname).href).toBe(origin+'/manifest.webmanifest');
  for(const [rel,type,name] of [['icon','image/x-icon','favicon.ico'],['icon','image/svg+xml','favicon.svg'],['apple-touch-icon',null,'apple-touch-icon.png']]){
   const tags=[...html.matchAll(/<link[^>]+>/g)].map(x=>x[0]);
   const tag=tags.find(x=>x.includes(`rel="${rel}"`)&&(!type||x.includes(`type="${type}"`)));
   expect(tag).toBeDefined();
   const href=tag.match(/href="([^"]+)"/)[1];
   const iconUrl=new URL(href,origin+pathname).href;
   expect(iconUrl).toBe(origin+'/'+name);
   expect((await page.request.get(iconUrl)).ok()).toBe(true);
  }
 }
 // The four former documents must not be published, even as redirect stubs.
 for(const old of ['/upload/index.html','/edit/index.html','/backup/index.html','/year-end-assist/index.html']){
  expect((await page.request.get(old)).status()).toBe(404);
 }
 await page.goto('/index.html');
 const result=await page.evaluate(async()=>{
  const logo=document.querySelector('img.brand__icon');
  if(!logo||logo.src!==document.querySelector('link[rel="icon"][type="image/svg+xml"]').href)throw Error('Header and favicon differ');
  await logo.decode();
  if(logo.naturalWidth!==100||logo.naturalHeight!==100||logo.getBoundingClientRect().width!==32||logo.getBoundingClientRect().height!==32)throw Error('Header icon dimensions mismatch');
  const url=document.querySelector('link[rel="manifest"]').href;
  const response=await fetch(url);if(!response.ok)throw Error('Manifest request failed');
  const manifest=await response.json();
  const images=await Promise.all(manifest.icons.map(async icon=>{
   const image=new Image();image.src=new URL(icon.src,url).href;await image.decode();
   return {width:image.naturalWidth,height:image.naturalHeight};
  }));
  for(const [selector,size] of [['link[rel="icon"][type="image/svg+xml"]',100],['link[rel="apple-touch-icon"]',180]]){
   const image=new Image();image.src=document.querySelector(selector).href;await image.decode();
   if(image.naturalWidth!==size||image.naturalHeight!==size)throw Error('App icon dimensions mismatch');
  }
  return {name:manifest.name,display:manifest.display,start:new URL(manifest.start_url,url).href,scope:new URL(manifest.scope,url).href,id:new URL(manifest.id,url).href,images};
 });
 expect(result).toEqual({name:'Payroll',display:'standalone',start:origin+'/',scope:origin+'/',id:origin+'/',images:[{width:192,height:192},{width:512,height:512}]});
 await expect(page.locator('#payroll-cloud-gate').getByRole('dialog',{name:'給与データを開く'})).toBeVisible();
});

test('dashboard requires a vault unlock before salary data becomes available', async ({ page }) => {
  await page.goto('/index.html');
  // Wait for the real authentication gate, not merely the static heading.
  // On a fresh profile there is no Microsoft login or decrypted vault.
  const gate = page.locator('#payroll-cloud-gate');
  await expect(gate.getByRole('dialog', { name: '給与データを開く' })).toBeVisible();
  await expect(gate.locator('#payroll-cloud-login-form')).toBeVisible();
  await expect(gate.locator('#payroll-cloud-login-form')).toHaveAttribute('autocomplete','on');
  const clientId=gate.locator('#payroll-client-id');
  await expect(clientId).toBeVisible();
  await expect(clientId).toHaveAttribute('name','username');
  await expect(clientId).toHaveAttribute('autocomplete','username');
  await expect(gate.locator('#payroll-cloud-unlock-form')).toBeHidden();
  await expect(gate.locator('#payroll-passphrase')).toHaveAttribute('autocomplete','current-password');
  for (const id of ['#total-gross','#total-net','#total-taxable','#total-non-taxable']) {
    await expect(page.locator(id)).toHaveText('--');
  }
  await expect(page.locator('#total-taxable')).toBeHidden();
  await expect(page.locator('#download-side-zip')).toBeDisabled();
  await expect(page.locator('#fiscal-year')).toBeDisabled();
});

// Exercise the actual built startup/gate with a synthetic MSAL vendor module.
// The existing remembered-key E2E below covers the real encrypted vault resume path.
for(const scenario of ['cache','missing','different','signed-out','redirect','redirect-exhausted','redirect-expired','temporary']){
 test(`Microsoft startup restoration: ${scenario}`,async({page})=>{
  await page.addInitScript(mode=>{
   const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
   localStorage.setItem('finance-onedrive-public-client-id-v1',id);
   if(mode!=='signed-out')localStorage.setItem('payroll-msal-last-account-v1:'+id,'synthetic-account-a');
   if(mode==='redirect-exhausted'||mode==='redirect-expired')sessionStorage.setItem('payroll-msal-startup-reconnect-v1',String(Date.now()-(mode==='redirect-expired'?6*60_000:0)));
   window.syntheticMsalMode=mode;window.syntheticMsalCalls=[];
  },scenario);
  await page.route('**/vendor/msal/msal-browser.bundle.js',route=>route.fulfill({
   contentType:'application/javascript',body:`
   const mode=window.syntheticMsalMode,calls=window.syntheticMsalCalls;
   const a={homeAccountId:'synthetic-account-a',loginHint:'synthetic-hint-a'},b={homeAccountId:'synthetic-account-b'};
   let accounts=mode==='different'?[b]:['cache','redirect','redirect-exhausted','redirect-expired','temporary'].includes(mode)?[a]:[],active=null;
   export class PublicClientApplication {
    async initialize(){calls.push('initialize');}
    async handleRedirectPromise(){return null;}
    getAllAccounts(){return accounts;}
    getActiveAccount(){return active;}
    setActiveAccount(user){active=user;calls.push('active:'+user.homeAccountId);}
    async ssoSilent(){calls.push('sso');throw Error('unexpected independent SSO');}
    async acquireTokenSilent({account,forceRefresh}){calls.push('token:'+account.homeAccountId);if(forceRefresh)calls.push('fresh');
     if(mode==='redirect'||mode==='redirect-exhausted'||mode==='redirect-expired')throw {errorCode:'login_required'};
     if(mode==='temporary'&&calls.filter(c=>c.startsWith('token:')).length===1)throw {errorCode:'network_error'};
     return {account,accessToken:'synthetic-token',expiresOn:new Date(Date.now()+120000)};}
    async loginRedirect({prompt}){if(mode==='missing'){if(prompt)throw Error('unexpected forced account selection');calls.push('reconnect:missing');throw Error('synthetic redirect unavailable');}calls.push('unexpected-redirect');throw Error('unexpected redirect');}
    async acquireTokenRedirect({account,loginHint}){if(loginHint!==a.loginHint)throw Error('missing login hint');if(mode==='redirect'||mode==='redirect-exhausted'||mode==='redirect-expired'){calls.push('reconnect:'+account.homeAccountId);throw Error('synthetic redirect unavailable');}calls.push('unexpected-redirect');throw Error('unexpected redirect');}
   }` }));
  // Root path is the manifest start_url, /index.html is the normal browser URL.
  await page.goto(scenario==='cache'?'/':'/index.html');
  const gate=page.locator('#payroll-cloud-gate');
  const connected=['cache','temporary'].includes(scenario);
  await expect(gate.locator(connected?'#payroll-cloud-unlock-form':'#payroll-cloud-login-form')).toBeVisible();
  await expect(gate.locator(connected?'#payroll-cloud-login-form':'#payroll-cloud-unlock-form')).toBeHidden();
  const state=await page.evaluate(()=>({calls:window.syntheticMsalCalls,pin:localStorage.getItem('payroll-msal-last-account-v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')}));
  expect(state.calls.filter(c=>c==='initialize')).toHaveLength(1);
  expect(state.calls.filter(c=>c==='sso')).toHaveLength(0);
  expect(state.calls).not.toContain('unexpected-redirect');
  expect(state.calls).not.toContain('active:synthetic-account-b');
  expect(state.calls.filter(c=>c.startsWith('token:'))).toHaveLength(scenario==='temporary'?2:connected||['redirect','redirect-exhausted','redirect-expired'].includes(scenario)?1:0);
  expect(state.calls.filter(c=>c==='fresh')).toHaveLength(0);
  expect(state.calls.filter(c=>c==='reconnect:synthetic-account-a')).toHaveLength(['redirect','redirect-expired'].includes(scenario)?1:0);
  expect(state.calls.filter(c=>c==='reconnect:missing')).toHaveLength(scenario==='missing'?1:0);
  if(['redirect','redirect-exhausted','redirect-expired'].includes(scenario)){
   await gate.locator('#payroll-login').click();
   await expect.poll(()=>page.evaluate(()=>window.syntheticMsalCalls.filter(c=>c==='reconnect:synthetic-account-a').length)).toBe(scenario==='redirect-exhausted'?1:2);
   expect(await page.evaluate(()=>window.syntheticMsalCalls.filter(c=>c.startsWith('token:')).length)).toBe(1);
  }
  if(!connected)await expect(gate.locator('#payroll-cloud-login-form')).toBeVisible();
  expect(state.pin).toBe(scenario==='signed-out'?null:'synthetic-account-a');
 });
}

test('home display options survive edit navigation without exposing private data',async({page})=>{
 const filters='mode=calendar&year=2026&bonus=0&forecast=1&kind=bonus';
 const fixed='http://127.0.0.1:4177/index.html';
 const expectHomeOptions=async()=>{
  await expect.poll(()=>page.evaluate(()=>history.state?.payrollRoute)).toBe('/index.html#'+filters);
  await expect(page).toHaveURL(fixed);
  await expect(page.locator('#include-bonus')).not.toBeChecked();
  await expect(page.locator('#include-forecast')).toBeChecked();
  await expect(page.locator('input[name="statement-kind"][value="bonus"]')).toBeChecked();
 };
 await page.goto('/index.html#'+filters);
 await expectHomeOptions();
 // Use an invalid synthetic ID: the real editor and router are mounted, but
 // no account unlock or Graph access is needed to exercise its return link.
 await page.goto('/index.html?screen=edit#id=0&'+filters);
 await expect(page.locator('#edit-error')).toContainText('明細IDが不正です');
 await expect(page).toHaveURL(fixed);
 const home=page.locator('.edit-home');
 await expect(home).toHaveAttribute('data-payroll-screen','main');
 await expect(page.locator('.edit-home[href]')).toHaveCount(0);
 await page.evaluate(()=>{window.__editHomeDocument=document;window.__editHomeHeader=document.querySelector('.site-header');});
 // The filter state belongs to the SPA history, not the button or visible URL.
 await home.click();
 await expectHomeOptions();
 expect(await page.evaluate(()=>window.__editHomeDocument===document&&window.__editHomeHeader===document.querySelector('.site-header'))).toBe(true);
 await page.reload();
 await expectHomeOptions();
});

test('dark-mode control persists across page reload', async ({ page }) => {
  // Upload is intentionally usable without unlocking a vault; the dashboard
  // correctly places a modal authentication gate over its controls.
  await page.goto('/index.html?screen=upload');
  await expect(page.getByRole('heading', { name: 'PDFを追加', exact: true, level: 1 })).toBeVisible();
  await expect(page.locator('.upload-heading').getByRole('button', {name:'ホームへ戻る',exact:true})).toHaveAttribute('data-payroll-screen','main');
  const toggle = page.locator('[data-theme-toggle]').first();
  await expect(toggle).toBeVisible();
  const before = await toggle.getAttribute('aria-pressed');
  expect(['true', 'false']).toContain(before);
  await toggle.click();
  const after = before === 'true' ? 'false' : 'true';
  await expect(toggle).toHaveAttribute('aria-pressed', after);
  await page.reload();
  await expect(page.locator('[data-theme-toggle]').first()).toHaveAttribute('aria-pressed', after);
  await expect(page.locator('img.brand__icon')).toHaveAttribute('src','./favicon.svg');
  await expect(page.locator('img.brand__icon')).toHaveCSS('width','32px');
  const viewport = page.viewportSize();
  const nav = page.getByRole('navigation', { name: 'メインナビゲーション' });
  for (const width of [320,390,1280]) {
    await page.setViewportSize({width,height:800});
    await expect(nav.getByRole('button')).toHaveCount(3);
    const brand = await page.locator('.site-header .brand').boundingBox();
    const links = await nav.boundingBox();
    const theme = await page.locator('.site-header .theme-toggle').boundingBox();
    expect(brand && links && theme).toBeTruthy();
    expect(links.x + links.width).toBeLessThanOrEqual(width);
    expect(theme.x + theme.width).toBeLessThanOrEqual(width);
    if(width<=640) expect(links.y).toBeGreaterThanOrEqual(brand.y+brand.height);
    else {
      expect(links.x).toBeGreaterThanOrEqual(brand.x+brand.width);
      expect((await page.locator('.site-header').boundingBox()).height).toBeLessThanOrEqual(60);
    }
  }
  if(viewport) await page.setViewportSize(viewport);
});

test('settings password can be shown and hidden without sending data', async ({ page }) => {
  await page.goto('/index.html?screen=backup');
  await expect(page.getByRole('heading', { name: '設定', exact: true })).toBeVisible();
  await page.getByRole('button',{name:"バックアップ",exact:true}).click();
  const secret = page.locator('#export-password');
  await expect(secret).toHaveAttribute('type', 'password');
  await expect(secret).toHaveCSS('min-height','44px');
  await secret.fill('synthetic-only');
  await page.locator('[data-toggle-password="export-password"]').click();
  await expect(secret).toHaveAttribute('type', 'text');
  await page.locator('[data-toggle-password="export-password"]').click();
  await expect(secret).toHaveAttribute('type', 'password');
  const original=page.viewportSize();
  for(const [width,height] of [[390,430],[320,250]]){
    await page.setViewportSize({width,height});await secret.focus();await secret.scrollIntoViewIfNeeded();await expect(secret).toBeInViewport();
    await page.locator('#export-button').scrollIntoViewIfNeeded();await expect(page.locator('#export-button')).toBeInViewport();
  }
  if(original)await page.setViewportSize(original);

});

test('upload page displays PDF-only selection and returns home', async ({ page }) => {
  await page.goto('/index.html?screen=upload');
  await expect(page.getByRole('heading', { name: 'PDFを追加', exact: true, level: 1 })).toBeVisible();
  const pdfInput = page.locator('input[type="file"]').first();
  await expect(pdfInput).toHaveAttribute('accept', /pdf/i);
  await expect(page.locator('.eyebrow,.section-kicker,.notice--privacy')).toHaveCount(0);
  await expect(page.locator('#drop-heading')).toHaveText('PDFを選択');
  await page.getByRole('navigation', { name: 'メインナビゲーション' }).getByRole('button', { name: 'ホーム', exact: true }).click();
  await expect(page.getByRole('heading', { name: '収入ダッシュボード' })).toBeVisible();
});

test('year-end directory is reachable without any real employee data', async ({ page }) => {
  await page.goto('/index.html?screen=year-end-assist');
  await expect(page.getByRole('heading', { name: '年末調整サポート', exact: true })).toBeVisible();
  await expect(page.locator('#yea-new-name')).toBeHidden();
  // The startup vault gate may cover the directory; do not bypass it to open the form.
  await expect(page.locator('#yea-create-open')).toBeVisible();
  await expect(page.locator('#yea-people-refresh')).toBeVisible();
  await expect(page.locator('#yea-create-dialog')).not.toHaveAttribute('open','');
  await expect(page.locator('#yea-new-name')).toHaveCSS('min-height','44px');
  await expect(page.locator('#yea-review-form .unit-field input[type=number]')).toHaveCount(9);
  await expect(page.locator('#yea-person-create')).toBeHidden();
  await expect(page.locator('#yea-open-manage,#yea-manage-dialog,#yea-create-details')).toHaveCount(0);
  await expect(page.locator('.yea-upload-savebar')).toHaveCSS('box-shadow','none');
  await expect(page.locator('#yea-drop-heading')).toHaveText('PDFを追加する');
  await expect(page.locator('img.brand__icon')).toHaveAttribute('src','./favicon.svg');
  await expect(page.locator('#yea-year-memo')).toHaveAttribute('maxlength','16000');
});

test('canonical application and PDF viewer allow only the exact Microsoft login frame origins and keep strict CSP', {tag:'@desktop-logic'}, async ({ page }) => {
  for (const location of ['/index.html', '/view/index.html']) {
    await page.goto(location);
    const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("default-src 'self'");
    expect(csp.split(';').find(value=>value.trim().startsWith('frame-src ')).trim()).toBe("frame-src 'self' blob: https://login.microsoftonline.com https://login.live.com https://account.live.com");
    expect(csp.split(';').find(value=>value.trim().startsWith('connect-src '))).not.toMatch(/https:\/\/(?:login|account)\.live\.com/);
    const referrer = await page.locator('meta[name="referrer"]').getAttribute('content');
    expect(referrer).toBe('no-referrer');
  }
});


test('dashboard defaults, footer actions and collapsed registration layout', async ({ page }) => {
  await page.goto('/index.html');
  // The footer actions are generated during the real mount. Check them after
  // authentication gate readiness, retaining a failure if the mount is broken.
  try {
    await expect(page.getByRole('dialog', { name: '給与データを開く' })).toBeVisible();
    await expect(page.locator('#payroll-refresh-data')).toHaveCount(1);
    await expect(page.locator('footer #payroll-refresh-data')).toHaveText('最新データを確認');
    await expect(page.locator('#payroll-data-freshness')).toHaveCount(1);
    await expect(page.locator('footer #payroll-data-freshness')).toHaveAttribute('role','status');
  } catch (error) {
    console.error('Dashboard startup diagnostics:', uploadStartupFailures.get(page) ?? []);
    throw error;
  }
  await expect(page.getByRole('heading',{name:'収入ダッシュボード',exact:true,includeHidden:true})).toHaveCount(1);
  await expect(page.locator('#mode-fiscal')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#mode-calendar')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('main > .period-switcher')).toHaveCount(1);
  await expect(page.locator('.total-card .period-switcher')).toHaveCount(0);
  const kinds = page.getByRole('group',{name:'明細種別で絞り込み',includeHidden:true});
  await expect(kinds.getByRole('radio',{name:'すべて',exact:true,includeHidden:true})).toBeChecked();
  await expect(kinds.getByRole('radio',{includeHidden:true})).toHaveCount(3);
  await expect(page.locator('#statement-employer')).toHaveCount(0);
  // The separate layout test measures the segmented control's geometry.
  await expect(page.locator('.page-heading').getByRole('button',{name:'PDFを追加',exact:true,includeHidden:true})).toHaveCount(1);
  await expect(page.locator('.total-breakdown')).toHaveJSProperty('open',false);
  await expect(page.locator('#total-net-rate')).toHaveCount(0);
  await expect(page.locator('.job-card .details-list')).toHaveCount(2);
  await expect(page.locator('#forecast-panel')).toHaveJSProperty('open',false);
  await expect(page.locator('.side-zip-scope,.registration-card__note')).toHaveCount(0);
  await expect(page.locator('#pending-deletion,#pending-deletion-save')).toHaveCount(0);
  const panel = page.locator('#monthly-registration');
  await expect(panel).toHaveJSProperty('open', false);
  await expect(panel.locator('summary')).toContainText('月別登録状況');
  await expect(panel).toBeHidden();
});

test('mobile Microsoft account actions occupy their settings row width', async ({ page, isMobile }) => {
  await page.goto('/index.html?screen=backup');
  await expect(page.getByRole('heading', { name: '設定', exact: true })).toBeVisible();
  if (!isMobile) return;
  // The default category is auth. Wait for the actual navigation controller,
  // not merely a visible heading; a redundant click on auth is a no-op.
  const auth = page.getByRole('button',{name:/^Microsoft接続・認証/});
  const panel = page.locator('#settings-auth-panel');
  try {
    await expect(auth).toBeEnabled();
    await expect(auth).toHaveAttribute('aria-current','true');
    await expect(panel).toBeVisible();
  } catch (error) {
    throw new Error(`Microsoft settings readiness: ${JSON.stringify(await page.evaluate(()=>({readyState:document.readyState,authCurrent:document.querySelector('[data-settings-open=auth]')?.getAttribute('aria-current'),authHidden:document.getElementById('settings-auth-panel')?.hidden})))}`,{cause:error});
  }
  const dimensions = await page.evaluate(() => {
    const row = document.querySelector('.settings-connection-account > .settings-action-row');
    if (!row) throw new Error('Microsoft settings actions not mounted');
    const actions = ['backup-cloud-login', 'backup-cloud-logout', 'backup-cloud-reconnect'];
    return actions.map(id => {
      const button = document.getElementById(id);
      if (!button || button.parentElement!==row) throw new Error('Missing Microsoft action in its settings row: '+id);
      // CSS-only inspection, no account changes or button clicks. Restore the
      // live visibility immediately; never leave synthetic state on the page.
      const wasHidden=button.hidden;
      try {
        button.hidden = false;
        const width = button.getBoundingClientRect().width;
        return { id, width, rowWidth: row.getBoundingClientRect().width, viewport:innerWidth };
      } finally { button.hidden=wasHidden; }
    });
  });
  for (const { id, width, rowWidth, viewport } of dimensions) {
    const context=`${id}: button=${width}, row=${rowWidth}, viewport=${viewport}`;
    expect(width, context).toBeGreaterThan(150);
    expect(Math.abs(width - rowWidth), context).toBeLessThan(2);
  }
});


// setInputFiles waits for attachment, not for app-specific event listeners.
// The real picker is disabled until upload initialization has completed.
async function readyUploadInput(page) {
 const input=page.locator('#file-input');
 try {
  await expect(input).toBeEnabled();
  await expect(page.locator('#drop-zone')).toHaveAttribute('aria-disabled','false');
  await expect(page.locator('#mobile-file-picker')).toBeEnabled();
 } catch (error) {
  // Keep the original assertion and report errors observed before readiness.
  console.error('Upload startup diagnostics:', uploadStartupFailures.get(page) ?? []);
  throw error;
 }
 return input;
}

// These two business-state tests deliberately discard an unsaved PDF on reload.
// Keep the real canonical navigation and module evaluation, but serve the exact
// built entry and shared chunks directly as for upload.js in beforeEach. A
// transient loopback transfer must not masquerade as a consent/state regression.
// The separate SPA reload/failure and offline-shell tests keep their own paths.
async function reloadUploadDiscardingDraft(page) {
 const match=url=>url.origin==='http://127.0.0.1:4177'&&/^\/(?:main\.js|payroll-shared-[A-Z0-9]+\.js)$/.test(url.pathname);
 const serve=route=>route.fulfill({status:200,contentType:'application/javascript',body:readFileSync(new URL('../dist'+new URL(route.request().url()).pathname,import.meta.url))});
 const unexpectedDialogs=[];
 const confirmDiscard=dialog=>{
  if(dialog.type()==='beforeunload')return dialog.accept();
  unexpectedDialogs.push(dialog.type());return dialog.dismiss();
 };
 await page.route(match,serve);
 page.on('dialog',confirmDiscard);
 try {
  const response=await page.reload({waitUntil:'domcontentloaded'});
  expect(response?.ok()).toBe(true);
  await readyUploadInput(page);
  expect(await page.evaluate(()=>history.state?.payrollRoute)).toBe('/index.html?screen=upload');
  await expect(page.locator('.file-list__item')).toHaveCount(0);
  expect(unexpectedDialogs).toEqual([]);
 } catch(error) {
  // The delivery gate removes its temporary worktree on failure, so retain
  // a useful synthetic-only diagnosis in the console log itself.
  const state=await page.evaluate(()=>({route:history.state?.payrollRoute,uploadPicker:!!document.getElementById('file-input'),startup:document.getElementById('payroll-startup-status')?.dataset.state,notice:document.querySelector('.app-status:not([hidden])')?.getAttribute('data-state')})).catch(()=>null);
  console.error('Upload reload diagnostics:',state,uploadStartupFailures.get(page)??[]);
  throw error;
 } finally {
  page.off('dialog',confirmDiscard);
  await page.unroute(match,serve);
 }
}

// Exercise the real built route modules and shared document, without live credentials.
test('SPA upload/settings navigation and browser history retain one document',async({page})=>{
 let documents=0;const htmlRequests=[],cssRequests=[];
 page.on('request',request=>{
  if(request.isNavigationRequest()&&request.frame()===page.mainFrame())documents++;
  if(new URL(request.url()).pathname.endsWith('.html'))htmlRequests.push(new URL(request.url()).pathname);
  if(new URL(request.url()).pathname.endsWith('.css'))cssRequests.push(new URL(request.url()).pathname);
 });
 await page.goto('/index.html?screen=upload');await readyUploadInput(page);
 await expect(page.locator('.site-header a[href], main a[href]:not([target=_blank])')).toHaveCount(0);
 await expect(page.locator('#employer-manage')).toHaveAttribute('target','_blank');
 await expect(page.locator('#employer-manage')).toHaveAttribute('href','./index.html?screen=backup#employers');
 await page.evaluate(()=>{window.__payrollSpaFixture={body:document.body,shell:document.querySelector('.app-shell'),header:document.querySelector('.site-header'),shared:[...document.querySelectorAll('link[rel=stylesheet]')].filter(x=>/\/(?:ress|style|cloud|theme)\.css$/.test(x.href))};});
 const expectStableShell=async()=>{
  expect(await page.evaluate(()=>{const fixture=window.__payrollSpaFixture;return !!fixture&&fixture.body===document.body&&fixture.shell===document.querySelector('.app-shell')&&fixture.header===document.querySelector('.site-header')&&fixture.shared.every(link=>link.isConnected&&link.media!=='not all'&&!link.sheet?.disabled)&&!document.body.inert;})).toBe(true);
  await expect(page.locator('main')).toHaveCount(1);
  await expect(page).toHaveURL('http://127.0.0.1:4177/index.html');
  expect(documents).toBe(1);
  expect(htmlRequests).toEqual(['/index.html']);
 };
 const theme=page.locator('[data-theme-toggle]');
 if(await theme.getAttribute('aria-pressed')!=='true')await theme.click();
 // First settings visit is deliberately held. Navigation to an editor with
 // a synthetic invalid ID must still work and supersede the pending settings load.
 let releaseSettings,settingsRequested=false;
 const delayedSettings=new Promise(resolve=>{releaseSettings=resolve;});
 await page.route('**/backup.js',async route=>{settingsRequested=true;await delayedSettings;await route.fulfill({contentType:'application/javascript',body:readFileSync(new URL('../dist/backup.js',import.meta.url))});},{times:1});
 try{
  await page.getByRole('button',{name:'設定',exact:true}).click();
  await expect.poll(()=>settingsRequested).toBe(true);
  expect(await page.evaluate(()=>document.body.inert)).toBe(false);
  await page.evaluate(()=>{const link=document.createElement('button');link.type='button';link.id='fixture-edit-link';link.dataset.payrollScreen='edit';link.dataset.payrollParams='id=0';link.textContent='合成明細を編集';document.querySelector('main').prepend(link);});
  await page.locator('#fixture-edit-link').focus();await page.keyboard.press('Enter');
  await expect(page.locator('#edit-error')).toContainText('明細IDが不正です');
  await expectStableShell();
 }finally{releaseSettings();}
 // The completed older module must not replace the editor. Navigating back
 // then continues the existing settings and history assertions.
 await page.goBack();await readyUploadInput(page);await expectStableShell();
 let warmCssCount;
 for(let cycle=0;cycle<2;cycle++){
  await page.getByRole('button',{name:'設定',exact:true}).click();
  await expect(page.locator('#settings-menu')).toBeVisible();
  await expect(page).toHaveURL('http://127.0.0.1:4177/index.html');
  expect(await page.evaluate(()=>history.state.payrollRoute)).toBe('/index.html?screen=backup');
  await page.getByRole('button',{name:'設定',exact:true}).click();
  await expect(page.locator('#settings-menu')).toBeVisible();
  await expectStableShell();
  await expect(page.locator('.site-nav [aria-current=page]')).toHaveText('設定');
  await expect(page.locator('#settings-version [data-build-version]')).toHaveText(/^v\d+\.\d+\.\d+$/);
  await expect(page.locator('[data-theme-toggle]')).toHaveAttribute('aria-pressed','true');
  await page.locator('[data-settings-open=backup]').click();
  await expect(page.locator('#settings-backup-panel')).toBeVisible();
  expect(await page.evaluate(()=>history.state.payrollRoute)).toBe('/index.html?screen=backup#backup');
  await expectStableShell();
  await page.goBack();await readyUploadInput(page);await expect(page).toHaveURL(/\/index\.html$/);expect(await page.evaluate(()=>history.state.payrollRoute)).toBe('/index.html?screen=upload');await expectStableShell();
  await page.goForward();await expect(page.locator('#settings-backup-panel')).toBeVisible();await expectStableShell();
  await page.goBack();await readyUploadInput(page);await expectStableShell();
  if(cycle===0)warmCssCount=cssRequests.length;else expect(cssRequests.length).toBe(warmCssCount);
 }
 await expectStableShell();
 expect(uploadStartupFailures.get(page)).toEqual([]);
 // An actual reload enters through index.html. Even before main.js executes,
 // the canonical HTML must show progress rather than a silent empty screen.
 let releaseMain,mainRequested=false;
 const heldMain=new Promise(resolve=>{releaseMain=resolve;});
 await page.route('**/main.js',async route=>{mainRequested=true;await heldMain;await route.fulfill({contentType:'application/javascript',body:readFileSync(new URL('../dist/main.js',import.meta.url))});},{times:1});
 try{
  await page.reload({waitUntil:'commit'});
  await expect.poll(()=>mainRequested).toBe(true);
  await expect(page.locator('#payroll-startup-status[data-state=loading]')).toBeVisible();
 }finally{releaseMain();}
 await readyUploadInput(page);
 await expect(page.locator('#payroll-startup-status')).toHaveCount(0);
 await expect(page).toHaveURL('http://127.0.0.1:4177/index.html');
 expect(await page.evaluate(()=>history.state.payrollRoute)).toBe('/index.html?screen=upload');
 // The real common header must retain the selected home period on a direct
 // canonical edit entry. Invalid synthetic ID prevents any live vault access.
 await page.goto('/index.html?screen=edit#id=0&mode=calendar&year=2024&bonus=0&forecast=1&kind=salary');
 await expect(page.locator('#edit-error')).toContainText('明細IDが不正です');
 await page.evaluate(()=>{window.__homeReturnShell={body:document.body,header:document.querySelector('.site-header')};});
 await page.locator('.site-nav').getByRole('button',{name:'ホーム',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>history.state?.payrollRoute)).toBe('/index.html#mode=calendar&year=2024&bonus=0&forecast=1&kind=salary');
 await expect(page).toHaveURL('http://127.0.0.1:4177/index.html');
 expect(await page.evaluate(()=>window.__homeReturnShell.body===document.body&&window.__homeReturnShell.header===document.querySelector('.site-header'))).toBe(true);
});

// A failed ESM import must not poison navigation until the user manually
// reloads. Retrying the failed destination creates a fresh module graph.
test('SPA failed module keeps the editor usable and explicit retry recovers',async({page})=>{
 await page.goto('/index.html?screen=edit#id=0');
 await expect(page.locator('#edit-error')).toContainText('明細IDが不正です');
 await page.evaluate(()=>{window.__routeFailureDocument=document.body;});
 await page.route('**/backup.js',route=>route.abort('failed'),{times:1});
 await page.locator('.site-nav button[data-payroll-screen="backup"]').click();
 await expect(page.locator('.app-status:not([hidden])')).toContainText('もう一度画面を選択');
 await expect(page.locator('#edit-error')).toBeVisible();
 expect(await page.evaluate(()=>document.body===window.__routeFailureDocument)).toBe(true);
 expect(await page.evaluate(()=>history.state.payrollRoute)).toContain('screen=edit');
 // Retry is intentional: a cached failed import cannot be reliably retried
 // inside the same document, and must not trigger an automatic reload loop.
 await page.locator('.site-nav button[data-payroll-screen="backup"]').click();
 await expect(page.locator('#settings-menu')).toBeVisible();
 expect(await page.evaluate(()=>window.__routeFailureDocument)).toBeUndefined();
 expect(await page.evaluate(()=>history.state.payrollRoute)).toBe('/index.html?screen=backup');
 await page.reload();await expect(page.locator('#settings-menu')).toBeVisible();
 // A failed canonical entry must not leave its static loading toast spinning.
 await page.route('**/main.js',route=>route.abort('failed'),{times:1});
 await page.reload();
 await expect(page.locator('#payroll-startup-status[data-state=error]')).toContainText('再読み込みしてください');
 await page.reload();await expect(page.locator('#settings-menu')).toBeVisible();
 await expect(page.locator('#payroll-startup-status')).toHaveCount(0);
});

test('SPA reload timeout restores home and ignores the late module',async({page})=>{
 // Start with a real upload screen so reload uses the canonical history state.
 await page.goto('/index.html?screen=upload');await readyUploadInput(page);
 let release,requested=false,served=false;
 const held=new Promise(resolve=>{release=resolve;});
 await page.route('**/upload.js',async route=>{
  requested=true;await held;
  await route.fulfill({status:200,contentType:'application/javascript',body:readFileSync(uploadBundle)});served=true;
 },{times:1});
 try{
  await page.reload({waitUntil:'commit'});
  await expect.poll(()=>requested).toBe(true);
  await expect(page.locator('.app-status:not([hidden])')).toContainText('画面を読み込んでいます');
  await expect(page.getByRole('heading',{name:'収入ダッシュボード',exact:true})).toBeVisible({timeout:18_000});
  await expect(page.locator('#payroll-cloud-gate')).toBeVisible();
  expect(await page.evaluate(()=>new URL(history.state.payrollRoute,location.href).searchParams.has('screen'))).toBe(false);
 }finally{release();}
 await expect.poll(()=>served).toBe(true);
 // Wait for the actual late module evaluation, not just the HTTP response.
 await page.evaluate(async()=>{await import('/upload.js');});
 await expect(page.getByRole('heading',{name:'収入ダッシュボード',exact:true})).toBeVisible();
 await expect(page.locator('#file-input')).toHaveCount(0);
 await expect(page.locator('.app-status[data-state=loading]').filter({hasText:'画面を読み込んでいます'})).toHaveCount(0);
});

test('SPA superseded restore failure cannot leave an unmounted home',async({page})=>{
 let release,requested=false;
 const held=new Promise(resolve=>{release=resolve;});
 await page.route('**/upload.js',async route=>{requested=true;await held;await route.abort('failed');},{times:1});
 await page.route('**/backup.js',route=>route.abort('failed'),{times:1});
 try{
  await page.goto('/index.html?screen=upload',{waitUntil:'commit'});
  await expect.poll(()=>requested).toBe(true);
  await page.locator('.site-nav button[data-payroll-screen="backup"]').click();
  // The newer (non-initial) transition failed while the root HTML was hidden.
  // A real dashboard mount, including its auth gate, must happen in-place.
  await expect(page.getByRole('heading',{name:'収入ダッシュボード',exact:true})).toBeVisible();
  await expect(page.locator('#payroll-cloud-gate')).toBeVisible();
  expect(await page.evaluate(()=>new URL(history.state.payrollRoute,location.href).searchParams.has('screen'))).toBe(false);
 }finally{release();}
 await expect(page.locator('#settings-menu')).toHaveCount(0);
});

// Browser-side PDF upload/parse is exercised without a real payroll account.
test('synthetic PDF can enter the actual upload analysis UI without connecting to Graph', async ({page}) => {
 await page.goto('/index.html?screen=upload');
 const bytes=Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 /Kids [] >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
 await (await readyUploadInput(page)).setInputFiles({name:'synthetic-only.pdf',mimeType:'application/pdf',buffer:bytes});
 await expect(page.locator('.file-list__item').first()).toBeVisible();
 await expect(page.locator('.file-list__item').first()).toContainText('synthetic-only.pdf');
 // No authenticated vault: do not attempt to store the document in OneDrive.
});

// One-use handoff tests the REAL receiving page: an HTML blob must be rejected
// before an iframe ever receives a blob: URL. Deliberately no sign-in bypass.
test('year-end viewer rejects an HTML Blob handed off as a PDF', async ({page}) => {
 const id='11111111-1111-4111-8111-111111111111';
 const ticket='22222222-2222-4222-8222-222222222222';
 await page.addInitScript(({ticket})=>{
  const channel=new BroadcastChannel('payroll-yearend-view-v1-'+ticket);
  window.__syntheticPdfHandoffChannel=channel;
  channel.onmessage=event=>{
   if(event.data?.type==='ready')channel.postMessage({type:'pdf',id:event.data.id,ticket,
    pdf:new Blob(['<html><script>throw new Error("executable")</script></html>'],{type:'text/html'}),
    fileName:'synthetic-only.pdf'});
  };
 },{ticket});
 await page.goto('/view/index.html#yearend='+id+'&handoff='+ticket);
 await expect(page).toHaveURL(new RegExp('#yearend='+id+'$'));
 await expect(page).toHaveTitle('Payroll | PDF原本');
 await expect(page.locator('#pdf-status')).toContainText('PDF以外のMIME形式は閲覧できません。', {timeout:15000});
 await expect(page.locator('#pdf-reader')).toBeHidden();
 await expect(page.locator('#pdf-reader')).not.toHaveAttribute('src',/blob:/);
});

test('personal PDF handoff keeps fragment ID, strips ticket and never exposes original filename in title', async ({page}) => {
 const id=42,ticket='33333333-3333-4333-8333-333333333333';
 await page.addInitScript(({id,ticket})=>{
  const channel=new BroadcastChannel('payroll-pdf-handoff-v1-'+ticket);
  window.__syntheticPdfHandoffChannel=channel;
  channel.onmessage=event=>{
   if(event.data?.id!==id||event.data.ticket!==ticket)return;
   if(event.data.action==='ready')channel.postMessage({action:'loading',id,ticket});
   if(event.data.action==='start')channel.postMessage({action:'pdf',id,ticket,
    pdf:new Blob(['%PDF-1.7\nsynthetic-only\n%%EOF'],{type:'application/pdf'}),fileName:'synthetic-private-name.pdf'});
  };
 },{id,ticket});
 const navigations=[];
 page.on('request',request=>{const url=new URL(request.url());if(request.isNavigationRequest()&&url.pathname==='/view/index.html')navigations.push(url.search);});
 await page.goto('/view/index.html#id='+id+'&handoff='+ticket);
 await expect(page.locator('#pdf-reader')).toHaveAttribute('src',/^blob:/);
 await expect(page.locator('#pdf-reader')).toHaveAttribute('title','PDF原本');
 await expect(page.locator('header')).toHaveCount(0);
 const frame=await page.locator('#pdf-reader').evaluate(el=>({top:el.getBoundingClientRect().top,height:el.getBoundingClientRect().height,viewport:innerHeight}));
 expect(frame.top).toBe(0);expect(Math.abs(frame.height-frame.viewport)).toBeLessThanOrEqual(1);
 await expect(page).toHaveTitle('Payroll | PDF原本');
 await expect(page).toHaveURL(/\/view\/index\.html#id=42$/);
 expect(navigations).toEqual(['']);
});

test('legacy viewer route migrates without accepting a query ticket, malformed fragments fail closed', async ({page}) => {
 await page.goto('/view/index.html?id=0&handoff=ignored');
 await expect(page).toHaveURL(/\/view\/index\.html#id=0$/);
 await expect(page.locator('#pdf-status')).toContainText('PDF原本のIDが不正');
 await expect(page.locator('#pdf-reader')).toBeHidden();
 // Force a new document so this test exercises initialization rather than hashchange.
 await page.goto('/view/index.html?legacy=1#id=42&id=43');
 await expect(page.locator('#pdf-status')).toContainText('PDF原本のIDが不正');
 await expect(page.locator('#pdf-reader')).toBeHidden();
 await expect(page).toHaveTitle('Payroll | PDF原本');
});

// Responsive layout regression: no actual PDF is read and no OneDrive calls are made.
test('empty desktop upload is top-aligned and spacious, populated and mobile layouts remain usable', async ({ page, isMobile }) => {
  await page.goto('/index.html?screen=upload');
  const workspace = page.locator('.workspace');
  const drop = page.locator('#drop-zone');
  const mobilePicker = page.locator('#mobile-file-picker');
  await expect(workspace).toHaveClass(/is-empty/);
  if (isMobile) {
    await expect(drop).toBeHidden();
    await expect(mobilePicker).toBeVisible();
    return;
  }
  await expect(drop).toBeVisible();
  await expect(mobilePicker).toBeHidden();
  const empty = await drop.boundingBox();
  const area = await workspace.boundingBox();
  expect(empty).not.toBeNull();
  expect(area).not.toBeNull();
  expect(empty.width).toBeGreaterThan(420);
  expect(empty.height).toBeGreaterThan(210);
  expect(area.width - empty.width).toBeLessThan(40);
  expect(Math.abs((empty.x + empty.width / 2) - (area.x + area.width / 2))).toBeLessThan(30);
  expect(Math.abs(empty.y - area.y)).toBeLessThan(30); // top-aligned within content workspace
  await workspace.evaluate(node => node.classList.remove('is-empty'));
  const populated = await drop.boundingBox();
  expect(populated.height).toBeLessThan(empty.height);
  await expect(page.locator('.file-panel')).toBeVisible();
  await page.setViewportSize({ width: 820, height: 900 });
  await workspace.evaluate(node => node.classList.add('is-empty'));
  const tablet = await drop.boundingBox();
  expect(tablet.width).toBeGreaterThan(420);
  expect(tablet.height).toBeGreaterThan(180);
  const tabletWorkspace = await workspace.boundingBox();
  expect(tabletWorkspace).not.toBeNull();
  expect(Math.abs(tablet.y - tabletWorkspace.y)).toBeLessThan(30);
  expect(tabletWorkspace.width - tablet.width).toBeLessThan(40);
  await workspace.evaluate(node => node.classList.remove('is-empty'));
  expect((await drop.boundingBox()).height).toBeLessThan(tablet.height);
});

// Synthetic-only viewport fit checks, no Microsoft account or real PDF.
test('desktop upload has no footer-caused document scroll, including populated layout', async ({ page, isMobile }) => {
  if (isMobile) return; // On mobile, allow necessary natural page scrolling.
  for (const [width, height] of [[1280, 800], [820, 900]]) {
    await page.setViewportSize({ width, height });
    await page.goto('/index.html?screen=upload');
    // The compatibility entry mounts the upload screen asynchronously. An
    // absent footer is also true before mount, so wait for real upload readiness.
    await readyUploadInput(page);
    await expect(page.locator('.upload-page')).toBeVisible();
    await expect(page.locator('.workspace')).toHaveClass(/is-empty/);
    await expect(page.locator('.build-info')).toHaveCount(0);
    const fit = async () => page.evaluate(() => {
      const footer = document.querySelector('.upload-page');
      return {
        documentHeight: document.documentElement.scrollHeight,
        bodyHeight: document.body.scrollHeight,
        viewportHeight: window.innerHeight,
        footerBottom: footer.getBoundingClientRect().bottom,
      };
    });
    const empty = await fit();
    expect(empty.documentHeight - empty.viewportHeight).toBeLessThanOrEqual(1);
    expect(empty.bodyHeight - empty.viewportHeight).toBeLessThanOrEqual(1);
    expect(empty.footerBottom).toBeLessThanOrEqual(empty.viewportHeight + 1);
    await page.locator('.workspace').evaluate(node => node.classList.remove('is-empty'));
    await page.locator('.review-panel').evaluate(panel => {
      const sample = document.createElement('div');
      sample.style.height = '1800px';
      sample.setAttribute('data-layout-fixture', '');
      panel.append(sample);
    });
    await expect(page.locator('.file-panel')).toBeVisible();
    const populated = await fit();
    expect(populated.documentHeight - populated.viewportHeight).toBeLessThanOrEqual(1);
    expect(populated.footerBottom).toBeLessThanOrEqual(populated.viewportHeight + 1);
    const panel = await page.locator('.review-panel').evaluate(node => ({
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight,
      overflowY: getComputedStyle(node).overflowY,
    }));
    expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);
    expect(panel.overflowY).toBe('auto');
  }
  // Short windows allow natural scrolling rather than clipping the review.
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.goto('/index.html?screen=upload');
  await readyUploadInput(page);
  await expect(page.locator('.workspace')).toHaveClass(/is-empty/);
  await page.locator('.workspace').evaluate(node => node.classList.remove('is-empty'));
  const short = await page.locator('.review-panel').evaluate(panel => {
    const sample = document.createElement('div');
    sample.style.height = '1800px';
    panel.append(sample);
    return { height: document.documentElement.scrollHeight, viewport: innerHeight, overflowY: getComputedStyle(panel).overflowY };
  });
  expect(short.height).toBeGreaterThan(short.viewport);
  expect(short.overflowY).toBe('visible');
});

// Round4/B: real upload UI exercised with a text-only, synthetic, single-page PDF.
// No Microsoft sign-in or OneDrive mutation, and the Save button is never clicked.
function syntheticOnePagePdf(){
 const stream='BT /F1 12 Tf 15 350 Td (synthetic) Tj ET';
 const objects=[
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
 ];
 let source='%PDF-1.4\n';const offsets=[0];
 for(const [i,object] of objects.entries()){
  offsets.push(Buffer.byteLength(source));
  source+=`${i+1} 0 obj\n${object}\nendobj\n`;
 }
 const cross=Buffer.byteLength(source);
 source+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
 for(const offset of offsets.slice(1))source+=`${String(offset).padStart(10,'0')} 00000 n \n`;
 source+=`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${cross}\n%%EOF\n`;
 return Buffer.from(source);
}
// Hold only the first PDF digest: the later identical PDF hashes first.
// Real parser, real File objects, real DOM; no OneDrive or user data.
test('parallel PDF analysis preserves addition-order duplicates, focused rows and removal recovery',async({page})=>{
 await page.addInitScript(()=>{
  const original=SubtleCrypto.prototype.digest;
  let release;const gate=new Promise(resolve=>{release=resolve;});
  window.__pdfDigestTest={started:0,finished:0,release};
  SubtleCrypto.prototype.digest=async function(algorithm,bytes){
   const view=ArrayBuffer.isView(bytes)?new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength):new Uint8Array(bytes);
   const pdf=view.length>5&&String.fromCharCode(...view.subarray(0,5))==='%PDF-';
   if(!pdf)return original.call(this,algorithm,bytes);
   const order=++window.__pdfDigestTest.started;
   if(order===1)await gate;
   const result=await original.call(this,algorithm,bytes);window.__pdfDigestTest.finished++;return result;
  };
 });
 await page.goto('/index.html?screen=upload');
 const pdf=syntheticOnePagePdf(),rows=page.locator('.file-list__item');
 try{
  await (await readyUploadInput(page)).setInputFiles(['first.pdf','second.pdf'].map(name=>({name,mimeType:'application/pdf',buffer:pdf})));
  await expect(rows).toHaveCount(2);
  await expect.poll(()=>page.evaluate(()=>window.__pdfDigestTest.finished)).toBe(1);
  await expect(page.locator('#save-all')).toBeDisabled();
  await expect(rows.nth(1).locator('.file-status')).toHaveText('読み取り中');
  const button=rows.nth(1).locator('.file-list__select');
  await button.focus();
  await button.evaluate(el=>{window.__pdfOriginalRowButton=el;});
  await page.evaluate(()=>window.__pdfDigestTest.release());
  await expect(rows.nth(1).locator('.file-status')).toHaveText('同一PDF（保存対象外）');
  await expect(page.locator('#progress-wrap')).toBeHidden();
  expect(await button.evaluate(el=>el===window.__pdfOriginalRowButton&&document.activeElement===el)).toBe(true);
  await expect(rows.nth(0).locator('.file-status')).not.toHaveText('同一PDF（保存対象外）');
  await rows.nth(0).locator('.file-list__remove').click();
  await expect(rows).toHaveCount(1);
  await expect(page.locator('#read-result')).toContainText('文字を取得しました');
  await expect(rows.first().locator('.file-status')).not.toHaveText('同一PDF（保存対象外）');
  await expect(page.locator('#save-all')).toBeDisabled(); // not a valid payroll form
 }finally{await page.evaluate(()=>window.__pdfDigestTest.release());}
});

test('PDF picker stays disabled until the upload module has initialized',async({page})=>{
 let release,requested=false;
 const held=new Promise(resolve=>{release=resolve;});
 // Use the canonical SPA entry with the real built upload module. A standalone
 // upload template cannot start the router: only main.js initializes it.
 // Use the same exact built-entry/shared-chunk transport as the upload reload
 // tests. The module remains held below, and every readiness assertion stays.
 await page.route(url=>url.origin==='http://127.0.0.1:4177'&&/^\/(?:main\.js|payroll-shared-[A-Z0-9]+\.js)$/.test(url.pathname),
  route=>route.fulfill({status:200,contentType:'application/javascript',body:readFileSync(new URL('../dist'+new URL(route.request().url()).pathname,import.meta.url))}));
 await page.route(url=>url.origin==='http://127.0.0.1:4177'&&url.pathname==='/upload.js',async route=>{
  requested=true;
  await held;
  await route.fulfill({status:200,contentType:'application/javascript',body:readFileSync(uploadBundle)});
 });
 try {
  await page.goto('/index.html?screen=upload',{waitUntil:'commit'});
  await expect.poll(()=>requested,{message:'SPA requested the real upload module'}).toBe(true);
  // The real SPA does not mount the upload template before its module loads.
  await expect(page.locator('#file-input')).toHaveCount(0);
  await expect(page.locator('#mobile-file-picker')).toHaveCount(0);
  await expect(page.locator('#drop-zone')).toHaveCount(0);
  await expect(page.locator('#upload-guide')).toHaveCount(0);
 } catch(error) {
  const state=await page.evaluate(()=>({route:history.state?.payrollRoute,startup:document.getElementById('payroll-startup-status')?.dataset.state,picker:!!document.getElementById('file-input')})).catch(()=>null);
  console.error('Held upload startup diagnostics:',{requested,state,errors:uploadStartupFailures.get(page)??[]});
  throw error;
 } finally { release(); }
 await page.waitForLoadState('load');
 const input=await readyUploadInput(page);
 await expect(page.locator('#drop-zone')).toHaveAttribute('tabindex','0');
 await input.setInputFiles({name:'synthetic-startup.pdf',mimeType:'application/pdf',buffer:syntheticOnePagePdf()});
 await expect(page.locator('#review-content')).toBeVisible();
 await expect(page.locator('.file-list__item')).toHaveCount(1);
 await expect(page.locator('.file-list__item')).toContainText('synthetic-startup.pdf');
 await expect(page.locator('#employer-load')).toBeEnabled();
 await expect(page.locator('#read-result')).toContainText('文字を取得しました');
});

test('zero consent rejects stale inputs and never auto-selects itself',async({page})=>{
 await page.goto('/index.html?screen=upload');
 const zero=page.locator('#zero-missing-amounts');
 await expect(zero).not.toBeChecked();
 await expect(page.locator('#zero-approval')).toBeHidden();
 await (await readyUploadInput(page)).setInputFiles({
  name:'synthetic-only.pdf',mimeType:'application/pdf',buffer:syntheticOnePagePdf(),
 });
 await expect(page.locator('#review-content')).toBeVisible();
 await expect(page.locator('#review-form input[name="gross"]')).toHaveCSS('min-height','44px');
 await expect(page.locator('#save-all')).toHaveCSS('min-height','44px');
 await expect(page.locator('#save-all')).toBeDisabled();
 await expect(page.locator('#save-all')).toHaveCSS('opacity','0.55');
 // The synthetic PDF contains no salary layout, so no kind can be inferred.
 // The opt-in must stay hidden until the user explicitly selects salary/bonus.
 await expect(page.locator('#zero-approval')).toBeHidden();
 await expect(zero).not.toBeChecked();
 // The radio input is a visually hidden 1px control. Click the visible
 // segmented-choice label as a user would, not the hidden input's 1px box.
 // Keep the real pointer hit-test (no force:true / evaluate(click)).
 await expect(page.locator('body > .build-info')).toHaveCount(0);
 await page.locator('#review-form input[name="job"][value="main"] + span').click();
 await expect(page.locator('#review-form input[name="job"][value="main"]')).toBeChecked();
 await page.locator('#review-form input[name="kind"][value="salary"] + span').click();
 await expect(page.locator('#review-form input[name="kind"][value="salary"]')).toBeChecked();
 await expect(page.locator('#zero-approval')).toBeVisible();
 await expect(zero).not.toBeChecked();
 await page.locator('#review-form input[name="targetMonth"]').fill('2026-11');
 await page.locator('#review-form input[name="paymentDate"]').fill('2026-11-27');
 await page.locator('#review-form input[name="gross"]').fill('250000');
 await page.locator('#review-form input[name="net"]').fill('245000');
 await page.locator('#review-form input[name="taxable"]').fill('250000');
 await page.locator('#review-form input[name="nonTaxable"]').fill('0');
 const confirmation=page.locator('#upload-review-confirm');
 await expect(confirmation).toBeVisible();
 await expect(page.locator('#upload-review-confirmation [data-review-rows]')).toContainText('差額（計算値 − 入力値）');
 await expect(page.locator('#upload-review-confirmation [data-review-rows]')).toContainText('5,000円');
 // A separate taxable/non-taxable discrepancy must be visible and invalidate consent too.
 const taxable=page.locator('#review-form input[name="taxable"]');
 await taxable.fill('240000');
 await expect(page.locator('#upload-review-confirmation [data-review-rows]')).toContainText('差額（内訳合計 − 総支給額）');
 await expect(page.locator('#upload-review-confirmation [data-review-rows]')).toContainText('-10,000円');
 await taxable.fill('250000');
 await expect(confirmation).not.toBeChecked();
 await expect(page.locator('#save-all')).toBeDisabled();
 await confirmation.check();
 await expect(confirmation).toBeChecked();
 await expect(zero).toBeEnabled();
 await zero.check();
 await expect(zero).toBeChecked();
 // Changing just one field invalidates both the per-file review and the global
 // zero-conversion consent. It cannot silently apply to the updated form.
 await page.locator('#review-form input[name="residentTax"]').fill('0');
 await expect(zero).not.toBeChecked();
 await expect(confirmation).not.toBeChecked();
 await expect(page.locator('#save-all')).toBeDisabled();
 await reloadUploadDiscardingDraft(page);
 await expect(zero).not.toBeChecked();
 await expect(page.locator('#zero-approval')).toBeHidden();
});

// Without a connected vault, neither a role nor an employer is inferred from an unrecognized PDF.
// The raw identity is never an editable text field. No Microsoft sign-in is triggered automatically.
test('employer selection uses names and requires an available directory',async({page})=>{
 await page.goto('/index.html?screen=upload');
 const employer=page.locator('#employer-id');
 await expect(employer).toHaveCount(1);
 await (await readyUploadInput(page)).setInputFiles({name:'synthetic-employer.pdf',mimeType:'application/pdf',buffer:syntheticOnePagePdf()});
 await expect(page.locator('#review-content')).toBeVisible();
 await expect(page.locator('#employer-load')).toBeEnabled();
 await expect(page.locator('#employer-load')).toHaveText('保管庫を開く');
 await expect(page.locator('.employer-identity__help:not(#employer-status)')).toHaveCount(0);
 await expect(employer).toBeDisabled();
 expect(await employer.evaluate(el=>el.tagName)).toBe('SELECT');
 await expect(employer).toHaveValue('');
 await expect(employer.locator('option')).toHaveText(['未設定']);
 await expect(page.locator('#employer-create')).toHaveCount(0);
 const main=page.locator('#review-form input[name="job"][value="main"]');
 const side=page.locator('#review-form input[name="job"][value="side"]');
 await expect(main).not.toBeChecked();await expect(side).not.toBeChecked();
 await page.locator('#review-form input[name="job"][value="main"] + span').click();
 await expect(main).toBeChecked();await expect(employer).toHaveValue('');
 await page.locator('#review-form input[name="job"][value="side"] + span').click();
 await expect(side).toBeChecked();await expect(employer).toHaveValue('');
 await expect(page.locator('#payroll-cloud-gate')).toHaveCount(0);
 await reloadUploadDiscardingDraft(page);await expect(employer).toHaveValue('');
});

// A long modal scrolls its body only; header and footer stay in the viewport.
async function assertScrollableModal(dialog){
 const result=await dialog.evaluate(e=>{
  const body=e.querySelector('.operation-dialog__body'),header=e.querySelector('.operation-dialog__header'),actions=e.querySelector('.operation-dialog__actions');
  const bounds=el=>{const r=el.getBoundingClientRect();return [r.top,r.bottom];};
  const before=[bounds(header),actions?bounds(actions):null];
  body.scrollTop=body.scrollHeight;
  const after=[bounds(header),actions?bounds(actions):null];
  const content=body.querySelector('.operation-dialog__data');
  return {scrolled:body.scrollTop>0,outer:e.scrollHeight<=e.clientHeight+1&&e.scrollTop===0,visible:after.flat().filter(v=>v!==null).every(v=>v>=0&&v<=innerHeight+1),fixed:JSON.stringify(before)===JSON.stringify(after),single:!content||content.scrollHeight<=content.clientHeight+1};
 });
 expect(result).toEqual({scrolled:true,outer:true,visible:true,fixed:true,single:true});
}

// A single PDF diagnostic dialog: cancellation must never reveal the raw text.
test('PDF diagnostic uses one dialog and copies only the selected disclosure mode',async({page})=>{
 await page.addInitScript(()=>{window.syntheticCopies=[];window.syntheticClipboardFailure=false;Object.defineProperty(navigator,'clipboard',{configurable:true,value:{async writeText(text){if(window.syntheticClipboardFailure)throw new Error("synthetic clipboard failure");window.syntheticCopies.push(text);}}});});
 await page.goto('/index.html?screen=upload');
 await (await readyUploadInput(page)).setInputFiles({name:'synthetic-dialog.pdf',mimeType:'application/pdf',buffer:syntheticOnePagePdf()});
 await expect(page.locator('#review-content')).toBeVisible();
 const trigger=page.locator('#diagnostic-button');
 await expect(trigger).toBeVisible();
 await expect(page.locator('.file-list__current')).toHaveCount(0);
 await expect(page.locator('.file-list__item.is-selected .file-list__select')).toHaveAttribute('aria-pressed','true');
 for(const theme of ['light','dark']){
  await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;},theme);
  await trigger.click();
  const outer=page.locator('#diagnostic-dialog'),shared=outer.locator('#diagnostic-shared'),copy=outer.locator('#diagnostic-copy');
  await expect(copy).toBeEnabled();await expect(shared).toHaveText(/\[マスク済み\]/);await expect(shared).not.toHaveText(/"synthetic"/);
  await expect(outer.locator('#diagnostic-mode-shared')).toBeChecked();
  const originalOutput=await shared.textContent();
  await shared.evaluate(el=>{el.textContent=(el.textContent+'\n').repeat(150);});
  await assertScrollableModal(outer);
  await shared.evaluate((el,text)=>{el.textContent=text;},originalOutput);await expect(page.locator('dialog[open]')).toHaveCount(1);
  await copy.click();expect(await page.evaluate(()=>window.syntheticCopies.at(-1))).not.toContain('"synthetic"');
  await outer.getByText('原文（個人情報を含む）',{exact:true}).click();await expect(shared).toHaveText(/"synthetic"/);
  await expect(copy).toHaveText('個人情報を含む原文をコピー');await expect(page.locator('dialog[open]')).toHaveCount(1);
  await copy.click();expect(await page.evaluate(()=>window.syntheticCopies.at(-1))).toContain('"synthetic"');
  await page.evaluate(()=>{window.syntheticClipboardFailure=true;});
  await copy.click();await expect(outer.getByRole('status')).toHaveText('コピーできませんでした。もう一度お試しください。');
  expect(await page.evaluate(()=>window.getSelection().toString())).toBe('');
  await outer.getByText('共有用（文字を伏せる）',{exact:true}).click();await expect(shared).not.toHaveText(/"synthetic"/);
  await copy.click();await expect(outer.getByRole('status')).toHaveText('自動コピーできませんでした。共有用データを選択しました。');
  const selected=await page.evaluate(()=>window.getSelection().toString());expect(selected).toContain('[マスク済み]');expect(selected).not.toContain('"synthetic"');
  await page.evaluate(()=>{window.syntheticClipboardFailure=false;});
  await copy.click();expect(await page.evaluate(()=>window.syntheticCopies.at(-1))).not.toContain('"synthetic"');
  await outer.locator('#diagnostic-close').click();await expect(outer).toBeHidden();await expect(shared).toHaveText('');expect(await page.evaluate(()=>window.getSelection().toString())).toBe('');
  await trigger.click();await expect(copy).toBeEnabled();await expect(shared).not.toHaveText(/"synthetic"/);
  await page.keyboard.press('Escape');await expect(outer).toBeHidden();await expect(shared).toHaveText('');expect(await page.evaluate(()=>window.getSelection().toString())).toBe('');
 }
});

// Retired local data operations are absent; current OneDrive cleanup stays visible.
test('settings expose Microsoft details and OneDrive cleanup without opening the vault',async({page})=>{
 await page.goto('/index.html?screen=backup');
 await page.getByRole('button',{name:/^Microsoft接続・認証/}).click();
 await expect(page.locator('#backup-cloud-status')).toContainText('Client ID未設定');
 await expect(page.locator('#backup-cloud-client-id')).toBeVisible();
 await expect(page.locator('#backup-cloud-client-id')).toHaveAttribute('name','username');
 await expect(page.locator('#backup-cloud-client-id')).toHaveAttribute('autocomplete','username');
 await expect(page.locator('#backup-cloud-redirect-uri')).toBeVisible();
 await expect(page.locator('#backup-cloud-advanced summary')).toHaveCount(0);
 await expect(page.getByText('Microsoft接続の詳細設定',{exact:true})).toHaveCount(0);
 await page.getByRole('button',{name:/^メンテナンス/}).click();
 await expect(page.locator('#cloud-cleanup-check')).toBeVisible();
 await expect(page.locator('#cloud-cleanup-delete')).toBeHidden();
 await expect(page.locator('.settings-legacy details,#migrate-legacy-cloud,#legacy-cleanup-check,#legacy-cleanup-delete')).toHaveCount(0);
 await expect(page.locator('#payroll-cloud-gate')).toHaveCount(0);
});

// Real category navigation, no account or backup operations are invoked.
test('settings overview separates categories and retains only in-page drafts',async({page})=>{
 await page.goto('/index.html?screen=backup');
 const menu=page.locator('#settings-menu');
 const version=page.locator('#settings-version');
 await expect(version).toBeVisible();
 await expect(version.locator('[data-build-version]')).toHaveText(/^v\d+\.\d+\.\d+$/);
 const buildDetails=page.locator('[data-build-details]');
 await expect(buildDetails).toHaveText(/^\d{4}[/.-]\d{1,2}[/.-]\d{1,2} .+ · (?:[a-f0-9]{4,64}|local)$/);
 await expect(version.locator('[data-build-details]')).toHaveCount(0);
 // Release notes are accessible before connecting or unlocking, without extra navigation.
 const historyDialog=page.getByRole('dialog',{name:'アップデート履歴'});
 const buildVersion=await version.locator('[data-build-version]').textContent();
 await buildDetails.click();await expect(historyDialog).toBeHidden();
 await version.focus();await page.keyboard.press('Enter');
 await expect(historyDialog).toBeVisible();
 await expect(historyDialog.locator('.release-history__entry').first().locator('strong').first()).toHaveText(buildVersion);
 await expect(historyDialog.getByText('最新版',{exact:true})).toHaveCount(1);
 const historyClose=historyDialog.locator('.operation-dialog__header #release-history-close');
 await expect(historyClose).toHaveText('×');
 await expect(historyClose).toHaveAccessibleName('閉じる');
 await expect(historyClose).toBeFocused();
 const historyBody=historyDialog.locator('#release-history-content');
 await historyBody.evaluate(el=>{el.scrollTop=el.scrollHeight;});
 await expect(historyClose).toBeInViewport();
 const bodyRect=await historyBody.boundingBox(),closeRect=await historyClose.boundingBox();
 expect(closeRect.y+closeRect.height).toBeLessThanOrEqual(bodyRect.y+1);
 await expect(historyDialog.getByText('Payroll 初期公開',{exact:true})).toBeVisible();
 await page.keyboard.press('Escape');await expect(historyDialog).toBeHidden();await expect(version).toBeFocused();
 await page.route('**/release-notes.json',route=>route.fulfill({status:503,body:'unavailable'}));
 await version.click();await expect(historyDialog.getByText(/履歴を読み込めませんでした/)).toBeVisible();
 await historyDialog.getByRole('button',{name:'閉じる',exact:true}).click();
 await expect(historyDialog).toBeHidden();
 await page.unroute('**/release-notes.json');
 const personal=menu.getByRole('button',{name:"バックアップ",exact:true});
 const viewport=page.viewportSize();
 const left=await menu.boundingBox();
 const right=await page.locator('#settings-auth-panel').boundingBox();
 expect(left).not.toBeNull();expect(right).not.toBeNull();
 if(viewport.width>760)expect(right.x).toBeGreaterThanOrEqual(left.x+left.width);
 else expect(right.y).toBeGreaterThanOrEqual(left.y+left.height);
 await expect(personal).toBeEnabled();
 await expect(menu).toBeVisible();
 await expect(page.locator('.settings-group:visible')).toHaveCount(1);
 await personal.click();
 await expect(page.locator('#restore-preview')).toHaveText('バックアップファイルを選択してください。');
 await expect(page.locator('#ye-restore-preview')).toHaveText('バックアップファイルを選択してください。');
 await expect(page.locator('#settings-personal-panel')).toBeVisible();
 await expect(page.locator('.settings-group:visible')).toHaveCount(1);
 await expect(page.locator('#settings-page-title')).toHaveText('設定');
 await expect(personal).toHaveAttribute('aria-current','true');
 await expect(version).toBeVisible();
 await expect(page.locator('#restore-button')).toBeHidden();
 await expect(page.locator('#restore-add-inspect')).toBeHidden();
 await expect(page.locator('#restore-button')).toHaveText('置き換えて復元');
 await expect(page.locator('#restore-add-button')).toHaveText('明細を追加復元');
 await expect(page.locator('#restore-add-button')).toBeDisabled();
 await expect(page.locator('#restore-add-inspect')).toBeDisabled();
 await expect(page.locator('#restore-add-ack')).toHaveCount(0);
 await expect(page.locator('#restore-ack')).toHaveCount(0);
 const secret=page.locator('#export-password');
 await secret.fill('synthetic-only');
 await page.locator('[data-toggle-password="export-password"]').click();
 await expect(secret).toHaveAttribute('type','text');
 const historyLength=await page.evaluate(()=>history.length);
 const auth=menu.getByRole('button',{name:/^Microsoft接続・認証/});
 await auth.click();
 await expect(secret).toHaveAttribute('type','password');
 await expect(secret).toBeHidden();
 await expect(menu).toBeVisible();
 await expect(version).toBeVisible();
 await personal.click();
 await expect(secret).toBeVisible();
 await expect(secret).toHaveValue('synthetic-only');
 await expect(secret).toHaveAttribute('type','password');
 expect(await page.evaluate(()=>history.length)).toBe(historyLength);
 await expect(page.locator('#settings-yearend-panel')).toBeVisible();
 await expect(page.locator('#ye-restore-commit')).toBeHidden();
 await expect(page.locator('#ye-restore-commit')).toHaveText('従業員を追加復元');
 await expect(page.locator('#ye-restore-commit')).toBeDisabled();
 await expect(page.locator('#ye-restore-ack')).toHaveCount(0);
 await expect(page.locator('#settings-personal-panel')).toBeVisible();
 await expect(menu.locator('button')).toHaveCount(5);
 await menu.getByRole('button',{name:/^通知履歴/}).click();
 await expect(page.locator('#settings-notifications-panel')).toBeVisible();
 await expect(page.locator('#notification-empty')).toBeVisible();
 await expect(page.locator('#notification-confirm-all')).toHaveCount(0);
 await expect(menu.locator('[data-settings-open=notifications]')).toHaveText('通知履歴');
 const notificationFilter=page.locator('#notification-filter');
 await expect(notificationFilter).toHaveValue('all');
 await notificationFilter.selectOption('error');
 await expect(page.locator('#notification-empty')).toBeVisible();
 await notificationFilter.selectOption('all');
 await expect(page.locator('#payroll-cloud-gate')).toHaveCount(0);
 await menu.getByRole('button',{name:/^勤務先管理/}).click();
 await expect(page.locator('#settings-backup-panel')).toBeHidden();
 await expect(page.locator('#settings-employers-panel')).toBeVisible();
 await expect(page.locator('#employer-directory-load')).toBeEnabled();
 await expect(page.locator('#employer-directory-load')).toHaveText('保管庫を開く');
 await expect(page.locator('#employer-directory-form')).toBeHidden();
 await expect(page.locator('#employer-directory-save')).toBeDisabled();
 await expect(page.locator('#employer-bulk-panel')).toBeHidden();
 await expect(page.locator('#employer-bulk-save')).toBeDisabled();
 await expect(page.locator('#payroll-cloud-gate')).toHaveCount(0);
 await menu.getByRole('button',{name:/^メンテナンス/}).click();
 await expect(page.locator('#detached-original-check')).toBeVisible();
 await expect(page.locator('#detached-original-check')).toHaveText('本人のPDFを確認');
 await expect(page.locator('#detached-yearend-check')).toBeVisible();
 await expect(page.locator('#detached-yearend-check')).toHaveText('年末調整のPDFを確認');
 await expect(page.locator('#detached-original-list > li')).toHaveCount(0);
 await expect(page.locator('#legacy-cleanup-delete')).toHaveCount(0);
 await expect(page.locator('#cloud-cleanup-check')).toBeVisible();
 await expect(page.locator('#payroll-income-publish,#payroll-income-cutover')).toHaveCount(0);
 await expect(page.locator('#settings-auth-panel')).toBeHidden();
 await auth.click();
 await expect(page.locator('#settings-auth-panel')).toBeVisible();
 await page.locator('#change-current').fill('synthetic-current-passphrase');
 await page.locator('#change-new').fill('synthetic-new-passphrase');
 await page.locator('#change-confirm').fill('synthetic-new-passphrase');
 await page.locator('#change-passphrase-button').click();
 const confirm=page.locator('dialog.operation-dialog[open]');
 await expect(confirm).toBeVisible();
 // The actual confirmation must block category changes and cancel before any vault operation.
 await page.evaluate(()=>document.querySelector('[data-settings-open="maintenance"]').click());
 await expect(page.locator('#settings-auth-panel')).toBeVisible();
 await expect(menu).toBeVisible();
 await page.keyboard.press('Escape');
 await expect(confirm).toHaveCount(0);
 await expect(page.locator('#payroll-cloud-gate')).toHaveCount(0);
 await expect(page.locator('.settings-group:visible')).toHaveCount(1);
 await expect(version).toBeVisible();
 await expect(page.locator('#payroll-cloud-gate')).toHaveCount(0);
});

// Measure the real source markup and shared CSS in a static, synthetic fixture.
// No application script is run, no auth gate is bypassed, and no data is loaded.
test('shared disclosure, statement columns and settings spacing stay aligned', async ({ page }) => {
 // Keep the checked-in HTML intact. Block scripts and network access instead
 // of attempting to sanitize HTML with regular expressions. Only explicitly
 // approved local stylesheet files are added to the isolated document.
 const pages = new Set(['index.html','upload/index.html','edit/index.html',
  'year-end-assist/index.html','backup/index.html']);
 const styles = new Map(['ress','style','dashboard','cloud','theme','upload','vault','year-end-assist']
  .map(name=>{const url=new URL(`../public/styles/${name}.css`,import.meta.url);return [url.href,url];}));
 const fixtureCsp = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; object-src 'none'; base-uri 'none'; form-action 'none'";
 await page.route('**/*',route=>route.abort('blockedbyclient'));
 const fixture = async name => {
  if (!pages.has(name)) throw new Error('Unknown static fixture');
  const url = new URL('../public/'+name,import.meta.url);
  const html = readFileSync(url,'utf8');
  if (!html.includes('<head>')) throw new Error('Missing fixture head');
  // Insert the restrictive policy before any executable markup. The source's
  // own CSP remains in place as an additional policy.
  await page.setContent(html.replace('<head>',`<head><meta http-equiv="Content-Security-Policy" content="${fixtureCsp}">`));
  const hrefs = await page.locator('link[rel="stylesheet"]').evaluateAll(links=>links.map(link=>link.getAttribute('href')));
  expect(hrefs.length).toBeGreaterThan(0);
  for (const href of hrefs) {
   const stylesheet = new URL(href,new URL('../public/index.html',import.meta.url));
   stylesheet.search = '';
   const source = styles.get(stylesheet.href);
   if (!source) throw new Error('Unexpected static fixture stylesheet');
   await page.addStyleTag({content:readFileSync(source,'utf8')});
  }
  await expect(page.locator('meta[http-equiv="Content-Security-Policy"]').first()).toHaveAttribute('content',fixtureCsp);
  for(const theme of ['light','dark']){
   await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
   const selects=await page.locator('select').evaluateAll(nodes=>nodes.map(node=>{const c=getComputedStyle(node);return [c.appearance,c.backgroundImage,c.backgroundRepeat,parseFloat(c.paddingRight)];}));
   for(const [appearance,image,repeat,padding] of selects){expect(appearance).toBe('none');expect(image).toContain('data:image/svg+xml');expect(repeat).toBe('no-repeat');expect(padding).toBeGreaterThanOrEqual(27);}
   const radii=await page.locator('.card').evaluateAll(nodes=>nodes.map(node=>[Boolean(node.closest('.settings-page')),getComputedStyle(node).borderRadius]));
   for(const [settings,radius] of radii)expect(radius).toBe(settings?'9px':'14px');
   const dropZoneId=name==='upload/index.html'?'#drop-zone':name==='year-end-assist/index.html'?'#yea-pdf-dropzone':null;
   if(dropZoneId){
    const dropZone=page.locator(dropZoneId);
    await expect(dropZone).toHaveCount(1);
    const appearance=await dropZone.evaluate(node=>{
     const inner=getComputedStyle(node),outer=getComputedStyle(node.closest('.upload-zone-card'));
     return [inner.borderRadius,inner.borderTopStyle,inner.borderTopWidth,outer.borderRadius];
    });
    expect(appearance).toEqual(['9px','dashed','2px','14px']);
   }
   const smallRadii=await page.locator('.selected-file,.file-list__item,.yea-month,.yea-person-option,.registration-month,.yea-memo-textarea').evaluateAll(nodes=>nodes.map(node=>getComputedStyle(node).borderRadius));
   for(const radius of smallRadii)expect(radius).toBe('9px');
   const dynamicRadii=await page.evaluate(()=>{
    const cases=[['.yea-page','yea-month', '9px'],['.yea-page','yea-person-option','9px'],['.registration-grid','registration-month','9px'],['.file-list','file-list__item','9px'],['body','payroll-cloud-dialog','14px']];
    return cases.flatMap(([parent,klass,expected])=>{const host=document.querySelector(parent);if(!host)return [];const node=document.createElement('div');node.className=klass;host.append(node);const radius=getComputedStyle(node).borderRadius;node.remove();return [[radius,expected]];});
   });
   for(const [radius,expected] of dynamicRadii)expect(radius).toBe(expected);
  }
  await expect(page.locator('#payroll-cloud-gate')).toHaveCount(0);
 };
 for (const theme of ['light','dark']) {
  await fixture('index.html');
  const home=await page.evaluate(theme=>{
   document.documentElement.dataset.theme=theme;
   for(const id of ['forecast-panel','monthly-registration']){const d=document.getElementById(id);d.hidden=false;d.open=true;}
   document.querySelector('.total-breakdown').open=true;
   document.querySelector('#download-side-zip').disabled=false;
   const el=s=>document.querySelector(s),rect=s=>el(s).getBoundingClientRect(),css=s=>getComputedStyle(el(s));
   const x=s=>rect(s).left+parseFloat(css(s).paddingLeft);
   return {offset:x('.total-breakdown summary')-x('#forecast-heading'),border:css('.registration-card__heading').borderBottomWidth,
    listOffset:rect('#main-records').top-rect('#side-records').top,radioOpacity:css('.statement-filter input').opacity,
    width:innerWidth,overflow:document.documentElement.scrollWidth-innerWidth};
  },theme);
  await expect(page.locator('#side-zip-status')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'PDFを追加',exact:true})).toHaveCount(1);
  expect(Math.abs(home.offset)).toBeLessThan(1);
  expect(home.border).toBe('0px');expect(home.radioOpacity).toBe('0');expect(home.overflow).toBe(0);
  if(home.width>640)expect(Math.abs(home.listOffset)).toBeLessThan(1);
  const originalViewport=page.viewportSize();
  for(const width of [1280,861,860,850,851,641,640,390,320]){
   await page.setViewportSize({width,height:900});
   await fixture('index.html');
   const metrics=await page.evaluate(theme=>{
    document.documentElement.dataset.theme=theme;
    const details=document.querySelector('.total-breakdown');details.open=true;
    const grid=details.querySelector('.total-card__details'),box=grid.getBoundingClientRect();
    const cells=[...grid.children].map(e=>{const c=getComputedStyle(e),r=e.getBoundingClientRect();return {left:r.left-box.left,right:r.right-box.left,top:r.top,bottom:r.bottom,borders:[c.borderLeftWidth,c.borderTopWidth,c.borderRightWidth,c.borderBottomWidth]};});
    return {groups:details.querySelectorAll('.total-card__details').length,width:box.width,cells};
   },theme);
   expect(metrics.groups).toBe(1);expect(metrics.cells).toHaveLength(8);
   for(const [i,cell] of metrics.cells.entries()){
    const columns=width<=850?2:i<3?3:5,position=width<=850?i%2:i<3?i:i-3;
    expect(cell.borders).toEqual([position?'1px':'0px',(width<=850?i>=2:i>=3)?'1px':'0px','0px','0px']);
    expect(Math.abs(cell.left-metrics.width*position/columns)).toBeLessThan(1);
    expect(Math.abs(cell.right-metrics.width*(position+1)/columns)).toBeLessThan(1);
    if(position)expect(cell.top).toBe(metrics.cells[i-1].top);
    else if(i)expect(cell.top).toBe(metrics.cells[i-1].bottom);
   }
   const controls=await page.evaluate(theme=>{
    document.documentElement.dataset.theme=theme;
    const r=s=>document.querySelector(s).getBoundingClientRect();
    const header=r('.statements-card__header'),title=r('#statements-heading'),filter=r('.statement-filter');
    return {right:header.right-filter.right,center:(title.top+title.bottom-filter.top-filter.bottom)/2,
     gap:filter.left-title.right,height:r('.statement-filter span').height,padding:parseFloat(getComputedStyle(document.querySelector('.statement-filter span')).paddingInlineStart),overflow:document.documentElement.scrollWidth-innerWidth};
   },theme);
   expect(Math.abs(controls.right)).toBeLessThan(1);expect(Math.abs(controls.center)).toBeLessThan(1);
   expect(controls.gap).toBeGreaterThanOrEqual(0);expect(controls.height).toBe(32);expect(controls.padding).toBeGreaterThanOrEqual(7);expect(controls.overflow).toBe(0);
   const footer=await page.evaluate(()=>{
    const card=document.querySelector('.statements-card'),footer=document.querySelector('.site-footer'),style=getComputedStyle(footer);
    return {gap:footer.getBoundingClientRect().top-card.getBoundingClientRect().bottom,border:style.borderTopWidth,padding:style.paddingTop};
   });
   expect(footer).toEqual({gap:width<=640?12:0,border:'1px',padding:'12px'});
   await expect(page.getByRole('button',{name:'PDFを追加',exact:true})).toHaveCount(1);
   // The source starts disabled until a dashboard view has been loaded.
   for(const radio of await page.locator('input[name="statement-kind"]').all())await expect(radio).toBeDisabled();
   await page.locator('input[name="statement-kind"]').evaluateAll(nodes=>nodes.forEach(node=>node.disabled=false));
   await page.locator('.statement-filter label').nth(1).click();
   await expect(page.locator('input[name="statement-kind"][value="salary"]')).toBeChecked();
   await page.keyboard.press('ArrowRight');
   await expect(page.locator('input[name="statement-kind"][value="bonus"]')).toBeChecked();
   const statementGridLayout=()=>{
    const form=document.querySelector('#review-form'),grids=[...form.querySelectorAll('.form-grid')];
    const conditional=[...form.querySelectorAll('[data-salary-only],[data-bonus-only]')],hidden=conditional.map(e=>e.hidden);
    try{return ['salary','bonus'].map(kind=>{
     for(const e of conditional)e.hidden=e.hasAttribute('data-salary-only')?kind==='bonus':kind!=='bonus';
     return grids.map(grid=>{
      const r=grid.getBoundingClientRect(),rows=[];
      const positions=[...grid.children].filter(e=>!e.hidden).map(e=>{
       const b=e.getBoundingClientRect(),control=e.querySelector('input,select');let row=rows.findIndex(y=>Math.abs(y-b.top)<=1);if(row<0){row=rows.length;rows.push(b.top);}
       if(b.width<=0||b.left<r.left-1||b.right>r.right+1)throw new Error('Statement field outside its grid');
       return [control.name||control.id,row,b.left>r.left+1?1:0];
      });
      return {columns:getComputedStyle(grid).gridTemplateColumns.split(' ').length,overflow:grid.scrollWidth>grid.clientWidth+1,positions};
     });
    });}finally{conditional.forEach((e,i)=>e.hidden=hidden[i]);}
   };
   await fixture('upload/index.html');
   const upload=await page.evaluate(theme=>{
    document.documentElement.dataset.theme=theme;
    const r=s=>document.querySelector(s).getBoundingClientRect();
    const content=r('.upload-page'),zone=r('.upload-zone-card');
    return {left:zone.left-content.left,right:content.right-zone.right,
     width:r('.workspace').width-content.width,overflow:document.documentElement.scrollWidth-innerWidth};
   },theme);
   expect(Math.abs(upload.left)).toBeLessThan(1);expect(Math.abs(upload.right)).toBeLessThan(1);
   expect(Math.abs(upload.width)).toBeLessThan(1);expect(upload.overflow).toBe(0);
   await expect(page.locator('.file-panel')).toBeHidden();await expect(page.locator('.review-panel')).toBeHidden();
   await page.mouse.move(0,0);
   const uploadHeading=await page.locator('.upload-heading h1').evaluate(e=>{const c=getComputedStyle(e),r=e.getBoundingClientRect();return [c.fontSize,c.fontWeight,c.lineHeight,r.left,r.top];});
   const uploadFile=await page.locator('.selected-file').evaluate(e=>{const c=getComputedStyle(e),n=getComputedStyle(e.querySelector('strong'));return [c.backgroundColor,c.borderColor,c.borderRadius,n.fontSize,n.fontWeight];});
   await page.evaluate(()=>{
    document.querySelector('.workspace').classList.remove('is-empty');document.querySelector('#review-content').hidden=false;
    document.querySelector('#selected-name').textContent='synthetic-long-filename-'.repeat(8)+'.pdf';
    const refresh=document.querySelector('#employer-load');refresh.textContent='勤務先一覧を更新';refresh.hidden=false;
   });
   const uploadActions=await page.evaluate(()=>{
    const r=s=>document.querySelector(s).getBoundingClientRect(),a=r('.selected-file__actions'),f=r('.selected-file'),o=r('#open-pdf'),d=r('#diagnostic-button'),e=r('#employer-id'),u=r('#employer-load'),er=r('.employer-identity__row');
    return {square:Math.abs(d.width-d.height)<1&&Math.abs(o.width-o.height)<1,sameHeight:Math.abs(o.height-d.height)<1,inside:d.right<=a.right+1&&a.right<=f.right+1&&o.right<=d.left+1&&Math.abs(o.top-d.top)<1&&Math.abs((f.top+f.bottom-o.top-o.bottom)/2)<1,refreshInside:u.right<=er.right+1&&(innerWidth<=390?u.top>=e.bottom-1&&Math.abs(e.width-u.width)<=1:e.right<=u.left+1),refreshAligned:Math.abs(e.height-u.height)<1};
   });
   expect(uploadActions.square).toBe(true);expect(uploadActions.sameHeight).toBe(true);expect(uploadActions.inside).toBe(true);
   expect(uploadActions.refreshInside).toBe(true);if(width>390&&width<=430)expect(uploadActions.refreshAligned).toBe(true);

   const uploadFormLayout=await page.evaluate(statementGridLayout);
   for(const grids of uploadFormLayout)for(const grid of grids){expect(grid.columns).toBe(2);expect(grid.overflow).toBe(false);}
   await fixture('edit/index.html');
   const edit=await page.evaluate(theme=>{
    document.documentElement.dataset.theme=theme;
    document.querySelector('#editor').hidden=false;
    const r=s=>document.querySelector(s).getBoundingClientRect();
    const original=r('#original-pdf'),download=r('#download-pdf'),remove=r('#edit-delete'),icon=r('#download-pdf .icon');
    const appearance=s=>{const c=getComputedStyle(document.querySelector(s));return [c.borderColor,c.borderWidth,c.borderStyle,c.borderRadius,c.backgroundColor,c.color];};
    return {original:original.height,download:download.height,width:download.width,remove:remove.height,allSquare:[original,download,remove,r('#record-diagnostic-open')].every(x=>Math.abs(x.width-x.height)<1),
     originalStyle:appearance('#original-pdf'),downloadStyle:appearance('#download-pdf'),removeStyle:appearance('#edit-delete'),
     icon:[icon.width,icon.height],overflow:document.documentElement.scrollWidth-innerWidth};
   },theme);
   expect(await page.evaluate(statementGridLayout),`${width}px ${theme} salary/bonus form layout`).toEqual(uploadFormLayout);
   const editHeading=await page.locator('.upload-heading h1').evaluate(e=>{const c=getComputedStyle(e),r=e.getBoundingClientRect();return [c.fontSize,c.fontWeight,c.lineHeight,r.left,r.top];});
   const editFile=await page.locator('.selected-file').evaluate(e=>{const c=getComputedStyle(e),n=getComputedStyle(e.querySelector('strong'));return [c.backgroundColor,c.borderColor,c.borderRadius,n.fontSize,n.fontWeight];});
   expect(editHeading).toEqual(uploadHeading);expect(editFile).toEqual(uploadFile);
   // Showing the refresh control must not shift the shared heading either.
   const refreshControl=page.locator('#edit-recheck');
   await refreshControl.evaluate(e=>e.hidden=false);
   const refreshedHeading=await page.locator('.upload-heading h1').evaluate(e=>{const c=getComputedStyle(e),r=e.getBoundingClientRect();return [c.fontSize,c.fontWeight,c.lineHeight,r.left,r.top];});
   expect(refreshedHeading).toEqual(uploadHeading);
   const headingActionsFit=await page.evaluate(()=>{
    const r=s=>document.querySelector(s).getBoundingClientRect(),title=r('.upload-heading h1'),refresh=r('#edit-recheck'),home=r('.edit-home');
    return refresh.right<=home.left+1&&Math.abs(refresh.top-home.top)<=1&&home.right<=innerWidth&&(title.bottom<=refresh.top||title.right<=refresh.left)&&document.documentElement.scrollWidth===innerWidth;
   });
   expect(headingActionsFit).toBe(true);
   await refreshControl.evaluate(e=>e.hidden=true);
   expect(edit.download).toBe(edit.original);expect(edit.download).toBe(edit.remove);
   expect(edit.width).toBe(edit.download);expect(edit.allSquare).toBe(true);expect(edit.icon).toEqual([14,14]);expect(edit.overflow).toBe(0);
   expect(edit.downloadStyle).toEqual(edit.originalStyle);
   expect(edit.removeStyle).toEqual(edit.originalStyle);
   await page.addStyleTag({content:'.selected-file__actions .btn { transition: none !important; }'});
   const hoveredStyle=id=>page.locator(id).evaluate(el=>{const c=getComputedStyle(el);return [c.borderColor,c.backgroundColor,c.color];});
   await page.locator('#original-pdf').hover();const originalHover=await hoveredStyle('#original-pdf');
   await page.locator('#download-pdf').hover();expect(await hoveredStyle('#download-pdf')).toEqual(originalHover);
   await page.locator('#edit-delete').hover();expect(await hoveredStyle('#edit-delete')).toEqual(originalHover);
   await expect(page.locator('#download-pdf')).toHaveAttribute('aria-label','原本PDFをダウンロード');
   await expect(page.locator('#original-pdf')).toHaveAttribute('aria-label','原本を見る');await expect(page.locator('#original-pdf')).toHaveText('');await expect(page.locator('#edit-delete')).toHaveText('');
  }
  await page.setViewportSize(originalViewport);
  await fixture('year-end-assist/index.html');
  await page.evaluate(()=>{document.getElementById('yea-content').hidden=false;document.getElementById('yea-upload-accordion').open=true;document.getElementById('yea-review-content').hidden=false;});
  await expect(page.locator('#yea-open-draft-pdf')).toHaveAttribute('aria-label','原本を見る');await expect(page.locator('#yea-open-draft-pdf')).toHaveText('');
  expect(await page.locator('#yea-open-draft-pdf').evaluate(e=>{const r=e.getBoundingClientRect(),i=e.querySelector('svg').getBoundingClientRect();return [r.width,r.height,i.width,i.height];})).toEqual([36,36,14,14]);
  // Rendered accordion spacing and separators, independent of CSS syntax.
  const headers=await page.evaluate(theme=>{
   document.documentElement.dataset.theme=theme;const detail=document.getElementById('yea-content');detail.hidden=false;
   const result=[...detail.querySelectorAll('.yea-accordion')].map(node=>{
    const summary=node.querySelector('summary'),wasOpen=node.open;node.open=false;const closed=getComputedStyle(summary).borderBottomWidth;
    node.open=true;const card=node.getBoundingClientRect(),head=summary.getBoundingClientRect(),c=getComputedStyle(node),s=getComputedStyle(summary);
    const value={flush:Math.abs(head.left-card.left-parseFloat(c.borderLeftWidth))<1&&Math.abs(head.top-card.top-parseFloat(c.borderTopWidth))<1&&Math.abs(card.right-head.right-parseFloat(c.borderRightWidth))<1,padding:s.padding,font:s.fontSize,closed,open:parseFloat(s.borderBottomWidth)};
    node.open=wasOpen;return value;
   });detail.hidden=true;return result;
  },theme);
  expect(headers).toHaveLength(3);
  for(const head of headers){expect(head.flush).toBe(true);expect(head.padding).toBe(headers[0].padding);expect(head.font).toBe(headers[0].font);expect(head.closed).toBe('0px');expect(head.open).toBeGreaterThan(0);}
  const modal=await page.evaluate(theme=>{
   document.documentElement.dataset.theme=theme;
   const add=document.querySelector('#yea-create-dialog');add.showModal();
   const reference=document.createElement('dialog');reference.className='operation-dialog';document.body.append(reference);reference.showModal();
   const style=element=>{const s=getComputedStyle(element);return [s.borderRadius,s.padding,s.backgroundColor,s.boxShadow,getComputedStyle(element,'::backdrop').backgroundColor];};
   return {add:style(add),reference:style(reference),overflow:document.documentElement.scrollWidth-innerWidth};
  },theme);
  expect(modal.add).toEqual(modal.reference);expect(modal.overflow).toBe(0);

  // Mobile employee rows and the year context stay compact without changing desktop.
  await fixture('year-end-assist/index.html');
  const employeeViewport=page.viewportSize();
  for(const width of [320,390,640,680,681,1280]){
   await page.setViewportSize({width,height:900});
   const sizes=await page.evaluate(theme=>{
    document.documentElement.dataset.theme=theme;
    const directory=document.getElementById('yea-directory'),detail=document.getElementById('yea-content'),list=document.getElementById('yea-person-list');
    directory.hidden=false;detail.hidden=true;
    // Match renderPeople's markup; exercise ordinary and long display names.
    list.replaceChildren();
    for(const name of ['合成従業員','長い表示名'.repeat(12)]){
     const row=document.createElement('div');row.className='yea-person-row';
     const button=document.createElement('button');button.className='yea-person-option';
     const label=document.createElement('span');label.textContent=name;
     const arrow=document.createElement('span');arrow.className='yea-person-chevron';arrow.textContent='›';button.append(label,arrow);
     for(const text of ['編集','削除']){const action=document.createElement('button');action.className='btn btn--ghost btn--small';action.textContent=text;if(text==='削除')action.classList.add('yea-person-delete');row.append(action);}
     row.prepend(button);list.append(row);
    }
    const r=e=>e.getBoundingClientRect(),c=e=>getComputedStyle(e);
    const button=list.querySelector('.yea-person-option'),arrow=button.lastElementChild;
    const rows=[...list.children].map(row=>{const b=r(row.firstElementChild),a=r(row.firstElementChild.lastElementChild),name=r(row.firstElementChild.firstElementChild);return {center:Math.abs((a.top+a.bottom-b.top-b.bottom)/2),fits:name.right<=a.left+1&&r(row.lastElementChild).right<=r(row).right+1};});
    const chevron=getComputedStyle(arrow,'::before');
    // Check the drawn pseudo-element, not only its centered wrapper. A hidden text
    // grid item previously displaced the arrow despite the wrapper being centered.
    const arrowCenterOffset=chevron.position==='absolute'&&chevron.transform!=='none'
     ?parseFloat(chevron.top)+parseFloat(chevron.height)/2+new DOMMatrixReadOnly(chevron.transform).m42-r(arrow).height/2:null;
    const listSizes={height:r(button).height,padding:c(button).padding,arrow:c(arrow).fontSize,arrowBox:r(arrow).height,arrowBorder:chevron.borderTopWidth,arrowCenterOffset,rows,overflow:document.documentElement.scrollWidth-innerWidth};
    directory.hidden=true;detail.hidden=false;document.getElementById('yea-back-directory').hidden=false;
    const name=document.getElementById('yea-current-name'),year=document.getElementById('yea-calendar-year'),context=name.closest('.yea-context');
    name.textContent='長い表示名'.repeat(12);year.replaceChildren(new Option('2026年','2026'));
    const title=name.parentElement,ctx=r(context),next=r(document.querySelector('.yea-stats'));
    const contextSizes={font:c(title).fontSize,yearFont:c(year).fontSize,yearHeight:r(year).height,yearWidth:r(year).width,padding:c(context).padding,gap:next.top-ctx.bottom,fit:(r(title).right<=r(year).left+1||(innerWidth>680&&r(title).bottom<=r(year).top))&&r(year).right<=ctx.right+1,overflow:document.documentElement.scrollWidth-innerWidth};
    directory.hidden=false;detail.hidden=true;
    return {listSizes,contextSizes};
   },theme);
   const mobile=width<=680,{listSizes,contextSizes}=sizes;
   expect(listSizes.height).toBe(mobile?44:56);expect(listSizes.padding).toBe(mobile?'8px 12px':'15px 17px');
   expect(listSizes.arrow).toBe(mobile?'0px':'24px');expect(listSizes.arrowBox).toBe(mobile?16:24);
   if(mobile){expect(parseFloat(listSizes.arrowBorder)).toBeGreaterThan(0);expect(listSizes.arrowCenterOffset).not.toBeNull();expect(Math.abs(listSizes.arrowCenterOffset)).toBeLessThan(0.1);}else expect(listSizes.arrowCenterOffset).toBeNull();
   for(const row of listSizes.rows){expect(row.center).toBeLessThan(1);expect(row.fits).toBe(true);}
   expect(listSizes.overflow).toBe(0);expect(contextSizes.overflow).toBe(0);expect(contextSizes.fit).toBe(true);
   expect(contextSizes.font).toBe(mobile?'13px':'16px');expect(contextSizes.yearFont).toBe(mobile?'12px':'13px');
   expect(contextSizes.yearHeight).toBe(mobile?36:44);expect(contextSizes.padding).toBe(mobile?'0px 2px':'5px 2px');
   if(mobile)expect(contextSizes.yearWidth).toBe(92);
   expect(contextSizes.gap).toBe(15);
  }
  await page.setViewportSize(employeeViewport);
  const yearRadii=await page.locator('.yea-page .card').evaluateAll(nodes=>nodes.map(node=>getComputedStyle(node).borderRadius));
  expect(yearRadii.length).toBeGreaterThan(0);expect(yearRadii.every(radius=>radius==='14px')).toBe(true);
  await fixture('backup/index.html');
  const settings=await page.evaluate(theme=>{
   document.documentElement.dataset.theme=theme;
   document.querySelector('#settings-employers-panel').hidden=false;
   const a=document.querySelector('.employer-settings');
   return {radius:getComputedStyle(a).borderRadius,menuRadius:getComputedStyle(document.querySelector('#settings-menu')).borderRadius,overflow:document.documentElement.scrollWidth-innerWidth};
  },theme);
  expect(settings.radius).toBe('9px');expect(settings.menuRadius).toBe(settings.radius);expect(settings.overflow).toBe(0);
  const menuViewport=page.viewportSize();
  for(const width of [320,390,760,761,1280]){
   await page.setViewportSize({width,height:900});
   const menu=await page.evaluate(()=>{
    const m=document.querySelector('#settings-menu'),r=m.getBoundingClientRect(),c=getComputedStyle(m);
    return {width:m.clientWidth,outer:[c.borderLeftWidth,c.borderTopWidth,c.borderRightWidth,c.borderBottomWidth],cells:[...m.children].map(e=>{const b=e.getBoundingClientRect(),s=getComputedStyle(e);return {left:b.left-r.left-m.clientLeft,right:b.right-r.left-m.clientLeft,top:b.top,bottom:b.bottom,borders:[s.borderLeftWidth,s.borderTopWidth,s.borderRightWidth,s.borderBottomWidth]};})};
   });
   expect(menu.outer).toEqual(['1px','1px','1px','1px']);expect(menu.cells).toHaveLength(5);
   for(const [i,cell] of menu.cells.entries()){
    const mobile=width<=760,paired=mobile&&i<4,position=paired?i%2:0;
    expect(cell.borders).toEqual([position?'1px':'0px',(mobile?i>=2:i>0)?'1px':'0px','0px','0px']);
    expect(Math.abs(cell.left-menu.width*(paired?position/2:0))).toBeLessThan(1);
    expect(Math.abs(cell.right-menu.width*(paired?(position+1)/2:1))).toBeLessThan(1);
    if(position)expect(cell.top).toBe(menu.cells[i-1].top);
    else if(i)expect(cell.top).toBe(menu.cells[i-1].bottom);
   }
  }
  await page.setViewportSize(menuViewport);
  const employerViewport=page.viewportSize();
  for(const width of [1280,390,320]){
   await page.setViewportSize({width,height:650});
   const formLayout=await page.evaluate(()=>{
    const dialog=document.querySelector('#employer-directory-dialog'),form=document.querySelector('#employer-directory-form');dialog.showModal();
    const bounds=dialog.getBoundingClientRect(),body=form.querySelector('.employer-dialog__body'),actions=form.querySelector('.operation-dialog__actions');
    const inputs=[...form.querySelectorAll('input[name="employer-role"],input[name="employer-bonus-month"]')];
    const inside=inputs.every(input=>{const b=input.closest('label').getBoundingClientRect();return b.width>=16&&b.height>=16&&b.left>=bounds.left&&b.right<=bounds.right;});
    const footer=actions.getBoundingClientRect().bottom<=bounds.bottom;
    const overflow=document.documentElement.scrollWidth-innerWidth;
    const horizontal=body.scrollWidth>body.clientWidth;
    dialog.close();return {inside,overflow,horizontal,footer,count:inputs.length};
   });
   expect(formLayout).toEqual({inside:true,overflow:0,horizontal:false,footer:true,count:14});
  }
  await page.setViewportSize(employerViewport);
  const originalSettingsViewport=page.viewportSize();
  for(const width of [1280,390,320]){
   await page.setViewportSize({width,height:900});
   await page.evaluate(()=>{for(const s of document.querySelectorAll('main>.settings-group'))s.hidden=s.id!=='settings-auth-panel';});
   const auth=await page.evaluate(()=>{
    const grid=document.querySelector('.settings-auth-grid'),a=grid.children[0].getBoundingClientRect(),b=grid.children[1].getBoundingClientRect();
    return {cards:grid.children.length,sameRow:Math.abs(a.top-b.top)<1,stacked:b.top>=a.bottom,overflow:document.documentElement.scrollWidth-innerWidth};
   });
   expect(auth.cards).toBe(2);expect(auth.overflow).toBe(0);expect(width>830?auth.sameRow:auth.stacked).toBe(true);
   await expect(page.locator('#write-lock-recovery-title')).toBeHidden();
   await page.evaluate(()=>{for(const s of document.querySelectorAll('main>.settings-group'))s.hidden=s.id!=='settings-details-panel';});
   await expect(page.locator('#settings-details-panel #write-lock-recovery-title')).toBeVisible();
  }
  if(originalSettingsViewport)await page.setViewportSize(originalSettingsViewport);
  for(const id of ['settings-backup-panel','settings-details-panel','settings-auth-panel']){
   await page.evaluate(id=>{for(const s of document.querySelectorAll('main>.settings-group'))s.hidden=s.id!==id;},id);
   expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBe(0);
  }
 }
 // Keyboard-height layout: check the actual inactive forms as isolated fixtures,
 // without running the app or invoking any save/authentication operation.
 const keyboardViewport=page.viewportSize();
 for(const theme of ['light','dark'])for(const [width,height] of [[390,430],[320,250]]){
  await page.setViewportSize({width,height});await fixture('backup/index.html');
  await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.getElementById('settings-employers-panel').hidden=false;document.getElementById('employer-directory-dialog').showModal();},theme);
  const name=page.locator('#employer-directory-name');await name.fill('synthetic');await name.scrollIntoViewIfNeeded();await expect(name).toBeInViewport();await expect(page.locator('#employer-directory-save')).toBeInViewport();
  await page.evaluate(()=>document.getElementById('employer-directory-dialog').close());
  await fixture('year-end-assist/index.html');await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;const memo=document.getElementById('yea-year-memo');for(let node=memo;node;node=node.parentElement)node.hidden=false;memo.disabled=false;},theme);
  const memo=page.locator('#yea-year-memo');await memo.fill('synthetic');await memo.scrollIntoViewIfNeeded();await expect(memo).toBeInViewport();
  const save=page.locator('#yea-save-memo');await save.scrollIntoViewIfNeeded();await expect(save).toBeInViewport();
 }
 if(keyboardViewport)await page.setViewportSize(keyboardViewport);

});

// Actual page markup and CSS, with synthetic states; never access a real vault.
// The same mobile save surface must keep long validation and error messages
// readable without taking the save control or zero-consent out of reach.
function longSaveMessageLayout(kind){
 const edit=kind==='edit',status=document.getElementById(edit?'edit-status':'save-status'),button=document.getElementById(edit?'edit-save':'save-all'),footer=document.querySelector(edit?'.vault-bottom':'.save-bar'),zero=document.getElementById('zero-missing-amounts'),label=zero.closest('label'),region=status.parentElement;
 const oldText=status.textContent,oldRole=status.getAttribute('role');
 const message='合成データの保存結果を確認してください。'.repeat(30)+'synthetic_long_filename_'.repeat(25)+'.pdf';
 const results=[];
 for(const role of ['status','alert']){
  status.setAttribute('role',role);status.textContent=message;
  window.scrollTo(0,document.scrollingElement.scrollHeight);
  const f=footer.getBoundingClientRect(),b=button.getBoundingClientRect(),r=region.getBoundingClientRect(),z=zero.getBoundingClientRect();
  region.scrollTop=region.scrollHeight;
  const hit=rect=>document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
  results.push({fullWidth:r.width>=f.width-28,aboveButton:r.bottom<=b.top+1,wrap:region.scrollWidth<=region.clientWidth+1,scrollable:region.scrollHeight>region.clientHeight&&region.scrollTop>0,complete:status.textContent===message,buttonReachable:button.contains(hit(b)),zeroReachable:hit(z)===zero,buttonSize:b.height>=44,compact:Math.abs(f.bottom-(innerHeight-12))<=1&&f.height<=innerHeight*.45+1,overflow:document.documentElement.scrollWidth>innerWidth,labelSize:getComputedStyle(label.querySelector('span')).fontSize,labelWeight:getComputedStyle(label.querySelector('span')).fontWeight,checkboxSize:z.width===17&&z.height===17});
 }
 status.textContent=oldText;if(oldRole===null)status.removeAttribute('role');else status.setAttribute('role',oldRole);region.scrollTop=0;
 return results;
}
const expectedLongSaveMessage={fullWidth:true,aboveButton:true,wrap:true,scrollable:true,complete:true,buttonReachable:true,zeroReachable:true,buttonSize:true,compact:true,overflow:false,labelSize:'11px',labelWeight:'400',checkboxSize:true};

// Use the visible native checkbox; measure both the page and inner scroll,
// footer height and label alignment across a normal status transition.
async function stableZeroFooter(page,kind){
 const edit=kind==='edit',zero=page.locator('#zero-missing-amounts');
 const geometry=()=>page.evaluate(edit=>{
  const footer=document.querySelector(edit?'.vault-bottom':'.save-bar'),zero=document.getElementById('zero-missing-amounts'),status=document.getElementById(edit?'edit-status':'save-status'),label=zero.closest('label'),b=document.getElementById(edit?'edit-save':'save-all').getBoundingClientRect(),f=footer.getBoundingClientRect(),z=zero.getBoundingClientRect();
  return {scroll:window.scrollY,inner:document.querySelector(edit?'.saved-editor-panel':'.review-panel').scrollTop,top:f.top,height:f.height,buttonTop:b.top,buttonLeft:b.left,left:z.left-f.left,above:z.bottom<=b.top+1,weight:getComputedStyle(label.querySelector('span')).fontWeight,size:getComputedStyle(label.querySelector('span')).fontSize,alert:status.getAttribute('role')==='alert'};
 },edit);
 // Isolated layout fixtures do not run the application. Emulate only its
 // ordinary status-text transition; production validation has separate tests.
 await page.evaluate(edit=>{const zero=document.getElementById('zero-missing-amounts'),status=document.getElementById(edit?'edit-status':'save-status');zero.checked=false;if(edit)status.textContent='';zero.addEventListener('change',()=>{if(edit)status.textContent=zero.checked?'未保存の変更があります。':'';});},edit);
 for(const fraction of [0,.5,1]){
  await page.evaluate(f=>window.scrollTo(0,(document.scrollingElement.scrollHeight-innerHeight)*f),fraction);
  const before=await geometry();expect(before.left).toBeGreaterThanOrEqual(10);expect(before.left).toBeLessThanOrEqual(18);expect(before.above).toBe(true);expect(before.weight).toBe('400');expect(before.size).toBe('11px');expect(before.alert).toBe(false);
  await zero.check();await expect(zero).toBeChecked();expect(await geometry()).toEqual(before);
  await zero.uncheck();await expect(zero).not.toBeChecked();expect(await geometry()).toEqual(before);
 }
 // Leave the fixture in the state used by the existing subsequent checks.
 await zero.check();
}
test('upload save footer remains usable through success and recovery at phone and desktop widths',async({page})=>{
 await page.route('**/*',route=>route.abort('blockedbyclient'));
 const url=new URL('../public/upload/index.html',import.meta.url);
 const csp="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; object-src 'none'; base-uri 'none'; form-action 'none'";
 await page.setContent(readFileSync(url,'utf8').replace('<head>',`<head><meta http-equiv="Content-Security-Policy" content="${csp}">`));
 const styles=new Set(['ress','style','theme','upload','cloud','vault'].map(name=>new URL(`../public/styles/${name}.css`,import.meta.url).href));
 for(const href of await page.locator('link[rel="stylesheet"]').evaluateAll(links=>links.map(link=>link.getAttribute('href')))){
  const source=new URL(href,new URL('../public/index.html',import.meta.url));source.search='';expect(styles.has(source.href)).toBe(true);await page.addStyleTag({content:readFileSync(source,'utf8')});
 }
 for(const [width,height] of [[320,600],[360,800],[390,844],[412,915],[820,900],[1280,800]]){
  await page.setViewportSize({width,height});
  for(const theme of ['light','dark'])for(const state of ['before','checked','saving','failed','recovery','checking','success']){
   const out=await page.evaluate(([theme,state])=>{
     const $=id=>document.getElementById(id),el=s=>document.querySelector(s);
     document.documentElement.dataset.theme=theme;el('.workspace').classList.remove('is-empty');el('.save-bar').classList.remove('is-empty');
     $('file-list-empty').hidden=true;$('file-list').hidden=false;$('file-list').replaceChildren();const li=document.createElement('li');li.className='file-list__item';li.textContent='synthetic.pdf';$('file-list').append(li);
     $('review-empty').hidden=true;$('review-content').hidden=false;
     const recover=['recovery','checking'].includes(state),active=state==='saving',failed=['failed','recovery','checking'].includes(state),success=state==='success';
     el('.save-bar').classList.toggle('is-recovering',recover);
     $('save-status').hidden=active||recover;$('save-status').setAttribute('role',state==='failed'?'alert':'status');$('save-status').textContent=state==='failed'?'保存に失敗しました: OneDriveフォルダー一覧の取得：OneDriveへの照会通信に失敗しました（再試行上限）。':'1件を保存できます。';
     $('zero-approval').hidden=!['before','checked','failed'].includes(state);$('zero-missing-amounts').checked=state==='checked';
     $('save-all').disabled=!['before','checked','failed'].includes(state);$('save-feedback').hidden=!active&&!success;$('save-feedback').classList.toggle('is-failed',failed);$('save-feedback').classList.toggle('is-complete',success);
     $('save-stage').textContent=failed?'保存を完了できませんでした':success?'OneDriveへの保存完了':'保存済みデータを確認中…';$('save-elapsed').textContent='経過 1:20';$('save-guidance').textContent=failed?'選択したPDFと入力内容は保持しています。':'完了するまでこの画面を開いてください。';
     $('upload-save-recovery').hidden=!recover;$('upload-save-recovery-status').textContent=state==='checking'?'OneDriveの保存結果を確認中…':'書き込み結果が不明です。OneDriveの状態を確認してください。入力内容は保持しています。';
     const rect=e=>{const r=e.getBoundingClientRect();return {w:r.width,h:r.height,x:r.x,y:r.y,bottom:r.bottom,right:r.right}};
     return {option:rect($('zero-approval')),hasDetails:Boolean($('zero-approval').querySelector('details')),stage:rect($('save-stage')),overflow:document.documentElement.scrollWidth-innerWidth,bar:rect(el('.save-bar')),status:rect(el('.save-bar__status')),actions:rect(el('.save-bar__actions')),button:rect($('save-all')),feedback:rect($('save-feedback')),list:rect($('file-list')),panel:rect(el('.file-panel')),review:rect(el('.review-panel')),recheck:rect($('upload-save-recheck')),rootHeight:document.documentElement.scrollHeight};
    },[theme,state]);
   const label=`${width} ${theme} ${state}`;
   if(state==='before'){await expect(page.locator('#zero-approval .zero-approval__choice span')).toHaveCSS('font-size','11px');await expect(page.locator('#zero-approval .zero-approval__choice span')).toHaveCSS('font-weight','400');}
   expect(out.hasDetails,label).toBe(false);expect(out.overflow,label).toBeLessThanOrEqual(1);expect(out.list.h,label).toBeGreaterThan(15);expect(out.status.w,label).toBeGreaterThan(100);expect(out.bar.h,label).toBeLessThan(500);
   if(['before','checked','failed'].includes(state)){expect(out.option.w,label).toBeGreaterThanOrEqual(out.bar.w-45);expect(out.option.bottom,label).toBeLessThanOrEqual(out.status.y+1);}
   if(['failed','recovery','checking'].includes(state)){expect(out.stage.h,label).toBe(0);expect(out.feedback.h,label).toBe(0);}
   if(out.button.w){
    if(width<=680&&state==='failed'){expect(out.status.w,label).toBeGreaterThanOrEqual(out.bar.w-28);expect(out.status.bottom,label).toBeLessThanOrEqual(out.button.y+1);}
    else{expect(out.button.x,label).toBeGreaterThanOrEqual(out.status.right-1);expect(Math.abs((out.status.y+out.status.bottom-out.button.y-out.button.bottom)/2),label).toBeLessThanOrEqual(1);}
    if(['before','checked'].includes(state)&&width<=860)expect(out.bar.h,label).toBeLessThanOrEqual(100);
    if(width<=680){expect(Math.abs(out.button.right-(out.bar.right-13)),label).toBeLessThanOrEqual(1);expect(Math.abs(out.bar.bottom-(height-12)),label).toBeLessThanOrEqual(1);expect(out.button.bottom,label).toBeLessThanOrEqual(out.bar.bottom);}
   }else if(['recovery','checking'].includes(state)){
    expect(out.status.w,label).toBeGreaterThanOrEqual(out.bar.w-45);
    if(width<=860)expect(out.recheck.w,label).toBeGreaterThan(out.bar.w*.75);
   }
   if(width<=680&&!['recovery','checking'].includes(state)){
    const scrolled=await page.evaluate(async()=>{const button=document.getElementById('save-all'),header=document.querySelector('.site-header'),heading=document.querySelector('.upload-heading'),footer=document.querySelector('.save-bar'),zero=document.getElementById('zero-missing-amounts');window.scrollTo(0,0);const a=footer.getBoundingClientRect(),z=zero.getBoundingClientRect(),hit=document.elementFromPoint(z.x+z.width/2,z.y+z.height/2);window.scrollTo(0,document.scrollingElement.scrollHeight);await new Promise(resolve=>requestAnimationFrame(resolve));const b=button.getBoundingClientRect(),bar=footer.getBoundingClientRect(),css=getComputedStyle(footer);return {fixed:css.position==='sticky'&&Math.abs(a.bottom-bar.bottom)<1,header:header.getBoundingClientRect().bottom<0&&heading.getBoundingClientRect().bottom<0,background:css.backgroundColor!=='rgba(0, 0, 0, 0)'&&css.borderTopWidth==='1px',contained:b.top>=bar.top&&b.bottom<=bar.bottom,zero:zero.closest('[hidden]')!==null||hit===zero};});
    expect(scrolled,label).toEqual({fixed:true,header:true,background:true,contained:true,zero:true});
    if(state==='before'){await stableZeroFooter(page,'upload');expect(await page.evaluate(longSaveMessageLayout,'upload'),label).toEqual([expectedLongSaveMessage,expectedLongSaveMessage]);}
   }
  }
 }
});

// Real shared controller and CSS, with an isolated synthetic save surface.
// No app bootstrap, credentials, or OneDrive request is needed for layout.
test('shared loading notification keeps its bottom-right anchor across save phases',async({page})=>{
 const {build}=await import('esbuild');
 const {fileURLToPath}=await import('node:url');
 const bundle=await build({stdin:{contents:"export {createAppStatus} from './src/ui/appStatus.ts'",resolveDir:fileURLToPath(new URL('../',import.meta.url)),loader:'ts'},bundle:true,format:'iife',globalName:'NoticeFixture',write:false,logLevel:'silent'});
 await page.route('**/*',route=>route.abort('blockedbyclient'));
 for(const width of [320,390,1280])for(const theme of ['light','dark']){
  await page.setViewportSize({width,height:800});
  for(const cls of ['vault-bottom','save-bar','yea-upload-savebar']){
   await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1"><main><div class="${cls}" style="position:fixed;right:12px;bottom:85px;width:120px;height:34px;z-index:2"><button type="button">保存</button></div></main><div id="synthetic-status" hidden></div>`);
   for(const name of ['ress','style','theme'])await page.addStyleTag({content:readFileSync(new URL(`../public/styles/${name}.css`,import.meta.url),'utf8')});
   await page.addScriptTag({content:bundle.outputFiles[0].text});
   const result=await page.evaluate(async({theme,cls})=>{
    document.documentElement.dataset.theme=theme;
    const el=document.getElementById('synthetic-status'),surface=document.querySelector('.'+cls);
    const status=NoticeFixture.createAppStatus(el,'edit'),scope=cls==='vault-bottom'?undefined:status.begin('edit');
    const show=message=>status.show('loading',message,false,{scope});
    show('解析済み給与データを保存・検証しています。'.repeat(8));
    const before=el.getBoundingClientRect(),anchor=el.style.getPropertyValue('--status-bottom');
    const dismiss=el.querySelector('.app-status__dismiss'),dismissBorder=getComputedStyle(dismiss).borderTopWidth;
    const observer=new MutationObserver(()=>{});observer.observe(el,{attributes:true,attributeFilter:['hidden']});
    show('保存結果を確認中…');
    const after=el.getBoundingClientRect(),hiddenChanges=observer.takeRecords().length;observer.disconnect();
    const message=el.querySelector('.app-status__message').getBoundingClientRect(),close=dismiss.getBoundingClientRect();
    const centerDrift=Math.abs((message.top+message.bottom-close.top-close.bottom)/2);
    const margin=innerWidth<=680?12:14;
    const bottomRight=Math.abs(innerHeight-after.bottom-margin)<=1&&Math.abs(innerWidth-after.right-margin)<=1;
    surface.style.bottom='500px';window.dispatchEvent(new Event('scroll'));
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const reset=el.style.getPropertyValue('--status-bottom');
    status.show('success','保存完了',false,{scope});
    const outcome=el.dataset.state;status.clear();
    return {anchor,dismissBorder,centerDrift,drift:Math.abs(before.bottom-after.bottom),hiddenChanges,bottomRight,reset,outcome,hidden:el.hidden};
   },{theme,cls});
   expect(result.anchor,`${width} ${theme} ${cls}`).not.toBe('');
   expect(result.dismissBorder).toBe('0px');
   expect(result.centerDrift).toBeLessThanOrEqual(1);
   expect(result.drift).toBeLessThanOrEqual(1);expect(result.hiddenChanges).toBe(0);expect(result.bottomRight).toBe(true);
   expect(result.reset).toBe(result.anchor);expect(result.outcome).toBe('success');expect(result.hidden).toBe(true);
  }
 }
 // Overlapping actions do not move the card. Keep the notice scrollable
 // and dismissible; the underlying action remains usable after dismissal.
 for(const theme of ['light','dark']){
  await page.setViewportSize({width:390,height:300});
  await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1"><main style="min-height:1000px"><button id="action" style="position:absolute;top:125px;left:10px;right:10px;height:44px">保存</button><input id="entry" style="position:fixed;top:8px;left:10px;right:10px;height:36px"></main><div id="synthetic-status" hidden></div>`);
  for(const name of ['ress','style','theme'])await page.addStyleTag({content:readFileSync(new URL(`../public/styles/${name}.css`,import.meta.url),'utf8')});
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;window.notice=NoticeFixture.createAppStatus(document.getElementById('synthetic-status'),'edit');window.scope=window.notice.begin('edit');window.notice.show('loading','長い合成メッセージ'.repeat(80),false,{scope:window.scope});},theme);
  const toast=page.locator('#synthetic-status'),action=page.locator('#action');
  const check=()=>page.evaluate(()=>{const e=window.notice.element,r=e.getBoundingClientRect(),a=document.getElementById('action').getBoundingClientRect(),close=e.querySelector('button').getBoundingClientRect(),m=e.querySelector('.app-status__message');return {fixed:getComputedStyle(e).position==='fixed',home:e.parentElement===document.body,visible:r.top>=0&&r.bottom<=innerHeight+1,close:close.top>=r.top&&close.bottom<=r.bottom+1,scrollable:m.scrollHeight>m.clientHeight,bottomRight:Math.abs(innerHeight-r.bottom-12)<=1&&Math.abs(innerWidth-r.right-12)<=1,one:document.querySelectorAll('.app-status:not([hidden])').length===1};});
  expect(await check()).toEqual({fixed:true,home:true,visible:true,close:true,scrollable:true,bottomRight:true,one:true});
  await toast.locator('.app-status__dismiss').click();await action.click();
  await page.evaluate(()=>{window.scope=window.notice.begin('edit');window.notice.show('loading','長い合成メッセージ'.repeat(80),false,{scope:window.scope});});await page.locator('#entry').focus();await page.setViewportSize({width:320,height:250});
  await page.evaluate(()=>{window.scrollTo(0,500);window.notice.show('loading','更新された長文'.repeat(80),false,{scope:window.scope});});
  await expect.poll(check).toEqual({fixed:true,home:true,visible:true,close:true,scrollable:true,bottomRight:true,one:true});
  const y=await page.evaluate(()=>scrollY);await toast.locator('.app-status__dismiss').click();
  await page.evaluate(()=>window.notice.show('loading','遅れて届いた進捗',false,{scope:window.scope}));await expect(toast).toBeHidden();
  await page.evaluate(()=>window.notice.show('error','保存に失敗しました',false,{scope:window.scope}));await expect(toast).toHaveAttribute('data-state','error');expect(await page.evaluate(()=>scrollY)).toBe(y);
  await toast.locator('.app-status__dismiss').click();await expect(toast).toBeHidden();
 }

 // Pages without a save footer still respond to visualViewport changes.
 await page.setViewportSize({width:390,height:844});
 await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><main><input id="keyboard-field" style="position:fixed;top:110px;left:12px;right:12px;height:36px"></main><div id="keyboard-status" hidden></div>');
 for(const name of ['ress','style','theme'])await page.addStyleTag({content:readFileSync(new URL(`../public/styles/${name}.css`,import.meta.url),'utf8')});
 await page.addScriptTag({content:bundle.outputFiles[0].text});
 await page.locator('#keyboard-field').focus();
 const keyboard=await page.evaluate(async()=>{
  const vv=window.visualViewport,restore=[];
  for(const [key,value] of Object.entries({offsetTop:80,height:250,offsetLeft:0,width:390})){
   const descriptor=Object.getOwnPropertyDescriptor(vv,key);restore.push(()=>descriptor?Object.defineProperty(vv,key,descriptor):delete vv[key]);Object.defineProperty(vv,key,{configurable:true,value});
  }
  try{
   const notice=NoticeFixture.createAppStatus(document.getElementById('keyboard-status'),'settings');notice.error('入力欄に関する合成エラー'.repeat(80));vv.dispatchEvent(new Event('resize'));
   await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
   const r=notice.element.getBoundingClientRect(),f=document.activeElement.getBoundingClientRect(),c=notice.element.querySelector('button').getBoundingClientRect();
   const result={inside:r.top>=80&&r.bottom<=330&&r.left>=0&&r.right<=390,close:c.top>=r.top&&c.bottom<=r.bottom,bottomRight:Math.abs(330-r.bottom-12)<=1&&Math.abs(390-r.right-12)<=1,active:document.activeElement.id==='keyboard-field'};notice.clear();return result;
  }finally{for(const fn of restore)fn();}
 });
 expect(keyboard).toEqual({inside:true,close:true,bottomRight:true,active:true});


});

 test('employer overview, editor and assignment use verified data without writing on cancel',async({page})=>{
  const {employerFixtureScript}=await import('./employer-ui-fixture.mjs');
  await standaloneScreenEntry(page,'backup');
  await page.route('**/backup.js*',route=>route.fulfill({contentType:'application/javascript',body:employerFixtureScript()}));
  await page.goto('/index.html?screen=backup');
  const list=page.locator('#employer-directory-list'),modal=page.locator('#employer-directory-dialog'),bulk=page.locator('#employer-bulk-dialog');
  await expect(list).toContainText('架空本業');await expect(list).toContainText('2月・8月');
  await expect(list).toContainText('架空副業');
  expect(await page.evaluate(()=>window.fixture.annualReads)).toBe(0);
  await expect(page.locator('#employer-bulk-total')).toHaveText('未設定・名称未登録の明細');
  await expect(list).not.toContainText('名称未登録の勤務先');
  await page.locator('#employer-bulk-open').click();await expect(bulk).toBeVisible();
  expect(await page.evaluate(()=>window.fixture.annualReads)).toBe(1);
  await bulk.locator('#employer-bulk-close').click();await expect(bulk).toBeHidden();
  await expect(list).toContainText('名称未登録の勤務先');
  await expect(list.locator('details')).not.toHaveAttribute('open','');
  await expect(page.locator('#employer-bulk-total')).toHaveText('勤務先未設定の明細 2件');
  const initialViewport=page.viewportSize(),initialTheme=await page.evaluate(()=>document.documentElement.getAttribute('data-theme'));
  for(const theme of ['light','dark']){
   await page.evaluate(value=>document.documentElement.dataset.theme=value,theme);
   for(const width of [320,390,855,1280]){
    await page.setViewportSize({width,height:900});
    await expect(page.locator('#employer-directory-load')).toHaveText('最新データを確認');
    const refreshLayout=await page.locator('#employer-directory-load').evaluate(el=>{
     const a=el.getBoundingClientRect(),b=document.querySelector('#employer-directory-add').getBoundingClientRect(),h=el.closest('.employer-settings__header').getBoundingClientRect(),c=getComputedStyle(el);
     return {ghost:el.classList.contains('btn--ghost')&&c.borderTopColor==='rgba(0, 0, 0, 0)',sameHeight:Math.abs(a.height-b.height)<1&&Math.abs(a.top-b.top)<1,inside:a.left>=h.left-1&&b.right<=h.right+1&&a.right<=b.left+1,compact:innerWidth>600||a.height===32};
    });
    expect(refreshLayout).toEqual({ghost:true,sameHeight:true,inside:true,compact:true});
    const editLayout=await list.locator('button[aria-label$="を編集"]').first().evaluate(el=>{
     const r=el.getBoundingClientRect(),i=el.querySelector('svg').getBoundingClientRect();return {size:[r.width,r.height],icon:[i.width,i.height],center:Math.abs(i.left+i.width/2-r.left-r.width/2)<1&&Math.abs(i.top+i.height/2-r.top-r.height/2)<1,ref:el.querySelector('use').getAttribute('href')};
    });
    expect(editLayout).toEqual({size:[34,34],icon:[16,16],center:true,ref:'#icon-edit'});
    if(width<=760){
     const spacing=await page.evaluate(()=>{const menu=document.querySelector('#settings-menu').getBoundingClientRect(),panel=document.querySelector('#settings-employers-panel').getBoundingClientRect(),version=document.querySelector('.build-info').getBoundingClientRect();return {gap:panel.top-menu.bottom,below:version.top>=panel.bottom};});
     expect(spacing.gap).toBe(10);expect(spacing.below).toBe(true);
    }
    const layout=await list.evaluate(el=>{
     const [main,side]=el.querySelectorAll(':scope > .employer-settings__group');
     const a=main.getBoundingClientRect(),b=side.getBoundingClientRect();
     const forecastRows=[...el.querySelectorAll('.employer-settings__forecast > div')];
     return {width:el.clientWidth,sideBySide:Math.abs(a.top-b.top)<1,overflow:document.documentElement.scrollWidth-innerWidth,
      gaps:forecastRows.map(row=>row.querySelector('dd').getBoundingClientRect().left-row.querySelector('dt').getBoundingClientRect().right),
      clipped:forecastRows.some(row=>row.querySelector('dd').scrollWidth>row.querySelector('dd').clientWidth)};
    });
    expect(layout.sideBySide).toBe(layout.width>=600);expect(layout.overflow).toBeLessThanOrEqual(0);expect(layout.clipped).toBe(false);
    for(const gap of layout.gaps){expect(gap).toBeGreaterThanOrEqual(8);expect(gap).toBeLessThanOrEqual(16);}
   }
  }
  if(initialViewport)await page.setViewportSize(initialViewport);
  await page.evaluate(value=>{if(value===null)document.documentElement.removeAttribute('data-theme');else document.documentElement.setAttribute('data-theme',value);},initialTheme);
  const edit=list.getByRole('button',{name:/架空本業を編集/});await edit.click();
  await expect(modal).toBeVisible();await expect(modal.locator('input[name="employer-role"][value="side"]')).toBeDisabled();
  await expect(modal.locator('input[name="employer-bonus-month"][value="2"]')).toBeChecked();
  await modal.locator('#employer-directory-name').fill('破棄する入力');await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();await expect(edit).toBeFocused();expect(await page.evaluate(()=>window.fixture.writes)).toBe(0);
  await edit.click();await expect(modal.locator('#employer-directory-name')).toHaveValue('架空本業');
  await modal.locator('input[name="employer-bonus-month"][value="2"]').uncheck();await modal.locator('input[name="employer-bonus-month"][value="8"]').uncheck();
  await expect(modal.locator('#employer-bonus-month-hint')).toHaveText('算出しない');
  await page.evaluate(()=>window.fixture.pauseWrite=true);await modal.locator('#employer-directory-save').click();
  await expect(modal.locator('#employer-directory-save')).toBeDisabled();await expect(modal.locator('#employer-directory-save')).toHaveText('保存しています…');await expect(page.locator('.app-status')).toBeHidden();await page.keyboard.press('Escape');await expect(modal).toBeVisible();
  await page.evaluate(()=>window.fixture.release());await expect(modal).toBeHidden();expect(await page.evaluate(()=>window.fixture.writes)).toBe(1);
  expect(await page.evaluate(()=>window.fixture.list.find(e=>e.current&&e.role==='main').forecast.bonusMonths)).toEqual([]);
  await page.locator('#employer-directory-add').click();await modal.locator('#employer-directory-name').fill('架空追加');
  await modal.locator('#employer-directory-current').check();await expect(modal.locator('#employer-current-hint')).toContainText('架空本業');
  await modal.locator('#employer-directory-close').click();await expect(modal).toBeHidden();
  await page.evaluate(()=>window.fixture.pauseWrite=false);
  await list.locator('details summary').click();
  await list.getByRole('button',{name:/架空旧勤務先を編集/}).click();await modal.locator('#employer-directory-current').check();
  await expect(modal.locator('#employer-current-hint')).toContainText('架空本業');await modal.locator('#employer-directory-save').click();await expect(modal).toBeHidden();
  expect(await page.evaluate(()=>window.fixture.list.find(e=>e.name==='架空本業').current)).toBe(false);
  expect(await page.evaluate(()=>window.fixture.list.find(e=>e.name==='架空旧勤務先').current)).toBe(true);
  const beforeLegacy=await page.evaluate(()=>window.fixture.records);
  await list.getByRole('button',{name:'名称を設定',exact:true}).click();await expect(modal.locator('#employer-directory-heading')).toHaveText('勤務先の名称を設定');
  await modal.locator('#employer-directory-name').fill('架空名称設定');await modal.locator('#employer-directory-save').click();await expect(modal).toBeHidden();
  expect(await page.evaluate(()=>window.fixture.records)).toEqual(beforeLegacy);await expect(list).not.toContainText('名称未登録の勤務先');
  await page.evaluate(()=>window.fixture.failAccess=true);await list.getByRole('button',{name:/架空旧勤務先を編集/}).click();
  const retryName=modal.locator('#employer-directory-name');await retryName.fill('再試行する入力');await modal.locator('#employer-directory-save').click();
  await expect(modal.locator('#employer-directory-error')).toContainText('再試行');await expect(retryName).toHaveValue('再試行する入力');
  await expect(modal.locator('#employer-directory-save')).toBeEnabled();await expect(page.locator('.app-status')).toBeHidden();
  await page.evaluate(()=>window.fixture.failAccess=false);await retryName.fill('架空旧勤務先');await modal.locator('#employer-directory-save').click();await expect(modal).toBeHidden();await expect(page.locator('.app-status')).toHaveAttribute('data-state','success');
  await page.evaluate(()=>window.fixture.failWrite=true);await list.getByRole('button',{name:/架空旧勤務先を編集/}).click();await modal.locator('#employer-directory-name').fill('保存失敗の入力');await modal.locator('#employer-directory-save').click();
  await expect(modal).toBeHidden();await expect(page.locator('#employer-directory-status')).toContainText('保存結果を確認できませんでした');await expect(list).not.toContainText('保存失敗の入力');
  const toast=page.locator('.app-status');await expect(toast).toHaveAttribute('data-state','error');
  await page.evaluate(()=>window.fixture.failWrite=false);
  await list.getByRole('button',{name:/架空副業を編集/}).click();await modal.locator('#employer-directory-save').click();await expect(modal).toBeHidden();
  await expect(toast).toHaveAttribute('data-state','success');
  await list.getByRole('button',{name:/架空旧勤務先を編集/}).click();await modal.locator('#employer-directory-save').click();await expect(modal).toBeHidden();
  await expect(toast).toHaveAttribute('data-state','success');
  await page.locator('#employer-bulk-open').click();await expect(bulk).toBeVisible();
  await expect(bulk.locator('#employer-bulk-save')).toBeDisabled();
  const target=bulk.locator('#employer-bulk-target');await target.selectOption({label:'架空本業（本業）'});
  await expect(bulk.locator('#employer-bulk-list input')).toHaveCount(1);await bulk.locator('#employer-bulk-all').click();
  await target.selectOption({label:'架空副業（副業）'});await expect(bulk.locator('#employer-bulk-save')).toBeDisabled();
  await bulk.locator('#employer-bulk-all').click();await bulk.locator('#employer-bulk-save').click();
  await expect(page.locator('dialog[open]')).toHaveCount(1);await expect(bulk).toBeHidden();
  await page.locator('dialog[open]').getByRole('button',{name:'キャンセル'}).click();await expect(bulk).toBeVisible();expect(await page.evaluate(()=>window.fixture.writes)).toBe(7);
  await bulk.locator('#employer-bulk-save').click();await page.locator('dialog[open]').getByRole('button',{name:'勤務先を設定',exact:true}).click();
  await expect(bulk).toBeHidden();await expect(page.locator('#employer-bulk-total')).toHaveText('勤務先未設定の明細 1件');
  await page.locator('#employer-bulk-open').click();await target.selectOption({label:'架空本業（本業）'});await bulk.locator('#employer-bulk-all').click();await bulk.locator('#employer-bulk-save').click();await page.locator('dialog[open]').getByRole('button',{name:'勤務先を設定',exact:true}).click();
  await expect(page.locator('#employer-bulk-panel')).toBeHidden();expect(await page.evaluate(()=>window.fixture.writes)).toBe(9);
  await page.evaluate(()=>window.fixture.failRead=true);await page.locator('#employer-directory-load').click();
  await expect(page.locator('#employer-directory-load')).toHaveText('再読み込み');await expect(list).toBeHidden();await expect(page.locator('#employer-directory-add')).toBeHidden();
 });

// Isolated production dialog controller; no real records or account connection.
test('missing statement details show one distinct edit action per record on desktop and mobile', async ({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 const source=readFileSync(new URL('../src/ui/operationDialog.ts',import.meta.url),'utf8').replace(/^export /gm,'');
 await page.route('**/*',route=>route.abort('blockedbyclient'));
 await page.setContent('<!doctype html><html lang="ja"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><button id="trigger">未入力</button></body></html>');
 for(const name of ['ress','style','dashboard','theme'])await page.addStyleTag({content:readFileSync(new URL(`../public/styles/${name}.css`,import.meta.url),'utf8')});
 await page.addScriptTag({content:stripTypeScriptTypes(source,{mode:'strip'})+'\nwindow.openMissingFixture=showOperationMessage;window.confirmFixture=confirmOperation;'});
 const params='id=3&mode=calendar&year=2026&bonus=0&forecast=1&kind=bonus&hintYear=2025';
 const label='synthetic-'+ 'longfilename'.repeat(12)+'.pdf';
 const description='2026年2月 · 本業 · <synthetic> · 賞与';
 const trigger=page.locator('#trigger');
 for(const theme of ['light','dark'])for(const width of [320,390,1280]){
  await page.setViewportSize({width,height:800});
  await page.evaluate(({theme,params,label,description})=>{
   document.documentElement.dataset.theme=theme;document.getElementById('trigger').focus();
   void window.openMissingFixture({title:'本業：総支給額の未入力',details:['未入力の明細：1件'],links:[{label,description,params}],afterLinks:['見込みの算出不足：1件'],acceptLabel:'閉じる'},()=>true);
  },{theme,params,label,description});
  const dialog=page.locator('dialog');const link=dialog.locator('button[data-payroll-screen=edit]');
  await expect(dialog.locator('li')).toHaveCount(1);await expect(link).toHaveCount(1);
  await expect(link).toHaveAttribute('data-payroll-params',params);
  await expect(link.locator('.operation-dialog__link-label')).toHaveText(label);
  await expect(link.locator('.operation-dialog__link-description')).toHaveText(description);
  expect(await link.evaluate(e=>{const r=e.getBoundingClientRect();const d=e.closest('dialog').getBoundingClientRect();return r.width>0&&r.height>=44&&r.left>=d.left&&r.right<=d.right&&e.scrollWidth<=e.clientWidth;})).toBe(true);
  await expect(dialog.locator('.operation-dialog__link-note')).toHaveCount(1);
  await expect(dialog).not.toContainText('0を入力して保存');
  await link.hover();
  await expect(link).toHaveCSS('text-decoration-line','none');
  await expect(link.locator('.operation-dialog__link-label')).toHaveCSS('text-decoration-line','none');
  await expect(link.locator('.operation-dialog__link-description')).toHaveCSS('text-decoration-line','none');
  await link.focus();await expect(link).toBeFocused();await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(trigger).toBeFocused();
 }
 // Real long confirmation and error dialogs, including short landscape screens.
 for(const theme of ['light','dark'])for(const [width,height] of [[320,430],[740,320],[1280,800]]){
  await page.setViewportSize({width,height});
  await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;window.longResult=null;void window.confirmFixture({title:'確認',subject:'合成の確認',details:['長い確認内容\n'.repeat(400)],acceptLabel:'実行',requiredText:'確認',tone:'danger'},()=>true).then(result=>{window.longResult=result;});},theme);
  const d=page.locator('dialog');await expect(d).toBeVisible();await expect(d.getByRole('button',{name:'実行'})).toBeDisabled();
  await assertScrollableModal(d);await d.locator('input').fill('確認');await expect(d.getByRole('button',{name:'実行'})).toBeEnabled();await d.getByRole('button',{name:'キャンセル'}).click();await expect(d).toHaveCount(0);expect(await page.evaluate(()=>window.longResult)).toBe(false);
  await page.evaluate(()=>{void window.openMissingFixture({title:'エラー',details:['長いエラー内容\n'.repeat(400)],acceptLabel:'閉じる',tone:'danger'},()=>true);});
  await assertScrollableModal(d);await d.getByRole('button',{name:'閉じる'}).click();await expect(d).toHaveCount(0);
 }
 // Different records remain different rows; forecast-only rows are not links.
 await page.evaluate(({params,label,description})=>{void window.openMissingFixture({title:'未入力',details:['未入力の明細：2件'],links:[{params,label,description},{params:params.replace('id=3','id=4'),label:'other.pdf',description}],afterLinks:['見込みの算出不足：1件'],acceptLabel:'閉じる'},()=>true);},{params,label,description});
 await expect(page.locator('dialog li')).toHaveCount(2);await expect(page.locator('dialog button[data-payroll-screen=edit]')).toHaveCount(2);
 await page.getByRole('button',{name:'閉じる'}).click();
 await page.evaluate(()=>{void window.openMissingFixture({title:'未入力',details:['登録済み明細に未入力はありません。'],links:[],afterLinks:['見込みの算出不足：1件'],acceptLabel:'閉じる'},()=>true);});
 await expect(page.locator('dialog button[data-payroll-screen=edit]')).toHaveCount(0);await expect(page.locator('dialog')).toContainText('見込みの算出不足：1件');
});

// Real edit markup, styles and shared notification controller, without auth or cloud I/O.
test('saved editor scrolls naturally on phones and keeps save controls reachable',async({page})=>{
 const {build}=await import('esbuild');
 const {fileURLToPath}=await import('node:url');
 const bundle=await build({stdin:{contents:"export {createAppStatus} from './src/ui/appStatus.ts'",resolveDir:fileURLToPath(new URL('../',import.meta.url)),loader:'ts'},bundle:true,format:'iife',globalName:'NoticeFixture',write:false,logLevel:'silent'});
 // Keep the genuine page and its CSP. Only the document, its styles, and the
 // synthetic notification bundle may load; the actual application never starts.
 const origin='http://127.0.0.1:4177';
 const fixtureUrl=origin+'/__e2e__/editor-notice.js';
 const styles=new Map(['ress','style','upload','vault','cloud','theme'].map(name=>[origin+`/styles/${name}.css`,fileURLToPath(new URL(`../public/styles/${name}.css`,import.meta.url))]));
 await page.route('**/*',async route=>{
  const request=route.request(),url=request.url(),type=request.resourceType();
  if(request.method()==='GET'){
   if(type==='script'&&url===fixtureUrl)return route.fulfill({contentType:'application/javascript',body:bundle.outputFiles[0].text});
   if(type==='document'&&url===origin+'/index.html?screen=edit')return route.fulfill({contentType:'text/html; charset=utf-8',path:fileURLToPath(new URL('../public/edit/index.html',import.meta.url))});
   if(type==='stylesheet'&&styles.has(url))return route.fulfill({contentType:'text/css; charset=utf-8',path:styles.get(url)});
  }
  return route.abort('blockedbyclient');
 });
 await page.goto('/index.html?screen=edit');
 await expect(page.locator('meta[http-equiv="Content-Security-Policy"]')).toHaveCount(1);
 await expect(page.locator('#editor')).toBeHidden();
 await page.addScriptTag({url:fixtureUrl});
 await page.evaluate(()=>{
  document.getElementById('record-name').textContent='synthetic-statement.pdf';
  document.getElementById('record-details').textContent='2026-01 / synthetic';
  document.getElementById('editor').hidden=false;
  window.editorNotice=NoticeFixture.createAppStatus(undefined,'edit');
 });
 for(const [width,height] of [[1280,800],[855,650],[390,800],[320,600]])for(const theme of ['light','dark']){
  await page.setViewportSize({width,height});
  const toolbar=await page.evaluate(({width,theme})=>{
   document.documentElement.dataset.theme=theme;
   const bar=document.querySelector('.selected-file'),name=document.getElementById('record-name'),diagnostic=document.getElementById('record-diagnostic-open');
   name.textContent='synthetic-statement.pdf';document.getElementById('record-details').textContent='PDF 141 KB';
   const bounds=bar.getBoundingClientRect(),d=diagnostic.getBoundingClientRect();
   const refresh=document.getElementById('edit-recheck'),home=document.querySelector('.edit-home');refresh.hidden=false;const rr=refresh.getBoundingClientRect(),hr=home.getBoundingClientRect();
   const refreshLayout=refresh.nextElementSibling===home&&refresh.closest('.upload-heading')!==null&&refresh.textContent==='最新を取得'&&getComputedStyle(refresh).borderTopColor==='rgba(0, 0, 0, 0)'&&rr.right<=hr.left+1&&Math.abs(rr.top-hr.top)<=1&&hr.right<=innerWidth;refresh.hidden=true;
   const fits=()=>{const b=bar.getBoundingClientRect();return [...bar.querySelectorAll('.btn')].every(e=>{const r=e.getBoundingClientRect();return r.left>=b.left-1&&r.right<=b.right+1;})&&document.querySelector('.edit-scroll').scrollWidth<=document.querySelector('.edit-scroll').clientWidth&&document.documentElement.scrollWidth<=innerWidth;};
   const actions=bar.querySelector('.selected-file__actions').getBoundingClientRect(),n=name.getBoundingClientRect();
   const compact=bounds.height<=(width<=680?105:70),separateActions=width<=680?actions.top>=n.bottom-1:actions.left>=n.right-1,normalFits=fits();
   const nameStyle=getComputedStyle(name);
   name.textContent='synthetic_long_filename_'.repeat(10)+'.pdf';const longFits=fits()&&name.scrollWidth<=name.clientWidth+1&&name.scrollHeight<=name.clientHeight+1&&nameStyle.whiteSpace==='normal'&&nameStyle.textOverflow!=='ellipsis';name.textContent='synthetic-statement.pdf';
   return {compact,separateActions,normalFits,longFits,refreshLayout,diagnosticInToolbar:bar.contains(diagnostic),diagnosticDisabled:diagnostic.disabled,diagnosticAccessible:diagnostic.getAttribute('aria-label')==='詳細診断',diagnosticSize:d.width>=36&&d.height>=36,insideEditor:document.querySelector('.saved-editor-panel').contains(bar),sharedFile:bar.querySelector('.selected-file__icon')!==null,headingOnly:document.querySelector('.edit-page > .upload-heading h1').textContent.trim()==='明細を編集'&&document.querySelector('.edit-home').textContent.trim()==='ホームに戻る'};
  },{width,theme});
  expect(toolbar).toEqual({compact:true,separateActions:true,normalFits:true,longFits:true,refreshLayout:true,diagnosticInToolbar:true,diagnosticDisabled:true,diagnosticAccessible:true,diagnosticSize:true,insideEditor:true,sharedFile:true,headingOnly:true});
  await expect(page.locator('#edit-zero-approval .zero-approval__choice span')).toHaveCSS('font-size','11px');await expect(page.locator('#edit-zero-approval .zero-approval__choice span')).toHaveCSS('font-weight','400');
  if(width>680){await page.evaluate(()=>{document.getElementById('edit-zero-approval').hidden=false;document.getElementById('zero-missing-amounts').disabled=false;});await stableZeroFooter(page,'edit');await page.evaluate(()=>{document.getElementById('edit-zero-approval').hidden=true;});}
  if(width<=680){
   const mobile=await page.evaluate(async()=>{
    const button=document.getElementById('edit-save'),header=document.querySelector('.site-header'),title=document.querySelector('.upload-heading'),footer=document.querySelector('.vault-bottom'),status=document.getElementById('edit-status'),notice=window.editorNotice;
    const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    if(document.activeElement instanceof HTMLElement)document.activeElement.blur();notice.clear();status.textContent='未保存の変更があります。';document.getElementById('edit-zero-approval').hidden=false;document.getElementById('zero-missing-amounts').disabled=false;window.scrollTo(0,0);await settle();
    const before=footer.getBoundingClientRect(),zero=document.getElementById('zero-missing-amounts'),z=zero.getBoundingClientRect(),hit=document.elementFromPoint(z.x+z.width/2,z.y+z.height/2);window.scrollTo(0,document.scrollingElement.scrollHeight);await settle();const after=footer.getBoundingClientRect(),field=document.querySelector('[name="otherDeductions"]');
    const scrolls=window.scrollY>0&&header.getBoundingClientRect().bottom<0&&title.getBoundingClientRect().bottom<0&&getComputedStyle(footer).position==='sticky';
    const fieldVisible=field.getBoundingClientRect().bottom<=after.top;notice.error('合成エラー'.repeat(80));await settle();const toast=notice.element.getBoundingClientRect();const separated=toast.bottom<=after.top-1&&toast.top>=0;notice.clear();
    const css=getComputedStyle(footer),b=button.getBoundingClientRect();return {scrolls,fieldVisible,separated,anchor:Math.abs(before.bottom-after.bottom)<=1&&Math.abs(innerHeight-after.bottom-12)<=1&&Math.abs(after.right-b.right-13)<=1,background:css.backgroundColor!=='rgba(0, 0, 0, 0)'&&css.borderTopWidth==='1px',zero:hit===zero,compact:after.height<=100,sameRow:Math.abs((status.getBoundingClientRect().top+status.getBoundingClientRect().bottom-b.top-b.bottom)/2)<=1,overflow:document.documentElement.scrollWidth>innerWidth};
   });
   expect(mobile,`${width}×${height} ${theme}`).toEqual({scrolls:true,fieldVisible:true,separated:true,anchor:true,background:true,zero:true,compact:true,sameRow:true,overflow:false});await stableZeroFooter(page,'edit');expect(await page.evaluate(longSaveMessageLayout,'edit'),`${width} ${theme}`).toEqual([expectedLongSaveMessage,expectedLongSaveMessage]);continue;
  }
  const result=await page.evaluate(async({width,theme})=>{
   document.documentElement.dataset.theme=theme;
   const region=document.querySelector('.saved-editor-panel');
   const footer=document.querySelector('.edit-page .vault-bottom'),button=document.getElementById('edit-save');
   const notice=window.editorNotice,el=notice.element;
   const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
   const draft=document.getElementById('edit-status');draft.setAttribute('data-routine','');draft.textContent='未保存の変更があります。';
   // Each viewport/theme is an independent focus test. Re-focusing the
   // already focused input does not invoke the browser's focus scrolling.
   if(document.activeElement instanceof HTMLElement)document.activeElement.blur();
   notice.clear();region.scrollTop=0;await settle();
   const scope=notice.begin('edit');notice.show('loading','保存処理中…',false,{scope});await settle();
   const initialFooter=footer.getBoundingClientRect();
   region.scrollTop=region.scrollHeight;await settle();const moved=region.scrollTop>0;
   notice.show('loading','合成データの保存結果を検証しています。'.repeat(80),false,{scope});await settle();
   const long=el.querySelector('.app-status__message');const longScrollable=long.scrollHeight>long.clientHeight;
   notice.show('error','合成データの保存に失敗しました。'.repeat(30),false,{scope});await settle();
   const last=el.getBoundingClientRect(),f=footer.getBoundingClientRect(),b=button.getBoundingClientRect();
   const lastField=document.querySelector('[name="otherDeductions"]');lastField.focus();await settle();
   const field=lastField.getBoundingClientRect(),r=region.getBoundingClientRect();
   const margin=innerWidth<=680?12:14,anchored=el.getBoundingClientRect();
   const bottomRight=Math.abs(innerHeight-anchored.bottom-margin)<=1&&Math.abs(innerWidth-anchored.right-margin)<=1;
   const result={moved,docScroll:document.scrollingElement.scrollHeight-document.scrollingElement.clientHeight,scrollY:window.scrollY,footerDrift:Math.abs(initialFooter.bottom-f.bottom),inline:el.hasAttribute('data-inline')&&footer.contains(el),longScrollable,bottomRight,routineHidden:getComputedStyle(draft).display==='none',onlyOne:document.querySelectorAll('.app-status:not([hidden])').length===1&&document.getElementById('edit-error').hidden,buttonVisible:b.top>=0&&b.bottom<=innerHeight,fieldVisible:field.top>=r.top-1&&field.bottom<=r.bottom+1,overflow:document.documentElement.scrollWidth>innerWidth,closeVisible:el.querySelector('button').getBoundingClientRect().top>=0};
   el.querySelector('button').click();return {...result,draftRestored:getComputedStyle(draft).display!=='none'&&el.hidden};
  },{width,theme});
  expect(result,`${width}×${height} ${theme}`).toMatchObject({moved:true,scrollY:0,inline:false,longScrollable:true,bottomRight:true,routineHidden:false,onlyOne:true,buttonVisible:true,fieldVisible:true,overflow:false,closeVisible:true,draftRestored:true});
  expect(result.docScroll).toBeLessThanOrEqual(1);expect(result.footerDrift).toBeLessThanOrEqual(1);
 }
 for(const [width,height] of [[390,430],[740,320],[320,250]])for(const theme of ['light','dark']){
  await page.setViewportSize({width,height});
  const short=await page.evaluate(async theme=>{document.documentElement.dataset.theme=theme;const button=document.getElementById('edit-save'),notice=window.editorNotice;window.scrollTo(0,document.scrollingElement.scrollHeight);button.scrollIntoView({block:'end'});notice.error('合成の長文エラー'.repeat(80));button.scrollIntoView({block:'end'});await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));const a=notice.element.getBoundingClientRect(),b=button.getBoundingClientRect();const result={natural:document.scrollingElement.scrollHeight>innerHeight,inline:notice.element.hasAttribute('data-inline'),button:b.top>=0&&b.bottom<=innerHeight+1,bottomRight:(innerWidth<=680&&innerHeight>=400?Math.abs(document.querySelector('.vault-bottom').getBoundingClientRect().top-a.bottom-8)<=1:Math.abs(innerHeight-a.bottom-(innerWidth<=680?12:14))<=1)&&Math.abs(innerWidth-a.right-(innerWidth<=680?12:14))<=1,overflow:document.documentElement.scrollWidth>innerWidth};notice.clear();return result;},theme);
  expect(short).toMatchObject({natural:true,button:true,bottomRight:true,overflow:false});
 }
 // Initial loading or failed authorization must not be clipped by the editor layout.
 await page.evaluate(()=>{document.getElementById('editor').hidden=true;const error=document.getElementById('edit-error');error.hidden=false;error.textContent='合成の読み込みエラー';});
 await expect(page.locator('#edit-error')).toBeVisible();
});

// The diagnostic uses one native dialog; explicit reveal precedes explicit copy.
test('saved record diagnostic has one dialog, contextual action and top close',async({page})=>{
 const {build}=await import('esbuild');
 const {fileURLToPath}=await import('node:url');
 const bundle=await build({stdin:{contents:"export {openRecordDiagnostic,dismissRecordDiagnostic} from './src/ui/recordDiagnostic.ts'",resolveDir:fileURLToPath(new URL('../',import.meta.url)),loader:'ts'},bundle:true,format:'iife',globalName:'DiagnosticFixture',write:false,logLevel:'silent'});
 await page.route('**/*',route=>route.abort('blockedbyclient'));
 await page.setContent('<button id="trigger" type="button">詳細診断</button>');
 for(const name of ['ress','style','vault','theme'])await page.addStyleTag({content:readFileSync(new URL(`../public/styles/${name}.css`,import.meta.url),'utf8')});
 await page.addScriptTag({content:bundle.outputFiles[0].text});
 await page.evaluate(()=>{
  window.diagnosticReads=0;window.diagnosticCopies=[];window.diagnosticAllowed=true;
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{async writeText(value){window.diagnosticCopies.push(value);}}});
  document.getElementById('trigger').addEventListener('click',()=>DiagnosticFixture.openRecordDiagnostic(()=>{window.diagnosticReads++;return JSON.stringify({synthetic:Array.from({length:100},(_,i)=>`synthetic-${i}`)},null,2);},()=>window.diagnosticAllowed));
 });
 for(const [width,height] of [[320,600],[390,800],[1280,800]])for(const theme of ['light','dark']){
  await page.setViewportSize({width,height});await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;window.diagnosticReads=0;window.diagnosticCopies=[];window.diagnosticAllowed=true;},theme);
  await page.locator('#trigger').click();const d=page.locator('.record-diagnostic');
  await expect(d).toBeVisible();await expect(page.locator('dialog[open]')).toHaveCount(1);await expect(d.locator('button')).toHaveCount(2);
  await expect(d.getByRole('button',{name:'閉じる'})).toBeFocused();await expect(d.locator('pre')).toBeHidden();expect(await page.evaluate(()=>window.diagnosticReads)).toBe(0);
  await d.getByRole('button',{name:'診断データを表示'}).click();await expect(d.locator('pre')).toBeVisible();await expect(page.locator('dialog[open]')).toHaveCount(1);await expect(d.locator('button')).toHaveCount(2);
  expect(await d.evaluate(e=>{const r=e.getBoundingClientRect(),x=e.querySelector('.operation-dialog__header button').getBoundingClientRect(),h=e.querySelector('h2').getBoundingClientRect(),p=e.querySelector('pre');return r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1&&x.left>=h.right-1&&x.top<p.getBoundingClientRect().top&&e.scrollWidth<=e.clientWidth+1&&e.querySelector('.operation-dialog__body').scrollHeight>e.querySelector('.operation-dialog__body').clientHeight;})).toBe(true);
  await assertScrollableModal(d);await d.getByRole('button',{name:'診断データをコピー'}).click();await expect(d.getByRole('status')).toHaveText('クリップボードにコピーしました。');expect(await page.evaluate(()=>[window.diagnosticReads,window.diagnosticCopies.length])).toEqual([1,1]);
  await d.getByRole('button',{name:'閉じる'}).click();await expect(d).toHaveCount(0);await expect(page.locator('#trigger')).toBeFocused();
  await page.locator('#trigger').click();await page.keyboard.press('Escape');await expect(d).toHaveCount(0);
  await page.locator('#trigger').click();await d.getByRole('button',{name:'診断データを表示'}).click();await page.evaluate(()=>{window.diagnosticAllowed=false;});await d.getByRole('button',{name:'診断データをコピー'}).click();await expect(d).toHaveCount(0);expect(await page.evaluate(()=>window.diagnosticCopies.length)).toBe(1);
 }
});
// Real Web Locks + strict IndexedDB with a synthetic remote transport only.
test('write lock recovery survives page termination but refuses active and unknown writes',async({page,context})=>{
 const {build}=await import('esbuild');
 const {fileURLToPath}=await import('node:url');
 const bundle=await build({stdin:{contents:"export {PayrollGraph,PAYROLL_WRITE_LOCK_NAME} from './src/cloud/graph.ts'",resolveDir:fileURLToPath(new URL('../',import.meta.url)),loader:'ts'},bundle:true,format:'iife',globalName:'LockFixture',write:false,logLevel:'silent'});
 const origin='http://127.0.0.1:4177',docUrl=origin+'/__e2e__/lock.html',jsUrl=origin+'/__e2e__/lock.js';
 const name='payroll-write-lock-v1.bin';let owner=null,serial=0,writes=0,loseWrite=false,lockReads=0,lockDownloads=0;
 const generation='11111111-1111-4111-8111-111111111111';let directReads=0,alterRelease=false;
 const reply=(status,body=null)=>({status,body:body===null?null:typeof body==='string'?body:JSON.stringify(body)});
 const meta=()=>({id:owner.id,eTag:owner.etag,name,size:64,'@microsoft.graph.downloadUrl':'https://storage.example.test/'+owner.id});
 const install=async p=>{
  await p.route('**/*',r=>{
   const q=r.request();if(q.method()==='GET'&&q.url()===docUrl&&q.resourceType()==='document')return r.fulfill({contentType:'text/html',body:'<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'"><title>Lock fixture</title>'});
   if(q.method()==='GET'&&q.url()===jsUrl&&q.resourceType()==='script')return r.fulfill({contentType:'application/javascript',body:bundle.outputFiles[0].text});
   return r.abort('blockedbyclient');
  });
  await p.exposeFunction('lockFixtureTransport',(raw,method,etag,text)=>{
   const url=new URL(raw),path=url.pathname;
   if(url.origin==='https://storage.example.test'&&method==='GET'){lockDownloads++;return owner&&path==='/'+owner.id?reply(200,owner.text):reply(404);}
   if(url.origin!=='https://graph.microsoft.com')throw Error('unexpected synthetic origin');
   if(method==='GET'&&path.endsWith('/special/approot'))return reply(200,{id:'root'});
   if(method==='PUT'&&path.endsWith('/root:/'+name+':/content')){
    expect(url.searchParams.get('@microsoft.graph.conflictBehavior')).toBe('fail');
    if(owner)return reply(409);
    expect(text).toMatch(/^[a-f0-9]{64}$/);owner={id:'lock-'+(++serial),etag:'etag-'+serial,text};return reply(201,{...meta(),parentReference:{id:'root'}});
   }
   if(method==='GET'&&path.endsWith('/root:/'+name)){lockReads++;return owner?reply(200,meta()):reply(404);}
   if(method==='GET'&&path.endsWith('/root:/payroll/index.enc')){directReads++;return reply(200,{id:'index',name:'index.enc',eTag:'index-tag',size:10,file:{}});}
   if(method==='GET'&&path.endsWith(`/root:/payroll/versions/${generation}/statements:/children`)){directReads++;return reply(200,{value:[{id:'annual',name:'2026.enc',eTag:'annual-tag',size:10,file:{}}]});}
   if(method==='DELETE'&&owner&&path.endsWith('/items/'+owner.id)){
    if(alterRelease){owner.etag='changed-version';alterRelease=false;}
    if(etag!==owner.etag)return reply(412);owner=null;return reply(204);
   }
   if(method==='POST'&&path.endsWith('/synthetic-write')){expect(owner).not.toBeNull();writes++;if(loseWrite)throw Error('synthetic lost mutation reply');return reply(200,{});}
   throw Error('unexpected synthetic request');
  });
  await p.goto(docUrl);await p.addScriptTag({url:jsUrl});
  await p.evaluate(()=>{
   const graph=new LockFixture.PayrollGraph('synthetic-only',async(url,init={})=>{
    if(String(url).endsWith('/synthetic-write')){
     const receipt=await graph.releaseReceipt(graph.writeOwner);
     if(await graph.checkpointStorage(receipt,'read'))throw Error('recovery marker was not revoked before dispatch');
    }
    const result=await window.lockFixtureTransport(String(url),init.method??'GET',new Headers(init.headers).get('If-Match'),init.body instanceof Uint8Array?new TextDecoder().decode(init.body):null);
    return new Response(result.body,{status:result.status});
   });
   window.tryFixtureWrite=async()=>{try{await graph.withWriteLock(()=>graph.request('/synthetic-write',{method:'POST'}));return 'ok';}catch(error){return error.message;}};
   window.tryFixtureDirect=async generation=>{try{return await graph.withWriteLock(async()=>{
    const result=await graph.readIfChanged(['payroll'],'index.enc',1024,{id:'index',etag:'index-tag',size:10});
    if(result!==undefined)throw Error('index proof mismatch');
    return await graph.listFolder(['payroll','versions',generation,'statements'],false,'strict');
   });}catch(error){return error.message;}};
   window.startFixtureCheckpoint=()=>{void graph.withWriteLock(async()=>{window.fixtureCheckpoint=await graph.checkpointStorage(await graph.releaseReceipt(graph.writeOwner),'read');await new Promise(()=>{});}).catch(()=>{window.fixtureCheckpoint=false;});};
  });
 };
 await install(page);await page.evaluate(()=>window.startFixtureCheckpoint());
 await expect.poll(()=>page.evaluate(()=>window.fixtureCheckpoint)).toBe(true);
 expect(lockReads).toBe(0);expect(lockDownloads).toBe(0); // exact acquisition receipt, no body readback
 const other=await context.newPage();await install(other);
 expect(await other.evaluate(()=>window.tryFixtureWrite())).toMatch(/他の端末/);expect(writes).toBe(0);
 // Destroy the execution context, without allowing the original finally block.
 await page.close();
 await expect.poll(()=>other.evaluate(async()=> (await navigator.locks.query()).held.filter(x=>x.name.startsWith("payroll-settled-lock-v1:")).length)).toBe(0);
 expect(await other.evaluate(()=>window.tryFixtureWrite())).toBe('ok');expect(writes).toBe(1);expect(owner).toBeNull();
 const beforeDirect=lockReads;
 expect(await other.evaluate(generation=>window.tryFixtureDirect(generation),generation)).toEqual([{id:'annual',name:'2026.enc',etag:'annual-tag',folder:false,size:10}]);
 expect(directReads).toBe(2);expect(lockReads).toBe(beforeDirect);expect(owner).toBeNull();
 // A changed metadata ETag is rejected by conditional DELETE. It is never adopted.
 alterRelease=true;expect(await other.evaluate(generation=>window.tryFixtureDirect(generation),generation)).toMatch(/解除/);
 expect(owner?.etag).toBe('changed-version');expect(writes).toBe(1);
 // Simulate external, explicit resolution before continuing the existing unknown-write test.
 owner=null;
 loseWrite=true;expect(await other.evaluate(()=>window.tryFixtureWrite())).toMatch(/ロックが残っている可能性/);expect(writes).toBe(2);expect(owner).not.toBeNull();
 await other.close();
 const reopened=await context.newPage();await install(reopened);loseWrite=false;
 expect(await reopened.evaluate(()=>window.tryFixtureWrite())).toMatch(/他の端末/);expect(writes).toBe(2);expect(owner).not.toBeNull();
 await reopened.close();
});

// Run the real employee registration and shared action handlers in the original
// page, with a deterministic repository double instead of OneDrive.
test('employee registration keeps progress and retry inside the native dialog',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 const source=readFileSync(new URL('../src/year-end-assist.ts',import.meta.url),'utf8');
 const section=(a,b)=>{const start=source.indexOf(a),end=source.indexOf(b,start+1);if(start<0||end<=start)throw Error('fixture boundary changed');return standaloneScreenFixture(source.slice(start,end));};
 const shared=['notificationHistory','appStatus'].map(n=>readFileSync(new URL(`../src/ui/${n}.ts`,import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/^export /gm,'')).join('\n');
 const fixture=stripTypeScriptTypes(shared+`
 const $=id=>document.getElementById(id);
 const directory=$('yea-directory'),personList=$('yea-person-list'),peopleFreshness=$('yea-people-freshness');
 let people=[],peopleLoaded=true,peopleStale=false,busy=false,selected=null,data=null,resolveWrite,rejectWrite,writes=0,viewReading=false;const screenActive=()=>true;
 const captureOperationAuthorization=()=>()=>true;
 const repo={createPerson(name){writes++;return new Promise((resolve,reject)=>{resolveWrite=()=>resolve({id:'fixture',displayName:name,createdAt:'2026-01-01'});rejectWrite=()=>reject(Error('合成通信障害'));});}};
 const appStatus=createAppStatus($('yea-status'),'yearEnd');activateNotificationHistory(()=>true);
 const renderPeople=()=>{};const updateYearControls=()=>{},updateDrafts=()=>{},updateUnsavedForecastPreview=()=>{};
 const estimateMonths=$('yea-estimate-months'),bonusList=$('yea-bonus-rows'),bonusAdd=$('yea-bonus-add'),bonusTotal=$('yea-bonus-total'),forecastError=$('yea-forecast-error'),bonusError=$('yea-bonus-error'),commit=$('yea-commit'),forecastState=$('yea-forecast-state');
 let forecastDirty=false,bonusDirty=false,saveRecoveryRequired=false,activeYear=2026;let forecastConflict=null;const updateAutomaticReset=()=>{};
 const yen=String,yearMonth=(y,m)=>y+'-'+String(m).padStart(2,'0'),uploadIcon=()=>document.createElement('span');
 const selectedMethod=()=> 'manual',money=n=>Number.isSafeInteger(n)&&n>=0&&n<=999999999,monthOf=date=>date.slice(0,7);
 const parseYen=value=>{const v=value.trim();return /^\\d{1,9}$/.test(v)&&money(Number(v))?Number(v):null;};
 `+section('function setLocalError(','/** Read-only arithmetic:')+section('function markForecastDirty()','function resetBonusForm()')+section('function updateDirectoryControls()','function updateYearControls()')+section('function showBusy(','function el<')+section('function el<','function setLocalError(')+section('async function action(','/** One decision for all draft categories')+section(" const createDialog=$<HTMLDialogElement>"," scope.on(window,'pagehide'")+section(" $<HTMLFormElement>('yea-person-create').addEventListener("," yearRetry.addEventListener(")+`
 window.createFixture={fail:()=>rejectWrite(),succeed:()=>resolveWrite(),writes:()=>writes,history:()=>notificationHistory().entries,
 toast:kind=>{appStatus.show(kind,'合成通知',false,{record:false});},clear:()=>appStatus.clear(),
 forecast:()=>{selected='fixture';data={documents:[],estimates:[],bonusEstimates:[],noPaymentMonths:[]};directory.hidden=true;$('yea-content').hidden=false;$('yea-forecast-accordion').open=true;const cell=document.createElement('div');cell.className='yea-month';const input=document.createElement('input');input.type='number';input.min='0';input.step='1';input.dataset.override='2026-12';const error=document.createElement('span');error.className='yea-month__error';error.dataset.monthError='';cell.append(input,error);estimateMonths.replaceChildren(cell);input.addEventListener('input',markForecastDirty);appendBonusRow({month:'2026-12',amount:'0',invalid:false});updateForecastSaveState();}};updateDirectoryControls();
 `,{mode:'strip'});
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:fixture}));
 await page.goto('/index.html?screen=year-end-assist');
 for(const [width,height,theme] of [[390,430,'light'],[320,250,'dark']]){
  await page.setViewportSize({width,height});await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
  await page.locator('#yea-create-open').click();const dialog=page.locator('#yea-create-dialog'),name=dialog.locator('#yea-new-name'),button=dialog.getByRole('button',{name:'登録する'}),status=dialog.locator('#yea-create-status');
  await name.fill('架空従業員');await button.click();await expect(status).toHaveAttribute('role','status');await expect(status).toContainText('登録中');await expect(button).toBeDisabled();await expect(page.locator('#yea-status')).toBeHidden();
  await page.evaluate(()=>window.createFixture.fail());await expect(status).toHaveAttribute('role','alert');await expect(status).toContainText('合成通信障害');await expect(name).toHaveValue('架空従業員');await expect(button).toBeEnabled();await expect(page.locator('#yea-status')).toBeHidden();
  await status.scrollIntoViewIfNeeded();await expect(status).toBeInViewport();await expect(button).toBeInViewport();
  const colors=await status.evaluate(e=>{const swatch=document.createElement('span');swatch.style.color='var(--color-danger)';e.append(swatch);const actual=getComputedStyle(e).color,want=getComputedStyle(swatch).color;swatch.remove();return [actual,want];});expect(colors[0]).toBe(colors[1]);
  await button.click();await expect(status).toHaveAttribute('role','status');await page.evaluate(()=>window.createFixture.succeed());await expect(dialog).toBeHidden();await expect(page.locator('#yea-status')).toHaveAttribute('data-state','success');
  const history=await page.evaluate(()=>window.createFixture.history());expect(history.slice(0,2).map(x=>x.kind)).toEqual(['success','error']);
 }
 expect(await page.evaluate(()=>window.createFixture.writes())).toBe(4);
 // Use the real forecast validation and button-state functions with a synthetic annual model.
 await page.setViewportSize({width:390,height:844});await page.evaluate(()=>window.createFixture.forecast());
 const salary=page.locator('#yea-estimate-months input'),bonus=page.locator('#yea-bonus-rows input'),month=page.locator('#yea-bonus-rows select'),commit=page.locator('#yea-commit');
 for(const theme of ['light','dark']){
  await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;window.createFixture.clear();},theme);
  await salary.fill('-1');await expect(salary).toHaveAttribute('aria-invalid','true');await expect(commit).toBeDisabled();
  await expect(page.locator('#yea-forecast-error')).toBeHidden();
  const salaryError=page.locator('[data-month-error]');await expect(salaryError).toHaveAttribute('role','alert');await expect(salaryError).toBeVisible();
  const matchesColor=(el,variable)=>el.evaluate((e,v)=>{const probe=document.createElement('span');probe.style.color='var('+v+')';e.append(probe);const match=getComputedStyle(e).color===getComputedStyle(probe).color;probe.remove();return match;},variable);
  expect(await matchesColor(salaryError,'--color-danger')).toBe(true);
  await salary.fill('100');await expect(salary).toHaveAttribute('aria-invalid','false');await expect(page.locator('#yea-forecast-error')).toBeHidden();await expect(commit).toBeEnabled();
  await month.selectOption('2026-12');await bonus.fill('-1');await expect(bonus).toHaveAttribute('aria-invalid','true');await expect(commit).toBeDisabled();expect(await matchesColor(page.locator('#yea-bonus-error'),'--color-danger')).toBe(true);
  await bonus.fill('200');await expect(bonus).toHaveAttribute('aria-invalid','false');await expect(page.locator('#yea-bonus-error')).toBeHidden();await expect(commit).toBeEnabled();
  for(const kind of ['error','warning','partial']){await page.evaluate(kind=>window.createFixture.toast(kind),kind);const toast=page.locator('#yea-status');await expect(toast).toHaveAttribute('data-state',kind);expect(await matchesColor(toast,kind==='error'?'--color-danger':'--state-warning-text')).toBe(true);await toast.getByRole('button',{name:'通知を閉じる'}).click();await expect(toast).toBeHidden();}
 }
});

// Actual year-end save/recovery handlers, with only the repository and unrelated
// rendering/validation boundaries replaced. No external account or writes.
function yearEndRecoveryFixtureScript(stripTypeScriptTypes){
 const source=readFileSync(new URL('../src/year-end-assist.ts',import.meta.url),'utf8');
 const section=(a,b)=>{const start=source.indexOf(a),end=source.indexOf(b,start+1);if(start<0||end<=start)throw Error('year-end recovery fixture boundary changed: '+a);return standaloneScreenFixture(source.slice(start,end));};
 const shared=['notificationHistory','appStatus'].map(n=>readFileSync(new URL(`../src/ui/${n}.ts`,import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/^export /gm,'')).join('\n');
 return stripTypeScriptTypes(shared+`
 const $=id=>document.getElementById(id);
 const saveAll=$('yea-save-all'),saveRecheck=$('yea-save-recheck'),saveRecovery=$('yea-save-recovery'),saveRecoveryStatus=$('yea-save-recovery-status'),saveResult=$('yea-save-result'),uploadAccordion=$('yea-upload-accordion'),uiPdf=$('yea-pdfs');
 const appStatus=createAppStatus($('yea-status'),'yearEnd');activateNotificationHistory(()=>true);
 const captureOperationAuthorization=()=>()=>true;
 const draft={kind:'salary',paymentDate:'2026-12-25',targetMonth:'2026-12',taxable:100};
 const file=new File(['%PDF-1.7 synthetic'],'synthetic-long-file-'.repeat(12)+'.pdf',{type:'application/pdf'});
 const empty=()=>({documents:[],estimates:[],bonusEstimates:[],noPaymentMonths:[],memo:''});
 let data=empty(),selected='fixture',activeYear=2026,people=[],busy=false,savingDocuments=false,saveRecoveryRequired=null,documentSaveError='',recoveryNoticeTarget;
 let fileQueue=[{id:1,file,draft,personId:selected,year:activeYear,hash:'a'.repeat(64),status:'ready',fieldErrors:new Set()}],activeDraft=1,activeSavedId=null,pendingGroupExpanded=false;
 const savedEdits=new Map(),pendingDeletions=new Map();let forecastDirty=false,bonusDirty=false,memoDirty=false,forecastBaseline=null,memoBaseline='',recoveryMode='',restoredForecast=null,forecastConflict=null;
 const sameForecastContext=(a,b)=>JSON.stringify([a.documents,a.estimates,a.bonusEstimates,a.noPaymentMonths])===JSON.stringify([b.documents,b.estimates,b.bonusEstimates,b.noPaymentMonths]);
 const monthOf=v=>v.slice(0,7),captureForecastInput=()=>({method:'latest',months:{'2026-11':{value:'111',edited:true,autoReset:false},'2026-12':{value:'100',edited:false,autoReset:false}}});
 const restoreForecastInput=s=>{restoredForecast=s;forecastDirty=true;},syncForecastAmounts=()=>{},showForecastConflict=latest=>{forecastConflict=latest; $('yea-forecast-conflict').hidden=false;};
 const isChanged=()=>false,validateSavedEdit=()=>null,validateQueueItem=()=>null,requiresAmountApproval=()=>false,documentAmountWarnings=()=>[],renderAmountReview=()=>{};
 const updateYearControls=()=>{},updateForecastSaveState=()=>{},updateDrafts=()=>updateSaveState(),renderYear=()=>updateSaveState();
 const el=(tag,cls,text)=>{const e=document.createElement(tag);e.className=cls;e.textContent=text??'';return e;};
 const say=(m,k)=>appStatus.show(k,m);const captureDetailConsent=()=>()=>true,checkDetailExit=async()=>true;
 const resetSelection=()=>{$('yea-directory').hidden=false;$('yea-content').hidden=true;$('yea-back-directory').hidden=true;selected=null;};const updateDirectoryControls=()=>{};
 const showBusy=(m,scope)=>appStatus.show('loading',m+'…',false,{scope});
 let saves=0,recoveries=0,operation=null;
 const repo={saveDocumentsBatch(...args){saves++;return new Promise((resolve,reject)=>{operation={progress:args[5],fail(mode){if(mode!=='prewrite'){args[7].attempted=true;args[7].uncertain=true;args[7].lock='held';}reject(Error('合成保存障害 '+file.name));},succeed(){resolve({data:empty(),yearFiles:{},cleanupPending:0});}};});},recoverDocumentsBatch(){recoveries++;return new Promise((resolve,reject)=>{operation={fail(){reject(Error('合成確認障害'));},succeed(){
  if(!recoveryMode){resolve({data:empty(),yearFiles:{},confirmed:new Map()});return;}
  const next={...data,documents:[{...draft,id:'saved',fileHash:fileQueue[0].hash,pdfSize:file.size,revision:1}],estimates:[]};
  if(recoveryMode==='external')next.estimates=[{month:'2026-11',amount:999}];
  resolve({data:next,yearFiles:{},confirmed:new Map([[file,'saved']]),forecastBefore:recoveryMode==='own'?data:undefined});
 }};});}};
 `+section('function resetSaveRecovery(){','const reviewFields=')+section('const reviewFields=','type ReviewField=')+section('function updateSaveState(){','\nfunction ',)+section('function planDocumentRecovery(','function bind()')+`
 saveAll.addEventListener('click',()=>{void saveAllDocuments();});saveRecheck.addEventListener('click',()=>{void recoverDocuments();});
 `+source.split('\n').find(line=>line.includes("$<HTMLButtonElement>('yea-back-directory').addEventListener"))+`
 $('yea-directory').hidden=true;$('yea-content').hidden=false;$('yea-back-directory').hidden=false;uploadAccordion.open=true;updateSaveState();
 window.recoveryFixture={prepareForecast(mode){recoveryMode=mode;data.estimates=[{month:'2026-12',amount:100}];forecastBaseline=data;forecastDirty=true;},get forecast(){return {rebased:forecastBaseline===data,restored:restoredForecast?.months,conflict:Boolean(forecastConflict)};},get saves(){return saves;},get recoveries(){return recoveries;},get drafts(){return fileQueue.length;},get amount(){return fileQueue[0]?.draft?.taxable;},get ready(){return !!operation;},progress:(done,total)=>operation.progress(done,total),fail:mode=>{const op=operation;operation=null;op.fail(mode);},succeed:()=>{const op=operation;operation=null;op.succeed();},history:()=>notificationHistory().entries};
 `,{mode:'strip'});
}

test('year-end real save and recovery events retain drafts and expose only the next action',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:yearEndRecoveryFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=year-end-assist');
 const save=page.locator('#yea-save-all'),progress=page.locator('#yea-upload-progress'),recovery=page.locator('#yea-save-recovery'),recheck=page.locator('#yea-save-recheck'),message=page.locator('#yea-save-recovery-status'),toast=page.locator('#yea-status');
 await page.setViewportSize({width:390,height:430});await page.evaluate(()=>document.documentElement.dataset.theme='dark');
 const waitOperation=()=>expect.poll(()=>page.evaluate(()=>window.recoveryFixture.ready)).toBe(true);
 await save.click();await waitOperation();await expect(save).toBeDisabled();await expect(progress).toBeHidden();await expect(toast).toHaveAttribute('data-state','loading');
 await page.evaluate(()=>window.recoveryFixture.progress(1,2));await expect(toast).toContainText('1/2');
 await toast.getByRole('button',{name:'通知を閉じる'}).click();await page.evaluate(()=>window.recoveryFixture.progress(2,2));await expect(toast).toBeHidden();
 await page.evaluate(()=>window.recoveryFixture.fail('prewrite'));await expect(progress).toHaveAttribute('role','alert');await expect(progress).toContainText('再試行');await expect(save).toBeEnabled();await expect(recovery).toBeHidden();
 await save.click();await waitOperation();await page.evaluate(()=>window.recoveryFixture.fail('uncertain'));
 await expect(save).toBeHidden();await expect(progress).toBeHidden();await expect(toast).toBeHidden();await expect(message).toHaveAttribute('role','alert');await expect(message).toContainText('保存状態が不明');await expect(recheck).toBeEnabled();
 await page.setViewportSize({width:320,height:250});
 const accordion=page.locator('#yea-upload-accordion > summary');await accordion.click();await expect(recovery).toBeHidden();await accordion.click();await expect(recovery).toBeVisible();
 await recheck.click();await waitOperation();await expect(recheck).toBeDisabled();await expect(message).toHaveAttribute('role','status');await expect(toast).toBeHidden();
 await page.evaluate(()=>window.recoveryFixture.fail());await expect(message).toHaveAttribute('role','alert');await expect(message).toContainText('合成確認障害');await expect(recheck).toBeEnabled();
 expect(await page.evaluate(()=>[window.recoveryFixture.drafts,window.recoveryFixture.amount])).toEqual([1,100]);
 await recheck.click();await waitOperation();await page.evaluate(()=>window.recoveryFixture.succeed());await expect(recovery).toBeHidden();await expect(save).toBeEnabled();await expect(progress).toHaveAttribute('role','status');await expect(toast).toHaveAttribute('data-state','success');
 await toast.getByRole('button',{name:'通知を閉じる'}).click();await save.click();await waitOperation();await page.evaluate(()=>window.recoveryFixture.succeed());await expect(toast).toHaveAttribute('data-state','success');await expect(save).toBeDisabled();
 expect(await page.evaluate(()=>[window.recoveryFixture.saves,window.recoveryFixture.recoveries,window.recoveryFixture.drafts])).toEqual([3,2,0]);
 expect(await page.evaluate(()=>window.recoveryFixture.history().map(e=>[e.code,e.kind]))).toEqual([['ye-document-save','success'],['ye-document-recovery','success'],['ye-document-recovery','error'],['ye-document-save','error'],['ye-document-save','error']]);
 await page.setViewportSize({width:390,height:700});
 await page.locator('#yea-back-directory').click();await expect(page.locator('#yea-directory')).toBeVisible();await expect(toast).toBeHidden();
});

for(const mode of ['own','external'])test(`year-end recovery preserves dirty forecast (${mode})`,async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:yearEndRecoveryFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=year-end-assist');
 await page.evaluate(mode=>window.recoveryFixture.prepareForecast(mode),mode);
 await page.locator('#yea-save-all').click();await expect.poll(()=>page.evaluate(()=>window.recoveryFixture.ready)).toBe(true);
 await page.evaluate(()=>window.recoveryFixture.fail('uncertain'));
 await page.locator('#yea-save-recheck').click();await expect.poll(()=>page.evaluate(()=>window.recoveryFixture.ready)).toBe(true);
 await page.evaluate(()=>window.recoveryFixture.succeed());
 await expect(page.locator('#yea-save-recovery')).toBeHidden();
 expect(await page.evaluate(()=>window.recoveryFixture.drafts)).toBe(0);
 const forecast=await page.evaluate(()=>window.recoveryFixture.forecast);
 expect(forecast.rebased).toBe(mode==='own');expect(forecast.conflict).toBe(mode==='external');
 expect(forecast.restored['2026-11'].value).toBe('111');
 if(mode==='own')expect(forecast.restored['2026-12']).toBeUndefined();
});

// Run the upload button, PDF selection, retry feedback and progress renderer
// from production source. Parsing and the repository are synthetic boundaries.
function uploadRetryFixtureScript(stripTypeScriptTypes){
 const source=readFileSync(new URL('../src/upload.ts',import.meta.url),'utf8');
 const section=(a,b)=>{const start=source.indexOf(a),end=source.indexOf(b,start+1);if(start<0||end<=start)throw Error('upload fixture boundary changed: '+a);return standaloneScreenFixture(source.slice(start,end));};
 const validation=readFileSync(new URL('../src/storage/payrollValidation.ts',import.meta.url),'utf8').replace(/^export /gm,'');
 const workflow=readFileSync(new URL('../src/pdf/uploadWorkflow.ts',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/^export /gm,'');
 const shared=['notificationHistory','appStatus','feedback','duplicateResult'].map(n=>readFileSync(new URL(`../src/ui/${n}.ts`,import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/^export /gm,'')).join('\n');
 return stripTypeScriptTypes(shared+'\n'+validation+'\n'+workflow+'\n'+screenScopeFixture()+`
 (()=>{
 const $=id=>document.getElementById(id);
 const saveButton=$('save-all'),saveButtonLabel=$('save-all-label'),zeroApproval=$('zero-approval'),zeroCheckbox=$('zero-missing-amounts');
 const reviewForm=$('review-form'),reviewConfirmation=$('upload-review-confirmation'),reviewConfirm=$('upload-review-confirm'),validationMessage=$('validation-message'),employerInput=$('employer-id'),employerLoad=$('employer-load'),clearButton=$('clear-files'),fileList=$('file-list'),fileInput=$('file-input'),mobileFilePicker=$('mobile-file-picker'),dropZone=$('drop-zone');
 const appStatus=createAppStatus($('toast'),'upload');activateNotificationHistory(()=>true);
 let employerLoading=false,employerDirectory=[],employerLoadFailed=false,employerRefreshRequested=false,zeroConsentFingerprint=null;const scope=new ScreenScope();let diagnosticCopyPending=false;
 const MAX_FILES=30,MAX_FILE_BYTES=25*1024*1024;
 const makeForm=()=>({job:'main',kind:'salary',paymentDate:'2026-12-25',workDays:1});
 const selectedEntry=()=>entries.find(e=>e.id===selectedId);
 const unresolvedPdfWarnings=()=>[],unresolvedPdfFields=()=>[];
 const formError=()=>null,validEmployerId=()=>true,hasReviewIssue=()=>false,isReviewed=()=>true,validatePayrollForm=()=>({errors:[],warnings:[]}),personalReviewRows=()=>[],renderReviewConfirmation=()=>{},emptyOptionalAmounts=()=>[],zeroIntroducedWarnings=()=>[];
 const zeroCandidatesFingerprint=(items,ignoreEmployer=false)=>JSON.stringify(items.map(e=>[e.id,e.form,ignoreEmployer?null:e.employerId??null]));
 let employerRefreshes=0,initialDirectoryReads=0,baselineReads=0,lockedDirectory=[],employerManageOpened=false,savedRecords=[],baselineFailure=false,epoch="synthetic-epoch";
 const employerStatus=$('employer-status'),setReviewed=()=>{};
 let capturedDisplay;
 const fakeVault={isUnlocked:()=>true,captureUploadDisplay:()=>capturedDisplay,loadDisplayYears:async(_years,_all,force)=>{baselineReads++;if(force)employerRefreshes++;if(baselineFailure){baselineFailure=false;throw Error("fixture read failure");}const at=epoch;capturedDisplay={records:savedRecords,complete:true,current:()=>epoch===at};return {directory:lockedDirectory,records:savedRecords};},readEmployerDirectory:async initial=>{if(initial)initialDirectoryReads++;else employerRefreshes++;return lockedDirectory;}};
 const cloudVault=async()=>fakeVault,tryResumeCloudVault=async()=>fakeVault;
 const sharedNavigationEpoch=()=>epoch,mutationEpoch=()=>epoch;let employerObservedEpoch=sharedNavigationEpoch();
 const currentEmployer=(directory,role)=>directory.find(e=>e.role===role&&e.current)?.id;
 const captureOperationAuthorization=()=>()=>true,authEpoch=()=>1,beginPerfOperation=()=>({mark(){},finish(){}});
 const verifyPdfBytes=()=>{},prepareOptionalZeros=form=>({form}),ceilWorkDays=n=>n,storedPdfName=(...args)=>args[3],createPayrollSemantics=()=>({}),uploadRecoveryAttempt=e=>e,recordSignature=()=>'';
 const rememberNavigationNotice=notice=>sessionStorage.setItem('fixture-upload-notice',JSON.stringify(notice));
 const render=()=>{$('file-list-empty').hidden=entries.length>0;fileList.hidden=!entries.length;$('review-empty').hidden=entries.length>0;$('review-content').hidden=!entries.length;fileList.replaceChildren(...entries.map(e=>{const li=document.createElement('li');li.className='file-list__item';li.textContent=e.file.name;const status=document.createElement('span');status.className='file-status';status.textContent=statusLabel(e,false,duplicateReasons().get(e.id)).label;li.append(status);return li;}));updateSaveState();};
 const drainQueue=async()=>{for(const e of entries)if(e.status==='queued'){e.status='ready';e.hash=e.file.name.includes('stored-copy')?'a'.repeat(64):String(e.id).padStart(64,'0');e.form.targetMonth='2026-'+String(e.id).padStart(2,'0');e.pages=1;e.employerChosen=true;}render();};
 const renderFileList=()=>render();
 let operation=null,writes=0,lastSavedFiles=[];
 const saveRecordsSkippingDuplicates=(records,progress,state,authorized,recover,checkEmployers)=>{checkEmployers(lockedDirectory);lastSavedFiles=records.map(r=>r.originalFileName);writes++;return new Promise((resolve,reject)=>{operation={progress,fail(){reject(Error('合成保存障害'));},failAfterSave(){state.attempted=true;state.payrollSaved=true;state.lock='released';reject(Error('合成終了処理障害'));},succeed(skipped=[]){resolve({saved:records.length-skipped.length,skipped});}};});};
 `+section('const saveStatus =','function makeForm()')+section('let duplicateBaseline:','const readResult =')+section('function duplicated()','/** 削除されたファイル')+section('function statusLabel(','function renderReadProgress()')+section("employerLoad.addEventListener('click'",'function refreshEmployerOnReturn()')+section('function resetRetryFeedback()','function removeFile(')+section('function addFiles(','function toHex(')+section('fileInput.addEventListener("change"','let dragDepth')+section('function updateFilePickerState()','uploadRecoveryRecheck.addEventListener(')+section('function yieldSavePaint()','// The visible mode determines')+`
 scope.blockWhile(()=>!leavingAfterSave&&(saving||reading||diagnosticCopyPending));
 uploadInitialized=true;render();void refreshEmployerChoices(false);
 window.uploadFixture={get ready(){return !!operation;},get writes(){return writes;},get lastSavedFiles(){return lastSavedFiles;},get count(){return entries.length;},get baselineReads(){return baselineReads;},get employerRefreshes(){return employerRefreshes;},get initialDirectoryReads(){return initialDirectoryReads;},get selectedEmployer(){return entries[0]?.employerId;},setSaved(records){savedRecords=records;epoch+='x';},setBaselineFailure(v){baselineFailure=v;},editMonth(id,month){entries.find(e=>e.id===id).form.targetMonth=month;render();},firstEmployer(){employerDirectory=undefined;entries[0].employerChosen=false;lockedDirectory=[{id:'emp_'+'a'.repeat(32),role:'main',current:true}];},staleEmployer(){entries[0].employerChosen=false;lockedDirectory=[{id:'emp_'+'a'.repeat(32),role:'main',current:true}];},batchEmployers(stale){const a='emp_'+'a'.repeat(32),b='emp_'+'b'.repeat(32);employerDirectory=[{id:a,role:'main',current:true},{id:b,role:'side',current:true}];entries[0].employerId=a;entries[0].employerChosen=false;entries[1].form.job='side';entries[1].employerId=b;entries[1].employerChosen=false;lockedDirectory=stale?employerDirectory.slice(0,1):employerDirectory;render();},progress:(phase,title,percent)=>operation.progress({phase,title,percent,count:''}),fail(){const op=operation;operation=null;op.fail();},failAfterSave(){const op=operation;operation=null;op.failAfterSave();},succeed(skipped){const op=operation;operation=null;op.succeed(skipped);}};
 })();
 `,{mode:'strip'});
}

test('actual upload selection and save events clear retry error and preserve ordered progress',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'upload');
 await page.route('**/upload.js*',route=>route.fulfill({contentType:'application/javascript',body:uploadRetryFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=upload');await page.setViewportSize({width:390,height:844});
 const file=page.locator('#file-input'),save=page.locator('#save-all'),feedback=page.locator('#save-feedback'),status=page.locator('#save-status'),track=page.locator('#save-progress-track');
 await file.setInputFiles({name:'synthetic-one.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic')});await expect(save).toBeEnabled();
 const waitOperation=()=>expect.poll(()=>page.evaluate(()=>window.uploadFixture.ready)).toBe(true);
 await save.click();await waitOperation();await expect(save).toBeDisabled();await expect(page.locator('.site-nav button[data-payroll-screen="main"]')).toBeDisabled();await expect(page.locator('.upload-heading button[data-payroll-screen="main"]')).toBeDisabled();await expect(feedback).toBeVisible();await expect(status).toBeHidden();
 expect(await page.evaluate(()=>[window.uploadFixture.initialDirectoryReads,window.uploadFixture.employerRefreshes])).toEqual([1,0]);
 await page.evaluate(()=>window.uploadFixture.progress(2,'年度保存',60));await expect(track).toHaveAttribute('aria-valuenow','60');
 await page.evaluate(()=>window.uploadFixture.progress(1,'遅延した原本送信',25));await expect(track).toHaveAttribute('aria-valuenow','60');await expect(page.locator('#save-stage')).toHaveText('年度保存');
 await page.evaluate(()=>window.uploadFixture.fail());await expect(status).toHaveAttribute('role','alert');await expect(status).toContainText('再試行');await expect(feedback).toBeHidden();await expect(save).toBeEnabled();await expect(page.locator('.site-nav button[data-payroll-screen="main"]')).toBeEnabled();
 await file.setInputFiles({name:'synthetic-two.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic second')});await expect(status).toHaveAttribute('role','status');await expect(status).toHaveText('2件を保存できます。');await expect(save).toBeEnabled();
 await save.click();await waitOperation();await expect(feedback).toBeVisible();await expect(status).toBeHidden();await page.evaluate(()=>window.uploadFixture.progress(4,'保存結果を確認中',null));await expect(track).not.toHaveAttribute('aria-valuenow');
 await page.evaluate(()=>window.uploadFixture.succeed([{fileName:'synthetic-two.pdf',reason:'saved-pdf'}]));await expect(feedback).toHaveClass(/is-complete/);await expect(track).toHaveAttribute('aria-valuenow','100');await expect(page.locator('#save-duplicates')).toBeVisible();await expect(save).toBeDisabled();await expect(page.locator('.save-duplicates__home')).toBeEnabled();
 expect(await page.evaluate(()=>[window.uploadFixture.writes,window.uploadFixture.count,window.uploadFixture.employerRefreshes])).toEqual([2,2,0]);
});

for(const lateDuplicate of [false,true])test('registered and repeated PDFs are excluded before saving; only late duplicates require confirmation: '+lateDuplicate,async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'upload');
 await page.route('**/upload.js*',route=>route.fulfill({contentType:'application/javascript',body:uploadRetryFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=upload');
 await page.evaluate(()=>window.uploadFixture.setSaved([{fileHash:'a'.repeat(64),form:{job:'main',kind:'salary',targetMonth:'2026-01'}}]));
 const input=page.locator('#file-input'),save=page.locator('#save-all');
 await input.setInputFiles({name:'stored-copy.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic existing')});
 await expect(page.locator('.file-status').first()).toHaveText('登録済み（保存対象外）');
 await expect(save).toBeDisabled();await expect(page.locator('#save-status')).toContainText('保存対象はありません');
 await save.evaluate(el=>{el.disabled=false;el.click();});
 expect(await page.evaluate(()=>window.uploadFixture.writes)).toBe(0);
 await input.setInputFiles({name:'stored-copy-second.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic existing')});
 await expect(page.locator('.file-status').nth(1)).toHaveText('同一PDF（保存対象外）');
 await input.setInputFiles({name:'new.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic new')});
 await expect(save).toBeEnabled();await expect(page.locator('#save-all-label')).toHaveText('1件を保存');
 expect(await page.evaluate(()=>window.uploadFixture.baselineReads)).toBe(1);
 await save.click();await expect.poll(()=>page.evaluate(()=>window.uploadFixture.ready)).toBe(true);
 expect(await page.evaluate(()=>window.uploadFixture.lastSavedFiles)).toEqual(['new.pdf']);
 if(lateDuplicate){
  await page.evaluate(()=>window.uploadFixture.succeed([{fileName:'stored-new.pdf',originalFileName:'new.pdf',reason:'saved-pdf'}]));
  await expect(page.locator('#save-stage')).toHaveText('新しく保存する明細はありません');
  await expect(page.locator('#save-duplicate-title')).toHaveText('保存対象外となったPDF：1件');
  await expect(page.locator('#save-duplicate-list li')).toHaveCount(1);
  await expect(page.locator('#save-duplicate-list')).toContainText('new.pdf');
  await expect(page.locator('#save-duplicate-list')).not.toContainText('stored-copy');
  await expect(page.locator('.save-duplicates__home')).toBeEnabled();
  await expect(page).toHaveURL(/screen=upload$/);
 }else{
  await page.evaluate(()=>window.uploadFixture.succeed());
  await expect(page).toHaveURL(/\/index\.html$/);
  expect(await page.evaluate(()=>JSON.parse(sessionStorage.getItem('fixture-upload-notice')))).toEqual({operation:'upload-saved',count:1});
  await expect(page.locator('#save-duplicates')).toHaveCount(0);
 }
});

test('first upload resolves a previously unchosen default employer in the same save',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'upload');
 await page.route('**/upload.js*',route=>route.fulfill({contentType:'application/javascript',body:uploadRetryFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=upload');
 await page.locator('#file-input').setInputFiles({name:'synthetic-initial-employer.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic')});
 await page.evaluate(()=>window.uploadFixture.firstEmployer());
 await page.locator('#save-all').click();await expect.poll(()=>page.evaluate(()=>window.uploadFixture.ready)).toBe(true);
 expect(await page.evaluate(()=>[window.uploadFixture.writes,window.uploadFixture.selectedEmployer])).toEqual([1,'emp_'+'a'.repeat(32)]);
 await page.evaluate(()=>window.uploadFixture.fail());
});

test('upload automatically recovers a transient inventory failure without a manual refresh',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'upload');
 await page.route('**/upload.js*',route=>route.fulfill({contentType:'application/javascript',body:uploadRetryFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=upload');
 await page.evaluate(()=>window.uploadFixture.setBaselineFailure(true));
 await page.locator('#file-input').setInputFiles({name:'synthetic-retry.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic')});
 await expect(page.locator('#save-all')).toBeEnabled();
 await expect(page.locator('#employer-load')).toBeHidden();
 expect(await page.evaluate(()=>[window.uploadFixture.baselineReads,window.uploadFixture.writes])).toEqual([2,0]);
});

test('single upload rejects a changed default employer before writing and automatically refreshes',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'upload');
 await page.route('**/upload.js*',route=>route.fulfill({contentType:'application/javascript',body:uploadRetryFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=upload');
 await page.locator('#file-input').setInputFiles({name:'synthetic-employer-change.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic')});
 await expect(page.locator('#save-all')).toBeEnabled();
 await page.evaluate(()=>window.uploadFixture.staleEmployer());
 await page.locator('#save-all').click();
 await expect(page.locator('#save-status')).toContainText('勤務先一覧が更新されました');
 await expect(page.locator('#employer-load')).toBeHidden();
 await expect.poll(()=>page.evaluate(()=>window.uploadFixture.selectedEmployer)).toBe('emp_'+'a'.repeat(32));
 expect(await page.evaluate(()=>[window.uploadFixture.writes,window.uploadFixture.employerRefreshes])).toEqual([0,1]);
});

// A stale choice on the SECOND item must prevent the whole batch from writing.
for(const stale of [false,true])test('warm batch employer choices are validated together: '+stale,async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'upload');
 await page.route('**/upload.js*',route=>route.fulfill({contentType:'application/javascript',body:uploadRetryFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=upload');
 await page.locator('#file-input').setInputFiles([1,2].map(i=>({name:`synthetic-batch-${i}.pdf`,mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic '+i)})));
 await expect(page.locator('#save-all')).toBeEnabled();
 await page.evaluate(stale=>window.uploadFixture.batchEmployers(stale),stale);
 await page.locator('#save-all').click();
 if(stale){await expect(page.locator('#save-status')).toContainText('勤務先一覧が更新されました');await expect(page.locator('#employer-load')).toBeHidden();}
 else{await expect.poll(()=>page.evaluate(()=>window.uploadFixture.ready)).toBe(true);await page.evaluate(()=>window.uploadFixture.fail());}
 expect(await page.evaluate(()=>[window.uploadFixture.writes,window.uploadFixture.employerRefreshes])).toEqual([stale?0:1,stale?1:0]);
});

// Real editor event and updateUI; use a synthetic validated form and delay only
// the repository call. No real auth, record, or OneDrive access.
function editSaveFixtureScript(stripTypeScriptTypes){
 const source=readFileSync(new URL('../src/edit.ts',import.meta.url),'utf8');
 const summaries=readFileSync(new URL('../src/ui/payrollReview.ts',import.meta.url),'utf8').split('\n').filter(line=>line.startsWith('export const PERSONAL_')).map(line=>line.replace('export ','')).join('\n');
 const section=(a,b)=>{const start=source.indexOf(a),end=source.indexOf(b,start+1);if(start<0||end<=start)throw Error('edit fixture boundary changed: '+a);return standaloneScreenFixture(source.slice(start,end));};
 const shared=['notificationHistory','appStatus','navigationParams'].map(n=>readFileSync(new URL(`../src/ui/${n}.ts`,import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/^export /gm,'')).join('\n');
 const validation=readFileSync(new URL('../src/storage/payrollValidation.ts',import.meta.url),'utf8');
 const inputValidation=(validation.slice(validation.indexOf('const PAYROLL_VALUE_LABELS'),validation.indexOf('export const DEDUCTION_KEYS'))+validation.slice(validation.indexOf('export function badPayrollNumberInputs('),validation.indexOf('export interface FormValidation'))).replace(/^export /gm,'');
 return stripTypeScriptTypes(summaries+'\n'+shared+'\n'+inputValidation+'\n'+screenScopeFixture()+`
 const $=id=>document.getElementById(id);
 const form=$('review-form'),editor=$('editor'),status=$('edit-status'),saveButton=$('edit-save'),zeroCheckbox=$('zero-missing-amounts'),zeroApproval=$('edit-zero-approval'),deleteButton=$('edit-delete'),confirmDiff=$('confirm-diff'),reviewConfirmation=$('edit-review-confirmation'),diagnosticButton=$('record-diagnostic-open'),currentReview=$('edit-current-review'),recheckButton=$('edit-recheck'),originalLink=$('original-pdf'),downloadLink=$('download-pdf'),employerInput=$('employer-id'),employerRefresh=$('employer-refresh'),employerManage=$('employer-manage');
 const appStatus=createAppStatus(undefined,'edit');activateNotificationHistory(()=>true);
 const scope=new ScreenScope();const gross=form.querySelector('[name=gross]');gross.value='100';
 let record={id:'synthetic',fileName:'synthetic.pdf',form:{job:'main',kind:'salary',paymentDate:'2026-12-25',gross:'100'}};
 let saving=false,deletionConfirming=false,employerRefreshing=false,deletionNeedsReload=false,employerRoleSelectionRequired=false,pdfDownloading=false,leavingAfterSave=false,verification='ready',saveFailure='',saveNeedsReload=false,employerDirectory=[],editRecovery=null,reviewApproval=null;
 const editAuthorized=()=>true,canUseRecord=()=>true,captureOperationAuthorization=()=>()=>true,authEpoch=()=>1;
 let reviewPending=false;
 const getValues=()=>({...record.form,gross:gross.value}),effectiveValues=getValues,zeroInputTargets=()=>[],validatePayrollForm=()=>({errors:Number(gross.value)<0?['総支給額に正しい金額を入力してください。']:[],warnings:reviewPending?['合成検算警告']:[]}),validEmployerId=()=>true,employerAssignmentAllowed=()=>true,hasUnsavedChanges=()=>gross.value!==record.form.gross,hasApproval=()=>!reviewPending,renderReviewConfirmation=()=>{},personalReviewRows=()=>[],applicablePayrollForm=v=>v;
 const beginPerfOperation=()=>({mark(){},finish(){}}),storedPdfName=(...args)=>args[3],reconcilePayrollZeroResolution=()=>undefined,editedReviewRecord=()=>({}),needsEditConflictReview=()=>false,recordSignature=()=>'',employerDirectorySignature=()=>'',authorizationFailure=()=>false;
 class PayrollEditConflictError extends Error{};class PayrollPartialSuccessError extends Error{};
 let operation=null,writes=0;
 let recoveryStatus='unknown';
 const refreshEmployerSelect=()=>{},homeHref='/index.html',rememberNavigationNotice=()=>{},discardUnauthorizedRecord=()=>{throw Error('unexpected auth loss');};
 const recoverRecordMetadata=async(state,plan)=>{if(recoveryStatus==='unknown')return {status:'unknown',directory:[]};state.lock='released';state.uncertain=false;return {status:recoveryStatus,record:recoveryStatus==='saved'?plan.expected:plan.previous,directory:[]};};
 const updateRecordMetadata=(updated,conflicts,signature,progress,directory,state,onPrepared)=>{writes++;onPrepared({previous:record,expected:updated});return new Promise((resolve,reject)=>{operation={progress,fail(uncertain){if(uncertain){state.attempted=true;state.uncertain=true;state.lock='held';}reject(Error('合成編集障害'));}};});};
 `+section('function clearRetryableSaveFailure():','diagnosticButton.addEventListener(')+section("saveButton.addEventListener('click', async",'deleteButton.addEventListener(')+`
 scope.blockWhile(()=>!leavingAfterSave&&(saving||deletionConfirming));
 editor.hidden=false;form.addEventListener('input',()=>{clearRetryableSaveFailure();updateUI();});updateUI();
 window.editFixture={recoveryStatus(v){recoveryStatus=v;},reviewPending(v){reviewPending=v;updateUI();},get ready(){return !!operation;},get writes(){return writes;},progress:m=>operation.progress(m),fail(uncertain=false){const op=operation;operation=null;op.fail(uncertain);}};
 `,{mode:'strip'});
}

test('actual editor save updates one notification then keeps failure beside the save controls',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'edit');
 await page.route('**/edit.js*',route=>route.fulfill({contentType:'application/javascript',body:editSaveFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=edit');await page.setViewportSize({width:390,height:430});
 const gross=page.locator('[name=gross]'),save=page.locator('#edit-save'),status=page.locator('#edit-status'),toast=page.locator('.app-status');
 await gross.fill('200');await expect(save).toBeEnabled();await save.click();await expect.poll(()=>page.evaluate(()=>window.editFixture.ready)).toBe(true);await expect(save).toBeDisabled();await expect(page.locator('.edit-home')).toBeDisabled();await expect(toast).toHaveAttribute('data-state','loading');
 await page.evaluate(()=>window.editFixture.progress('解析済み給与データを保存中'));await expect(toast).toContainText('解析済み給与データ');
 await toast.getByRole('button',{name:'通知を閉じる'}).click();await page.evaluate(()=>window.editFixture.progress('保存結果を確認中'));await expect(toast).toBeHidden();
 await page.evaluate(()=>window.editFixture.fail());await expect(status).toHaveAttribute('role','alert');await expect(status).toContainText('合成編集障害');await expect(toast).toBeHidden();await expect(gross).toHaveValue('200');await expect(save).toBeEnabled();await expect(page.locator('.edit-home')).toBeEnabled();
 await expect(status).toContainText('再試行');
 await gross.fill('-1000');await expect(status).toHaveText('入力内容を確認してください。');await expect(page.locator('#edit-current-review')).toHaveText('総支給額に正しい金額を入力してください。');await expect(status).not.toContainText('合成編集障害');await expect(save).toBeDisabled();
 await gross.fill('300');await expect(status).not.toContainText('合成編集障害');await expect(save).toBeEnabled();await save.click();await expect.poll(()=>page.evaluate(()=>window.editFixture.ready)).toBe(true);
 await page.evaluate(()=>window.editFixture.fail(true));await expect(status).toContainText('保存結果を確認');await expect(save).toBeDisabled();await gross.fill('400');await expect(status).toContainText('保存結果を確認');await expect(save).toBeDisabled();
 const recheck=page.locator('#edit-recheck');await expect(recheck).toBeVisible();await expect(page.locator('#edit-delete')).toBeDisabled();
 await recheck.click();await expect(status).toContainText('保存結果を確認できませんでした');await expect(save).toBeDisabled();
 await page.evaluate(()=>window.editFixture.recoveryStatus('retry'));await recheck.click();await expect(gross).toHaveValue('400');await expect(save).toBeEnabled();
 expect(await page.evaluate(()=>window.editFixture.writes)).toBe(2);
 await save.click();await expect.poll(()=>page.evaluate(()=>window.editFixture.ready)).toBe(true);await page.evaluate(()=>window.editFixture.fail(true));await page.evaluate(()=>window.editFixture.recoveryStatus('saved'));await recheck.click();await expect(page).toHaveURL(/^http:\/\/[^/]+\/index\.html$/);
});

// Cross-page geometry: original page markup/CSS + real common controller.
// Only this layout test prepares unlocked/selected panels synthetically. The
// real-event tests above exercise write outcomes independently.
const longNoticeCases=[
 ['home','/index.html','.dashboard-upload',null],
 ['employer directory','/index.html?screen=backup','#employer-directory-load','backup'],
 ['backup','/index.html?screen=backup','#export-button','backup'],
 ['year-end forecast','/index.html?screen=year-end-assist','#yea-commit','year-end-assist'],
 ['year-end memo','/index.html?screen=year-end-assist','#yea-save-memo','year-end-assist'],
 ['PDF viewer','/view/index.html',null,null],
];
// Separate existing layout cases so each has its own timeout and diagnostics.
for(const [label,path,selector,screen] of longNoticeCases){
 test(`shared long notices remain readable and dismissible on real page layouts: ${label}`,async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 const shared=['notificationHistory','appStatus'].map(n=>readFileSync(new URL(`../src/ui/${n}.ts`,import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/^export /gm,'')).join('\n');
 const fixture=stripTypeScriptTypes(shared+`
 const $=id=>document.getElementById(id);
 const panel=$('settings-employers-panel')?'settings-employers-panel':$('yea-content')?'yea-content':null;
 if(panel)$(panel).hidden=false;if($('yea-directory'))$('yea-directory').hidden=true;if($('yea-forecast-accordion'))$('yea-forecast-accordion').open=true;
 const status=createAppStatus($('yea-status')||$('pdf-status'),'general');activateNotificationHistory(()=>true);
 window.layoutFixture={status,clicks:0,prepare(selector){if(selector==='#export-button'){$('settings-employers-panel').hidden=true;$('settings-backup-panel').hidden=false;}const action=selector?document.querySelector(selector):null;if(action){action.disabled=false;action.addEventListener('click',e=>{e.preventDefault();window.layoutFixture.clicks++;},{once:true});}},show(kind){status.show(kind,'合成通知・操作の確認が必要です。'.repeat(70),true,{record:false});}};
 `,{mode:'strip'});
 if(screen)await standaloneScreenEntry(page,screen);
 await page.route(/\/(?:main|backup|year-end-assist|view)\.js(?:\?|$)/,route=>route.fulfill({contentType:'application/javascript',body:label==='home'?homeFixtureScript(fixture):fixture}));
  await page.setViewportSize(selector?{width:390,height:430}:{width:740,height:320});await page.goto(path);await page.evaluate(selector=>window.layoutFixture.prepare(selector),selector);
  const action=selector?page.locator(selector):null;if(action)await action.scrollIntoViewIfNeeded();
  const toast=page.locator('.app-status'),close=toast.getByRole('button',{name:'通知を閉じる'});
  for(const [theme,kind] of [['light','warning'],['dark','error'],['dark','success']]){
   await page.evaluate(([theme,kind])=>{document.documentElement.dataset.theme=theme;window.layoutFixture.show(kind);},[theme,kind]);
   await expect(toast).toHaveAttribute('data-state',kind);
   await expect(toast.locator('.app-status__message')).toHaveCSS('user-select','text');
   await expect(toast.locator('.app-status__message')).toHaveCSS('cursor','text');
   await expect(toast.locator('.app-status__message')).toHaveCSS('pointer-events','auto');
   const geometry=()=>toast.evaluate((e,selector)=>{const r=e.getBoundingClientRect(),c=e.querySelector('button').getBoundingClientRect(),m=e.querySelector('.app-status__message'),a=selector?document.querySelector(selector).getBoundingClientRect():null;const probe=document.createElement('span');probe.style.color=e.dataset.state==='error'?'var(--color-danger)':e.dataset.state==='warning'?'var(--state-warning-text)':'var(--color-text)';e.append(probe);const color=getComputedStyle(e).color===getComputedStyle(probe).color;probe.remove();return {inside:r.top>=-1&&r.bottom<=innerHeight+1&&r.left>=-1&&r.right<=innerWidth+1,close:c.top>=r.top&&c.bottom<=r.bottom+1,scrollable:m.scrollHeight>m.clientHeight,bottomRight:Math.abs(innerHeight-r.bottom-(innerWidth<=680?12:14))<=1&&Math.abs(innerWidth-r.right-(innerWidth<=680?12:14))<=1,color};},selector);
   await expect.poll(geometry,{message:`${path} ${selector} ${theme}`}).toEqual({inside:true,close:true,scrollable:true,bottomRight:true,color:true});
   await close.click();await expect(toast).toBeHidden();
   if(action&&kind==='warning'){await action.click();expect(await page.evaluate(()=>window.layoutFixture.clicks)).toBe(1);}
  }
 });
}

// Exercise the real year-end editor and event bindings in the original HTML.
// A synthetic repository represents a second device without network or credentials.
test('year-end forecast baseline survives memo save and memo conflict is reviewable',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 const source=readFileSync(new URL('../src/year-end-assist.ts',import.meta.url),'utf8');
 const section=(s,a,b)=>{const start=s.indexOf(a),end=s.indexOf(b,start+1);if(start<0||end<=start)throw Error('year-end fixture boundary changed: '+a);return standaloneScreenFixture(s.slice(start,end));};
 const read=p=>readFileSync(new URL('../src/'+p,import.meta.url),'utf8');
 const shared=['ui/notificationHistory.ts','ui/appStatus.ts','yearEnd/model.ts'].map(p=>read(p).replace(/^import .*;\s*$/gm,'').replace(/^export /gm,'')).join('\n');
 const conflictClass=section(read('yearEnd/repository.ts'),'export class YearMemoConflictError','const MAX_INDEX=').replace(/^export /gm,'');
 const ui=(a,b)=>section(source,a,b);
 const fixture=stripTypeScriptTypes(shared+'\n'+conflictClass+`
 const $=id=>document.getElementById(id);
 const yearContent=$('yea-content'),yearSelect=$('yea-calendar-year'),backDirectory=$('yea-back-directory'),yearRetry=$('yea-year-retry'),uiPdf=$('yea-pdfs'),directory=$('yea-directory'),uploadAccordion=$('yea-upload-accordion'),methodChoices=$('yea-method');
 const estimateMonths=$('yea-estimate-months'),bonusList=$('yea-bonus-rows'),bonusAdd=$('yea-bonus-add'),bonusTotal=$('yea-bonus-total'),forecastError=$('yea-forecast-error'),bonusError=$('yea-bonus-error'),commit=$('yea-commit'),forecastState=$('yea-forecast-state');
 const activeYear=2026,selected='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',at='2026-11-01T00:00:00Z';
 const row=(month,amount)=>({month,amount,method:'manual',references:[],updatedAt:at});
 let remote={...emptyYear(selected,activeYear),estimates:[row('2026-11',250000),row('2026-12',250000)],bonusEstimates:[row('2026-12',100000)],memo:'original synthetic memo'};
 let data=structuredClone(remote),busy=false,saveRecoveryRequired=null,forecastDirty=false,bonusDirty=false,forecastBaseline=null,uploadContext='',writes=0,viewReading=false;const screenActive=()=>true,scope={syncNavigation(){}};
 const fileQueue=[],uploadIcon=()=>document.createElement('span');
 const pendingDeletions=new Map(),selectedMethod=()=>methodChoices.querySelector('input:checked').value,displayDate=v=>v;
 const captureOperationAuthorization=()=>()=>true,updateDrafts=()=>{},updateDirectoryControls=()=>{};
 const appStatus=createAppStatus($('yea-status'),'yearEnd');activateNotificationHistory(()=>true);
 const repo={async year(){return structuredClone(remote);},async saveYearMemo(id,year,memo,expected){if(remote.memo!==memo){if(remote.memo!==expected)throw new YearMemoConflictError(remote.memo);remote={...remote,memo};writes++;}return structuredClone(remote);},
 async replaceIncomeForecasts(id,year,method,months,overrides,estimates,noPay,refs,bonuses,bonusDraft,salaryUpdate){
  if(JSON.stringify([estimates,noPay,bonuses])!==JSON.stringify([remote.estimates,remote.noPaymentMonths,remote.bonusEstimates]))throw new YearForecastConflictError(structuredClone(remote));
  const byMonth=new Map(remote.bonusEstimates.map(e=>[e.month,e]));for(const change of bonusDraft??[]){if(change.remove)byMonth.delete(change.month);else byMonth.set(change.month,row(change.month,change.amount));}
  remote={...remote,...(salaryUpdate?{estimates:months.map(m=>row(m,overrides[m]))}:{}),bonusEstimates:[...byMonth.values()]};writes++;return structuredClone(remote);
 }};
 `+ui("let memoKey=''",'const totalDetails=')+`
 const totalDetails=$('yea-taxable-breakdown'),zipDownload=$('yea-download-pdfs');
 `+ui('function showBusy(','function el<')+ui('function el<','function clearDrafts()')+ui('function updateYearControls()','const reviewForm=')+ui('async function action(','/** One decision for all draft categories')+ui('function renderYear()','function openBlobPdf(')+ui(" memoInput.addEventListener('input'"," scope.on(window,'beforeunload'")+`
 commit.addEventListener('click',saveForecast);$('yea-forecast-review').addEventListener('click',reviewForecastConflict);`+ui(" bonusAdd.addEventListener('click'",'\n\n}\nbind();')+`directory.hidden=true;yearContent.hidden=false;$('yea-forecast-accordion').open=true;renderYear();updateYearControls();
 window.conflictFixture={reload(){forecastDirty=false;bonusDirty=false;data=structuredClone(remote);renderYear();},changeForecast(amount=280000){remote={...remote,estimates:[row('2026-11',amount),row('2026-12',250000)]};},changeMemo(value){remote={...remote,memo:value};},get remote(){return remote;},get writes(){return writes;}};
 `,{mode:'strip'});
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:fixture}));
 await page.goto('/index.html?screen=year-end-assist');
 const nov=page.locator('input[data-override="2026-11"]'),dec=page.locator('input[data-override="2026-12"]'),memo=page.locator('#yea-year-memo'),save=page.locator('#yea-save-memo'),latest=page.locator('#yea-memo-latest'),review=page.locator('#yea-memo-review'),panel=page.locator('#yea-memo-conflict'),toast=page.locator('#yea-status');
 await expect(panel).toBeHidden();await expect(nov).toHaveValue('250000');await dec.fill('260000');
 await page.evaluate(()=>window.conflictFixture.changeForecast());await memo.fill('edited synthetic memo');await save.click();await expect(save).toBeDisabled();
 await expect(nov).toHaveValue('250000');await expect(dec).toHaveValue('260000');
 await page.locator('#yea-commit').click();await expect(toast).toContainText('別の画面で見込みが変更');await expect(dec).toHaveValue('260000');
 expect(await page.evaluate(()=>window.conflictFixture.remote.estimates.map(e=>e.amount))).toEqual([280000,250000]);expect(await page.evaluate(()=>window.conflictFixture.writes)).toBe(1);
 const forecastPanel=page.locator('#yea-forecast-conflict'),forecastReview=page.locator('#yea-forecast-review');
 await expect(forecastPanel).toBeVisible();await expect(page.locator('#yea-forecast-latest')).toHaveValue(/280,000円/);await expect(page.locator('#yea-commit')).toBeDisabled();
 await page.evaluate(()=>window.conflictFixture.changeForecast(290000));await forecastReview.click();await expect(forecastPanel).toBeVisible();await expect(page.locator('#yea-forecast-latest')).toHaveValue(/290,000円/);
 await forecastReview.click();await expect(forecastPanel).toBeHidden();await expect(nov).toHaveValue('290000');await expect(dec).toHaveValue('260000');
 await page.locator('#yea-commit').click();await expect.poll(()=>page.evaluate(()=>window.conflictFixture.writes)).toBe(2);expect(await page.evaluate(()=>window.conflictFixture.remote.estimates.map(e=>e.amount))).toEqual([290000,260000]);

 await page.evaluate(()=>window.conflictFixture.changeMemo('second device <b>literal</b>'));await memo.fill('unsaved synthetic draft');await save.click();
 await expect(panel).toBeVisible();await expect(latest).toHaveValue('second device <b>literal</b>');await expect(latest).toHaveAttribute('readonly','');await expect(memo).toHaveValue('unsaved synthetic draft');await expect(save).toBeDisabled();await expect(review).toBeEnabled();
 await review.scrollIntoViewIfNeeded();await expect(review).toBeInViewport();await review.click();await expect(panel).toBeHidden();await expect(memo).toHaveValue('unsaved synthetic draft');expect(await page.evaluate(()=>window.conflictFixture.writes)).toBe(2);
 await page.evaluate(()=>window.conflictFixture.changeMemo('third device synthetic memo'));await save.click();await expect(panel).toBeVisible();await expect(latest).toHaveValue('third device synthetic memo');
 await review.click();await save.click();await expect(panel).toBeHidden();await expect(latest).toHaveValue('');await expect(save).toBeDisabled();expect(await page.evaluate(()=>window.conflictFixture.remote.memo)).toBe('unsaved synthetic draft');expect(await page.evaluate(()=>window.conflictFixture.writes)).toBe(3);
 await page.evaluate(()=>window.conflictFixture.reload());
 const rows=page.locator('#yea-bonus-rows [data-bonus-row]'),total=page.locator('#yea-bonus-total');
 await expect(rows).toHaveCount(1);await expect(rows.first().locator('input')).toHaveValue('100000');
 await page.locator('#yea-bonus-add').click();await expect(rows).toHaveCount(2);
 await rows.last().locator('input').fill('80000');await rows.last().locator('select').selectOption('2026-07');await expect(rows.last().locator('input')).toHaveValue('80000');
 await expect(total).toHaveText('180,000円');await rows.last().locator('select').selectOption('2026-12');await expect(page.locator('#yea-commit')).toBeDisabled();
 await rows.last().locator('select').selectOption('2026-07');await rows.first().locator('select').selectOption('2026-11');await expect(rows.first().locator('input')).toHaveValue('100000');
 await page.locator('#yea-commit').click();await expect.poll(()=>page.evaluate(()=>window.conflictFixture.writes)).toBe(4);
 expect(await page.evaluate(()=>window.conflictFixture.remote.bonusEstimates.map(e=>[e.month,e.amount]).sort())).toEqual([['2026-07',80000],['2026-11',100000]]);
 await rows.last().getByRole('button',{name:'賞与見込みを削除'}).click();await page.locator('#yea-commit').click();await expect.poll(()=>page.evaluate(()=>window.conflictFixture.writes)).toBe(5);await expect(rows).toHaveCount(1);
 await expect(total).toHaveText('80,000円');
});


// Run the production review renderer with synthetic parsing results on the actual upload DOM.
// No account, PDF storage, or network connection to Graph is required.
test('upload hides routine extraction notices and keeps actionable warnings across selections', async ({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 const source=readFileSync(new URL('../src/upload.ts',import.meta.url),'utf8');
 const start=source.indexOf('function hasEnteredPdfField('),end=source.indexOf('function render(): void {',start+1);
 if(start<0||end<=start)throw Error('upload review fixture boundary changed');
 const validation=readFileSync(new URL('../src/storage/payrollValidation.ts',import.meta.url),'utf8').replace(/^export /gm,'');
 const fixture=stripTypeScriptTypes(validation+`
 const $=id=>document.getElementById(id);
 const reviewEmpty=$('review-empty'),reviewContent=$('review-content'),readResult=$('read-result'),reviewForm=$('review-form'),employerInput=$('employer-id');
 const analysisIssues=$('analysis-issues'),analysisIssuesList=$('analysis-issues-list'),analysisIssuesCount=$('analysis-issues-count');
 const FIELDS=['job','kind','targetMonth'];
 const employerDirectory=[]; const saving=false,employerLoading=false;
 let entry,duplicate=false;
 const entries=[{id:2,file:{name:'synthetic-original.pdf'}}];
 const selectedEntry=()=>entry,duplicated=()=>duplicate?new Map([[1,2]]):new Map(),duplicateReasons=()=>new Map();
 const formatBytes=n=>String(n)+' B';
 const renderEmployerSelect=()=>{};
 `+source.slice(start,end)+`
 document.querySelector('.workspace').classList.remove('is-empty');
 window.reviewFixture=(state={})=>{
   duplicate=Boolean(state.duplicate);
   entry=state.empty?undefined:{id:1,file:{name:'synthetic-review.pdf',size:123},pages:1,textCount:16,currentPage:1,
     status:state.status??'ready',form:{...Object.fromEntries(Array.from(reviewForm.querySelectorAll('input[name],select[name]'),control=>[control.name,''])),job:state.job??'main',kind:state.kind??'salary',targetMonth:state.targetMonth??'2026-12',...state.form},
     parsed:state.unknown?{warnings:state.warnings??['合成未対応書式'],missingFields:[]}: {profile:state.job??'main',layout:{status:state.suspect?'suspect':'ok'},fields:{kind:state.kind??'salary'},warnings:state.warnings??[],missingFields:state.missingFields??[],sourcePage:1},
     error:'合成読取エラー'};
   renderReview();
 };
 `,{mode:'strip'});
 await standaloneScreenEntry(page,'upload');
 await page.route('**/upload.js*',route=>route.fulfill({contentType:'application/javascript',body:fixture}));
 await page.goto('/index.html?screen=upload');
 await expect.poll(()=>page.evaluate(()=>typeof window.reviewFixture)).toBe('function');
 const result=page.locator('#read-result'),issues=page.locator('#analysis-issues'),issueList=page.locator('#analysis-issues-list > li');
 const show=state=>page.evaluate(s=>window.reviewFixture(s),state);
 const quiet=async(state={})=>{
   await show(state);await expect(result).toHaveJSProperty('hidden',true);await expect(result).toHaveText('');await expect(result).toBeHidden();
   expect(await result.evaluate(e=>({height:e.getBoundingClientRect().height,display:getComputedStyle(e).display}))).toEqual({height:0,display:'none'});
   await expect(issues).toBeHidden();await expect(issueList).toHaveCount(0);
 };
 await expect(page.locator('.field-source-note')).toHaveCount(0);
 await quiet();
 await expect(page.locator('[name="targetMonth"]')).toHaveValue('2026-12');
 await expect(page.locator('[name="job"][value="main"]')).toBeChecked();
 await quiet({job:'side',kind:'bonus'});
 await expect(page.locator('[name="job"][value="side"]')).toBeChecked();
 await expect(page.locator('[name="kind"][value="bonus"]')).toBeChecked();
 for(const theme of ['light','dark']){
   await page.evaluate(t=>document.documentElement.dataset.theme=t,theme);
   for(const [state,word,css] of [
     [{warnings:['合成警告','合成警告その二']},'PDFの読み取り結果に確認事項があります。','read-result--warning'],
     [{suspect:true,warnings:['合成書式変更']},'自動入力を停止しました','read-result--warning'],
     [{unknown:true},'明細の書式を判定できませんでした','read-result--warning'],
     [{unknown:true,warnings:[]},'明細の書式を判定できませんでした','read-result--warning'],
     [{status:'no-text'},'文字情報を取得できませんでした','read-result--warning'],
     [{duplicate:true},'保存対象外','read-result--warning'],
     [{status:'duplicate'},'二重登録','read-result--warning'],
     [{status:'error'},'合成読取エラー','read-result--error'],
     [{status:'reading'},'PDFを読み取っています','read-result'],
     [{status:'queued'},'PDFを読み取っています','read-result'],
   ]){
     await show(state);await expect(result).toBeVisible();await expect(result).toContainText(word);
     await expect(result).toHaveClass(css==='read-result'?'read-result':`read-result ${css}`);
     await expect(result).not.toContainText('項目を自動入力しました');
     const warnings=state.warnings??(state.unknown?['合成未対応書式']:[]);
     if(warnings.length){
       await expect(issues).toBeVisible();
       await expect(issueList).toHaveText(warnings);
       await expect(page.locator('#analysis-issues-count')).toHaveText(`${warnings.length}件`);
       for(const warning of warnings)await expect(result).not.toContainText(warning);
     }
     if(state.unknown&&!warnings.length){await expect(issues).toBeHidden();await expect(issueList).toHaveCount(0);}
     await quiet();await expect(result).toHaveClass('read-result');
   }
 }
 // Missing-only cases retain their actionable details without a redundant summary.
 await show({targetMonth:'',missingFields:[{field:'targetMonth',label:'対象年月',reason:'absent'}]});
 await expect(result).toBeHidden();await expect(issues).toBeVisible();
 await expect(issueList).toHaveText(['想定した「対象年月」欄がPDF内に見つかりませんでした。 原本をご確認ください。']);
 await expect(page.locator('.field:has([name="targetMonth"])')).toHaveClass(/field--missing/);
 await quiet({form:{incomeTax:'0'},missingFields:[{field:'incomeTax',label:'所得税',reason:'unreadable'}]});
 await show({form:{incomeTax:'0'},missingFields:[{field:'incomeTax',label:'所得税',reason:'unreadable'}],warnings:['合成検算警告']});await expect(issueList).toHaveText(['合成検算警告']);
 await quiet();
 await show({empty:true});await expect(result).toBeHidden();await expect(issues).toBeHidden();
});


test('single upload waits for authoritative confirmation and requires recovery after partial save',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'upload');
 await page.route('**/upload.js*',route=>route.fulfill({contentType:'application/javascript',body:uploadRetryFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=upload');
 const save=page.locator('#save-all');
 await page.locator('#file-input').setInputFiles({name:'synthetic-finance.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic')});
 await expect(save).toBeEnabled();await save.click();await expect.poll(()=>page.evaluate(()=>window.uploadFixture.ready)).toBe(true);
 await page.evaluate(()=>window.uploadFixture.progress(4,'保存結果を確認中',null));
 await expect(save).toBeDisabled();await expect(page.locator('#save-feedback')).not.toHaveClass(/is-complete/);
 await page.evaluate(()=>window.uploadFixture.failAfterSave());
 await expect(page.locator('#upload-save-recovery-status')).toContainText('給与明細は保存済みです。終了処理を確認してください。');
 await expect(save).toBeDisabled();await expect(page.locator('#upload-save-recovery')).toBeVisible();
});

function editStartupFixtureScript(stripTypeScriptTypes,warm,failInitial=false,holdAccess=false){
 const source=readFileSync(new URL('../src/edit.ts',import.meta.url),'utf8');
 const verifyStart=source.indexOf('async function verifyRecord('),start=source.indexOf("async function initializeEditor()",verifyStart);
 // The fixture exercises startup/recheck, not the SPA mount wrapper or its route guard.
 const end=source.indexOf('\nscope.blockWhile(',start);
 if(verifyStart<0||start<=verifyStart||end<=start)throw Error('editor startup fixture boundary changed');
 return stripTypeScriptTypes(`(()=>{
 const scope={active:true,on:(target,event,listener)=>target.addEventListener(event,listener)};const originParams=new URLSearchParams('id=42&hintYear=2026'),calls=[],notices=[];
 let verification='failed',editAuthorized=()=>false,saving=false,pdfDownloading=false,deletionConfirming=false,employerRefreshing=false,record,employerDirectory=[],draftTouched=false;
 const recheckButton=document.getElementById('edit-recheck'),editor=document.getElementById('editor');
 const status=document.createElement('div');status.className='app-status';status.hidden=true;document.body.append(status);
 const show=(kind,message)=>{notices.push(kind);status.dataset.state=kind;status.textContent=message;status.hidden=false;};
 const appStatus={loading:message=>show('loading',message),show,warning:message=>show('warning',message),clear(){notices.push('clear');status.hidden=true;status.textContent='';}};
 const beginPerfOperation=()=>({measure:async(_,work)=>work(),finish(){}});
 const cloudVault=async(onConnectStart)=>{if(!${warm})onConnectStart?.();if(${holdAccess})await new Promise(resolve=>{window.releaseEditAccess=resolve;});return {};},captureOperationAuthorization=()=>()=>true,capturePdfHandoffAuthorization=()=>()=>true;
 const previewRecordSummary=async()=>${warm?'({record:{id:42},directory:[]})':'null'};
 const discardUnauthorizedRecord=()=>{throw Error('unexpected authorization loss');},showError=message=>{if(editor.hidden){appStatus.clear();const error=document.getElementById('edit-error');error.textContent=message;error.hidden=false;}else show('error',message);},noticeReason=()=>'',authorizationFailure=()=>false;
 const employerInput=document.getElementById('employer-id'),hasUnsavedChanges=()=>false,recordSignature=JSON.stringify;
 const updateUI=()=>{if(!record)return;recheckButton.hidden=verification!=='failed'&&verification!=='preview';recheckButton.disabled=false;};
 const renderRecord=r=>{record=r;editor.hidden=false;updateUI();};
 let failNext=${failInitial};
 const getRecordSummary=async(id,year,cb,initial)=>{calls.push([id,year,initial]);if(failNext){failNext=false;throw Error('synthetic read failure');}cb([]);return {id:42};};
 window.editStartupCalls=calls;window.editStartupNotices=notices;
 `+source.slice(verifyStart,end)+`})();`,{mode:'strip'});
}
test('editor cold entry uses one-shot index only on startup; initial success is silent and failure remains visible',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');let failInitial=false;
 await standaloneScreenEntry(page,'edit');
 await page.route('**/edit.js*',route=>route.fulfill({contentType:'application/javascript',body:editStartupFixtureScript(stripTypeScriptTypes,false,failInitial,!failInitial)}));
 await page.goto('/index.html?screen=edit&id=42&hintYear=2026');
 await expect(page.locator('.app-status[data-state=loading]')).toContainText('OneDriveへの接続を確認しています');
 await expect(page.locator('#editor')).toBeHidden();
 await expect.poll(()=>page.evaluate(()=>typeof window.releaseEditAccess)).toBe('function');
 expect(await page.evaluate(()=>window.editStartupCalls)).toEqual([]);
 await page.evaluate(()=>window.releaseEditAccess());
 await expect.poll(()=>page.evaluate(()=>window.editStartupCalls)).toEqual([[42,'2026',true]]);
 await expect(page.locator('#editor')).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>window.editStartupNotices)).toEqual(['loading','loading','clear']);
 await expect(page.locator('.app-status')).toBeHidden();
 // A cold read failure still shows the inline error, not a success message.
 failInitial=true;
 await page.goto('/index.html?screen=edit&id=42&hintYear=2026');
 await expect(page.locator('#edit-error')).toContainText('synthetic read failure');
 await expect(page.locator('#editor')).toBeHidden();
 await expect(page.locator('.app-status')).toBeHidden();
 await page.evaluate(()=>window.dispatchEvent(new Event('online')));
 await expect(page.locator('#editor')).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>window.editStartupCalls)).toEqual([[42,'2026',true],[42,'2026',false]]);
});
test('editor warm preview does not consume the one-shot index on explicit recheck',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'edit');
 await page.route('**/edit.js*',route=>route.fulfill({contentType:'application/javascript',body:editStartupFixtureScript(stripTypeScriptTypes,true)}));
 await page.goto('/index.html?screen=edit&id=42&hintYear=2026');
 await expect(page.locator('#edit-recheck')).toBeEnabled();
 await expect(page.locator('#editor')).toBeVisible();
 expect(await page.evaluate(()=>window.editStartupCalls)).toEqual([]);
 await expect.poll(()=>page.evaluate(()=>window.editStartupNotices)).toEqual(['clear']);
 await expect(page.locator('.app-status')).toBeHidden();
 await page.getByRole('button',{name:'最新を取得',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>window.editStartupCalls)).toEqual([[42,'2026',false]]);
 await expect(page.locator('.app-status')).toHaveText('明細を読み込みました');
});

function yearEndParallelFixtureScript(stripTypeScriptTypes){
 const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
 const clean=s=>s.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,'');
 const source=read('src/year-end-assist.ts'),start=source.indexOf('async function loadYear(){'),end=source.indexOf('function renderYear(){',start);
 if(start<0||end<=start)throw Error('year detail fixture boundary changed');
 return stripTypeScriptTypes(`(()=>{`+['src/yearEnd/model.ts','src/storage/fileNaming.ts','src/yearEnd/repository.ts'].map(p=>clean(read(p))).join('\n')+`
 const $=id=>document.getElementById(id),yearContent=$('yea-content'),uiPdf=$('yea-pdfs'),memoInput=$('yea-year-memo'),yearError=$('yea-year-error'),yearRetry=$('yea-year-retry'),uploadAccordion=$('yea-upload-accordion');
 const personId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',oldId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',newId='cccccccc-cccc-4ccc-8ccc-cccccccccccc',base=['payroll','year-end-assist'],fixtureKey={},salt='synthetic-salt';
 const stamp='2026-11-23T00:00:00Z',files=new Map(),enc=new TextEncoder();let serial=0,blockProfile=false,yearStarted=false,releaseProfile;
 const put=(parts,name,value)=>{const id=[...parts,name].join('/'),text=JSON.stringify(value);files.set(id,{id,etag:String(++serial),size:enc.encode(text).length,text});};
 const get=(parts,name)=>files.get([...parts,name].join('/'));
 const personPath=[...base,'persons',personId],yearPath=[...personPath,'years'];
 const fixtureProfile={format:'payroll-year-end-person-v1',id:personId,displayName:'合成従業員',alias:'',createdAt:stamp,updatedAt:stamp,yearFiles:{'2026':oldId}};
 put(base,'index.enc',{format:'payroll-year-end-index-v1',persons:[{id:personId,state:'active',createdAt:stamp,updatedAt:stamp}]});
 put(personPath,'profile.enc',fixtureProfile);put(yearPath,oldId+'.enc',{...emptyYear(personId,2026),memo:'旧参照先'});
 const graph={async read(parts,name){if(name===oldId+'.enc')yearStarted=true;return get(parts,name)??null;},async metadata(parts,name){if(name==='profile.enc'&&blockProfile)await new Promise(resolve=>{releaseProfile=resolve;});return get(parts,name)??null;},async listFolder(){return [];},async write(){throw Error('writes prohibited');}};
 const cloudVault=async()=>({yearEndAccess:async()=>({path:base,key:fixtureKey,salt,graph})});
 const decryptJson=async(_,value)=>JSON.parse(value),beginPerfOperation=()=>({measure:async(_,work)=>work(),finish(){}});
 const screenActive=()=>true;const repo=new YearEndRepository();let selected=personId,activeYear=2026,data=null,forecastDirty=false,bonusDirty=false,otherYearNames=[],loadOtherYearNames,ready=false;const fileQueue=[];
 const person=()=>fixtureProfile,captureOperationAuthorization=()=>()=>true,displayPerson=p=>p.displayName,currentName=$('yea-current-name'),renderYearOptions=()=>{},renderPeople=()=>{};let directoryObservedEpoch='';
 const showYearPlaceholders=()=>{yearContent.hidden=false;yearContent.dataset.loading='true';yearRetry.hidden=true;yearError.hidden=true;memoInput.value='';memoInput.disabled=true;};
 const renderYear=()=>{memoInput.value=data.memo;};const updateYearControls=()=>{memoInput.disabled=!data;uiPdf.disabled=!data;};
 `+source.slice(start,end)+`
 window.yearParallelFixture={get ready(){return ready;},get started(){return yearStarted;},remap(){put(personPath,'profile.enc',{...fixtureProfile,displayName:'最新の合成従業員',yearFiles:{'2026':newId}});put(yearPath,newId+'.enc',{...emptyYear(personId,2026),memo:'新しい参照先'});blockProfile=false;releaseProfile();}};
 void repo.people().then(()=>{ready=true;blockProfile=true;yearContent.hidden=false;yearRetry.hidden=false;yearRetry.onclick=()=>{void loadYear().catch(error=>{yearError.textContent=error.message;});};});
 })();`,{mode:'strip'});
}
test('year detail overlaps annual read but never renders an obsolete profile mapping',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:yearEndParallelFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=year-end-assist');await expect.poll(()=>page.evaluate(()=>window.yearParallelFixture?.ready)).toBe(true);
 await page.locator('#yea-year-retry').click();
 await expect.poll(()=>page.evaluate(()=>window.yearParallelFixture.started)).toBe(true);
 const memo=page.locator('#yea-year-memo');await expect(memo).toBeDisabled();await expect(memo).toHaveValue('');
 await page.evaluate(()=>window.yearParallelFixture.remap());await expect(memo).toHaveValue('新しい参照先');await expect(memo).toBeEnabled();await expect(page.locator('#yea-current-name')).toHaveText('最新の合成従業員');
});

// The browser uses real AES-GCM, mutation epoch and vault code. Microsoft and
// OneDrive are synthetic boundaries; no personal account or network is used.
function rememberedDashboardFixtureScript(stripTypeScriptTypes,lazy=false){
 const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
 const clean=s=>s.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,'');
 const auth=read('src/cloud/auth.ts'),start=auth.indexOf('async function resumeOrPrompt('),end=auth.indexOf('/** A PDF may leave the opener',start);
 if(start<0||end<=start)throw Error('auth fixture boundary changed');
 const connect=auth.slice(auth.indexOf('export async function cloudVault('),auth.indexOf('/** Background directory loading')).replace(/^export /,'');
 const store=read('src/storage/payrollStore.ts'),a=store.indexOf('const freshReadOnlyOptions'),b=store.indexOf('export async function assertSummaryDisplayCurrent',a);
 if(a<0||b<=a)throw Error('dashboard fixture boundary changed');
 return stripTypeScriptTypes('(()=>{'+['src/cloud/crypto.ts','src/cloud/snapshot.ts','src/cloud/msalPolicy.ts','src/cloud/vault.ts'].map(p=>clean(read(p))).join('\n')+`
 const validateEmployerDirectory=rows=>structuredClone(rows),MAX_RECORDS=2000,MAX_TOTAL_PDF_BYTES=1000000000;
 const scope='synthetic-dashboard',clientId=()=> 'fixture',validId=()=>true,clearTabUnlock=()=>{},captureKeyGeneration=async()=>undefined;
 const fixtureUser={homeAccountId:'synthetic-account-a'};
 const getMsal=async()=>msal??(msal={}),account=()=>fixtureUser,token=async()=>{},sessionScope=()=>scope;
 const previousAccountId=()=>fixtureUser.homeAccountId,offline=()=>false;
 const measureAuth=(_phase,work)=>work();
 const tabLocks={epoch:()=>'',canResume:()=>true,check:()=>true,acceptUnlock:()=>true,canAutoResumePersistent:()=>true,suspendPersistentAutoResume:()=>{}};
 const restoredKey=async()=>null,readRememberedBrowserKey=async()=>({key:fixtureKey,salt,generation:null});
 const requireCurrentLockEpoch=()=>{},rememberKey=async()=>{},installHomeLock=()=>{};
 const beginUnlock=async()=>{throw Error('unexpected auth gate');};let vault,msal,unlocking,backgroundUnlocking;
 const beginPerfOperation=()=>({measure:async(_,fn)=>fn(),finish(){}});
 let fixtureKey,salt,files,reads=[],lists=0;
 let stage='fixture-initialized',missingYear='';
 const graph={async read(parts,name){stage='graph-read:'+name;reads.push(name);const f=name===missingYear?null:files[name];return f?{...f,etag:name==='index.enc'?(sessionStorage.getItem('fixture-root-version')??f.etag):f.etag}:null;},async metadata(parts,name){return this.read(parts,name);},async listFolder(){lists++;return Object.entries(files).filter(([name])=>name!=='index.enc'&&name!==missingYear).map(([name,f])=>({name,id:f.id,etag:f.etag,size:f.size,folder:false}));},async write(){throw Error('writes prohibited');}};
 const payrollGraph=()=>graph;
 `+auth.slice(start,end).replace(/\bexport\s+/g,'')+'\n'+connect+'\n'+store.slice(a,b).replace(/\bexport\s+/g,'')+`
 window.homeReloadFixture={ready:false,reads,get lists(){return lists;},get stage(){return stage;},registered:[],progress:[],async peopleMemory(){const path=['payroll','year-end-assist'],epoch=mutationEpoch();reads.length=0;await vault.rememberPeopleNavigation(path,[{displayName:'Synthetic employee'}],epoch,fixtureKey,salt);const first=await vault.previewPeopleNavigation();first[0].displayName='local change';const second=await vault.previewPeopleNavigation();const persisted=sessionStorage.getItem('payroll-yearend-navigation-snapshot-v1');invalidateNavigationSnapshot();return {name:second[0].displayName,reads:[...reads],persisted,invalidated:await vault.previewPeopleNavigation()===null};},async select(year,allYears=false,forceFresh=false){reads.length=0;this.progress.length=0;await loadRecordSummaries({priorityYears:[year],allYears,forceFresh,onRegisteredYears:years=>this.registered=years,onProgress:message=>this.progress.push({message,reads:[...reads]})});return {reads:[...reads],registered:this.registered,fullInventory:vault.records().length};},remoteUpdate(year){const name=year+'.enc';files[name]={...files[name],etag:'fixture-changed'};},async missing(year){missingYear=year+'.enc';try{await this.select(year);return false;}catch{return true;}finally{missingYear='';}},async refresh(){reads.length=0;await loadRecordSummaries({forceFresh:true});return {reads:[...reads],cache:sessionStorage.getItem('payroll-navigation-snapshot-v1')};},async verifyInventory(){reads.length=0;lists=0;await vault.refresh({forceFresh:true,reuseVerifiedYears:true,bulkYearMetadata:true});return {reads:[...reads],lists};}};
 void(async()=>{
  let seed=JSON.parse(sessionStorage.getItem('fixture-encrypted-remote')??'null');
  salt=seed?.salt??createSalt();stage='derive-fixture-key';fixtureKey=await deriveKey('synthetic-dashboard-fixture',salt);
  stage='prepare-encrypted-remote';
  if(!seed){const index={format:'payroll-index-v2',years:${JSON.stringify(lazy?['2023','2024','2025','2026']:['2026'])}};const annual={format:'payroll-annual-v1',records:[],deleted:[]};
   const file=async(name,kind,value)=>{const text=await encryptJson(kind,value,fixtureKey,salt);return {id:name,etag:'fixture-v1',size:new TextEncoder().encode(text).length,text};};
   seed={salt,files:{}};for(const year of index.years)seed.files[year+'.enc']=await file(year+'.enc','year',annual);seed.files['index.enc']=await file('index.enc','index',index);sessionStorage.setItem('fixture-encrypted-remote',JSON.stringify(seed));}
  files=seed.files;stage='load-record-summaries';await loadRecordSummaries(${lazy?"{priorityYears:['2026','2025'],onRegisteredYears:years=>window.homeReloadFixture.registered=years,onProgress:message=>window.homeReloadFixture.progress.push({message,reads:[...reads]})}":'{onProgress:message=>window.homeReloadFixture.progress.push({message,reads:[...reads]})}'});stage='ready';window.homeReloadFixture.ready=true;
 })().catch(error=>{window.homeReloadFixture.error=String(error);});
 })();`,{mode:'transform'});
}

test('remembered browser key reload verifies live root and reads required years without a tab cache',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await page.route('**/main.js*',route=>route.fulfill({contentType:'application/javascript',body:homeFixtureScript(rememberedDashboardFixtureScript(stripTypeScriptTypes))}));
 // Preserve the original 10-second readiness assertion. On a stalled reload,
 // expose the synthetic fixture stage and read trace rather than only false.
 const ready=phase=>expect.poll(()=>page.evaluate(()=>{
  const fixture=window.homeReloadFixture;
  if(fixture?.ready===true&&!fixture.error)return true;
  return {stage:fixture?.stage??'script-not-initialized',error:fixture?.error??null,reads:fixture?.reads??[]};
 }),{message:`remembered dashboard readiness: ${phase}`}).toBe(true);
 const result=()=>page.evaluate(()=>({reads:window.homeReloadFixture.reads,cache:sessionStorage.getItem('payroll-navigation-snapshot-v1')}));
 await page.goto('/index.html');await ready('initial');expect(await result()).toEqual({reads:['index.enc','2026.enc'],cache:null});
 expect(await page.evaluate(()=>window.homeReloadFixture.progress[0])).toEqual({message:'OneDriveへの接続を確認しています…',reads:[]});
 await page.evaluate(()=>sessionStorage.setItem('payroll-navigation-snapshot-v1','legacy ciphertext'));
 await page.reload();await ready('matching-root-reload');expect(await result()).toEqual({reads:['index.enc','2026.enc'],cache:null});
 expect(await page.evaluate(()=>window.homeReloadFixture.refresh())).toEqual({reads:['index.enc','2026.enc'],cache:null});
 await page.evaluate(()=>sessionStorage.setItem('fixture-root-version','fixture-v2'));
 await page.reload();await ready('changed-root-reload');expect(await result()).toEqual({reads:['index.enc','2026.enc'],cache:null});
});

test('dashboard lazy years read only the requested shards, retain index options and retry an absent year',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await page.route('**/main.js*',route=>route.fulfill({contentType:'application/javascript',body:homeFixtureScript(rememberedDashboardFixtureScript(stripTypeScriptTypes,true))}));
 await page.goto('/index.html');
 await expect.poll(()=>page.evaluate(()=>{const f=window.homeReloadFixture;return f?.ready===true?true:f?.error??f?.stage??false;})).toBe(true);
 const initial=await page.evaluate(()=>({reads:window.homeReloadFixture.reads,registered:window.homeReloadFixture.registered,cache:sessionStorage.getItem('payroll-navigation-snapshot-v1')}));
 expect(initial.reads).toEqual(['index.enc','2026.enc','2025.enc']);expect(await page.evaluate(()=>window.homeReloadFixture.lists)).toBe(0);expect(initial.registered).toEqual(['2023','2024','2025','2026']);expect(initial.cache).toBeNull();
 const select=(year,all=false)=>page.evaluate(([year,all])=>window.homeReloadFixture.select(year,all),[year,all]);
 expect((await select('2024')).reads).toEqual(['2024.enc']);
 // A long-lived SPA must not read the same year again solely because time passed.
 expect((await page.evaluate(async()=>{
  const now=Date.now;Date.now=()=>now()+3600_000;
  try{return await window.homeReloadFixture.select('2026');}finally{Date.now=now;}
 })).reads).toEqual([]);
 expect(await page.evaluate(()=>window.homeReloadFixture.missing('2023'))).toBe(true);
 expect((await select('2024')).reads).toEqual([]);
 expect(await page.evaluate(()=>window.homeReloadFixture.progress)).toEqual([]);
 expect((await select('2026',true)).reads).toEqual(['2023.enc']);
 expect((await select('2023')).reads).toEqual([]);
 expect(await page.evaluate(()=>window.homeReloadFixture.peopleMemory())).toEqual({name:'Synthetic employee',reads:[],persisted:null,invalidated:true});
 await page.reload();await expect.poll(()=>page.evaluate(()=>window.homeReloadFixture?.ready??false)).toBe(true);
 await page.evaluate(()=>window.homeReloadFixture.remoteUpdate('2023'));
 const changed=await select('2023');expect(changed.reads).toEqual(['2023.enc']);expect(await page.evaluate(()=>window.homeReloadFixture.lists)).toBe(0);
 // Complete preflight validates all version metadata but downloads only the unread year.
 expect(await page.evaluate(()=>window.homeReloadFixture.verifyInventory())).toEqual({reads:['index.enc','2024.enc'],lists:1});
 await page.evaluate(()=>window.homeReloadFixture.remoteUpdate('2025'));
 expect(await page.evaluate(()=>window.homeReloadFixture.verifyInventory())).toEqual({reads:['index.enc','2025.enc'],lists:1});
});

// Actual dashboard handlers with synthetic data: preserve the prior selection on a
// missing shard, keep mutation controls available, and never publish a ZIP after lock.
function auditDashboardUiFixtureScript(stripTypeScriptTypes){
 const main=readFileSync(new URL('../src/main.ts',import.meta.url),'utf8');
 const section=(a,b)=>{const start=main.indexOf(a),end=main.indexOf(b,start+1);if(start<0||end<=start)throw Error('audit dashboard fixture boundary');return main.slice(start,end);};
 return stripTypeScriptTypes(`(()=>{
 ${screenScopeFixture()}
 const required=s=>document.querySelector(s),yearSelect=required('#fiscal-year'),bonusToggle=required('#include-bonus'),forecastToggle=required('#include-forecast'),fiscalModeButton=required('#mode-fiscal'),calendarModeButton=required('#mode-calendar'),periodLabel=required('#fiscal-period'),registrationPanel=required('#monthly-registration'),sideZipButton=required('#download-side-zip');
 const scope=new ScreenScope(),record={id:1,form:{job:'side'}},visibleCounts={main:50,side:50};
 let saved=[],registeredYears=[],employerDirectory=[],legacyDirectory=[],displayedYear=2026,initialYear=2026,periodMode='fiscal',exportingSideZip=false,valid=true,epoch='fixture',fail=false,lockDuringZip=false,downloads=0,releaseZip;
 const refresh=document.createElement('button');refresh.id='payroll-refresh-data';refresh.type='button';refresh.className='site-footer__button';refresh.textContent='最新データを確認';document.body.append(refresh);refresh.addEventListener('click',()=>void refreshDashboard(true));
 const freshness=document.createElement('span');freshness.id='payroll-data-freshness';document.body.append(freshness);
 const toast=document.createElement('output');toast.id='fixture-toast';document.body.append(toast);
 const appStatus={element:toast,begin:()=>({generation:0}),show:(kind,m)=>{toast.dataset.state=kind;toast.textContent=m;},clear(){}};
 const notificationGeneration=()=>0,noticeReason=()=>undefined,authEpoch=()=> 'fixture',mutationEpoch=()=>epoch,capturePdfHandoffAuthorization=()=>()=>valid,captureOperationAuthorization=()=>()=>valid;
 const currentPeriodYear=()=>2026,currentFiscalYear=()=>2026,annualForecastReferenceYears=year=>[String(year),String(year-1)],deletionBusy=()=>false,legacyEmployers=()=>[],persistPeriodSelection=()=>{},takeNavigationNotice=()=>null,navigationFeedback=()=>null,dashboardFreshnessLabel=x=>x;
 const isCachedDisplayRevoked=()=>false,isCachedDisplayReauth=()=>false,completeDashboardReconnect=()=>{};
 const hasDisplayCoverage=(years,loaded,year,allYears)=>allYears?years.every(y=>loaded.includes(y)):!years.includes(String(year))||loaded.includes(String(year));
 let pauseRead=false,releaseRead;
 const selectedPeriodRecords=()=>saved,recordSignature=r=>String(r.id),assertSummaryDisplayCurrent=async()=>{if(!valid)throw Error('locked');};
 let loadCalls=0;const loadRecordSummaries=async opts=>{loadCalls++;if(!opts)throw Error('unexpected full inventory');if(fail)throw Error('synthetic missing year');if(pauseRead)await new Promise(r=>{releaseRead=r;});opts.onRegisteredYears(['2023','2024','2025','2026']);opts.onLoadedYears(['2024','2025','2026']);return [record];};
 const getOriginalForBatchExport=async()=>{await new Promise(r=>{releaseZip=r;});return new Blob(['synthetic']);};
 const createSidePdfZip=async()=>{if(lockDuringZip)valid=false;return new Blob(['synthetic']);};
 const originalClick=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(this.download)downloads++;else originalClick.call(this);};
 const updateYearOptions=()=>{yearSelect.replaceChildren();for(const y of registeredYears){const o=document.createElement('option');o.value=y;o.textContent=y;yearSelect.append(o);}};
 const forecastPanel=required('#forecast-panel');
 const render=()=>{const periodRecords=selectedPeriodRecords();${section('  const exportCount =','  const forecastReady =')}renderList('main',[]);renderList('side',[]);updateDeletionControls();};
 `+section('function updateDeletionControls()',"scope.on(window,'beforeunload'")+section('function renderList(', '  // Keep slips in month order')+'}\n'+section("sideZipButton.addEventListener('click'",'function updateYearOptions()')+section("let dashboardMutationEpoch='';",'// Foreground events')+`
 yearSelect.addEventListener('change',()=>{const year=Number(yearSelect.value);yearSelect.value=String(displayedYear);void refreshDashboard(false,undefined,undefined,{year,mode:periodMode});});
 forecastToggle.addEventListener('change',changeForecastDisplay);
 window.auditDashboard={ready:false,get loadCalls(){return loadCalls;},pauseRead:()=>{pauseRead=true;},releaseRead:()=>{pauseRead=false;releaseRead();},get readPaused(){return Boolean(pauseRead&&releaseRead);},setFail:()=>{fail=true;},lockZip:()=>{lockDuringZip=true;},releaseZip:()=>releaseZip(),get downloads(){return downloads;},get loading(){return dashboardLoading;},get exporting(){return exportingSideZip;},get valid(){return valid;}};
 scope.blockWhile(()=>deletionBusy()||exportingSideZip);
 void refreshDashboard().then(()=>{window.auditDashboard.ready=true;});
 })();`,{mode:'strip'});
}
test('audit dashboard keeps previous year usable and guards selected PDF ZIP',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await page.route('**/main.js*',route=>route.fulfill({contentType:'application/javascript',body:homeFixtureScript(auditDashboardUiFixtureScript(stripTypeScriptTypes))}));
 await page.goto('/index.html');await expect.poll(()=>page.evaluate(()=>window.auditDashboard?.ready??false)).toBe(true);
 await expect(page.locator('#main-records')).toContainText('この期間の明細はありません');
 await expect(page.locator('#side-records')).toContainText('条件に一致する明細はありません');
 const before=await page.evaluate(()=>window.auditDashboard.loadCalls);
 await page.locator('#include-forecast').check();await page.locator('#include-forecast').uncheck();
 expect(await page.evaluate(()=>window.auditDashboard.loadCalls)).toBe(before);
 await page.evaluate(()=>window.auditDashboard.pauseRead());await page.locator('#payroll-refresh-data').click();
 await expect.poll(()=>page.evaluate(()=>window.auditDashboard.readPaused)).toBe(true);
 await page.locator('#include-forecast').check();
 await expect(page.locator('#fiscal-year')).toBeEnabled();await page.locator('#fiscal-year').selectOption('2024');
 await expect(page.locator('#fiscal-year')).toHaveValue('2024');await page.evaluate(()=>window.auditDashboard.releaseRead());
 await expect.poll(()=>page.evaluate(()=>window.auditDashboard.loading)).toBe(false);
 await expect(page.locator('#fiscal-year')).toHaveValue('2024');await expect(page.locator('#include-forecast')).toBeChecked();await page.locator('#include-forecast').uncheck();await page.locator('#fiscal-year').selectOption('2026');
 await expect.poll(()=>page.evaluate(()=>window.auditDashboard.loading)).toBe(false);
 await page.evaluate(()=>window.auditDashboard.setFail());
 const coveredCalls=await page.evaluate(()=>window.auditDashboard.loadCalls);
 await page.locator('#fiscal-year').selectOption('2024');await page.locator('#fiscal-year').selectOption('2026');
 expect(await page.evaluate(()=>window.auditDashboard.loadCalls)).toBe(coveredCalls);
 await page.locator('#fiscal-year').selectOption('2023');
 await expect(page.locator('#fixture-toast')).toContainText('synthetic missing year');await expect(page.locator('#fiscal-year')).toHaveValue('2026');
 await expect(page.locator('#payroll-data-freshness')).toHaveAttribute('data-freshness','verified');
 const zip=page.locator('#download-side-zip');await expect(zip).toBeEnabled();await expect(zip).toHaveText('PDFをZIP保存（全1件）');await zip.click();await expect(page.locator('.site-nav button[data-payroll-screen="backup"]')).toBeDisabled();
 for(const id of ['#fiscal-year','#mode-fiscal','#mode-calendar','#include-forecast','#payroll-refresh-data'])await expect(page.locator(id)).toBeDisabled();
 await expect(page.locator('#include-bonus')).toBeEnabled();
 await expect(page.locator('input[name="statement-kind"]').first()).toBeEnabled();
 await page.evaluate(()=>window.auditDashboard.releaseZip());await expect.poll(()=>page.evaluate(()=>window.auditDashboard.downloads)).toBe(1);await expect(page.locator('.site-nav button[data-payroll-screen="backup"]')).toBeEnabled();
 for(const id of ['#fiscal-year','#mode-fiscal','#mode-calendar','#include-forecast','#payroll-refresh-data'])await expect(page.locator(id)).toBeEnabled();
 await page.evaluate(()=>window.auditDashboard.lockZip());await zip.click();await expect(page.locator('#fiscal-year')).toBeDisabled();await page.evaluate(()=>window.auditDashboard.releaseZip());await expect.poll(()=>page.evaluate(()=>({valid:window.auditDashboard.valid,exporting:window.auditDashboard.exporting,downloads:window.auditDashboard.downloads}))).toEqual({valid:false,exporting:false,downloads:1});
 await expect(page.locator('#fiscal-year')).toBeEnabled();await expect(page.locator('#payroll-refresh-data')).toBeEnabled();await expect(page.locator('.site-nav button[data-payroll-screen="backup"]')).toBeEnabled();
});

// Exercise the actual individual-PDF click handlers and production busy guards
// with delayed synthetic originals. No PDF or authentication data leaves the fixture.
function individualPdfNavigationFixture(stripTypeScriptTypes,screen){
 const source=readFileSync(new URL('../src/'+screen+'.ts',import.meta.url),'utf8');
 const start=source.indexOf(screen==='main'?"download.addEventListener('click', async () => {":"downloadLink.addEventListener('click',async event=>{");
 const end=source.indexOf(screen==='main'?'    const edit = document.createElement': 'async function verifyRecord(',start);
 if(start<0||end<=start)throw Error('individual PDF handler fixture boundary');
 const guard=source.match(/^scope\.blockWhile\(.*\);$/m)?.[0];if(!guard)throw Error('PDF navigation guard boundary');
 return stripTypeScriptTypes(`(()=>{
 ${screenScopeFixture()}
 const scope=new ScreenScope(),record={id:7,fileName:'synthetic.pdf'},target=record;
 let cacheAccess=null,valid=true,pending=false,finished=false,release,fail,downloads=0,notices=0,errors=0,pdfDownloading=false,saving=false,deletionConfirming=false,leavingAfterSave=false,exportingSideZip=false;
 const deletionBusy=()=>false,canUseRecord=()=>valid,editAuthorized=()=>valid,captureOperationAuthorization=()=>()=>valid,capturePdfHandoffAuthorization=()=>()=>valid;
 const recordSignature=()=> 'synthetic',safePdfFileName=name=>name,noticeReason=()=>undefined,authorizationFailure=()=>!valid,discardUnauthorizedRecord=()=>{errors++;},showError=()=>{errors++;};
 const appStatus={begin:()=>({}),show:()=>{notices++;},loading:()=>{notices++;},success:()=>{notices++;}};
 const getOriginalForVerifiedEdit=()=>{pending=true;return new Promise((resolve,reject)=>{release=()=>{pending=false;resolve(new Blob(['synthetic'],{type:'application/pdf'}));};fail=()=>{pending=false;reject(Error('synthetic'));};});};
 const download=document.createElement('button'),downloadLink=download;download.id='fixture-single-pdf';download.textContent='synthetic PDF';document.querySelector('.app-shell').append(download);
 const click=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(this.download){downloads++;}else click.call(this);};
 ${source.slice(start,end)}
 ${guard}
 const nav=document.querySelector('.site-nav button[data-payroll-screen="backup"]');nav.addEventListener('click',()=>{if(scope.canLeave()){scope.close();download.remove();nav.dataset.departed='true';}});
 window.singlePdfNavigation={get pending(){return pending;},get downloads(){return downloads;},get notices(){return notices;},get errors(){return errors;},get finished(){return finished;},settle(mode){if(mode==='lock')valid=false;if(mode==='error')fail();else release();setTimeout(()=>{finished=true;},0);}};
 })();`,{mode:'strip'});
}
for(const screen of ['main','edit'])for(const mode of ['success','lock','error'])test('individual PDF completes safely across SPA departure: '+screen+' / '+mode,async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 if(screen==='edit')await standaloneScreenEntry(page,'edit');
 await page.route('**/'+screen+'.js*',route=>route.fulfill({contentType:'application/javascript',body:individualPdfNavigationFixture(stripTypeScriptTypes,screen)}));
 await page.goto(screen==='main'?'/index.html':'/index.html?screen=edit');
 await page.locator('#fixture-single-pdf').click();await expect.poll(()=>page.evaluate(()=>window.singlePdfNavigation.pending)).toBe(true);
 const nav=page.locator('.site-nav button[data-payroll-screen="backup"]');await expect(nav).toBeEnabled();await nav.click();await expect(nav).toHaveAttribute('data-departed','true');
 await page.evaluate(mode=>window.singlePdfNavigation.settle(mode),mode);await expect.poll(()=>page.evaluate(()=>window.singlePdfNavigation.finished)).toBe(true);
 expect(await page.evaluate(()=>({downloads:window.singlePdfNavigation.downloads,notices:window.singlePdfNavigation.notices,errors:window.singlePdfNavigation.errors}))).toEqual({downloads:mode==='success'?1:0,notices:1,errors:0});
});

// Settings uses the actual screen scope and async read handlers. The original
// page may be removed before either read returns; explicit writes stay guarded.
test('pending settings authentication preparation does not block screen navigation',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
 const backup=read('src/backup.ts'),spa=read('src/ui/spa.ts');
 const section=(a,b)=>backup.slice(backup.indexOf(a),backup.indexOf(b,backup.indexOf(a)+1));
 const guard=backup.match(/scope\.blockWhile\([^\n]+\);/)[0];
 const body=stripTypeScriptTypes(`(()=>{
 ${spa.slice(spa.indexOf('export class ScreenScope'),spa.indexOf('type Mount=')).replace('export ','')}
 const scope=new ScreenScope();let busy=false,directoryReading=false,browserKeyStateValue,resolveState,resolveKey;
 const el=()=>({value:'',textContent:'',dataset:{}}),cloudId=el(),cloudState=el(),cloudDiagnostic=el(),cloudLogin=el(),cloudReconnect=el(),cloudLogout=el(),cloudSave=el(),browserKeyState=el();
 const cloudConnectionState=()=>new Promise(r=>{resolveState=r;}),currentBrowserRememberState=()=>new Promise(r=>{resolveKey=r;});
 let updates=0;const updateButtons=()=>{updates++;};
 ${section('async function refreshBrowserKeyState()','function describeAddPlan(')}
 ${section('function updateCloudAuthButtons()',"cloudSave.addEventListener('click'")}
 ${section('let authPreparation:',"$<HTMLButtonElement>('write-lock-check')")}
 ${guard}
 prepareAuthView();window.auditSettings={async checkBusy(){busy=true;updateCloudAuthButtons();resolveState({clientId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',status:'connected'});resolveKey('saved');await authPreparation;const during=[cloudLogin,cloudReconnect,cloudLogout,cloudSave,cloudId].map(el=>el.disabled);busy=false;updateCloudAuthButtons();const after=[cloudLogin,cloudReconnect,cloudLogout,cloudSave,cloudId].map(el=>el.disabled);cloudState.textContent='';browserKeyState.textContent='';updates=0;prepareAuthView();return {during,after};},leave(){const read=scope.canLeave();busy=true;const write=scope.canLeave();busy=false;scope.close();resolveState({clientId:'fixture',status:'connected'});resolveKey('saved');return {read,write};},async result(){await authPreparation;return {state:cloudState.textContent,key:browserKeyState.textContent,updates};}};
 })();`,{mode:'transform'});
 await page.route('**/main.js*',route=>route.fulfill({contentType:'application/javascript',body:homeFixtureScript(body)}));await page.goto('/index.html');
 await expect.poll(()=>page.evaluate(()=>Boolean(window.auditSettings))).toBe(true);
 expect(await page.evaluate(()=>window.auditSettings.checkBusy())).toEqual({during:[true,true,true,true,true],after:[false,true,false,false,false]});
 expect(await page.evaluate(()=>window.auditSettings.leave())).toEqual({read:true,write:false});
 expect(await page.evaluate(()=>window.auditSettings.result())).toEqual({state:'',key:'',updates:0});
});

// Read-only PDF: real vault/store/viewer code with authenticated synthetic
// ciphertext. Cached references do not require an annual inventory; direct
// URLs without a reference look up metadata once. The PDF remains hidden until
// the original is authenticated and the vault is still authorized.
function phase4PdfFixtureScript(stripTypeScriptTypes,mode='cold'){
 const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
 const clean=s=>s.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,'');
 const store=read('src/storage/payrollStore.ts');
 const snippets=[clean(store.slice(store.indexOf('export function recordSignature('),store.indexOf('const conflicts='))),clean(store.slice(store.indexOf('const freshReadOnlyOptions'),store.indexOf('export async function getOriginalForBatchExport(')))];
 return stripTypeScriptTypes('(()=>{'+['src/cloud/crypto.ts','src/cloud/snapshot.ts','src/cloud/vault.ts','src/pdf/safePdf.ts','src/ui/navigationParams.ts'].map(p=>clean(read(p))).join('\n')+snippets.join('\n')+`
 const MAX_RECORDS=2000,MAX_TOTAL_PDF_BYTES=1000000000,validEmployerId=()=>true,fiscalYearOfTargetMonth=v=>Number(v.slice(0,4));
 const validateEmployerDirectory=rows=>structuredClone(rows),beginPerfOperation=()=>({measure:async(_,fn)=>fn(),finish(){}});
 const files=new Map(),trace=[];let serial=0,active=false,releaseOriginal,failure='none',fixtureVault,invalidOriginal;
 const mode=${JSON.stringify(mode)},originalGate=new Promise(r=>{releaseOriginal=r;});
 const get=(parts,name)=>files.get([...parts,name].join('/'))??null;
 const graph={async read(parts,name){const f=get(parts,name);if(active){const kind=parts.includes('originals')?'original':name==='index.enc'?'root':'annual';trace.push(kind);if(kind==='original'){await originalGate;if(failure==='network')throw Error('synthetic original failure');if(failure==='tamper')return {...f,text:invalidOriginal};}}return f;},async metadata(parts,name){return get(parts,name);},
 async readIfChanged(parts,name,_limit,prior){if(active)trace.push(name==='index.enc'?'root':'annual');const f=get(parts,name);return !f?null:f.id===prior.id&&f.etag===prior.etag&&f.size===prior.size?undefined:f;},
 async listFolder(parts){if(active)trace.push('inventory');return ['2025','2026'].map(y=>({...get(parts,y+'.enc'),name:y+'.enc',folder:false}));},async write(){throw Error('writes prohibited');}};
 const cloudVault=async()=>fixtureVault,observePdfRoute=()=>{},receivePdfHandoff=async()=>null,receiveYearEndPdf=async()=>null;
 const createTabLockCoordinator=()=>({epoch:()=>'',check:()=>true}),resetNotificationHistory=()=>{},noticeReason=()=>'';
 const createAppStatus=element=>({loading:t=>{element.textContent=t;},success:t=>{element.textContent=t;},show:(_kind,t)=>{element.textContent=t;},locked(){}});
 window.phase4Pdf={ready:false,trace,release:kind=>{failure=kind;if(kind==='lock')fixtureVault.lock();releaseOriginal();}};
 void(async()=>{
 const salt=createSalt(),key=await deriveKey('synthetic-phase4-only',salt),bytes=new TextEncoder().encode('%PDF-1.7\\nsynthetic-only\\n%%EOF');
 const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(v=>v.toString(16).padStart(2,'0')).join('');
 const put=(parts,name,text)=>{const id=[...parts,name].join('/');files.set(id,{id,etag:String(++serial),size:new TextEncoder().encode(text).length,text});};
 const root={format:'payroll-index-v2',years:['2025','2026']};
 const record={id:42,revision:1,savedAt:'2026-06-01',fileName:'synthetic.pdf',form:{targetMonth:'2026-05',paymentDate:'2026-06-01',job:'main',kind:'salary'},originalId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',originalMonth:'2026-05',pdfSize:bytes.length,pdfType:'application/pdf',fileHash:digest,pages:1,warningsAcknowledged:true};
 put(['payroll'],'index.enc',await encryptJson('index',root,key,salt));
 for(const year of root.years)put(['payroll','statements'],year+'.enc',await encryptJson('year',{format:'payroll-annual-v1',records:year==='2026'?[record]:[],deleted:[]},key,salt));
 put(['payroll','originals','2026','05'],record.originalId+'.enc',await encryptBytes('original',bytes,key));
 const changed=bytes.slice();changed[8]^=1;invalidOriginal=await encryptBytes('original',changed,key);
 fixtureVault=new PayrollVault(graph);fixtureVault.setNavigationScope('synthetic:phase5');await fixtureVault.unlockWithKey(key,salt);
 if(mode==='warm')await fixtureVault.loadDisplayYears(['2026']);
 if(mode==='live')await fixtureVault.refresh({forceFresh:true,dashboardStartup:true});
 active=true;window.phase4Pdf.ready=true;
 `+clean(read('src/view.ts'))+`
 })().catch(error=>{window.phase4Pdf.error=String(error);});})();`,{mode:'transform'});
}
for(const mode of ['cold','warm','live'])test('single PDF '+mode+' lookup keeps viewer closed until the original is verified',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await page.route('**/view.js*',route=>route.fulfill({contentType:'application/javascript',body:phase4PdfFixtureScript(stripTypeScriptTypes,mode)}));
 await page.goto('/view/index.html#id=42');
 const trace=mode==='cold'?['annual','annual','original']:['original'];
 await expect.poll(()=>page.evaluate(()=>window.phase4Pdf?.error??window.phase4Pdf?.trace)).toEqual(trace);
 const reader=page.locator('#pdf-reader');await expect(reader).toBeHidden();await expect(reader).not.toHaveAttribute('src',/^blob:/);
 await page.evaluate(()=>window.phase4Pdf.release('none'));
 await expect(reader).toHaveAttribute('src',/^blob:/);
 expect(await page.evaluate(()=>window.phase4Pdf.trace)).toEqual(trace);
});
for(const failure of ['network','tamper','lock'])test('single PDF rejects '+failure+' without an annual recheck',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await page.route('**/view.js*',route=>route.fulfill({contentType:'application/javascript',body:phase4PdfFixtureScript(stripTypeScriptTypes,'warm')}));
 await page.goto('/view/index.html#id=42');
 await expect.poll(()=>page.evaluate(()=>window.phase4Pdf?.error??window.phase4Pdf?.trace)).toEqual(['original']);
 const reader=page.locator('#pdf-reader');await expect(reader).toBeHidden();
 await page.evaluate(kind=>window.phase4Pdf.release(kind),failure);
 await expect(page.locator('#pdf-status')).toContainText(failure==='network'?'synthetic original failure':failure==='tamper'?'SHA-256':/保管庫|解除/);
 await expect(reader).toBeHidden();await expect(reader).not.toHaveAttribute('src',/^blob:/);
 expect(await page.evaluate(()=>window.phase4Pdf.trace)).toEqual(['original']);
});

function phase4PeopleFixtureScript(stripTypeScriptTypes,indexed=false){
 const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
 const clean=s=>s.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,'');
 const src=read('src/year-end-assist.ts'),part=(start,end)=>src.slice(src.indexOf(start),src.indexOf(end,src.indexOf(start)+1));
 return stripTypeScriptTypes('(()=>{'+['src/yearEnd/model.ts','src/storage/fileNaming.ts','src/yearEnd/repository.ts'].map(p=>clean(read(p))).join('\n')+`
 const $=id=>document.getElementById(id),personList=$('yea-person-list'),directory=$('yea-directory'),peopleFreshness=$('yea-people-freshness');
 let people=[],peopleLoaded=false,peopleStale=false,busy=false,selected=null,directoryObservedEpoch='';const screenActive=()=>true;
 const sharedNavigationEpoch=()=>'',mutationEpoch=()=>'',captureOperationAuthorization=()=>()=>true;
 const trace=[];let release,failRoot=false,label=${indexed}?{displayName:'合成従業員',alias:''}:undefined,serial=0;const gate=new Promise(r=>{release=r;});
 const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',stamp='2026-11-23T00:00:00Z',path=['payroll','year-end-assist'],key={},salt='synthetic';
 const graph={async readPeopleDisplaySnapshot(parts,name){trace.push('display:'+name);return (await this.read(parts,name,false)).text;},async read(_parts,name,log=true){if(log)trace.push(name);const value=name==='index.enc'?{format:'payroll-year-end-index-v1',persons:[{id,state:'active',createdAt:stamp,updatedAt:stamp,...(label?{label}:{})}]}:{format:'payroll-year-end-person-v1',id,displayName:'合成従業員',alias:'',createdAt:stamp,updatedAt:stamp,yearFiles:{}};const text=JSON.stringify(value);return {id:name,etag:String(serial),size:text.length,text};},async listFolder(){return [];},async withWriteLock(fn){return fn();},async write(_parts,name,text,prior){if(name!=='index.enc'||prior?.etag!==String(serial))throw Error('unexpected fixture write');trace.push('write:index.enc');label=JSON.parse(text).persons[0].label;serial++;}};
 const access={path,key,salt,graph},cloudVault=async()=>({previewPeopleNavigation:async()=>null,previewYearEndAccess:()=>access,yearEndAccess:async()=>{trace.push('root');await gate;if(failRoot)throw Error('synthetic root failed');return access;},rememberPeopleNavigation:async()=>{}});
 const encryptJson=async(_,value)=>JSON.stringify(value),decryptJson=async(_,text)=>JSON.parse(text),beginPerfOperation=()=>({measure:async(_,fn)=>fn(),finish(){}}),repo=new YearEndRepository();
 const action=async(_description,fn)=>{busy=true;updateDirectoryControls();try{await fn();}finally{busy=false;updateDirectoryControls();}};
 const el=(tag,klass='',label='')=>{const n=document.createElement(tag);n.className=klass;n.textContent=label;return n;},displayPerson=p=>p.displayName;
 `+part('function updateDirectoryControls()', 'function updateYearControls()')+part('function renderPeople()', 'function person()')+part('async function loadPeople(', 'function showYearPlaceholders()')+`
 window.phase4People={trace,refresh:()=>loadPeople(true),revisit:async()=>{peopleLoaded=false;people=[];trace.length=0;await loadPeople();},release:failure=>{failRoot=failure;release();}};updateDirectoryControls();void loadPeople().catch(()=>{updateDirectoryControls();});})();`,{mode:'transform'});
}
for(const fail of [false,true])test('first employee index overlaps root without enabling an unverified list '+(fail?'on failure':'on success'),async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:phase4PeopleFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=year-end-assist');
 await expect.poll(()=>page.evaluate(()=>window.phase4People?.trace)).toEqual(['display:index.enc','root']);
 await expect(page.locator('.yea-person-option')).toHaveCount(0);await expect(page.locator('#yea-create-open')).toBeDisabled();
 await page.evaluate(failure=>window.phase4People.release(failure),fail);
 if(fail){await expect(page.locator('#yea-people-freshness')).toContainText('従業員一覧を取得できませんでした');await expect(page.locator('.yea-person-option')).toHaveCount(0);await expect(page.locator('#yea-create-open')).toBeDisabled();expect(await page.evaluate(()=>window.phase4People.trace)).toEqual(['display:index.enc','root']);}
 else{await expect(page.locator('.yea-person-option')).toHaveText('合成従業員›');await expect(page.locator('.yea-person-option')).toBeEnabled();expect(await page.evaluate(()=>window.phase4People.trace)).toEqual(['display:index.enc','root','display:profile.enc']);await page.evaluate(()=>window.phase4People.refresh());expect(await page.evaluate(()=>window.phase4People.trace.slice(3))).toEqual(['root','index.enc','profile.enc']);}
});

// Phase 6: an existing index without display names migrates only on a deliberate
// action; the next cold list renders solely from the encrypted index.
for(const indexed of [false,true])test('employee directory uses encrypted index labels and migrates legacy rows only on request: '+indexed,async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:phase4PeopleFixtureScript(stripTypeScriptTypes,indexed)}));
 await page.goto('/index.html?screen=year-end-assist');
 await expect.poll(()=>page.evaluate(()=>window.phase4People?.trace)).toEqual(['display:index.enc','root']);
 await page.evaluate(()=>window.phase4People.release(false));
 await expect(page.locator('.yea-person-option')).toHaveText('合成従業員›');
 const migrate=page.getByRole('button',{name:'従業員一覧を高速化（初回のみ）',exact:true});
 if(indexed){await expect(migrate).toHaveCount(0);expect(await page.evaluate(()=>window.phase4People.trace)).toEqual(['display:index.enc','root']);}
 else{
  await expect(migrate).toBeEnabled();expect(await page.evaluate(()=>window.phase4People.trace)).toEqual(['display:index.enc','root','display:profile.enc']);
  await migrate.click();await expect(migrate).toHaveCount(0);await expect(page.locator('.yea-person-option')).toBeEnabled();
  expect(await page.evaluate(()=>window.phase4People.trace.filter(x=>x.startsWith('write:')))).toEqual(['write:index.enc']);
  await page.evaluate(()=>window.phase4People.revisit());await expect(page.locator('.yea-person-option')).toHaveText('合成従業員›');
  expect(await page.evaluate(()=>window.phase4People.trace)).toEqual(['display:index.enc','root']);
 }
});

// Phase 7 uses the actual vault mutation code and real authenticated encryption
// in the browser. Only the remote Graph transport is synthetic.
// Desktop runs every evidence combination. Mobile retains representative real
// crypto cases; these matrices call the same handler directly, without UI input.
function phase7MutationFixtureScript(stripTypeScriptTypes){
 const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
 const clean=s=>s.replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm,'').replace(/\bexport\s+/g,'');
 const store=read('src/storage/payrollStore.ts');
 const deleteApi=clean(store.slice(store.indexOf('export async function deleteRecords('),store.indexOf('export function payrollSnapshot(')));
 return stripTypeScriptTypes('(()=>{'+['src/cloud/crypto.ts','src/cloud/snapshot.ts','src/storage/payrollValidation.ts','src/storage/employerIdentity.ts','src/storage/uploadRecovery.ts','src/storage/operationError.ts','src/cloud/income.ts','src/cloud/vault.ts'].map(p=>clean(read(p))).join('\n')+deleteApi+`
 const MAX_RECORDS=2000,MAX_TOTAL_PDF_BYTES=1000000000,fiscalYearOfTargetMonth=m=>Number(m.slice(0,4)),isValidPayrollSemantics=()=>true;
 const validateEmployerDirectory=rows=>structuredClone(rows),beginPerfOperation=operation=>({measure:async(_,fn)=>fn(),finish:ok=>{if(operation==='payroll-delete')diagnostics.push(ok);}});
 const resetNotificationHistory=()=>{},clearNavigationNotice=()=>{},dismissOperationDialog=()=>{},dismissRecordDiagnostic=()=>{};
 const isCollision=e=>e?.message==='synthetic conditional conflict';class GraphWriteRejectedError extends Error{};
 let fixtureVault,diagnostics=[];const cloudVault=async()=>fixtureVault;
 window.phase7Mutation=async(mode,receiptMode='missing')=>{
  diagnostics=[];clearNavigationSnapshot();const scope='synthetic-phase8d';
  const files=new Map(),trace=[],writes=[];let seq=0,annualWritten=false,annualReadback=false;
  const salt=createSalt(),key=await deriveKey('synthetic-phase7-only',salt);
  const bytes=new TextEncoder().encode('%PDF-1.7\\nSynthetic phase seven\\n%%EOF'),pdf=new Blob([bytes],{type:'application/pdf'});
  const fileHash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(v=>v.toString(16).padStart(2,'0')).join('');
  const record={id:42,revision:1,savedAt:'2026-06-01',fileName:'synthetic.pdf',form:{targetMonth:'2026-05',paymentDate:'2026-06-01',job:'main',kind:'salary',gross:'120',net:'100'},originalId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',originalMonth:'2026-05',pdfSize:bytes.length,pdfType:'application/pdf',fileHash,pages:1,warningsAcknowledged:true};
  const batchDeletion=mode==='delete-batch'||mode==='delete-batch-reappeared';
  const secondRecord={...record,id:43,form:{...record.form,targetMonth:'2026-06',paymentDate:'2026-07-01'}};
  const root={format:mode==='legacy-index'?'payroll-index-v1':'payroll-index-v2',years:['2024','2025','2026'],...(mode==='empty-legacy-field'?{incomeYears:[]}:mode==='legacy-index'?{incomeYears:['2026']}: {})};
  const hintMode=mode.startsWith('hint-'),reuse=mode.startsWith('reuse'),batch=mode.startsWith('batch-upload'),fresh=mode==='new-upload'||batch,upload=reuse||fresh||hintMode;
  const annual=records=>({format:'payroll-annual-v1',records,deleted:[]});
  const get=(parts,name)=>files.get([...parts,name].join('/'))??null;
  const put=(parts,name,text)=>{const id=[...parts,name].join('/');files.set(id,{id,etag:String(++seq),size:new TextEncoder().encode(text).length,text});};
  const originalPath=['payroll','originals','2026','05'],originalName=record.originalId+'.enc';
  put(['payroll'],'index.enc',await encryptJson('index',root,key,salt));
  const seededHints=[];const otherName='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.enc';
  if(hintMode){
   const otherBytes=new TextEncoder().encode('%PDF-1.7\\nSynthetic other original\\n%%EOF');
   const otherHash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',otherBytes))].map(v=>v.toString(16).padStart(2,'0')).join('');
   const matching=['hint-reuse','hint-changed','hint-conflict','hint-id','hint-size','hint-generation'].includes(mode);
   put(originalPath,originalName,await encryptBytes('original',matching?bytes:otherBytes,key));
   const hintFor=(name,hash)=>{const f=get(originalPath,name);return {generation:'',month:'2026-05',uuid:name.slice(0,-4),id:f.id,etag:f.etag,size:f.size,fileHash:hash};};
   if(mode!=='hint-legacy')seededHints.push(hintFor(originalName,mode==='hint-reuse'?fileHash:otherHash));
   if(mode==='hint-changed')seededHints[0].etag='obsolete-version';
   if(mode==='hint-conflict')seededHints.push(hintFor(originalName,fileHash));
   if(mode==='hint-bad')seededHints[0].fileHash='bad';
   if(mode==='hint-id')seededHints[0].id='obsolete-original-id';
   if(mode==='hint-size')seededHints[0].size+=1;
   if(mode==='hint-generation')seededHints[0].generation='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
   if(mode==='hint-reuse'||mode==='hint-changed'){
    put(originalPath,otherName,await encryptBytes('original',otherBytes,key));seededHints.push(hintFor(otherName,otherHash));
   }
  }else if(!fresh){
   put(originalPath,originalName,await encryptBytes('original',bytes,key));
   if(reuse&&mode!=='reuse-unknown'){const f=get(originalPath,originalName);seededHints.push({generation:'',month:'2026-05',uuid:record.originalId,id:f.id,etag:f.etag,size:f.size,fileHash});}
  }
  for(const y of root.years){const doc=annual(y==='2026'&&!upload?(batchDeletion?[record,secondRecord]:[record]):[]);if(y==='2026'&&seededHints.length)doc.originalHints=seededHints;put(['payroll','statements'],y+'.enc',await encryptJson('year',doc,key,salt));}
  put(['payroll','income'],'2026.enc',await encryptJson('income',{format:'payroll-income-v1',year:'2026',records:upload?[]:[toPublicIncomeRecord(record)]},key,salt));
  const initialIncome=get(['payroll','income'],'2026.enc').text;
  let active=false,originalProbed=false,rootRaced=false;
  const graph={async withWriteLock(fn){const value=await fn();if(mode==='delete-release-race')invalidateNavigationSnapshot();if(mode==='delete-release-unknown')throw Error('synthetic release unknown');return value;},async markUploadCheckpoint(){if(mode==='edit-snapshot-epoch')invalidateNavigationSnapshot();},
   async read(parts,name){
    const p=parts.at(-1);if(active){trace.push('read:'+p+':'+name);if(name==='index.enc')trace.push('root');}
    if(p==='income')throw Error('retired income read');
    if(active&&annualWritten&&p==='statements')annualReadback=true;
    return get(parts,name);
   },
   async metadata(parts,name){if(active)trace.push('meta:'+parts.at(-1)+':'+name);const f=get(parts,name);if(active&&parts.includes('originals')){originalProbed=true;}return f;},
   async readIfChanged(parts,name,_limit,proof){if(active&&parts.includes('statements'))trace.push('target-probe');if(active&&name==='index.enc')trace.push('root');const f=get(parts,name);return !f?null:f.id===proof.id&&f.etag===proof.etag&&f.size===proof.size?undefined:f;},
   async listFolder(parts){if(active)trace.push('list:'+parts.at(-1));if(active&&mode==='reuse-race'&&parts.at(-1)==='05'&&trace.filter(x=>x==='list:05').length===2)put(originalPath,originalName,await encryptBytes('original',bytes,key));if(active&&!rootRaced&&parts.at(-1)==='statements'&&(mode==='edit-final-root-race'&&annualWritten)){rootRaced=true;put(['payroll'],'index.enc',await encryptJson('index',root,key,salt));}
    if(active&&annualWritten&&!rootRaced&&parts.at(-1)==='statements'&&mode==='delete-batch-reappeared'){rootRaced=true;put(['payroll','statements'],'2026.enc',await encryptJson('year',annual([secondRecord]),key,salt));}
    if(active&&annualWritten&&!rootRaced&&parts.at(-1)==='statements'&&(mode==='edit-foreign-race'||mode==='batch-upload-race')){rootRaced=true;put(['payroll','statements'],'2025.enc',await encryptJson('year',annual([{...record,form:{...record.form,targetMonth:'2025-05'}}]),key,salt));}
    const prefix=parts.join('/')+'/';return [...files].filter(([p])=>p.startsWith(prefix)&&!p.slice(prefix.length).includes('/')).map(([p,f])=>({...f,name:p.slice(prefix.length),folder:false}));},
   async write(parts,name,text,prior){const f=get(parts,name);if((f?.etag??null)!==(prior?.etag??null))throw Error('synthetic conditional conflict');writes.push(parts.at(-1));invalidateNavigationSnapshot();put(parts,name,text);if(parts.includes('statements')){annualWritten=true;if(receiptMode!=='missing'){const saved=get(parts,name);if(mode==='edit-generation-race')put(['payroll'],'index.enc',await encryptJson('index',{...root,generation:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'},key,salt));if(mode==='delete-index-removed-race')put(['payroll'],'index.enc',await encryptJson('index',{...root,years:['2024','2025']},key,salt));return {id:saved.id,etag:receiptMode==='invalid'?prior?.etag:saved.etag,size:saved.size,name};}}}
  };
  fixtureVault=new PayrollVault(graph);active=true;
  let error=null,deletedView=null;
  try{
   await fixtureVault.unlockWithKey(key,salt);await fixtureVault.refresh({forceFresh:true});fixtureVault.setNavigationScope(scope);trace.length=0;
   if(mode==='direct-inspect'||mode==='empty-legacy-field'){await fixtureVault.confirmAuthoritativeWrite(records=>{if(records.length!==1)throw Error('unexpected authoritative source');});}
   else if(upload){const {originalId,originalMonth,...summary}=record,input={...summary,pdf};
    const state={attempted:false,uncertain:false,completed:false,lock:'none'};
    if(batch){
     const secondBytes=new TextEncoder().encode('%PDF-1.7 synthetic second original');
     const secondPdf=new Blob([secondBytes],{type:'application/pdf'}),secondHash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',secondBytes))].map(v=>v.toString(16).padStart(2,'0')).join('');
     const second={...input,id:43,pdf:secondPdf,fileHash:secondHash,form:{...input.form,targetMonth:'2026-06',paymentDate:'2026-07-01'}};
     const inputs=[input,second],months=['2026-05','2026-06'];
     for(const item of inputs)await verifyUploadPdfHash(item.pdf,item.fileHash);
     await fixtureVault.saveBatch(inputs,undefined,[],()=>true,state,async(_baseline,inventory)=>({inventory,matches:[],scope:months}),months);
    }else if(hintMode){
     await verifyUploadPdfHash(pdf,fileHash);
     await fixtureVault.saveBatch([input],undefined,[],()=>true,state,async(baseline,inventory)=>{
      let evidence;
      await inspectUploadRecovery(fixtureVault,[uploadRecoveryAttempt(input)],recordSignature,undefined,baseline,value=>{evidence=value;},true,['2026-05'],true,inventory,new Map([[fileHash,pdf]]));
      return evidence;
     },['2026-05']);
    }else await fixtureVault.saveBatch([input],undefined,[],()=>true,state,async(_baseline,inventory)=>({inventory,matches:await fixtureVault.inspectDetachedUploadMatches(inventory,[{targetMonth:record.form.targetMonth,fileHash}],new Map([[fileHash,pdf]]),true),scope:['2026-05']}),['2026-05']);
   }else if(mode.startsWith('delete')){const targets=(batchDeletion?[record,secondRecord]:[record]).map(r=>({id:r.id,signature:'synthetic'}));const view=await deleteRecords(targets);if(view)deletedView=view;}
   else await fixtureVault.save({...record,form:{...record.form,gross:'130'}},undefined,r=>r.revision===1,undefined,undefined,()=>{});
  }catch(e){error={stage:e.stage??null,message:String(e.message)};}
  const income=await decryptJson('income',get(['payroll','income'],'2026.enc').text,key),result=await decryptJson('year',get(['payroll','statements'],'2026.enc').text,key);
  const displayReady=fixtureVault.hasDisplayYears();
  const beforeReturn=trace.length;
  const displayRows=displayReady?(await fixtureVault.loadDisplayYears(['2026'])).records:null;
  const returnReads=trace.length-beforeReturn;
  let liveRecheck=null;
  if(mode==='direct-inspect'&&displayReady){
   const before=trace.length;const view=await fixtureVault.loadDisplayYears([],true,true);
   liveRecheck={records:view.records,trace:trace.slice(before)};
  }
  const persistedSnapshot=sessionStorage.getItem('payroll-navigation-snapshot-v1');
  if(deletedView){const current=deletedView.isCurrent();invalidateNavigationSnapshot();deletedView={records:deletedView.records,directory:deletedView.directory,current,invalidated:!deletedView.isCurrent()};}
  return {error,deletedView,annualReadback,trace,writes,displayReady,displayRows,returnReads,liveRecheck,persistedSnapshot,incomeUnchanged:initialIncome===get(['payroll','income'],'2026.enc').text,index:await decryptJson('index',get(['payroll'],'index.enc').text,key),income:income.records,result:result.records,diagnostics,originalProbed,originalExists:Boolean(get(originalPath,originalName)),originalCount:[...files.keys()].filter(p=>p.startsWith(originalPath.join('/')+'/')).length,hints:result.originalHints??[],originalName,otherName};
 };
 const recordSignature=()=> 'synthetic';
 })()`,{mode:'transform'});
}
for(const receiptMode of ['missing','valid','invalid'])for(const mode of ['edit','delete','reuse','new-upload',...(receiptMode==='missing'?['reuse-race','reuse-unknown']:[])])test('single authoritative mutation preserves receipt and original proofs: '+mode+' / '+receiptMode,{tag:receiptMode==='valid'&&['edit','new-upload'].includes(mode)?[]:'@desktop-logic'},async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await page.route('**/main.js*',route=>route.fulfill({contentType:'application/javascript',body:homeFixtureScript(phase7MutationFixtureScript(stripTypeScriptTypes))}));
 await page.goto('/index.html');await expect.poll(()=>page.evaluate(()=>typeof window.phase7Mutation)).toBe('function');
 const r=await page.evaluate(({mode,receiptMode})=>window.phase7Mutation(mode,receiptMode),{mode,receiptMode});
 expect(r.incomeUnchanged).toBe(true);expect(r.writes).not.toContain('income');expect(r.trace.filter(x=>x.startsWith('read:income:')||x.startsWith('meta:income:')||x==='list:income')).toEqual([]);
 if(mode==='reuse-race'){expect(r.error).not.toBeNull();expect(r.writes).toEqual([]);expect(r.originalProbed).toBe(false);expect(r.trace.filter(x=>x==='list:05')).toHaveLength(2);return;}
 expect(r.error).toBeNull();expect(r.displayReady).toBe(true);expect(r.displayRows).toEqual(r.result);expect(r.returnReads).toBe(0);expect(r.persistedSnapshot).toBeNull();expect(r.originalCount).toBe(1);expect(r.writes.filter(x=>x==='statements')).toHaveLength(1);expect(r.annualReadback).toBe(receiptMode!=='valid');expect(r.trace).not.toContain('target-probe');
 if(mode==='edit'||mode==='delete')expect(r.trace.filter(x=>x==='root')).toHaveLength(receiptMode==='valid'?3:5);
 expect(r.writes.filter(x=>x==='payroll')).toHaveLength(0);expect(r.index.years).toEqual(['2024','2025','2026']);expect(r.index).not.toHaveProperty('displayYearProof');
 expect(r.writes.filter(x=>x==='05')).toHaveLength(mode==='new-upload'?1:0);
 if(mode==='delete'){
  expect(r.result).toEqual([]);expect(r.originalExists).toBe(true);expect(r.diagnostics).toEqual([true]);expect(r.deletedView).toEqual({records:[],directory:[],current:true,invalidated:true});
  if(receiptMode==='missing'){
   const batch=await page.evaluate(()=>window.phase7Mutation('delete-batch','missing'));
   expect(batch.error).toBeNull();expect(batch.result).toEqual([]);expect(batch.originalExists).toBe(true);
   expect(batch.writes).toEqual(['statements']);expect(batch.trace.filter(x=>x==='list:statements')).toHaveLength(2);
   expect(batch.deletedView).toEqual({records:[],directory:[],current:true,invalidated:true});
   const raced=await page.evaluate(()=>window.phase7Mutation('delete-batch-reappeared','missing'));
   expect(raced.error?.message).toContain('再登録');expect(raced.deletedView).toBeNull();expect(raced.diagnostics).toEqual([false]);
   expect(raced.originalExists).toBe(true);
  }
 }
 else{expect(r.result).toHaveLength(1);expect(r.result[0].id).toBe(42);if(mode==='edit')expect(r.result[0].form.gross).toBe('130');if(mode==='reuse')expect(r.originalProbed).toBe(false);if(mode==='reuse-unknown')expect(r.originalProbed).toBe(true);}
});

for(const mode of ['valid','missing','invalid','race'])test('ordinary two-record batch uses final annual evidence: '+mode,{tag:mode==='valid'?[]:'@desktop-logic'},async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await page.route('**/main.js*',route=>route.fulfill({contentType:'application/javascript',body:homeFixtureScript(phase7MutationFixtureScript(stripTypeScriptTypes))}));
 await page.goto('/index.html');await expect.poll(()=>page.evaluate(()=>typeof window.phase7Mutation)).toBe('function');
 const r=await page.evaluate(mode=>window.phase7Mutation(mode==='race'?'batch-upload-race':'batch-upload',mode==='race'?'valid':mode),mode);
 if(mode==='race'){expect(r.error).not.toBeNull();expect(r.displayReady).toBe(false);expect(r.persistedSnapshot).toBeNull();return;}
 expect(r.error).toBeNull();expect(r.result.map(x=>x.id)).toEqual([42,43]);expect(r.displayReady).toBe(true);expect(r.displayRows).toEqual(r.result);expect(r.returnReads).toBe(0);expect(r.persistedSnapshot).toBeNull();
 expect(r.trace).not.toContain('target-probe');expect(r.annualReadback).toBe(mode!=='valid');
 expect(r.writes.filter(x=>x==='statements')).toHaveLength(1);expect(r.writes.filter(x=>x==='05'||x==='06')).toHaveLength(2);
});

// Phase 8C: browser real-AES-GCM mutation with the actual ordinary preflight.
for(const mode of ['hint-new','hint-reuse','hint-changed','hint-legacy','hint-conflict','hint-bad','hint-id','hint-size','hint-generation'])test('ordinary upload uses encrypted version-bound original hints: '+mode,{tag:mode==='hint-new'?[]:'@desktop-logic'},async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await page.route('**/main.js*',route=>route.fulfill({contentType:'application/javascript',body:homeFixtureScript(phase7MutationFixtureScript(stripTypeScriptTypes))}));
 await page.goto('/index.html');
 await expect.poll(()=>page.evaluate(()=>typeof window.phase7Mutation)).toBe('function');
 const r=await page.evaluate(mode=>window.phase7Mutation(mode,'valid'),mode);
 expect(r.error).toBeNull();expect(r.result).toHaveLength(1);expect(r.incomeUnchanged).toBe(true);expect(r.writes).not.toContain('income');
 const matching=['hint-reuse','hint-changed','hint-conflict','hint-id','hint-size','hint-generation'].includes(mode);
 expect(r.writes.filter(x=>x==='05')).toHaveLength(matching?0:1);
 expect(r.trace.filter(x=>x==='read:05:'+r.originalName)).toHaveLength(mode==='hint-new'?0:1);
 expect(r.trace).not.toContain('read:05:'+r.otherName);
 expect(r.trace.filter(x=>x==='list:05')).toHaveLength(mode==='hint-new'?1:2);
 expect(r.originalCount).toBe(['hint-conflict','hint-id','hint-size','hint-generation'].includes(mode)?1:2);
 if(matching){expect(r.result[0].originalId+'.enc').toBe(r.originalName);expect(r.originalProbed).toBe(mode!=='hint-reuse');}
 // Conflicting evidence is discarded, not promoted just because one hint matched.
 expect(r.hints.some(h=>h.fileHash===r.result[0].fileHash&&h.uuid===r.result[0].originalId)).toBe(mode!=='hint-conflict');
});

// The retired writer is absent. V2 remains compatible with the empty legacy field;
// old v1 vaults fail closed, and final source/generation races remain errors.
for(const mode of ['edit-generation-race','edit-final-root-race','edit-foreign-race','delete-index-removed-race','delete-release-race','delete-release-unknown','edit-snapshot-epoch','direct-inspect','legacy-index','empty-legacy-field'])test('authoritative boundary after retirement: '+mode,{tag:['direct-inspect','edit-generation-race'].includes(mode)?[]:'@desktop-logic'},async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await page.route('**/main.js*',route=>route.fulfill({contentType:'application/javascript',body:homeFixtureScript(phase7MutationFixtureScript(stripTypeScriptTypes))}));
 await page.goto('/index.html');await expect.poll(()=>page.evaluate(()=>typeof window.phase7Mutation)).toBe('function');
 const r=await page.evaluate(mode=>window.phase7Mutation(mode,'valid'),mode);
 expect(r.incomeUnchanged).toBe(true);expect(r.writes).not.toContain('income');expect(r.trace.filter(x=>x.startsWith('read:income:')||x.startsWith('meta:income:')||x==='list:income')).toEqual([]);
 if(mode==='legacy-index'){expect(r.error?.message).toContain('直接参照');expect(r.writes).toEqual([]);return;}
 if(mode==='edit-snapshot-epoch'||mode==='delete-release-race'){expect(r.error).toBeNull();expect(r.displayReady).toBe(false);expect(r.persistedSnapshot).toBeNull();expect(r.deletedView).toBeNull();return;}
 if(mode==='delete-release-unknown'){expect(r.error?.message).toContain('release unknown');expect(r.deletedView).toBeNull();expect(r.diagnostics).toEqual([false]);return;}
 if(mode.endsWith('-race')){expect(r.error).not.toBeNull();expect(r.error.stage).toBeNull();expect(r.displayReady).toBe(false);expect(r.persistedSnapshot).toBeNull();return;}
 expect(r.error).toBeNull();expect(r.writes).toEqual([]);expect(r.displayReady).toBe(true);expect(r.returnReads).toBe(0);expect(r.persistedSnapshot).toBeNull();
 if(mode==='direct-inspect')expect(r.liveRecheck).toEqual({records:r.result,trace:['root','list:statements']});
});

// Run the exact production original-management handlers against an isolated
// synthetic repository, never an unlocked real vault or external Graph.
test('settings original management switches scope and requires explicit per-PDF consent',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 const source=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
 const backup=source('src/backup.ts');
 const section=(start,end)=>{const a=backup.indexOf(start),b=backup.indexOf(end,a+1);if(a<0||b<=a)throw Error('Original management fixture boundary changed');return standaloneScreenFixture(backup.slice(a,b));};
 const dialog=source('src/ui/operationDialog.ts').replace(/^export /gm,'');
 const pdfHelpers=['src/pdf/safePdf.ts','src/ui/navigationParams.ts','src/pdf/yearEndHandoff.ts'].map(p=>source(p).replace(/^import .*;\s*$/gm,'').replace(/^export /gm,'')).join('\n');
 const fixture=stripTypeScriptTypes(dialog+'\n'+pdfHelpers+`
 const $=id=>document.getElementById(id);
 let busy=false,authorized=true,failDelete=false,failScan=false,deleted=0,personalDeleted=0,scans=0,personalScans=0,reads=0,lastResult='';
 const captureOperationAuthorization=()=>()=>authorized,capturePdfHandoffAuthorization=captureOperationAuthorization;
 const sizes=n=>n+' B';const selectSettingsOperation=()=>{},finishOperation=(_status,message)=>{lastResult=message??'';},noticeReason=()=>undefined;const appStatus={error:message=>{lastResult=message;}};
 const personal={month:'2026-01',uuid:'11111111-1111-4111-8111-111111111111',size:100};
 const target={name:'22222222-2222-4222-8222-222222222222.enc',size:200};
 const personalOther={month:'2026-02',uuid:'44444444-4444-4444-8444-444444444444',size:110};let personalRows=[personal,personalOther];
 const vault={async inspectDetachedOriginals(){personalScans++;if(failScan)throw Error('synthetic scan failure');return {originals:[...personalRows],scan:personalScans};},async retrieveDetachedOriginal(){reads++;return new Blob(['%PDF-1.7\\nsynthetic\\n%%EOF'],{type:'application/pdf'});},async trashDetachedOriginal(report,item,guard){await guard();if(!personalRows.includes(item)||report.scan!==personalScans||!authorized||failDelete)throw Error('wrong scope');personalRows=personalRows.filter(x=>x!==item);personalDeleted++;}};
 const cloudVault=async()=>vault;
 const other={name:'33333333-3333-4333-8333-333333333333.enc',size:300};
 let originals=[target,other];
 const yearEndRepo={async inspectDetachedOriginals(){scans++;if(failScan)throw Error('synthetic scan failure');return [{label:'合成従業員',originals:[...originals],scan:scans}];},async retrieveDetachedOriginal(){reads++;return new Blob(['%PDF-1.7\\nsynthetic\\n%%EOF'],{type:'application/pdf'});},async trashDetachedOriginal(report,item){if(!originals.includes(item)||report.scan!==scans||!authorized||failDelete)throw Error('synthetic failure');originals=originals.filter(x=>x!==item);deleted++;}};
 `+section('const detachedCheck=','let preview:')+`
 function updateButtons(){
 `+section('  detachedCheck.disabled=busy;','  exportButton.disabled = !passwordPairReady').replace("  $<HTMLButtonElement>('write-lock-check').disabled=busy;",'')+`
 }
 `+section('async function approveSettings(','let encryptedFile = false;')+section('// 共通の原本管理UI。','// Year-end records belong')+`
 document.getElementById('settings-details-panel').hidden=false;
 updateButtons();window.detachedFixture={get deleted(){return deleted;},get personalDeleted(){return personalDeleted;},get scans(){return scans;},get reads(){return reads;},get lastResult(){return lastResult;},set failDelete(v){failDelete=v;},set failScan(v){failScan=v;},set authorized(v){authorized=v;}};
 `,{mode:'strip'});
 await page.context().route('**/*',route=>new URL(route.request().url()).origin==='http://127.0.0.1:4177'?route.continue():route.abort('blockedbyclient'));
 await standaloneScreenEntry(page,'backup');
 await page.route('**/backup.js*',route=>route.fulfill({contentType:'application/javascript',body:fixture}));
 await page.route('**/release-history.js',route=>route.fulfill({contentType:'application/javascript',body:''}));
 await page.goto('/index.html?screen=backup');
 const list=page.locator('#detached-original-list'),status=page.locator('#detached-original-status');
 const self=page.locator('#detached-original-check'),yearEnd=page.locator('#detached-yearend-check');
 await self.click();await expect(list).toContainText('2026-01');await expect(status).toContainText('本人：');
 await yearEnd.click();await expect(list).toContainText('合成従業員');await expect(list).not.toContainText('2026-01');await expect(status).toContainText('年末調整：');
 expect(await page.evaluate(()=>window.detachedFixture.reads)).toBe(0);
 const popupPromise=page.context().waitForEvent('page');
 await list.getByRole('button',{name:'原本を見る'}).first().click();
 const viewer=await popupPromise;
 await expect(viewer.locator('#pdf-reader')).toHaveAttribute('src',/^blob:/);
 expect(await page.evaluate(()=>window.detachedFixture.reads)).toBe(1);
 await viewer.close();
 const trash=list.getByRole('button',{name:'ごみ箱へ移動'}).first();
 await trash.click();let modal=page.locator('dialog.operation-dialog[open]');
 await expect(modal).toBeVisible();await expect(modal).toContainText('合成従業員');await expect(modal).toContainText('旧暗号世代');
 await expect(modal.getByRole('button',{name:'ごみ箱へ移動'})).toBeEnabled();
 await expect(modal.locator('input')).toHaveCount(0);
 await modal.getByRole('button',{name:'キャンセル'}).click();await expect(modal).toHaveCount(0);
 expect(await page.evaluate(()=>window.detachedFixture.deleted)).toBe(0);
 await page.evaluate(()=>window.detachedFixture.failDelete=true);
 await trash.click();await modal.getByRole('button',{name:'ごみ箱へ移動'}).click();
 await expect(status).toContainText('原本整理を中断');await expect(list.locator('li')).toHaveCount(0);await expect(yearEnd).toBeEnabled();
 await page.evaluate(()=>window.detachedFixture.failDelete=false);await yearEnd.click();await expect(list).toContainText('合成従業員');
 await trash.click();await modal.getByRole('button',{name:'ごみ箱へ移動'}).click();
 await expect(status).toContainText('原本 1件');await expect(list.locator('li')).toHaveCount(1);
 expect(await page.evaluate(()=>window.detachedFixture.deleted)).toBe(1);
 expect(await page.evaluate(()=>window.detachedFixture.lastResult)).toBe('PDF原本をごみ箱へ移動しました。');
 // No click on the scan button: the second delete must use fresh evidence.
 await trash.click();await modal.getByRole('button',{name:'ごみ箱へ移動'}).click();
 await expect(status).toContainText('未参照の暗号化PDF原本はありません');
 expect(await page.evaluate(()=>window.detachedFixture.deleted)).toBe(2);
 await self.click();await expect(list).toContainText('2026-01');
 // A confirmed delete with a failed refresh is partial success, not a repeat DELETE.
 await page.evaluate(()=>window.detachedFixture.failScan=true);await trash.click();await modal.getByRole('button',{name:'ごみ箱へ移動'}).click();
 await expect(status).toContainText('残りの一覧を更新できませんでした');await expect(list.locator('li')).toHaveCount(0);
 expect(await page.evaluate(()=>window.detachedFixture.personalDeleted)).toBe(1);
 await page.evaluate(()=>window.detachedFixture.failScan=false);await self.click();await expect(list).toContainText('2026-02');await expect(list).not.toContainText('2026-01');
 await trash.click();await modal.getByRole('button',{name:'ごみ箱へ移動'}).click();await expect(status).toContainText('未参照の暗号化PDF原本はありません');
 expect(await page.evaluate(()=>window.detachedFixture.personalDeleted)).toBe(2);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

// Exercise the actual radio handler and production forecast functions on the original DOM.
function forecastMethodFixtureScript(stripTypeScriptTypes,zeroSource=false){
 const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
 const src=read('src/year-end-assist.ts');
 const section=(a,b)=>{const i=src.indexOf(a),j=src.indexOf(b,i+1);if(i<0||j<=i)throw Error('forecast fixture boundary: '+a);return standaloneScreenFixture(src.slice(i,j));};
 const model=read('src/yearEnd/model.ts').replace(/^export /gm,'');
 return stripTypeScriptTypes(model+`
 const $=id=>document.getElementById(id),methodChoices=$('yea-method'),estimateMonths=$('yea-estimate-months'),forecastError=$('yea-forecast-error');
 const selectedMethod=()=>methodChoices.querySelector('input:checked').value;
 const activeYear=2026,personId=randomPersonId(),stamp='2026-11-01T00:00:00Z';
 const salary=(month,taxable)=>({id:randomDocumentId(),personId,kind:'salary',paymentDate:'2026-'+month+'-25',targetMonth:'2026-'+month,taxable,gross:taxable,transportation:0,nonTaxable:0,healthInsurance:0,pension:0,employmentInsurance:0,incomeTax:0,residentTax:0,fileName:'synthetic.pdf',pdfSize:100,fileHash:crypto.randomUUID().replaceAll('-','').padEnd(64,'0'),confirmedAt:stamp,updatedAt:stamp,source:'pdf-reviewed',revision:1});
 const documents=[salary('09',60000),salary('10',80000),salary('11',${zeroSource?0:100000})];
 const data={...emptyYear(personId,activeYear),documents,noPaymentMonths:['2026-02'],estimates:[{month:'2026-12',amount:${zeroSource?0:100000},method:'latest',references:[documents[2].id],updatedAt:stamp},{month:'2026-03',amount:12345,method:'manual',references:[],updatedAt:stamp},{month:'2026-04',amount:43210,method:'latest',references:[documents[2].id],updatedAt:stamp},{month:'2026-05',amount:100000,method:'latest',references:[documents[2].id],updatedAt:stamp}]};
 const el=(tag,klass='',label='')=>{const node=document.createElement(tag);node.className=klass;node.textContent=label;return node;};
 const yen=String,updateForecastSaveState=()=>{},setLocalError=()=>{},markForecastDirty=()=>{};
 `+section('function syncForecastAmounts(','function saveForecast(')+section(" methodChoices.addEventListener('change'"," commit.addEventListener('click',saveForecast)")+`
 $('yea-directory').hidden=true;$('yea-content').hidden=false;$('yea-forecast-accordion').open=true;
 renderEstimateMonths();window.forecastMethodFixture={selection:forecastSelection};
 `,{mode:'strip'});
}
test('year-end method switch recalculates auto estimates and preserves manual and zero amounts',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await page.clock.setFixedTime(new Date('2026-11-15T12:00:00+09:00'));
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:forecastMethodFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=year-end-assist');
 const month=m=>page.locator('input[data-override="2026-'+m+'"]');
 await expect(month('12')).toHaveValue('100000');await expect(month('01')).toHaveValue('');await expect(month('06')).toHaveValue('');await month('01').fill('55555');
 await page.locator('#yea-method label').filter({has:page.locator('input[value="average3"]')}).click();
 await expect(month('12')).toHaveValue('80000');await expect(month('01')).toHaveValue('55555');await expect(month('02')).toHaveValue('0');await expect(month('03')).toHaveValue('12345');await expect(month('04')).toHaveValue('43210');await expect(month('05')).toHaveValue('100000');await expect(month('06')).toHaveValue('');
 expect(await page.evaluate(()=>window.forecastMethodFixture.selection().manualMonths)).toEqual(['2026-01','2026-02','2026-03','2026-04','2026-05']);
 expect(await page.evaluate(()=>window.forecastMethodFixture.selection().retainedMonths)).toEqual(['2026-03','2026-04','2026-05']);
 await page.locator('#yea-method label').filter({has:page.locator('input[value="latest"]')}).click();await expect(month('12')).toHaveValue('100000');
 await month('12').fill('0');const reset=page.getByRole('button',{name:'12月の給与見込みを自動に戻す'});await expect(reset).toBeVisible();
 await reset.click();await expect(month('12')).toHaveValue('100000');await expect(reset).toBeHidden();
 expect(await page.evaluate(()=>window.forecastMethodFixture.selection().manualMonths)).not.toContain('2026-12');
 await page.locator('#yea-method label').filter({has:page.locator('input[value="average3"]')}).click();await expect(month('12')).toHaveValue('80000');await expect(month('02')).toHaveValue('0');await expect(month('03')).toHaveValue('12345');
 await expect(page.locator('[data-auto-reset][aria-label="3月の給与見込みを自動に戻す"]')).toBeHidden();
});

test('year-end saved automatic zero remains automatic, explicit zero stays manual',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await page.clock.setFixedTime(new Date('2026-11-15T12:00:00+09:00'));
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:forecastMethodFixtureScript(stripTypeScriptTypes,true)}));
 await page.goto('/index.html?screen=year-end-assist');
 const month=page.locator('input[data-override="2026-12"]'),reset=page.getByRole('button',{name:'12月の給与見込みを自動に戻す'});
 await expect(month).toHaveValue('0');await expect(reset).toBeHidden();
 expect(await page.evaluate(()=>window.forecastMethodFixture.selection().manualMonths)).not.toContain('2026-12');
 await page.locator('#yea-method label').filter({has:page.locator('input[value="average3"]')}).click();
 await expect(month).toHaveValue('46667');await month.fill('0');await expect(reset).toBeVisible();
 expect(await page.evaluate(()=>window.forecastMethodFixture.selection().manualMonths)).toContain('2026-12');
 await reset.click();await expect(month).toHaveValue('46667');await expect(reset).toBeHidden();
});

// Real export handlers and their button-state assignments; only storage/ZIP are delayed doubles.
function backupPasswordFixtureScript(stripTypeScriptTypes){
 const src=readFileSync(new URL('../src/backup.ts',import.meta.url),'utf8');
 const section=(a,b)=>{const i=src.indexOf(a),j=src.indexOf(b,i+1);if(i<0||j<=i)throw Error('backup fixture boundary: '+a);return standaloneScreenFixture(src.slice(i,j));};
 return stripTypeScriptTypes(`
 const $=id=>document.getElementById(id),exportButton=$('export-button'),exportPassword=$('export-password'),exportConfirm=$('export-confirm'),yearEndExport=$('ye-backup-export'),yearEndPassword=$('ye-backup-password'),yearEndConfirm=$('ye-backup-confirm'),yearEndVerify=$('ye-restore-verify'),yearEndFile=$('ye-restore-file'),yearEndRestorePassword=$('ye-restore-password'),yearEndStatus=$('ye-backup-status'),changeCurrent=$('change-current'),changeNew=$('change-new'),changeConfirm=$('change-confirm'),changeButton=$('change-passphrase-button'),changeStatus=$('change-passphrase-status');
 let busy=false,resolveRead,rejectRead,encryptedPassword=null;const selectSettingsOperation=()=>{},info=()=>{},reportYearEnd=()=>{},finishOperation=()=>{},yearEndError=()=>{},noticeReason=()=>{},sizes=String;
 const cloudVault=async()=>({readEmployerDirectory:async()=>[]}),employerDirectorySignature=JSON.stringify;
 const delayed=()=>new Promise((resolve,reject)=>{resolveRead=()=>resolve([]);rejectRead=()=>reject(Error('synthetic failure'));});
 const loadRecords=delayed,createBackup=async()=>new Blob(['synthetic']),yearEndRepo={async exportBackupSnapshot(){await delayed();return {persons:[]};}},createYearEndBackup=createBackup;
 const encryptBackup=async(_zip,password)=>{encryptedPassword=password;return new Blob(['synthetic']);};
 `+section('function passwordPairReady(','function updateButtons(): void {')+`
 function updateButtons(){
 `+section('  exportButton.disabled = !passwordPairReady','  yearEndCommit.disabled=')+section('  for(const item of [yearEndPassword,yearEndConfirm,yearEndFile,yearEndRestorePassword])','  browserKeyRegister.hidden=')+`
 for(const item of [changeCurrent,changeNew,changeConfirm])item.disabled=busy;
 }
 `+section('for(const input of [exportPassword,exportConfirm,yearEndPassword','function info(message:')+`
 `+section("exportButton.addEventListener('click'",'async function verifyRestore(')+section("yearEndExport.addEventListener('click'","yearEndVerify.addEventListener('click'")+`
 $('settings-backup-panel').hidden=false;$('settings-auth-panel').hidden=true;updateButtons();window.backupPasswordFixture={showAuth(){$('settings-backup-panel').hidden=true;$('settings-auth-panel').hidden=false;},get waiting(){return !!resolveRead;},get password(){return encryptedPassword;},fail(){rejectRead();resolveRead=null;},succeed(){resolveRead();resolveRead=null;}};
 `,{mode:'strip'});
}
test('backup password inputs lock and the validated password survives delayed reads',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'backup');
 await page.route('**/backup.js*',route=>route.fulfill({contentType:'application/javascript',body:backupPasswordFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=backup');
 const password=page.locator('#export-password'),confirm=page.locator('#export-confirm'),button=page.locator('#export-button');
 await expect(button).toBeDisabled();await password.fill('short');await expect(page.locator('#export-password-error')).toContainText('12文字');await expect(button).toBeDisabled();
 await password.fill('synthetic-password');await confirm.fill('synthetic-other-password');await expect(page.locator('#export-confirm-error')).toContainText('一致しません');await expect(button).toBeDisabled();
 await confirm.fill('synthetic-password');await expect(button).toBeEnabled();await button.click();
 await expect(password).toBeDisabled();await expect(confirm).toBeDisabled();await expect.poll(()=>page.evaluate(()=>window.backupPasswordFixture.waiting)).toBe(true);
 await page.evaluate(()=>window.backupPasswordFixture.fail());await expect(password).toBeEnabled();await expect(confirm).toBeEnabled();await expect(password).toHaveValue('synthetic-password');
 await button.click();await expect.poll(()=>page.evaluate(()=>window.backupPasswordFixture.waiting)).toBe(true);
 await page.evaluate(()=>{document.getElementById('export-password').value='synthetic-other-password';window.backupPasswordFixture.succeed();});
 await expect.poll(()=>page.evaluate(()=>window.backupPasswordFixture.password)).toBe('synthetic-password');await expect(password).toBeEnabled();await expect(password).toHaveValue('');await expect(button).toBeDisabled();
 const employeePassword=page.locator('#ye-backup-password'),employeeConfirm=page.locator('#ye-backup-confirm'),employeeButton=page.locator('#ye-backup-export');
 await expect(employeeButton).toBeDisabled();await employeePassword.fill('synthetic-employee');await employeeConfirm.fill('wrong');await expect(employeeButton).toBeDisabled();await employeeConfirm.fill('synthetic-employee');await expect(employeeButton).toBeEnabled();await employeeButton.click();await expect(employeePassword).toBeDisabled();await expect.poll(()=>page.evaluate(()=>window.backupPasswordFixture.waiting)).toBe(true);await page.evaluate(()=>window.backupPasswordFixture.succeed());await expect(employeeButton).toBeDisabled();await expect(employeePassword).toBeEnabled();
 await page.evaluate(()=>window.backupPasswordFixture.showAuth());
 const current=page.locator('#change-current'),next=page.locator('#change-new'),again=page.locator('#change-confirm'),change=page.locator('#change-passphrase-button');
 await expect(page.locator('#change-ack')).toHaveCount(0);await expect(change).toBeDisabled();await current.fill('synthetic-current');await next.fill('synthetic-current');await again.fill('synthetic-current');await expect(change).toBeDisabled();await expect(page.locator('#change-new-error')).toContainText('現在と異なる');await next.fill('synthetic-changed');await again.fill('synthetic-changed');await expect(change).toBeEnabled();
});

// Use the real per-entry input/change handlers, formError and rendering on the original upload DOM.
function uploadNumberFixtureScript(stripTypeScriptTypes){
 const src=readFileSync(new URL('../src/upload.ts',import.meta.url),'utf8'),validation=readFileSync(new URL('../src/storage/payrollValidation.ts',import.meta.url),'utf8').replace(/^export /gm,'');
 const summaries=readFileSync(new URL('../src/ui/payrollReview.ts',import.meta.url),'utf8').split('\n').filter(line=>line.startsWith('export const PERSONAL_')).map(line=>line.replace('export ','')).join('\n');
 const section=(a,b)=>{const i=src.indexOf(a),j=src.indexOf(b,i+1);if(i<0||j<=i)throw Error('upload number fixture boundary: '+a);return standaloneScreenFixture(src.slice(i,j));};
 return stripTypeScriptTypes(summaries+'\n'+validation+`
 const $=id=>document.getElementById(id),reviewForm=$('review-form'),reviewEmpty=$('review-empty'),reviewContent=$('review-content'),readResult=$('read-result'),employerInput=$('employer-id'),analysisIssues=$('analysis-issues'),analysisIssuesList=$('analysis-issues-list'),analysisIssuesCount=$('analysis-issues-count');
 const FIELDS=PAYROLL_FIELDS,ceilWorkDays=normalizeWorkDays,employerDirectory=[],saving=false,employerLoading=false,scope={syncNavigation(){}};
 const row=id=>({id,file:{name:'synthetic-'+id+'.pdf',size:100},pages:1,textCount:1,status:'ready',form:{...Object.fromEntries(FIELDS.map(k=>[k,''])),job:'main',kind:'salary',targetMonth:'2026-12',paymentDate:'2026-12-25',gross:'100',net:'100'},parsed:{profile:'main',layout:{status:'matched'},warnings:[],missingFields:[]}});
 const entries=[row(1),row(2)];let selectedId=1;
 const selectedEntry=()=>entries.find(e=>e.id===selectedId),duplicated=()=>new Map(),duplicateReasons=()=>new Map(),duplicateBaselineCurrent=()=>true,formatBytes=String,renderEmployerSelect=()=>{},defaultEmployer=()=>{},setReviewed=()=>{},resetRetryFeedback=()=>{};
 const listEmpty=$('file-list-empty'),progressWrap=$('progress-wrap'),progressText=$('progress-text'),progressFill=$('progress-fill'),icon=()=>document.createElement('span'),employerDisplayName=()=>'',shortFileName=name=>name,removeFile=()=>{};
 const selectFile=id=>{selectedId=id;renderFileList();renderReview();updateSaveState();};
 const saveButton=$('save-all'),saveButtonLabel=$('save-all-label'),zeroApproval=$('zero-approval'),zeroCheckbox=$('zero-missing-amounts'),validationMessage=$('validation-message'),reviewConfirmation=$('upload-review-confirmation'),reviewConfirm=$('upload-review-confirm'),employerLoad=$('employer-load'),clearButton=$('clear-files'),fileList=$('file-list'),uploadRecoveryRecheck=$('upload-save-recheck'),saveStatus=$('save-status'),saveFeedback=$('save-feedback'),workspace=document.querySelector('.workspace'),saveBar=document.querySelector('.save-bar');
 const uploadSaveRecoveryChecking=false,uploadSaveRecoveryRequired=false,employerLoadFailed=false,employerRefreshRequested=false;let zeroConsentFingerprint=null;
 let zeroMismatch=false,reviewPending=false;
 const candidates=()=>entries,isReviewed=()=>!reviewPending,validEmployerId=()=>true,personalReviewRows=()=>[],renderReviewConfirmation=()=>{},emptyOptionalAmounts=()=>['incomeTax'],zeroCandidatesFingerprint=()=>'',zeroIntroducedWarnings=entry=>zeroMismatch&&entry.id===1?['合成検算不一致']:[],updateFilePickerState=()=>{};
 zeroCheckbox.addEventListener('change',()=>{zeroConsentFingerprint=zeroCheckbox.checked?'':null;updateSaveState();renderFileList();});
 `+section('function statusLabel(','/** 複数PDFを操作するため')+section('function hasEnteredPdfField(','function render(): void {')+section('reviewForm.addEventListener("input"','reviewForm.addEventListener("submit"')+section('function hasReviewIssue(','/** A missing-to-zero')+section('function updateSaveState()','uploadRecoveryRecheck.addEventListener(')+`
 document.querySelector('.workspace').classList.remove('is-empty');renderFileList();renderReview();updateSaveState();
 window.uploadNumberFixture={select(id){selectFile(id);},error:id=>formError(entries.find(e=>e.id===id)),value:(id,key)=>entries.find(e=>e.id===id).form[key],setIssues(){entries[0].parsed.missingFields=[{field:'incomeTax',label:'所得税',reason:'unreadable'}];entries[0].parsed.warnings=['合成検算警告'];renderReview();updateSaveState();},requiresReview:()=>hasReviewIssue(entries[0]),zeroMismatch(v){zeroMismatch=v;updateSaveState();},reviewPending(v){reviewPending=v;updateSaveState();},pdfError(v){entries[0].status=v?'error':'ready';renderReview();updateSaveState();}};
 `,{mode:'strip'});
}
test('invalid optional numbers block an entire upload batch after switching PDFs',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'upload');
 await page.route('**/upload.js*',route=>route.fulfill({contentType:'application/javascript',body:uploadNumberFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=upload');
 const tax=page.locator('[name="incomeTax"]'),save=page.locator('#save-all');
 await expect(save).toBeEnabled();await tax.press('e');expect(await tax.evaluate(e=>[e.value,e.validity.badInput])).toEqual(['',true]);await expect(save).toBeDisabled();await expect(page.locator('#validation-message')).toContainText('所得税を確認してください。');
 await expect(page.locator('#save-status')).toHaveText('入力内容を確認してください。');
 await page.evaluate(()=>window.uploadNumberFixture.select(2));await expect(save).toBeDisabled();await expect(page.locator('#save-status')).toHaveText('入力内容を確認してください。');
 await page.evaluate(()=>window.uploadNumberFixture.select(1));await expect(tax).toHaveAttribute('aria-invalid','true');await expect(save).toBeDisabled();
 await tax.fill('0');await expect(save).toBeEnabled();await tax.fill('');await expect(save).toBeEnabled();
 expect(await page.evaluate(()=>window.uploadNumberFixture.value(1,'incomeTax'))).toBe('');
 await page.setViewportSize({width:320,height:600});
 const status=page.locator('#save-status'),zero=page.locator('#zero-missing-amounts'),detail=page.locator('#validation-message');
 const layout=()=>page.evaluate(()=>{const bar=document.querySelector('.save-bar').getBoundingClientRect(),s=document.getElementById('save-status').getBoundingClientRect(),b=document.getElementById('save-all').getBoundingClientRect();return {height:bar.height,sameRow:Math.abs((s.top+s.bottom-b.top-b.bottom)/2)<2,overflow:document.documentElement.scrollWidth>innerWidth};});
 const before=await layout();expect(before.sameRow).toBe(true);expect(before.overflow).toBe(false);
 await page.evaluate(()=>window.uploadNumberFixture.zeroMismatch(true));await zero.check();await expect(save).toBeDisabled();await expect(status).toHaveText('入力内容を確認してください。');await expect(detail).toContainText('合成検算不一致');await expect(page.locator('#file-list .file-status').first()).toHaveText('要確認');expect(await layout()).toEqual(before);
 await page.evaluate(()=>window.uploadNumberFixture.select(2));await expect(detail).toBeHidden();await expect(save).toBeDisabled();await expect(status).toHaveText('入力内容を確認してください。');
 await page.evaluate(()=>window.uploadNumberFixture.select(1));await expect(detail).toContainText('合成検算不一致');await zero.uncheck();await expect(detail).toBeHidden();await expect(save).toBeEnabled();await expect(page.locator('#file-list .file-status').first()).toHaveText('自動入力済み');expect(await layout()).toEqual(before);
 await page.evaluate(()=>window.uploadNumberFixture.pdfError(true));await expect(status).toHaveText('PDFを確認してください。');await expect(page.locator('#read-result')).toContainText('再追加');await expect(save).toBeDisabled();await page.evaluate(()=>window.uploadNumberFixture.pdfError(false));await expect(save).toBeEnabled();
 await page.evaluate(()=>{window.uploadNumberFixture.setIssues();window.uploadNumberFixture.reviewPending(true);});await expect(page.locator('#analysis-issues-count')).toHaveText('2件');await expect(status).toHaveText('確認事項を原本と照合してください。');await expect(save).toBeDisabled();expect(await layout()).toEqual(before);await page.evaluate(()=>window.uploadNumberFixture.reviewPending(false));
 await tax.fill('0');await expect(page.locator('#analysis-issues-count')).toHaveText('1件');await expect(page.locator('#analysis-issues-list')).toContainText('合成検算警告');expect(await page.evaluate(()=>window.uploadNumberFixture.requiresReview())).toBe(true);
 await tax.fill('');await expect(page.locator('#analysis-issues-count')).toHaveText('2件');await expect(tax).toHaveAttribute('inputmode','decimal');await tax.fill('-100');await expect(tax).toHaveValue('-100');
});

test('invalid optional number in the personal editor blocks saving until corrected',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'edit');
 await page.route('**/edit.js*',route=>route.fulfill({contentType:'application/javascript',body:editSaveFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=edit');
 const tax=page.locator('[name="incomeTax"]'),gross=page.locator('[name="gross"]'),save=page.locator('#edit-save');
 await gross.fill('200');await expect(save).toBeEnabled();await tax.press('e');expect(await tax.evaluate(e=>e.validity.badInput)).toBe(true);await expect(save).toBeDisabled();
 await expect(page.locator('#edit-status')).toHaveText('入力内容を確認してください。');await expect(page.locator('#edit-current-review')).toHaveText('所得税を確認してください。');
 await tax.fill('0');await expect(save).toBeEnabled();await tax.fill('');await expect(save).toBeEnabled();
 await page.setViewportSize({width:320,height:600});
 const status=page.locator('#edit-status');
 const layout=()=>page.evaluate(()=>{const bar=document.querySelector('.vault-bottom').getBoundingClientRect(),s=document.getElementById('edit-status').getBoundingClientRect(),b=document.getElementById('edit-save').getBoundingClientRect();return {height:bar.height,sameRow:Math.abs((s.top+s.bottom-b.top-b.bottom)/2)<2,overflow:document.documentElement.scrollWidth>innerWidth};});
 const before=await layout();expect(before.sameRow).toBe(true);
 await page.evaluate(()=>window.editFixture.reviewPending(true));await expect(status).toHaveText('確認事項を原本と照合してください。');await expect(save).toBeDisabled();expect(await layout()).toEqual(before);
 await page.evaluate(()=>window.editFixture.reviewPending(false));await expect(save).toBeEnabled();expect(await layout()).toEqual(before);
 expect(await page.evaluate(()=>window.editFixture.writes)).toBe(0);
});

// The actual queue and year-switch handlers retain the parsed File, without another parse.
function yearEndQueueYearFixtureScript(stripTypeScriptTypes){
 const source=readFileSync(new URL('../src/year-end-assist.ts',import.meta.url),'utf8');
 const model=readFileSync(new URL('../src/yearEnd/model.ts',import.meta.url),'utf8').replace(/^export /gm,'');
 const part=(a,b)=>{const i=source.indexOf(a),j=source.indexOf(b,i+1);if(i<0||j<=i)throw Error('year queue fixture boundary: '+a);return source.slice(i,j);};
 return stripTypeScriptTypes(model+`
 const $=id=>document.getElementById(id),uiPdf=$('yea-pdfs'),yearSelect=$('yea-calendar-year'),uploadAccordion=$('yea-upload-accordion'),saveResult=$('yea-save-result'),progress=$('yea-upload-progress'),yearError=$('yea-year-error'),yearRetry=$('yea-year-retry');
 let activeYear=2026,selected=randomPersonId(),data=emptyYear(selected,2026),busy=false,fileQueue=[],draftSerial=0,activeDraft=null,activeSavedId=null,documentSaveError='',saveRecoveryRequired=null,forecastDirty=false,bonusDirty=false,memoDirty=false,loadOtherYearNames,otherYearNames=[];
 const savedEdits=new Map(),pendingDeletions=new Map(),captureOperationAuthorization=()=>()=>true,captureDetailConsent=()=>()=>true;
 let parses=0,approvals=0,loads=0,failLoad=false,release,firstFile=null,firstDraft=null,nameRelease,nameReject,nameCalls=0;
 const screenActive=()=>true;const validYearFixture=validYear,person=()=>({yearFiles:{}}),currentYear=2026;
 const el=(tag,cls='',label='')=>{const e=document.createElement(tag);e.className=cls;e.textContent=label;return e;};
 const parseAssistedPdf=async(file)=>{parses++;await new Promise(r=>{release=r;});return {kind:'bonus',paymentDate:'2025-12-25',targetMonth:'2025-12',taxable:100000};};
 const resetSaveRecovery=()=>{},clearMemo=()=>{},resetForecastForm=()=>{},resetBonusForm=()=>{},clearDrafts=()=>{fileQueue=[];activeDraft=null;};
 const checkDetailExit=async()=>{approvals++;return false;};
 const loadYear=async()=>{loads++;if(failLoad)throw Error('synthetic read failure');data=emptyYear(selected,activeYear);};
 const say=()=>{},effectiveSavedDraft=r=>r;
 const updateDrafts=()=>{progress.textContent=fileQueue.map(q=>validateQueueItem(q)||'保存可能').join(' / ');};
 const action=async(_label,fn)=>{busy=true;yearSelect.disabled=true;try{await fn();}catch(e){progress.textContent=e.message;}finally{busy=false;yearSelect.disabled=false; if(data)updateDrafts();}};
 `+part('function canKeepQueuedPdfs(','const displayPerson=')+part('function renderYearOptions()','async function selectPerson(')+part('async function compareQueuedNames()','function namesInWorkspace()')+part('function validateQueueItem(','function requiresAmountApproval(')+part(' const queuePdfFiles=',' const drop=$<HTMLElement>')+`
 yearSelect.addEventListener('change',()=>{void changeActiveYear();});$('yea-year-retry').onclick=()=>void action('retry',data?compareQueuedNames:loadYear,false);
 $('yea-directory').hidden=true;$('yea-content').hidden=false;uploadAccordion.open=true;uiPdf.disabled=false;renderYearOptions();
 window.queueYearFixture={enableNames(){loadOtherYearNames=()=>{nameCalls++;return new Promise((resolve,reject)=>{nameRelease=resolve;nameReject=reject;});};},get nameCalls(){return nameCalls;},finishNames(fail){if(fail)nameReject(Error('synthetic name read failure'));else nameRelease(['合成氏名']);},get names(){return otherYearNames;},get parses(){return parses;},get approvals(){return approvals;},get loads(){return loads;},get year(){return activeYear;},get count(){return fileQueue.length;},get waiting(){return !!release;},finish(){const r=release;release=null;r();},remember(){firstFile=fileQueue[0].file;firstDraft=fileQueue[0].draft;},get retained(){return firstFile===fileQueue[0]?.file&&firstDraft===fileQueue[0]?.draft&&fileQueue[0]?.year===activeYear;},setMemoDirty(v){memoDirty=v;},setFail(v){failLoad=v;},get amount(){return fileQueue[0]?.draft?.taxable;}};
 `,{mode:'strip'});
}
test('year-end PDF parsing preserves accordion and single payment-year queue on year change',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:yearEndQueueYearFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=year-end-assist');
 const accordion=page.locator('#yea-upload-accordion'),year=page.locator('#yea-calendar-year'),progress=page.locator('#yea-upload-progress');
 await page.locator('#yea-pdfs').setInputFiles({name:'synthetic.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic year')});
 await expect.poll(()=>page.evaluate(()=>window.queueYearFixture.waiting)).toBe(true);await expect(accordion).toHaveAttribute('open','');
 await page.evaluate(()=>window.queueYearFixture.finish());await expect(progress).toContainText('対象年を2025年に変更');await expect(accordion).toHaveAttribute('open','');
 await page.evaluate(()=>{window.queueYearFixture.remember();window.queueYearFixture.setMemoDirty(true);});
 await year.selectOption('2025');await expect(year).toHaveValue('2026');expect(await page.evaluate(()=>window.queueYearFixture.approvals)).toBe(1);
 await page.evaluate(()=>window.queueYearFixture.setMemoDirty(false));await year.selectOption('2025');await expect(progress).toHaveText('保存可能');
 expect(await page.evaluate(()=>[window.queueYearFixture.parses,window.queueYearFixture.loads,window.queueYearFixture.count,window.queueYearFixture.amount,window.queueYearFixture.retained])).toEqual([1,1,1,100000,true]);
 await expect(accordion).toHaveAttribute('open','');
});

test('year-end name comparison overlaps PDF parsing and retry retains the parsed draft',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:yearEndQueueYearFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=year-end-assist');
 await page.evaluate(()=>window.queueYearFixture.enableNames());
 await page.locator('#yea-pdfs').setInputFiles({name:'synthetic.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic names')});
 await expect.poll(()=>page.evaluate(()=>[window.queueYearFixture.waiting,window.queueYearFixture.nameCalls])).toEqual([true,1]);
 await page.evaluate(()=>window.queueYearFixture.finish());
 await page.evaluate(()=>window.queueYearFixture.finishNames(true));
 await expect(page.locator('#yea-year-error')).toContainText('氏名照合が完了していません');
 await expect(page.locator('#yea-upload-progress')).toContainText('氏名照合を完了');
 await page.evaluate(()=>window.queueYearFixture.remember());
 await page.locator('#yea-year-retry').click();
 await expect.poll(()=>page.evaluate(()=>window.queueYearFixture.nameCalls)).toBe(2);
 await page.evaluate(()=>window.queueYearFixture.finishNames(false));
 await expect(page.locator('#yea-year-error')).toBeHidden();
 await expect(page.locator('#yea-upload-progress')).toContainText('対象年を2025年に変更');
 expect(await page.evaluate(()=>[window.queueYearFixture.parses,window.queueYearFixture.count,window.queueYearFixture.amount,window.queueYearFixture.retained,window.queueYearFixture.names])).toEqual([1,1,100000,true,['合成氏名']]);
});

// Run the actual year-end row renderer, selection and input handlers; no writes.
function yearEndSavedListFixtureScript(stripTypeScriptTypes){
 const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
 const src=read('src/year-end-assist.ts');
 const section=(a,b)=>{const i=src.indexOf(a),j=src.indexOf(b,i+1);if(i<0||j<=i)throw Error('saved list fixture boundary: '+a);return standaloneScreenFixture(src.slice(i,j));};
 const shared=['src/yearEnd/model.ts','src/storage/fileNaming.ts'].map(p=>read(p).replace(/^export /gm,'')).join('\n');
 return stripTypeScriptTypes(shared+`
 const $=id=>document.getElementById(id),drafts=$('yea-drafts'),reviewForm=$('yea-review-form'),reviewValidation=$('yea-review-validation'),reviewConfirmation=$('yea-review-confirmation'),reviewConfirm=$('yea-review-confirm'),saveAll=$('yea-save-all'),saveRecheck=$('yea-save-recheck'),saveResult=$('yea-save-result'),zipDownload=$('yea-download-pdfs');
 const uiPdf=$('yea-pdfs');
 const selected=randomPersonId(),activeYear=2026,at='2026-11-01T00:00:00Z';
 const row=(month,kind='salary')=>({id:randomDocumentId(),personId:selected,kind,paymentDate:'2026-'+month+'-25',targetMonth:'2026-'+month,taxable:100000,gross:100000,nonTaxable:0,transportation:0,healthInsurance:0,pension:0,employmentInsurance:0,incomeTax:0,residentTax:0,fileName:'2026'+month+'_'+(kind==='bonus'?'賞与':'給与')+'明細.pdf',pdfSize:100,fileHash:month.padEnd(64,'a'),confirmedAt:at,updatedAt:at,source:'pdf-reviewed',revision:1});
 const october=row('10'),november=row('11'),queued=row('09');
 const data={...emptyYear(selected,activeYear),documents:[october,november]};
 let busy=false,savingDocuments=false,saveRecoveryRequired=null,documentSaveError='',activeDraft=null,activeSavedId=october.id,pendingGroupExpanded=false;
 const savedEdits=new Map(),pendingDeletions=new Map(),otherYearNames=[];
 let fileQueue=[{id:1,personId:selected,year:activeYear,status:'ready',hash:queued.fileHash,file:new File(['synthetic'],'queued.pdf'),draft:{...queued,warnings:[]},fieldErrors:new Set()}];
 const el=(tag,cls='',label='')=>{const n=document.createElement(tag);n.className=cls;n.textContent=label;return n;};
 const formatBytes=String,amountConsent={has:()=>true,set(){}},renderReviewConfirmation=()=>{},yearEndReviewRows=()=>[],renderYearOptions=()=>{};
 `+section('function uploadIcon(', 'let memoKey=')+section('const reviewFields=','type ReviewField=')+section('const selectedQueueItem=','function planDocumentRecovery(')+section(" $<HTMLButtonElement>('yea-discard-edit').addEventListener"," reviewConfirm.addEventListener('change'")+section(" reviewForm.addEventListener('input'"," saveRecheck.addEventListener")+`
 $('yea-directory').hidden=true;$('yea-content').hidden=false;$('yea-upload-accordion').open=true;updateDrafts();
 window.savedListFixture={stored:()=>data.documents.map(r=>[r.targetMonth,r.paymentDate,r.fileName]),changed:()=>savedEdits.size,draft:()=>savedEdits.get(october.id)?.draft};
 `,{mode:'strip'});
}
test('year-end saved list follows unsaved target month and payment date, and undo restores it',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:yearEndSavedListFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=year-end-assist');
 const names=page.locator('#yea-drafts .file-name'),target=page.locator('[data-field="targetMonth"]'),payment=page.locator('[data-field="paymentDate"]');
 await expect(names).toHaveText(['202609_給与明細.pdf','202610_給与明細.pdf','202611_給与明細.pdf']);
 await target.fill('2026-12');await expect(names).toHaveText(['202609_給与明細.pdf','202611_給与明細.pdf','202610_給与明細.pdf']);
 await payment.fill('2026-12-25');await expect(names).toHaveText(['202609_給与明細.pdf','202611_給与明細.pdf','202612_給与明細.pdf']);
 await expect(page.locator('#yea-selected-name')).toHaveText('202612_給与明細.pdf');await expect(page.locator('#yea-drafts .is-selected .file-status')).toHaveText('変更あり');
 expect(await page.evaluate(()=>window.savedListFixture.stored()[0])).toEqual(['2026-10','2026-10-25','202610_給与明細.pdf']);
 await page.locator('#yea-discard-edit').click();await expect(names).toHaveText(['202609_給与明細.pdf','202610_給与明細.pdf','202611_給与明細.pdf']);await expect(page.locator('#yea-selected-name')).toHaveText('202610_給与明細.pdf');
 expect(await page.evaluate(()=>window.savedListFixture.changed())).toBe(0);
});

test('year-end signed deduction stays in the draft while negative taxable pay is invalid',async({page})=>{
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:yearEndSavedListFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=year-end-assist');
 const tax=page.locator('[data-field="incomeTax"]'),taxable=page.locator('[data-field="taxable"]');
 await tax.fill('-8000');await expect(tax).toHaveValue('-8000');
 expect(await page.evaluate(()=>window.savedListFixture.draft().incomeTax)).toBe(-8000);
 await taxable.fill('-1');await expect(page.locator('#yea-review-validation')).toBeVisible();
 await expect(page.locator('#yea-save-all')).toBeDisabled();
 await taxable.fill('100000');await expect(tax).toHaveValue('-8000');
});

// Compare computed row styles across both actual renderers, in both themes.
async function assertPdfListAppearance(page,list){
 const selected=list.locator('.file-list__item.is-selected');
 const other=list.locator('.file-list__item:not(.is-selected):has(> .file-list__remove)').first();
 await expect(selected).toHaveCount(1);await expect(other).toBeVisible();
 await expect(list.locator('.file-list__current')).toHaveCount(0);
 await expect(list.getByText('表示中',{exact:true})).toHaveCount(0);
 await expect(selected.locator('.file-list__select')).toHaveAttribute('aria-pressed','true');
 await expect(other.locator('.file-list__select')).toHaveAttribute('aria-pressed','false');
 const snapshots=[];
 const hover=await page.evaluate(()=>matchMedia('(hover: hover) and (pointer: fine)').matches);
 for(const theme of ['light','dark']){
  await page.mouse.move(0,0);
  await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;},theme);
  const name=other.locator('.file-name'),remove=other.locator('.file-list__remove'),choose=other.locator('.file-list__select');
  const read=row=>row.evaluate(el=>{
   const st=n=>getComputedStyle(n),select=st(el.querySelector('.file-list__select')),name=st(el.querySelector('.file-name')),remove=st(el.querySelector('.file-list__remove')),icon=st(el.querySelector('.file-list__icon .icon')),close=st(el.querySelector('.file-list__remove .icon'));
   return {background:st(el).backgroundColor,border:st(el).borderTopColor,name:name.color,nameSize:name.fontSize,selectHeight:select.minHeight,selectPadding:select.padding,removeBackground:remove.backgroundColor,removeBorder:remove.borderTopWidth,removeColor:remove.color,removeSize:[remove.width,remove.height],iconSize:[icon.width,icon.height],iconStroke:icon.strokeWidth,closeSize:[close.width,close.height],closeStroke:close.strokeWidth};
  });
  await list.evaluate(async el=>{getComputedStyle(el.querySelector('.is-selected')).backgroundColor;await Promise.all(el.getAnimations({subtree:true}).filter(a=>a instanceof CSSTransition).map(a=>a.finished.catch(()=>{})));});
  const rest=await read(other),active=await read(selected);
  expect(rest.removeBackground).toBe('rgba(0, 0, 0, 0)');expect(rest.removeBorder).toBe('0px');
  expect(active.background).not.toBe(rest.background);expect(active.name).toBe(rest.name);
  if(hover){
   await choose.hover({position:{x:15,y:15}});
   await expect(name).toHaveCSS('color',rest.name);
   await expect(other).not.toHaveCSS('background-color',rest.background);
   await expect(other).not.toHaveCSS('background-color',active.background);
   await remove.hover();
   await expect(remove).not.toHaveCSS('color',rest.removeColor);
   await expect(remove).toHaveCSS('color',rest.name);
   await expect(remove).toHaveCSS('background-color',rest.removeBackground);
   await expect(other).toHaveCSS('background-color',rest.background);
   await expect(other).toHaveCSS('border-top-color',rest.border);
   await expect(name).toHaveCSS('color',rest.name);
   await selected.locator('.file-list__remove').hover();
   await expect(selected).toHaveCSS('background-color',active.background);
   await expect(selected.locator('.file-name')).toHaveCSS('color',active.name);
   await page.mouse.move(0,0);
  }
  snapshots.push({rest,active});
 }
 return snapshots;
}
test('PDF lists share selection, icon-only remove hover and stable filename colors',async({page})=>{
 await page.goto('/index.html?screen=upload');
 await (await readyUploadInput(page)).setInputFiles(['synthetic-a.pdf','synthetic-b.pdf'].map(name=>({name,mimeType:'application/pdf',buffer:syntheticOnePagePdf()})));
 const upload=page.locator('#file-list');
 await expect(upload.locator('.file-list__item')).toHaveCount(2);
 await expect(page.locator('#clear-files')).toHaveText('すべて削除');
 await expect(page.locator('#zero-approval-count')).toHaveCount(0);
 await expect(upload.locator('.file-status--pending')).toHaveCount(0);
 const standard=await assertPdfListAppearance(page,upload);
 const selected=await upload.locator('.is-selected .file-name').textContent();
 await upload.locator('.file-list__item:not(.is-selected) .file-list__remove').click();
 await expect(upload.locator('.file-list__item')).toHaveCount(1);
 await expect(upload.locator('.is-selected .file-name')).toHaveText(selected);
 const {stripTypeScriptTypes}=await import('node:module');
 await standaloneScreenEntry(page,'year-end-assist');
 await page.route('**/year-end-assist.js*',route=>route.fulfill({contentType:'application/javascript',body:yearEndSavedListFixtureScript(stripTypeScriptTypes)}));
 await page.goto('/index.html?screen=year-end-assist');
 const year=page.locator('#yea-drafts');
 await expect(year.locator('.file-list__item')).toHaveCount(3);
 await expect(page.locator('#yea-clear-all')).toHaveText('新規をすべて削除');
 expect(await assertPdfListAppearance(page,year)).toEqual(standard);
 const activeName=await year.locator('.is-selected .file-name').textContent();
 await year.locator('.file-list__item.is-saved:not(.is-selected) .file-list__remove').click();
 await expect(year.locator('.file-list__item.is-saved')).toHaveCount(1);
 await expect(year.locator('.is-selected .file-name')).toHaveText(activeName);
 await page.locator('#yea-clear-all').click();
 await expect(year.locator('.file-list__item')).toHaveCount(2);
 await expect(year.locator('.yea-file-pending')).toHaveCount(1);
 await expect(year.locator('.file-list__item.is-saved')).toHaveCount(1);
 await expect(year.locator('.is-selected .file-name')).toHaveText(activeName);
 await expect(page.locator('#yea-clear-all')).toBeHidden();
 expect(await page.evaluate(()=>window.savedListFixture.stored().length)).toBe(2);
});
