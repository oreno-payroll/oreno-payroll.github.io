/** Synthetic-only regression for explicit Microsoft reconnect. No Graph/MSAL/network. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {GraphError} from '../src/cloud/graph.ts';
import {stripTypeScriptTypes} from 'node:module';
import {
 MicrosoftSignInRequiredError,MicrosoftAccountMismatchError,MicrosoftTemporaryError,microsoftSilentTemporaryError,
 selectPayrollAccountAfterRedirect,needsMicrosoftInteraction,
} from '../src/cloud/msalPolicy.ts';

const a={homeAccountId:'same-payroll-account',username:'synthetic-account-a',loginHint:'synthetic-hint-a'};
const b={homeAccountId:'another-account',username:'synthetic-account-b'};
assert.equal(selectPayrollAccountAfterRedirect([a,b],a.homeAccountId,b,b,null),a,
 'a stray redirect must not override the pinned account');
assert.equal(selectPayrollAccountAfterRedirect([a,b],a.homeAccountId,b,a,{mode:'reconnect',expectedAccountId:a.homeAccountId}),a);
assert.throws(()=>selectPayrollAccountAfterRedirect([a,b],a.homeAccountId,a,b,{mode:'reconnect',expectedAccountId:a.homeAccountId}),MicrosoftSignInRequiredError,
 'cross-account reconnect must fail before pinning new account');
assert.equal(selectPayrollAccountAfterRedirect([a,b],a.homeAccountId,a,b,{mode:'switch'}),b,
 'only an explicit account switch can replace the pinned account');
assert.equal(selectPayrollAccountAfterRedirect([a,b],'',null,b,{mode:'signin'}),b);
assert.equal(selectPayrollAccountAfterRedirect([a,b],a.homeAccountId,null,b,{mode:'signin'}),a,
 'ordinary sign-in intent must not override existing pinned identity');
assert.equal(selectPayrollAccountAfterRedirect([a,b],'',null,b,null),undefined,
 'without intent, ambiguous result must not select another cached account');
assert.equal(microsoftSilentTemporaryError({errorCode:'monitor_window_timeout'}).reason,'timeout');
assert.equal(microsoftSilentTemporaryError({errorCode:'timed_out'}).reason,'timeout');
assert.equal(microsoftSilentTemporaryError({errorCode:'network_error'}).reason,'network');
assert.equal(microsoftSilentTemporaryError({errorCode:'temporarily_unavailable'}).reason,'service');
assert.equal(microsoftSilentTemporaryError(new TypeError('transport failure')).reason,'network');
assert.equal(microsoftSilentTemporaryError({errorCode:'monitor_window_timeout'},true).reason,'network');
assert.equal(microsoftSilentTemporaryError({errorCode:'something_unrecognized'}).reason,'other');
console.log('PASS: pinned identity, explicit switch, silent timeout vs genuine network outage');

const source=readFileSync(new URL('../src/cloud/auth.ts',import.meta.url),'utf8');
const start=source.indexOf('export async function reconnectMicrosoftAccount(');
const end=source.indexOf('/** Recover the pinned account',start);
assert.ok(start>0&&end>start,'real reconnect entrypoint exists');
const js=stripTypeScriptTypes(source.slice(start,end).replace(/^export /,''),{mode:'strip'});
assert.match(source,/const intent=consumeRedirectIntent\(id,Boolean\(result\)\)/,'MSAL callback must consume single-use intent');
assert.match(source,/selectPayrollAccountAfterRedirect\(app\.getAllAccounts\(\)/,'redirect identity must be checked before pinning');
assert.match(source,/throw microsoftSilentTemporaryError\(error,offline\(\)\)/,'raw MSAL error must be typed');
assert.match(source,/stageRedirectIntent\(clientId\(\),\{mode:'switch'\}\)/,'explicit switch must be distinguishable');
assert.match(source,/sessionStorage\.setItem\(REDIRECT_INTENT_PREFIX\+id/,'intent must be per tab and client ID');
assert.doesNotMatch(source,/localStorage\.setItem\(REDIRECT_INTENT_PREFIX/,'redirect intent must not persist across browser restarts');

// Execute the actual one-use redirect intent storage helpers with synthetic storage.
const markerStart=source.indexOf("const REDIRECT_INTENT_PREFIX='payroll-msal-redirect-intent-v1:';");
const markerEnd=source.indexOf('\nfunction account(app:Msal):Account|undefined {',markerStart);
assert.ok(markerStart>=0&&markerEnd>markerStart,'redirect-intent helpers are present');
const markerSource=stripTypeScriptTypes(source.slice(markerStart,markerEnd),{mode:'strip'});
const storage=new Map();
const sessionStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)};
const state={sessionStorage,Date,JSON,navigator:{onLine:true},MicrosoftTemporaryError,observeAuthTiming:()=>{}};
vm.runInNewContext(`${markerSource}\nglobalThis.stage=stageRedirectIntent;globalThis.take=consumeRedirectIntent;globalThis.clear=clearRedirectIntent;`,state);
state.stage('client-A',{mode:'reconnect',expectedAccountId:a.homeAccountId});
assert.equal(state.take('client-B'),null,'other client ID must not inherit the intent');
assert.equal(state.take('client-A').expectedAccountId,a.homeAccountId);
assert.equal(state.take('client-A'),null,'intent must be consumed once');
state.stage('client-A',{mode:'switch'});
state.clear('client-A');assert.equal(state.take('client-A'),null);
const key='payroll-msal-redirect-intent-v1:client-A';
storage.set(key,JSON.stringify({mode:'reconnect',expectedAccountId:a.homeAccountId,at:Date.now()-16*60_000}));
assert.equal(state.take('client-A'),null,'an abandoned redirect must expire');
assert.equal(storage.has(key),false);
storage.set(key,JSON.stringify({mode:'reconnect',expectedAccountId:123,at:Date.now()}));
assert.equal(state.take('client-A'),null,'malformed account ID must be rejected');
console.log('PASS: one-time, session-only, client-scoped, expiring Microsoft redirect intents');

async function run({failure=null,offline=false,user=a,pinned=a.homeAccountId,accounts=[a],mutateEpoch=false,redirectFailure=false,reauthRequired=false}={}){
 const calls=[];
 let currentUser=user,epoch=20;
 const app={
  getAllAccounts:()=>accounts,
  async loginRedirect(options){calls.push(['login',structuredClone(options)]);if(redirectFailure)throw Error('redirect rejected');},
  async acquireTokenRedirect(options){calls.push(['redirect',structuredClone(options)]);if(redirectFailure)throw Error('redirect rejected');},
 };
 const ctx={
  Error,MicrosoftSignInRequiredError,MicrosoftAccountMismatchError,MicrosoftTemporaryError,
  clientId:()=> 'test-client',authEpoch:()=>epoch,getMsal:async()=>app,
  account:()=>currentUser,offline:()=>offline,previousAccountId:()=>pinned,
  tabLocks:{epoch:()=> 'lock'},requireCurrentLockEpoch:()=>{},
  SCOPES:['Files.ReadWrite.AppFolder'],
  stageRedirectIntent:(_id,intent)=>calls.push(['intent',structuredClone(intent)]),
  clearRedirectIntent:()=>calls.push(['clear']),
  token:async(force=false)=>{assert.equal(force,false);calls.push(['token']);if(mutateEpoch)epoch++;if(failure)throw failure;return 'synthetic-token';},
 };
 vm.runInNewContext(`${js}\nglobalThis.testReconnect=reconnectMicrosoftAccount;`,ctx,{filename:'auth-reconnect-test.js'});
 let thrown;
 try{await ctx.testReconnect(reauthRequired);}catch(e){thrown=e;}
 return {calls,thrown};
}
{
 const v=await run();assert.equal(v.thrown,undefined);assert.deepEqual(v.calls,[['token']]);
}
{
 const v=await run({reauthRequired:true});assert.equal(v.thrown,undefined);
 assert.deepEqual(v.calls.map(x=>x[0]),['intent','redirect'],'confirmed reauth must not repeat silent token acquisition');
 assert.deepEqual(v.calls[0][1],{mode:'reconnect',expectedAccountId:a.homeAccountId});
 assert.equal(v.calls[1][1].loginHint,a.loginHint);
 assert.equal(v.calls[1][1].prompt,undefined);
}
for(const failure of [new MicrosoftSignInRequiredError(),new MicrosoftTemporaryError('iframe timeout','timeout'),new MicrosoftTemporaryError()]){
 const v=await run({failure});
 assert.equal(v.thrown,undefined);
 assert.deepEqual(v.calls.map(x=>x[0]),['token','intent','redirect']);
 assert.deepEqual(v.calls[1][1],{mode:'reconnect',expectedAccountId:a.homeAccountId});
 assert.equal(v.calls[2][1].account.homeAccountId,a.homeAccountId);
}
for(const failure of [new MicrosoftTemporaryError('failed fetch','network'),new Error('unrecognized crash')]){
 const v=await run({failure});
 assert.equal(v.thrown,failure);
 assert.deepEqual(v.calls,[['token']]);
}
{
 const v=await run({offline:true});assert.equal(v.thrown instanceof MicrosoftTemporaryError,true);
 assert.equal(v.thrown.reason,'network');assert.deepEqual(v.calls,[]);
}
{
 const v=await run({mutateEpoch:true,failure:new MicrosoftSignInRequiredError()});
 assert.equal(v.thrown instanceof MicrosoftSignInRequiredError,true);
 assert.deepEqual(v.calls,[['token']]);
}
{
 const v=await run({user:null,pinned:a.homeAccountId,accounts:[]});
 assert.equal(v.thrown,undefined);
 assert.deepEqual(v.calls.map(x=>x[0]),['intent','login']);
 assert.equal(v.calls[1][1].prompt,undefined,'missing cached account may reuse existing Microsoft session');
 assert.deepEqual(v.calls[0][1],{mode:'reconnect',expectedAccountId:a.homeAccountId});
}
{
 const v=await run({user:null,pinned:a.homeAccountId,accounts:[b]});
 assert.equal(v.thrown,undefined);
 assert.deepEqual(v.calls.map(x=>x[0]),['intent','login']);
 assert.equal(v.calls[1][1].prompt,'select_account');
 assert.deepEqual(v.calls[0][1],{mode:'reconnect',expectedAccountId:a.homeAccountId});
}
{
 const v=await run({user:null,pinned:'',accounts:[a,b]});
 assert.equal(v.thrown,undefined);
 assert.deepEqual(v.calls.map(x=>x[0]),['intent','login']);
 assert.deepEqual(v.calls[0][1],{mode:'signin'});
 assert.equal(v.calls[1][1].prompt,'select_account');
}
{
 const v=await run({failure:new MicrosoftTemporaryError('iframe timeout','timeout'),redirectFailure:true});
 assert.match(v.thrown.message,/redirect rejected/);
 assert.deepEqual(v.calls.map(x=>x[0]),['token','intent','redirect','clear'],
  'failed interactive initiation must remove one-shot intent');
}
console.log('PASS: real reconnect entrypoint, explicit fallback, old account preserved, timeout fallback, offline safety, abort and recovery');

// Execute the real MSAL initializer with only the vendor import substituted.
// No real Microsoft session, tokens or network are used.
const initStart=source.indexOf('async function getMsal(');
const initEnd=source.indexOf('\n/** Presentation metadata only.',initStart);
assert.ok(initStart>=0&&initEnd>initStart);
const initJs=stripTypeScriptTypes(source.slice(initStart,initEnd)
 .replaceAll('import.meta.url',JSON.stringify('https://example.test/main.js'))
 .replace('await import(/* @vite-ignore */url)','await loadSyntheticMsal(url)'),{mode:'strip'});
