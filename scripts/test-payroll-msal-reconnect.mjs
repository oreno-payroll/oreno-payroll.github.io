/** Synthetic-only regression for explicit Microsoft reconnect. No Graph/MSAL/network. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';
import {
 MicrosoftSignInRequiredError,MicrosoftAccountMismatchError,MicrosoftTemporaryError,microsoftSilentTemporaryError,
 selectPayrollAccountAfterRedirect,needsMicrosoftInteraction,
} from '../src/cloud/msalPolicy.ts';

const a={homeAccountId:'same-payroll-account',username:'synthetic-account-a'};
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
const start=source.indexOf('export async function reconnectMicrosoftAccount():Promise<void>{');
const end=source.indexOf('\ntype GateUI =',start);
assert.ok(start>0&&end>start,'real reconnect entrypoint exists');
const js=stripTypeScriptTypes(source.slice(start,end).replace(/^export /,''),{mode:'strip'});
assert.match(source,/const intent=consumeRedirectIntent\(id\)/,'MSAL callback must consume single-use intent');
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
const state={sessionStorage,Date,JSON,navigator:{onLine:true},MicrosoftTemporaryError};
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

async function run({failure=null,offline=false,user=a,pinned=a.homeAccountId,accounts=[a],mutateEpoch=false,redirectFailure=false}={}){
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
  SCOPES:['Files.ReadWrite.AppFolder'],
  stageRedirectIntent:(_id,intent)=>calls.push(['intent',structuredClone(intent)]),
  clearRedirectIntent:()=>calls.push(['clear']),
  token:async()=>{calls.push(['token']);if(mutateEpoch)epoch++;if(failure)throw failure;return 'synthetic-token';},
 };
 vm.runInNewContext(`${js}\nglobalThis.testReconnect=reconnectMicrosoftAccount;`,ctx,{filename:'auth-reconnect-test.js'});
 let thrown;
 try{await ctx.testReconnect();}catch(e){thrown=e;}
 return {calls,thrown};
}
{
 const v=await run();assert.equal(v.thrown,undefined);assert.deepEqual(v.calls,[['token']]);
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
console.log('PASS: real reconnect entrypoint, user click only, old account preserved, timeout fallback, offline safety, abort and recovery');

// Execute the real MSAL initializer with only the vendor import substituted.
// No real Microsoft session, tokens or network are used.
const initStart=source.indexOf('async function getMsal(');
const initEnd=source.indexOf('\nfunction invalidateTokenCache()',initStart);
assert.ok(initStart>=0&&initEnd>initStart);
const initJs=stripTypeScriptTypes(source.slice(initStart,initEnd)
 .replaceAll('import.meta.url',JSON.stringify('https://example.test/main.js'))
 .replace('await import(/* @vite-ignore */url)','await loadSyntheticMsal(url)'),{mode:'strip'});