async function initialize({cached=[],pinned=a.homeAccountId,intent=null,redirect=null,changeEpoch=false}={}){
 const calls=[],markers=new Map();let accounts=[...cached],pin=pinned,epoch=1;
 const app={
  async initialize(){calls.push('initialize');},
  async handleRedirectPromise(){if(changeEpoch)epoch++;return redirect?{account:redirect}:null;},
  getAllAccounts:()=>accounts,getActiveAccount:()=>null,
  setActiveAccount(user){calls.push(['active',user.homeAccountId]);},
  async ssoSilent(){calls.push(['sso']);throw Error('unexpected independent SSO');},
 };
 const ctx={URL,Promise,MicrosoftSignInRequiredError,MicrosoftAccountMismatchError,MicrosoftTemporaryError,selectPayrollAccountAfterRedirect,
  measureAuth:(_phase,work)=>work(),msal:undefined,msalClientId:undefined,pending:undefined,SCOPES:['Files.ReadWrite.AppFolder'],
  clientId:()=> 'fixture',validId:()=>true,authEpoch:()=>epoch,redirectUri:()=> 'https://example.test/auth/redirect.html',
  previousAccountId:()=>pin,pinAccount:(_id,user)=>{pin=user.homeAccountId;calls.push(['pin',pin]);},
  resetNotificationHistory:()=>calls.push('reset-history'),consumeRedirectIntent:()=>intent,
  Date,STARTUP_RECONNECT_KEY:'fixture-reconnect',sessionStorage:{setItem:(key,value)=>markers.set(key,value)},
  loadSyntheticMsal:async()=>({PublicClientApplication:class{constructor(){return app;}}}),
 };
 vm.runInNewContext(`${initJs}\nglobalThis.init=getMsal;`,ctx);
 const results=await Promise.allSettled([ctx.init(),ctx.init()]);
 if(results[0].status==='fulfilled')assert.equal(await ctx.init(),app,'initialized app reused');
 return {calls,results,pin,markers};
}
const count=(v,kind)=>v.calls.filter(c=>Array.isArray(c)&&c[0]===kind).length;
for(const options of [{cached:[a]},{pinned:''},{cached:[b]},{},{intent:{mode:'reconnect',expectedAccountId:a.homeAccountId}},{redirect:a,cached:[a]}]){
 const v=await initialize(options);
 assert.equal(count(v,'sso'),0,'no independent iframe restoration');
 assert.equal(v.calls.filter(c=>c==='initialize').length,1,'concurrent initializers share a single operation');
 assert.ok(v.results.every(r=>r.status==='fulfilled'));
}
{
 const v=await initialize({cached:[a]});
 assert.deepEqual(v.calls.filter(c=>Array.isArray(c)),[['active',a.homeAccountId],['pin',a.homeAccountId]]);
}
for(const options of [{},{cached:[b]}]){
 const v=await initialize(options);assert.equal(count(v,'pin'),0);assert.equal(count(v,'active'),0);
 assert.equal(v.pin,a.homeAccountId,'missing account must not switch the pinned identity');
}
for(const options of [{changeEpoch:true,cached:[a]},{cached:[b],redirect:b,intent:{mode:'reconnect',expectedAccountId:a.homeAccountId}}]){
 const v=await initialize(options);assert.ok(v.results.every(r=>r.status==='rejected'),'stale or mismatched OAuth result must not commit');
 assert.equal(count(v,'active'),0);assert.equal(count(v,'pin'),0);
}
{
 const v=await initialize({cached:[a,b],redirect:b,intent:{mode:'switch'}});
 assert.equal(v.pin,b.homeAccountId,'explicit account switch remains supported');
}
{
 const v=await initialize({cached:[a],redirect:a,intent:{mode:'reconnect',expectedAccountId:a.homeAccountId}});
 assert.ok(Number(v.markers.get('fixture-reconnect'))>Date.now()-10000,'OAuth return renews cooldown independently of OneDrive');
}
console.log('PASS: real MSAL initializer prioritizes cache, rejects stale/mismatched redirects and does not attempt independent iframe restoration');