async function initialize({cached=[],pinned=a.homeAccountId,restored=a,mode='success',intent=null,redirect=null,allow=true,offline=false}={}){
 const calls=[];let accounts=[...cached],pin=pinned,epoch=1,lock=1,late;
 const app={
  async initialize(){calls.push('initialize');},async handleRedirectPromise(){return redirect?{account:redirect}:null;},
  getAllAccounts:()=>accounts,getActiveAccount:()=>null,
  setActiveAccount(user){calls.push(['active',user.homeAccountId]);},
  async ssoSilent(options){
   calls.push(['sso',structuredClone(options)]);
   if(mode==='failure')throw new Error('synthetic login_required');
   if(mode==='interaction')throw {errorCode:'login_required'};
   if(mode==='timeout')return new Promise(resolve=>{late=()=>{accounts=[restored];resolve({account:restored,accessToken:'synthetic-token'});};});
   if(mode==='lock')lock++;
   if(mode==='epoch')epoch++;
   if(mode==='pin')pin='different-pin';
   accounts=[restored];return {account:restored,accessToken:'synthetic-token'};
  },
 };
 const ctx={URL,Promise,MicrosoftSignInRequiredError,MicrosoftAccountMismatchError,MicrosoftTemporaryError,microsoftSilentTemporaryError,needsMicrosoftInteraction,selectPayrollAccountAfterRedirect,startupSsoIssue:undefined,
  msal:undefined,msalClientId:undefined,pending:undefined,SCOPES:['Files.ReadWrite.AppFolder'],
  clientId:()=> 'fixture',validId:()=>true,authEpoch:()=>epoch,redirectUri:()=> 'https://example.test/auth/redirect.html',
  previousAccountId:()=>pin,pinAccount:(_id,user)=>{pin=user.homeAccountId;calls.push(['pin',pin]);},
  resetNotificationHistory:()=>calls.push('reset-history'),consumeRedirectIntent:()=>intent,offline:()=>offline,
  tabLocks:{check:()=>true,epoch:()=>lock},requireCurrentLockEpoch:start=>{if(start!==lock)throw Error('synthetic lock changed');},
  loadSyntheticMsal:async()=>({PublicClientApplication:class{constructor(){return app;}}}),
  setTimeout:(fn,ms)=>{assert.equal(ms,8000);return setTimeout(fn,10);},clearTimeout,
 };
 vm.runInNewContext(`${initJs}\nglobalThis.init=getMsal;`,ctx);
 const results=await Promise.allSettled([ctx.init(allow),ctx.init(allow)]);
 if(results[0].status==='fulfilled')assert.equal(await ctx.init(allow),app,'initialized app reused');
 if(late){late();await new Promise(setImmediate);}
 return {calls,results,pin,issue:ctx.startupSsoIssue?.error};
}
const count=(v,kind)=>v.calls.filter(c=>Array.isArray(c)&&c[0]===kind).length;
for(const options of [{cached:[a]},{pinned:''},{offline:true},{allow:false},{intent:{mode:'reconnect',expectedAccountId:a.homeAccountId}},{redirect:a,cached:[a]}]){
 const v=await initialize(options);assert.equal(count(v,'sso'),0,'cache, initial sign-in, offline, sign-out and redirect never attempt SSO');
 assert.ok(v.results.every(r=>r.status==='fulfilled'));
}
{
 const v=await initialize();assert.equal(count(v,'sso'),1,'parallel callers share exactly one silent restoration');
 assert.deepEqual(v.calls.filter(c=>Array.isArray(c)),[['sso',{scopes:['Files.ReadWrite.AppFolder']}],['active',a.homeAccountId],['pin',a.homeAccountId]]);
 assert.ok(v.results.every(r=>r.status==='fulfilled'));
}
for(const options of [{restored:b},{mode:'failure'},{mode:'timeout'}]){
 const v=await initialize(options);assert.equal(count(v,'sso'),1);assert.equal(count(v,'pin'),0);assert.equal(count(v,'active'),0);
 assert.equal(v.pin,a.homeAccountId,'do not change the pin on failure or mismatch');assert.ok(v.results.every(r=>r.status==='fulfilled'));
}
for(const mode of ['lock','epoch','pin']){
 const v=await initialize({mode});assert.ok(v.results.every(r=>r.status==='rejected'),'stale auth must not commit');
 assert.equal(count(v,'active'),0);assert.equal(count(v,'pin'),0);
}
assert.equal((await initialize({mode:'interaction'})).issue instanceof MicrosoftSignInRequiredError,true);
assert.equal((await initialize({mode:'timeout'})).issue?.reason,'timeout');
assert.ok((await initialize({restored:b})).issue instanceof MicrosoftAccountMismatchError,'a confirmed wrong account is distinct from an absent/expired token');
console.log('PASS: real MSAL initializer prioritizes cache, shares one bounded SSO attempt, rejects mismatch and stale/late results, preserves explicit sign-out');