// Exercise the real token acquisition and shared automatic redirect paths, not a mock
// of the retry policy. No live Microsoft account or remote requests.
const tokenStart=source.indexOf('function invalidateTokenCache()');
const tokenEnd=source.indexOf('/** A 401 invalidates',tokenStart);
const redirectStart=source.indexOf('async function tryStartupReconnect(');
const redirectEnd=source.indexOf('type GateUI =',redirectStart);
const classification=source.slice(source.indexOf('export function isCachedDisplayRevoked('),source.indexOf('/** Inspect the current Microsoft account'));
const startupJs=stripTypeScriptTypes((source.slice(tokenStart,tokenEnd)+'\n'+source.slice(start,end)+'\n'+source.slice(redirectStart,redirectEnd)+'\n'+classification).replaceAll(/\bexport /g,''),{mode:'strip'});
function startupFixture({failures=[],pinned=a.homeAccountId,offline=false,change=false,redirectFails=false,storageFails=false,locked=false,user=a,accounts=user?[user]:[]}={}){
 const calls=[],markers=new Map();let epoch=1;
 const app={getAllAccounts:()=>accounts,async loginRedirect(){calls.push('login');if(redirectFails)throw Error('synthetic redirect failed');},async acquireTokenSilent({account,forceRefresh}){
  calls.push(forceRefresh?'fresh':'normal');
  if(change)epoch++;
  const failure=failures.shift();if(failure)throw failure;
  return {account,accessToken:'synthetic-token',expiresOn:new Date(Date.now()+120000)};
 },async acquireTokenRedirect({account,loginHint}){assert.equal(loginHint,account.loginHint||account.username);calls.push('redirect:'+account.homeAccountId);if(redirectFails)throw Error('synthetic redirect failed');}};
 const window={dispatchEvent:()=>true};window.top=window.self=window;
 const ctx={window,document:{querySelector:()=>null},Event,automaticReconnect:undefined,Promise,Date,Error,GraphError,RememberedKeyMismatchError:class extends Error{},MicrosoftSignInRequiredError,MicrosoftAccountMismatchError,MicrosoftTemporaryError,microsoftSilentTemporaryError,needsMicrosoftInteraction,
  msal:app,msalClientId:'fixture',pageAuthEpoch:1,clientId:()=> 'fixture',authEpoch:()=>epoch,getMsal:async()=>app,
  account:()=>user,sessionScope:()=> 'fixture:account',previousAccountId:()=>pinned,pinAccount:()=>{},offline:()=>offline,
  tabLocks:{epoch:()=> 'lock',check:()=>true,canResume:()=>!locked,canAutoResumePersistent:()=>!locked},requireCurrentLockEpoch:()=>{},SCOPES:['Files.ReadWrite.AppFolder'],
  tokenCache:undefined,tokenPending:undefined,mustRefreshToken:false,
  measureAuth:(_phase,work)=>work(),
  STARTUP_RECONNECT_KEY:'fixture-reconnect',STARTUP_RECONNECT_COOLDOWN_MS:5*60_000,setTimeout,clearTimeout,
  sessionStorage:{getItem:key=>{if(storageFails)throw Error('storage');return markers.get(key)??null;},setItem:(key,value)=>markers.set(key,value),removeItem:key=>markers.delete(key)},
  stageRedirectIntent:(_id,intent)=>calls.push('intent:'+intent.expectedAccountId),clearRedirectIntent:()=>calls.push('clear-intent'),
 };
 vm.runInNewContext(startupJs+'\nglobalThis.api={token,invalidateAfter401,tryStartupReconnect,recoverMicrosoftRead,completeDashboardReconnect};',ctx);
 return {ctx,app,calls,markers,token:ctx.api.token,reconnect:(err,allowed=true)=>ctx.api.tryStartupReconnect(app,user,err,()=>allowed)};
}
const interaction={errorCode:'login_required'};
{
 const x=startupFixture({failures:[interaction]});
 const results=await Promise.allSettled([x.token(),x.token()]);
 assert.ok(results.every(r=>r.status==='rejected'&&r.reason instanceof MicrosoftSignInRequiredError));
 assert.deepEqual(x.calls,['normal'],'concurrent login_required does not trigger a forced refresh');
}
for(const options of [{failures:[interaction],pinned:b.homeAccountId},{failures:[interaction],offline:true},{failures:[interaction],change:true}]){
 const x=startupFixture(options);await assert.rejects(x.token());assert.deepEqual(x.calls,['normal']);
}
for(const code of ['network_error','temporarily_unavailable']){
 const x=startupFixture({failures:[{errorCode:code}]});
 assert.deepEqual(await Promise.all([x.token(),x.token()]),['synthetic-token','synthetic-token']);
 assert.deepEqual(x.calls,['normal','normal'],'transient retry shared and bounded');
 const y=startupFixture({failures:[{errorCode:code},{errorCode:code}]});
 await assert.rejects(y.token(),MicrosoftTemporaryError);assert.deepEqual(y.calls,['normal','normal']);
}
{
 const x=startupFixture({failures:[{errorCode:'network_error'}],offline:true});
 await assert.rejects(x.token(),MicrosoftTemporaryError);assert.deepEqual(x.calls,['normal']);
}
{
 const x=startupFixture({failures:[interaction]});await assert.rejects(x.token());assert.deepEqual(x.calls,['normal'],'ordinary acquisition reports interaction required');
}
{
 const x=startupFixture({failures:[interaction]});
 await assert.rejects(x.token());assert.deepEqual(x.calls,['normal']);
 assert.equal(await x.reconnect(new MicrosoftSignInRequiredError()),true);
 assert.equal(await x.reconnect(new MicrosoftSignInRequiredError()),false,'one automatic redirect even on OAuth return');
 assert.deepEqual(x.calls.slice(-2),['intent:'+a.homeAccountId,'redirect:'+a.homeAccountId]);
 await x.token();assert.equal(x.markers.size,1,'token alone must not permit another redirect before OneDrive sync');
 assert.equal(await x.reconnect(new GraphError(401,'synthetic')),false);
 x.markers.set('fixture-reconnect',String(Date.now()-6*60_000));
 assert.equal(await x.reconnect(new MicrosoftSignInRequiredError()),true,'failed OneDrive sync no longer blocks later authentication');
 x.ctx.api.completeDashboardReconnect();assert.equal(x.markers.size,0,'verified dashboard releases the cooldown early');
 x.markers.set('fixture-reconnect','1');
 assert.equal(await x.reconnect(new MicrosoftSignInRequiredError()),true,'legacy boolean marker is retired');
}
{
 const x=startupFixture();let release,entered;
 const started=new Promise(resolve=>{entered=resolve;});
 x.app.acquireTokenSilent=async({account,forceRefresh})=>{
  x.calls.push(forceRefresh?'fresh':'normal');
  if(!forceRefresh){entered();await new Promise(resolve=>{release=resolve;});}
  return {account,accessToken:forceRefresh?'new-synthetic-token':'old-synthetic-token',expiresOn:new Date(Date.now()+120000)};
 };
 const normal=x.token();await started;
 x.ctx.api.invalidateAfter401('old-synthetic-token');
 const first=x.token(true,'old-synthetic-token');
 x.ctx.api.invalidateAfter401('old-synthetic-token');
 const second=x.token(true,'old-synthetic-token');
 release();await normal;
 assert.deepEqual(await Promise.all([first,second]),['new-synthetic-token','new-synthetic-token']);
 assert.deepEqual(x.calls,['normal','fresh'],'simultaneous 401s share one forced acquisition');
 x.ctx.api.invalidateAfter401('old-synthetic-token');
 assert.equal(await x.token(true,'old-synthetic-token'),'new-synthetic-token');
 assert.deepEqual(x.calls,['normal','fresh'],'late 401 must not discard the newer valid token');
}
{
 const x=startupFixture({failures:[{errorCode:'monitor_window_timeout'}]});
 await assert.rejects(x.token(),error=>error instanceof MicrosoftTemporaryError&&error.reason==='timeout');
 assert.deepEqual(x.calls,['normal'],'a timed-out acquisition is not immediately repeated');
 assert.equal(await x.reconnect(new MicrosoftTemporaryError('timeout','timeout')),true);
 assert.equal(await x.reconnect(new MicrosoftTemporaryError('timeout','timeout')),false);
 assert.deepEqual(x.calls,['normal','intent:'+a.homeAccountId,'redirect:'+a.homeAccountId]);
}
for(const options of [{pinned:b.homeAccountId},{offline:true},{storageFails:true},{locked:true}]){
 const x=startupFixture(options);assert.equal(await x.reconnect(new MicrosoftSignInRequiredError()),false);assert.deepEqual(x.calls,[]);
}
{
 const x=startupFixture();assert.equal(await x.reconnect(new MicrosoftSignInRequiredError(),false),false);
 assert.equal(await x.reconnect(new MicrosoftTemporaryError('network','network')),false);
 assert.equal(await x.reconnect(new MicrosoftTemporaryError('service','service')),false);
 assert.equal(await x.reconnect(new MicrosoftAccountMismatchError()),false);
 assert.equal(await x.reconnect(new GraphError(403,'synthetic')),false);assert.deepEqual(x.calls,[]);
}
{
 const x=startupFixture({redirectFails:true});assert.equal(await x.reconnect(new MicrosoftSignInRequiredError()),false);
 assert.deepEqual(x.calls,['intent:'+a.homeAccountId,'redirect:'+a.homeAccountId,'clear-intent']);
 assert.equal(await x.reconnect(new MicrosoftSignInRequiredError()),false,'failed redirect leaves manual recovery and retains the budget');
}
{
 const x=startupFixture({user:null});assert.equal(await x.reconnect(new MicrosoftSignInRequiredError()),true);
 assert.deepEqual(x.calls,['intent:'+a.homeAccountId,'login']);
 const y=startupFixture({user:null,accounts:[b]});assert.equal(await y.reconnect(new MicrosoftSignInRequiredError()),false);assert.deepEqual(y.calls,[]);
}
{
 const x=startupFixture();let fail,entered;
 const started=new Promise(resolve=>{entered=resolve;});
 x.app.acquireTokenRedirect=async()=>{x.calls.push('automatic');entered();await new Promise((_,reject)=>{fail=reject;});};
 const one=x.ctx.api.recoverMicrosoftRead(new MicrosoftSignInRequiredError());await started;
 const two=x.ctx.api.recoverMicrosoftRead(new MicrosoftSignInRequiredError());
 assert.equal(x.calls.filter(c=>c==='automatic').length,1);
 fail(new Error('synthetic failed redirect'));await Promise.all([one,two]);
 await x.ctx.api.recoverMicrosoftRead(new MicrosoftSignInRequiredError());assert.equal(x.calls.filter(c=>c==='automatic').length,1);
 const y=startupFixture();y.ctx.window.dispatchEvent=()=>false;
 await y.ctx.api.recoverMicrosoftRead(new MicrosoftSignInRequiredError());assert.deepEqual(y.calls,[],'dirty input must not be discarded');
}
console.log('PASS: bounded silent retries, concurrent 401 deduplication, pinned account, bounded redirect, no network/service redirect and manual fallback');