// Exercise the real token acquisition and startup-only redirect paths, not a mock
// of the retry policy. No live Microsoft account or remote requests.
const tokenStart=source.indexOf('function invalidateTokenCache()');
const tokenEnd=source.indexOf('/** A 401 invalidates',tokenStart);
const redirectStart=source.indexOf('async function tryStartupReconnect(');
const redirectEnd=source.indexOf('type GateUI =',redirectStart);
const startupJs=stripTypeScriptTypes(source.slice(tokenStart,tokenEnd)+'\n'+source.slice(redirectStart,redirectEnd),{mode:'strip'});
function startupFixture({failures=[],pinned=a.homeAccountId,offline=false,change=false,redirectFails=false,storageFails=false,user=a,accounts=user?[user]:[]}={}){
 const calls=[],markers=new Map();let epoch=1;
 const app={getAllAccounts:()=>accounts,async loginRedirect(){calls.push('login');if(redirectFails)throw Error('synthetic redirect failed');},async acquireTokenSilent({account,forceRefresh}){
  calls.push(forceRefresh?'fresh':'normal');
  if(change)epoch++;
  const failure=failures.shift();if(failure)throw failure;
  return {account,accessToken:'synthetic-token',expiresOn:new Date(Date.now()+120000)};
 },async acquireTokenRedirect({account}){calls.push('redirect:'+account.homeAccountId);if(redirectFails)throw Error('synthetic redirect failed');}};
 const ctx={Promise,Date,Error,MicrosoftSignInRequiredError,MicrosoftAccountMismatchError,MicrosoftTemporaryError,microsoftSilentTemporaryError,needsMicrosoftInteraction,
  msal:app,msalClientId:'fixture',pageAuthEpoch:1,clientId:()=> 'fixture',authEpoch:()=>epoch,getMsal:async()=>app,
  account:()=>user,sessionScope:()=> 'fixture:account',previousAccountId:()=>pinned,pinAccount:()=>{},offline:()=>offline,
  tabLocks:{epoch:()=> 'lock'},requireCurrentLockEpoch:()=>{},SCOPES:['Files.ReadWrite.AppFolder'],
  tokenCache:undefined,tokenPending:undefined,mustRefreshToken:false,startupTokenRefreshUsed:false,
  STARTUP_RECONNECT_KEY:'fixture-reconnect',setTimeout,clearTimeout,
  sessionStorage:{getItem:key=>{if(storageFails)throw Error('storage');return markers.get(key)??null;},setItem:(key,value)=>markers.set(key,value),removeItem:key=>markers.delete(key)},
  stageRedirectIntent:(_id,intent)=>calls.push('intent:'+intent.expectedAccountId),clearRedirectIntent:()=>calls.push('clear-intent'),
 };
 vm.runInNewContext(startupJs+'\nglobalThis.api={token,invalidateAfter401,tryStartupReconnect};',ctx);
 return {ctx,app,calls,markers,token:ctx.api.token,reconnect:(err,allowed=true)=>ctx.api.tryStartupReconnect(app,user,err,()=>allowed)};
}
const interaction={errorCode:'login_required'};
{
 const x=startupFixture({failures:[interaction]});
 assert.deepEqual(await Promise.all([x.token(false,true),x.token(false,true)]),['synthetic-token','synthetic-token']);
 assert.deepEqual(x.calls,['normal','fresh'],'startup retries once, shared by concurrent callers');
}
for(const options of [{failures:[interaction],pinned:b.homeAccountId},{failures:[interaction],offline:true},{failures:[interaction],change:true},{failures:[{errorCode:'network_error'}]},{failures:[{errorCode:'temporarily_unavailable'}]}]){
 const x=startupFixture(options);await assert.rejects(x.token(false,true));assert.deepEqual(x.calls,['normal']);
}
{
 const x=startupFixture({failures:[interaction]});await assert.rejects(x.token());assert.deepEqual(x.calls,['normal'],'ordinary token calls never get startup recovery');
}
{
 const x=startupFixture({failures:[interaction,interaction,interaction]});
 await assert.rejects(x.token(false,true));await assert.rejects(x.token(false,true));assert.deepEqual(x.calls,['normal','fresh','normal']);
 assert.equal(await x.reconnect(new MicrosoftSignInRequiredError()),true);
 assert.equal(await x.reconnect(new MicrosoftSignInRequiredError()),false,'one automatic redirect even on OAuth return');
 assert.deepEqual(x.calls.slice(-2),['intent:'+a.homeAccountId,'redirect:'+a.homeAccountId]);
 await x.token();assert.equal(x.markers.size,0,'successful authentication releases the startup budget');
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
 const first=x.token(true,false,'old-synthetic-token');
 x.ctx.api.invalidateAfter401('old-synthetic-token');
 const second=x.token(true,false,'old-synthetic-token');
 release();await normal;
 assert.deepEqual(await Promise.all([first,second]),['new-synthetic-token','new-synthetic-token']);
 assert.deepEqual(x.calls,['normal','fresh'],'simultaneous 401s share one forced acquisition');
 x.ctx.api.invalidateAfter401('old-synthetic-token');
 assert.equal(await x.token(true,false,'old-synthetic-token'),'new-synthetic-token');
 assert.deepEqual(x.calls,['normal','fresh'],'late 401 must not discard the newer valid token');
}
{
 const x=startupFixture({failures:[{errorCode:'monitor_window_timeout'}]});
 await assert.rejects(x.token(false,true),error=>error instanceof MicrosoftTemporaryError&&error.reason==='timeout');
 assert.deepEqual(x.calls,['normal'],'a timed-out acquisition is not immediately repeated');
}
for(const options of [{pinned:b.homeAccountId},{offline:true},{storageFails:true}]){
 const x=startupFixture(options);assert.equal(await x.reconnect(new MicrosoftSignInRequiredError()),false);assert.deepEqual(x.calls,[]);
}
{
 const x=startupFixture();assert.equal(await x.reconnect(new MicrosoftSignInRequiredError(),false),false);
 assert.equal(await x.reconnect(new MicrosoftTemporaryError('network','network')),false);assert.deepEqual(x.calls,[]);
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
console.log('PASS: startup-only forced refresh, concurrent deduplication, pinned account, bounded redirect, no network/service redirect and manual fallback');
