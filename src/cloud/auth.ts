import {confirmOperation} from '../ui/operationDialog';
/** MSAL owns OAuth tokens in its browser cache; Payroll stores only a pinned account ID. Browser-key persistence remains opt-in. */
import {GraphError,PayrollGraph} from './graph';
import {EmptyPayrollIndexError,InterruptedRotationError,PayrollVault,RememberedKeyMismatchError,VaultIndexReadError} from './vault';
import {rememberKey,restoredKey,captureKeyGeneration,clearKey,clearAllKeys,clearTabUnlock} from './session';
import {clearNavigationSnapshot,invalidateNavigationSnapshot,invalidateAuthSession,authEpoch} from './snapshot';
import {createTabLockCoordinator} from './tabLock';
import {signOutLocallyFirst} from './signOutFlow';
import {readRememberedBrowserKey,saveRememberedBrowserKey,forgetRememberedBrowserKey,forgetAllRememberedBrowserKeys,clearDisplayCacheForScope} from './rememberedBrowser';
import {captureDisplayCachePublisher,openDisplayCache,type DisplayCacheSnapshot} from './displayCache';
import {activateNotificationHistory,resetNotificationHistory} from '../ui/notificationHistory';
import {createAppStatus} from '../ui/appStatus';
import {measureAuth,observeAuthTiming} from './perf.ts';
import {bindPayrollGraphIdentity,rememberedAccountKey,pickPayrollAccount,selectPayrollAccountAfterRedirect,needsMicrosoftInteraction,microsoftSilentTemporaryError,microsoftDiagnostic,MicrosoftSignInRequiredError,MicrosoftAccountMismatchError,MicrosoftTemporaryError,type MicrosoftConnectionStatus,type PayrollRedirectIntent} from './msalPolicy.ts';
const CLIENT_KEY='finance-onedrive-public-client-id-v1';
// A BFCache page must never keep using a vault from a previously selected account.
const pageAuthEpoch=authEpoch();
if(typeof window!=='undefined')window.addEventListener('pageshow',event=>{
 if(event.persisted && authEpoch()!==pageAuthEpoch)window.location.reload();
});
const SCOPES=['Files.ReadWrite.AppFolder'];
interface Account {homeAccountId:string;username?:string;loginHint?:string}
interface Token {accessToken:string;account:Account|null;expiresOn?:Date|null}
interface Msal {
 initialize():Promise<void>;
 handleRedirectPromise():Promise<{account:Account|null}|null>;
 getAllAccounts():Account[];
 getActiveAccount():Account|null;
 setActiveAccount(account:Account):void;
 loginRedirect(request:{scopes:string[];prompt?:string}):Promise<void>;
 acquireTokenSilent(request:{scopes:string[];account:Account;forceRefresh?:boolean}):Promise<Token>;
 acquireTokenRedirect(request:{scopes:string[];account:Account;loginHint?:string}):Promise<void>;
 logoutRedirect(request?:{postLogoutRedirectUri?:string}):Promise<void>;
}
interface MsalBundle {PublicClientApplication:new(config:object)=>Msal}
let msal:Msal|undefined;
let msalClientId:string|undefined;
let pending:Promise<Msal>|undefined;
let vault:PayrollVault|undefined;
let unlocking:Promise<PayrollVault>|undefined;
let backgroundUnlocking:Promise<PayrollVault>|undefined;
let automaticReconnect:Promise<void>|undefined;
let tokenCache:{scope:string;value:string;validUntil:number}|undefined;
let tokenPending:{scope:string;force:boolean;promise:Promise<string>}|undefined;
let mustRefreshToken=false;
const STARTUP_RECONNECT_KEY='payroll-msal-startup-reconnect-v1';
const STARTUP_RECONNECT_COOLDOWN_MS=5*60_000;
let remoteLockInProgress=false;
const tabLocks=createTabLockCoordinator(()=>{
 if(remoteLockInProgress)return;
 remoteLockInProgress=true;
 // Mask previously decrypted salary information immediately, even before a pending
 // SharedWorker round-trip or the page reload finishes.
 if(typeof document!=='undefined')document.documentElement.style.visibility='hidden';
 clearTabUnlock();invalidateAuthSession();
 vault?.lock();vault=undefined;unlocking=undefined;backgroundUnlocking=undefined;
 tokenCache=undefined;tokenPending=undefined;
 void clearAllKeys().then(
  ()=>{if(typeof window!=='undefined')window.location.reload();},
  ()=>{if(typeof window!=='undefined')window.location.reload();}
 );
});
function requireCurrentLockEpoch(start:string):void {
 if(!tabLocks.check()||tabLocks.epoch()!==start)throw new Error('別のタブで保管庫がロックされました。再度開いてください。');
}
/** A concurrent global lock/sign-out must not leave a newly persisted key.
 * Recheck after IndexedDB transaction commit and undo a stale write. */
async function rememberBrowserForEpoch(scope:string,key:CryptoKey,salt:string,generation:string|null,startEpoch:string):Promise<void> {
 await saveRememberedBrowserKey(scope,key,salt,generation);
 try{requireCurrentLockEpoch(startEpoch);}
 catch(error){
  try{await forgetRememberedBrowserKey(scope);}catch{ /* the global lock still denies auto-unlock */ }
  throw error;
 }
}
// One stable OAuth callback for all screens; do not register every page in Entra.
const redirectUri=()=>new URL('./auth/redirect.html',import.meta.url).href;
const sessionScope=(id:string,user:Account)=>`${id}:${user.homeAccountId}`;
const validId=(v:string)=>/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v);
function clientId():string{try{return localStorage.getItem(CLIENT_KEY)??'';}catch{return '';}}
/** Only a stable homeAccountId is kept outside MSAL. Never persist Microsoft tokens ourselves. */
function previousAccountId(id:string):string {
 try{return localStorage.getItem(rememberedAccountKey(id))??'';}catch{return '';}
}
function pinAccount(id:string,user:Account):void {
 try{localStorage.setItem(rememberedAccountKey(id),user.homeAccountId);}catch{}
}
const REDIRECT_INTENT_PREFIX='payroll-msal-redirect-intent-v1:';
const offline=():boolean=>typeof navigator!=='undefined'&&navigator.onLine===false;
/** Session-only reconnect intent and presentation route; never OAuth tokens or passphrases. */
function stageRedirectIntent(id:string,intent:PayrollRedirectIntent):void {
 try{
  // Preserve only the already-sanitized client-side presentation route, never
  // a draft, key, token or decrypted data. The marker is consumed on return.
  const state=typeof window!=='undefined'?window.history?.state:undefined;
  const view=intent.mode==='reconnect'&&typeof state?.payrollRoute==='string'?{
   payrollRoute:state.payrollRoute,payrollHomeRoute:state.payrollHomeRoute,
   scrollY:Number.isFinite(window.scrollY)?window.scrollY:0,
  }:undefined;
  sessionStorage.setItem(REDIRECT_INTENT_PREFIX+id,JSON.stringify({...intent,at:Date.now(),view}));
 }
 catch{throw new MicrosoftTemporaryError('Microsoft再接続のアカウント確認情報を保存できません。ブラウザのセッション保存設定を確認してください。');}
 observeAuthTiming('redirect-start',0,'start');
}
function clearRedirectIntent(id:string):void{
 try{sessionStorage.removeItem(REDIRECT_INTENT_PREFIX+id);}catch{}
}
function consumeRedirectIntent(id:string,returned=false):PayrollRedirectIntent|null {
 let raw:string|null=null;
 try{raw=sessionStorage.getItem(REDIRECT_INTENT_PREFIX+id);sessionStorage.removeItem(REDIRECT_INTENT_PREFIX+id);}
 catch{return null;}
 if(!raw)return null;
 try{
  const value=JSON.parse(raw) as PayrollRedirectIntent&{at:number};
  if(!['reconnect','signin','switch'].includes(value.mode)||!Number.isFinite(value.at)||
     value.at>Date.now()||Date.now()-value.at>15*60_000)return null;
  if(value.mode==='reconnect'&&(!value.expectedAccountId||typeof value.expectedAccountId!=='string'))return null;
  if(returned)observeAuthTiming('redirect-roundtrip',Date.now()-value.at,'success');
  return {mode:value.mode,...(value.mode==='reconnect'?{expectedAccountId:value.expectedAccountId}:{})};
 }catch{return null;}
}
function account(app:Msal):Account|undefined {
 const accounts=app.getAllAccounts();
 return pickPayrollAccount(accounts,previousAccountId(clientId()),app.getActiveAccount(),null);
}
async function getMsal():Promise<Msal> {
 const id=clientId(),startAuthEpoch=authEpoch();
 if(msal&&msalClientId===id)return msal;
 if(msalClientId!==id){msal=undefined;msalClientId=undefined;}
 if(pending)return pending;
 pending=(async()=>{
  if(!validId(id))throw new Error('Financeと同じMicrosoft Entra Client IDを入力してください。');
  const url=new URL('./vendor/msal/msal-browser.bundle.js',import.meta.url).href;
  const lib=await measureAuth('msal-import',async()=>await import(/* @vite-ignore */url)) as MsalBundle;
  const app=new lib.PublicClientApplication({
   auth:{clientId:id,authority:'https://login.microsoftonline.com/consumers',redirectUri:redirectUri(),postLogoutRedirectUri:new URL('./',import.meta.url).href},
   // MSAL v5 controls token encryption, expiration and refresh. Do not implement our own durable tokens.
   cache:{cacheLocation:'localStorage'},
  });
  await measureAuth('msal-initialize',()=>app.initialize());
  // Preserve MSAL v5's existing return navigation behavior.
  const result=await measureAuth('redirect-handle',()=>app.handleRedirectPromise());
  if(clientId()!==id||authEpoch()!==startAuthEpoch)throw new MicrosoftSignInRequiredError();
  const intent=consumeRedirectIntent(id,Boolean(result));
  const pinned=previousAccountId(id);
  const selected=await measureAuth('account-restore',async()=>selectPayrollAccountAfterRedirect(app.getAllAccounts(),pinned,app.getActiveAccount(),result?.account??null,intent));
  if(previousAccountId(id)!==pinned)throw new MicrosoftSignInRequiredError();
  if(clientId()!==id||authEpoch()!==startAuthEpoch)throw new MicrosoftSignInRequiredError('Microsoftの接続設定が変更されました。再接続してください。');
  if(selected){
   // A missing or changed pin cannot prove that a restored tab belongs to the same user.
   if(previousAccountId(id)!==selected.homeAccountId)resetNotificationHistory();
   app.setActiveAccount(selected);pinAccount(id,selected);
  }
  // A completed OAuth return is a new cooldown boundary even if the user
  // took a long time to finish login. This guard is not an authentication state.
  if(result&&selected&&intent?.mode==='reconnect'){
   try{sessionStorage.setItem(STARTUP_RECONNECT_KEY,String(Date.now()));}catch{/* No automatic redirect without session storage. */}
  }
  msalClientId=id;
  return (msal=app);
 })();
 const operation=pending;
 try{return await operation;}finally{if(pending===operation)pending=undefined;}
}
/** Presentation metadata only. The router applies its normal route whitelist;
 * the actual account and cache authorization are still checked by getMsal. */
export function pendingReconnectView():{payrollRoute:string;payrollHomeRoute?:string;scrollY:number}|undefined{
 try{
  const id=clientId(),pinned=previousAccountId(id),raw=sessionStorage.getItem(REDIRECT_INTENT_PREFIX+id);
  if(!validId(id)||!pinned||!raw)return;
  const intent=JSON.parse(raw),view=intent.view;
  if(intent.mode!=='reconnect'||intent.expectedAccountId!==pinned||!Number.isFinite(intent.at)||intent.at>Date.now()||Date.now()-intent.at>15*60_000||typeof view?.payrollRoute!=='string')return;
  return {payrollRoute:view.payrollRoute,payrollHomeRoute:view.payrollHomeRoute,scrollY:Number.isFinite(view.scrollY)?Math.max(0,view.scrollY):0};
 }catch{return undefined;}
}
function invalidateTokenCache():void {tokenCache=undefined;}
function invalidateAfter401(rejected?:string):void {
 // A late 401 from an older request must not discard a refreshed token.
 if(rejected&&tokenCache&&tokenCache.value!==rejected)return;
 tokenCache=undefined;
 if(!tokenPending?.force)mustRefreshToken=true;
}
/** MSAL silent token acquisition and Graph 401 refresh share the same in-flight request. */
async function token(forceRefresh=false,rejected?:string):Promise<string> {
 const startLockEpoch=tabLocks.epoch(),initialAuthEpoch=authEpoch();
 requireCurrentLockEpoch(startLockEpoch);
 const app=await getMsal(),user=account(app);
 requireCurrentLockEpoch(startLockEpoch);
 if(authEpoch()!==initialAuthEpoch)throw new MicrosoftSignInRequiredError();
 if(!user)throw new MicrosoftSignInRequiredError('Microsoftアカウントを選択・認証してください。');
 const id=clientId(),scope=sessionScope(id,user),startAuthEpoch=authEpoch();
 const checkIdentity=()=>{requireCurrentLockEpoch(startLockEpoch);if(authEpoch()!==startAuthEpoch||clientId()!==id||account(app)?.homeAccountId!==user.homeAccountId)throw new MicrosoftSignInRequiredError();};
 if(mustRefreshToken){forceRefresh=true;mustRefreshToken=false;}
 // Recheck after each awaited normal request: several 401 responses can
 // arrive while it is pending. Only one caller starts the forced refresh.
 for(;;){
  if(tokenPending?.scope===scope){
   const pending=tokenPending;
   if(!forceRefresh||pending.force){const result=await pending.promise;checkIdentity();return result;}
   try{await pending.promise;}catch{}
   checkIdentity();
   if(tokenPending===pending)tokenPending=undefined;
   continue;
  }
  if(tokenCache?.scope===scope&&tokenCache.validUntil>Date.now()&&(!forceRefresh||rejected&&tokenCache.value!==rejected))return tokenCache.value;
  if(forceRefresh)invalidateTokenCache();
  break;
 }
 const operation=(async()=>{
  const acquire=async(force:boolean):Promise<Token>=>{
   let timer:ReturnType<typeof setTimeout>|undefined;
   try{
    return await measureAuth(force?'token-force-refresh':'token-normal',()=>Promise.race([app.acquireTokenSilent({scopes:SCOPES,account:user,...(force?{forceRefresh:true}:{})}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new MicrosoftTemporaryError('Microsoftの認証処理が時間内に完了しませんでした。','timeout')),30_000);})]));
   }catch(error){
    requireCurrentLockEpoch(startLockEpoch);
    if(authEpoch()!==startAuthEpoch||clientId()!==id||account(app)?.homeAccountId!==user.homeAccountId)throw new MicrosoftSignInRequiredError();
    invalidateTokenCache();
    if(needsMicrosoftInteraction(error))throw new MicrosoftSignInRequiredError();
    if(error instanceof MicrosoftTemporaryError)throw error;
    throw microsoftSilentTemporaryError(error,offline());
   }finally{if(timer!==undefined)clearTimeout(timer);}
  };
  // Retry a settled transient transport/service failure once. Do not start a
  // second silent operation after a timeout (the first may still be running).
  let result:Token;
  try{result=await acquire(forceRefresh);}catch(error){
   if(forceRefresh||offline()||!(error instanceof MicrosoftTemporaryError)||!['network','service'].includes(error.reason))throw error;
   await new Promise<void>(resolve=>setTimeout(resolve,500));
   checkIdentity();
   if(offline())throw error;
   result=await acquire(false);
  }
  requireCurrentLockEpoch(startLockEpoch);
  if(authEpoch()!==startAuthEpoch||clientId()!==id||account(app)?.homeAccountId!==user.homeAccountId)
   throw new MicrosoftSignInRequiredError('接続アカウントが変更されました。もう一度接続を確認してください。');
  if(!result.account)throw new MicrosoftSignInRequiredError();
  if(result.account.homeAccountId!==user.homeAccountId)throw new MicrosoftAccountMismatchError('Microsoftのトークンが接続アカウントと一致しません。');
  if(!result.accessToken)throw new MicrosoftTemporaryError('Microsoftの認証結果を確認できません。再試行してください。');
  const expiresAt=result.expiresOn instanceof Date?result.expiresOn.getTime():NaN,now=Date.now();
  if(Number.isFinite(expiresAt)&&expiresAt>now+60_000)
   tokenCache={scope,value:result.accessToken,validUntil:Math.min(expiresAt-60_000,now+30_000)};
  pinAccount(id,user);
  return result.accessToken;
 })();
 tokenPending={scope,force:forceRefresh,promise:operation};
 try{return await operation;}finally{if(tokenPending?.promise===operation)tokenPending=undefined;}
}
/** A 401 invalidates the short application cache. Never resend writes. */
function payrollGraph():PayrollGraph {
 const app=msal;
 const guard=bindPayrollGraphIdentity(()=>{
  if(!tabLocks.check()||!app||msal!==app||msalClientId!==clientId())return undefined;
  const user=account(app);if(!user)return undefined;
  return {clientId:clientId(),accountId:user.homeAccountId,authEpoch:authEpoch(),lockEpoch:tabLocks.epoch()};
 });
 const boundToken=async(force=false,rejected?:string):Promise<string>=>{guard();const result=await token(force,rejected);guard();return result;};
 return new PayrollGraph(()=>boundToken(),undefined,()=>{
  // A retired instance must not invalidate the new account's navigation cache.
  try{guard();}catch{return;}
  invalidateNavigationSnapshot();
 },{
  invalidate:rejected=>{guard();invalidateAfter401(rejected);},
  refresh:rejected=>boundToken(true,rejected),
 },guard,true,async error=>{guard();await recoverMicrosoftRead(error);guard();});
}
/** Explicit reconnect is also the fallback after automatic recovery is exhausted. */
export async function reconnectMicrosoftAccount(reauthRequired=false,expected?:{pinned:string;current:()=>boolean}):Promise<void>{
 const id=clientId(),epoch=authEpoch(),lockEpoch=tabLocks.epoch(),app=await getMsal(),user=account(app);
 if(expected&&(!expected.current()||previousAccountId(id)!==expected.pinned||(user?user.homeAccountId!==expected.pinned:app.getAllAccounts().length!==0)))throw new MicrosoftSignInRequiredError();
 if(offline())throw new MicrosoftTemporaryError('ネットワークに接続されていません。通信を確認して再試行してください。','network');
 if(!user){
  requireCurrentLockEpoch(lockEpoch);
  if(clientId()!==id||authEpoch()!==epoch||account(app))throw new MicrosoftSignInRequiredError();
  const pinned=previousAccountId(id);
  // With no cached account, let Microsoft reuse its browser session. If a
  // different cached account exists, let the user select the pinned identity.
  const accountCount=app.getAllAccounts().length;
  stageRedirectIntent(id,pinned?{mode:'reconnect',expectedAccountId:pinned}:{mode:'signin'});
  try{
   await app.loginRedirect({scopes:SCOPES,...((pinned?accountCount>0:accountCount>1)?{prompt:'select_account'}:{})});
  }catch(error){clearRedirectIntent(id);throw error;}
  return;
 }
 if(!reauthRequired){
  try{await token();return;}
  catch(error){
   if(error instanceof MicrosoftTemporaryError){if(error.reason==='network'||error.reason==='service')throw error;}
   else if(!(error instanceof MicrosoftSignInRequiredError))throw error;
  }
 }
 requireCurrentLockEpoch(lockEpoch);
 // Explicit reconnect can recover a timed-out silent iframe without another silent attempt.
 if(offline())throw new MicrosoftTemporaryError('ネットワークに接続されていません。通信を確認して再試行してください。','network');
 if(clientId()!==id||authEpoch()!==epoch||account(app)?.homeAccountId!==user.homeAccountId)
  throw new MicrosoftSignInRequiredError('再接続中にMicrosoftアカウントまたは接続状態が変更されました。もう一度確認してください。');
 stageRedirectIntent(id,{mode:'reconnect',expectedAccountId:user.homeAccountId});
 try{await app.acquireTokenRedirect({scopes:SCOPES,account:user,...(user.loginHint||user.username?{loginHint:user.loginHint||user.username}:{})});}
 catch(error){clearRedirectIntent(id);throw error;}
}
/** Recover the pinned account after silent authentication fails.
 * A time-bounded redirect cooldown prevents loops without tying future Microsoft
 * recovery to successful OneDrive synchronization. Old boolean markers expire. */
async function tryStartupReconnect(app:Msal,user:Account|undefined,error:unknown,canNavigate:()=>boolean):Promise<boolean>{
 const id=clientId(),epoch=authEpoch(),lockEpoch=tabLocks.epoch(),pinned=previousAccountId(id);
 if(!pinned||(user?pinned!==user.homeAccountId:app.getAllAccounts().length!==0)||epoch!==pageAuthEpoch||offline()||!canNavigate()||
    !(tabLocks.canResume()||tabLocks.canAutoResumePersistent())||
    !isCachedDisplayReauth(error)||isCachedDisplayRevoked(error))return false;
 try{
  const at=Number(sessionStorage.getItem(STARTUP_RECONNECT_KEY));
  if(Number.isFinite(at)&&at>1&&Math.abs(Date.now()-at)<STARTUP_RECONNECT_COOLDOWN_MS)return false;
  sessionStorage.setItem(STARTUP_RECONNECT_KEY,String(Date.now()));
 }catch{return false;}
 try{
  requireCurrentLockEpoch(lockEpoch);
  if(!canNavigate()||msal!==app||msalClientId!==id||authEpoch()!==epoch||clientId()!==id||previousAccountId(id)!==pinned||account(app)?.homeAccountId!==user?.homeAccountId||(!user&&app.getAllAccounts().length!==0))return false;
  await reconnectMicrosoftAccount(true,{pinned,current:()=>canNavigate()&&msal===app&&msalClientId===id&&authEpoch()===epoch&&clientId()===id&&tabLocks.check()&&tabLocks.epoch()===lockEpoch&&account(app)?.homeAccountId===user?.homeAccountId&&(tabLocks.canResume()||tabLocks.canAutoResumePersistent())});
  return true;
 }catch{return false;}
}
/** Use the existing navigation guard without requesting confirmation or discarding drafts. */
function canRecoverByNavigation():boolean {
 if(typeof window==='undefined'||window.top!==window.self||!tabLocks.check())return false;
 if(document.querySelector('dialog[open]'))return false;
 return window.dispatchEvent(new Event('beforeunload',{cancelable:true}));
}
/** Shared by initial unlock, safe Graph reads and the settings connection check.
 * Never turn a confirmed account/key mismatch into a reconnect. A successful
 * redirect leaves this document; callers must not publish a failure meanwhile. */
async function recoverMicrosoftRead(error:unknown,canNavigate:()=>boolean=()=>true):Promise<void> {
 if(!isCachedDisplayReauth(error)||isCachedDisplayRevoked(error)||!canNavigate()||!canRecoverByNavigation())return;
 const app=msal;if(!app)return;
 if(!automaticReconnect){
  const id=clientId();
  const operation=(async()=>{
   if(await tryStartupReconnect(app,account(app),error,()=>canNavigate()&&canRecoverByNavigation())){
    // MSAL owns the navigation wait. If its call settles in this document,
    // do not add another artificial timeout or leave an orphaned intent.
    clearRedirectIntent(id);
   }
  })();
  automaticReconnect=operation;
  void operation.then(()=>{if(automaticReconnect===operation)automaticReconnect=undefined;},()=>{if(automaticReconnect===operation)automaticReconnect=undefined;});
 }
 await automaticReconnect;
}
/** A verified live dashboard may release the cooldown early. Without it, the cooldown expires independently. */
export function completeDashboardReconnect():void {
 try{sessionStorage.removeItem(STARTUP_RECONNECT_KEY);}catch{}
}
type GateUI = {panel:HTMLElement;checking:HTMLElement;checkMessage:HTMLElement;retry:HTMLButtonElement;reload:HTMLButtonElement;id:HTMLInputElement;settings:HTMLElement;editSettings:HTMLButtonElement;password:HTMLInputElement;browser:HTMLInputElement;remembered:HTMLButtonElement;loginError:HTMLElement;unlockError:HTMLElement;button:HTMLButtonElement;login:HTMLButtonElement;loginForm:HTMLFormElement;unlockForm:HTMLFormElement};
function mount():GateUI {
 const panel=document.createElement('div');panel.id='payroll-cloud-gate';
 panel.innerHTML=`<section class="payroll-cloud-dialog" role="dialog" aria-modal="true" aria-labelledby="payroll-cloud-title">
 <div class="payroll-cloud-heading"><span class="payroll-cloud-symbol" aria-hidden="true">&#9670;</span><div>
 <p class="payroll-cloud-eyebrow">SECURE VAULT</p><h2 id="payroll-cloud-title">給与データを開く</h2></div></div>
 <div id="payroll-cloud-checking" class="payroll-cloud-checking" role="status" aria-live="polite" hidden>
 <div class="payroll-cloud-checking__message"><span class="payroll-cloud-spinner" aria-hidden="true"></span><p id="payroll-cloud-check-message">Microsoftへの接続状態を確認中…</p></div>
 <div class="payroll-cloud-checking__actions">
 <button id="payroll-cloud-check-retry" type="button" hidden class="payroll-cloud-login">手動で接続を確認</button>
 <button id="payroll-cloud-check-reload" type="button" hidden class="payroll-cloud-reload">ページを再読み込み</button>
 </div>
 </div>
 <form id="payroll-cloud-login-form" class="payroll-cloud-form" autocomplete="on" hidden>
 <p class="payroll-cloud-intro">MicrosoftアカウントでOneDriveに接続します。</p>
 <div id="payroll-cloud-config" class="payroll-cloud-secret payroll-cloud-settings" hidden>
 <label for="payroll-client-id">Client ID</label>
 <input id="payroll-client-id" name="username" type="text" autocomplete="username" autocapitalize="off" spellcheck="false" required form="payroll-cloud-login-form" />
 <p class="payroll-cloud-setting-help">接続アプリの公開Client IDです。既存の設定はそのまま引き継がれます。</p>
 </div>
 <p id="payroll-login-error" class="payroll-cloud-error" role="alert" hidden></p>
 <button id="payroll-login" type="submit" class="payroll-cloud-login" disabled>Microsoftに接続</button>
 <button id="payroll-cloud-edit-id" class="payroll-cloud-settings-toggle" type="button">接続の詳細設定</button>
 </form>
 <form id="payroll-cloud-unlock-form" class="payroll-cloud-form" autocomplete="on" hidden>
 <div class="payroll-cloud-secret">
 <label for="payroll-passphrase">保管庫のパスフレーズ</label>
 <input id="payroll-passphrase" type="password" name="password" autocomplete="current-password" placeholder="パスフレーズを入力" required />
 </div>
 <div class="payroll-cloud-retention" role="radiogroup" aria-label="復号鍵の保持方法">
 <label class="payroll-cloud-remember"><input type="radio" name="payroll-retention" value="none" checked /><span>記憶しない</span></label>
 <label class="payroll-cloud-remember"><input id="payroll-remember-browser" type="radio" name="payroll-retention" value="browser" /><span>このブラウザを記憶する</span></label>
 </div>
 <p class="payroll-cloud-remember-note">ブラウザ記憶は期限なし。共有端末では使わないでください。手動ロック後は明示的に開き直します。別の保持方法を選ぶと以前のブラウザ記憶は解除されます。</p>
 <p id="payroll-unlock-error" class="payroll-cloud-error" role="alert" hidden></p>
 <button id="payroll-unlock" type="submit" class="payroll-cloud-primary" disabled>保管庫を開く</button>
 <button id="payroll-open-remembered" type="button" class="payroll-cloud-login" hidden>記憶した鍵で開く</button>
 </form>
 </section>`;
 document.body.append(panel);
 const el=<T extends HTMLElement>(id:string)=>panel.querySelector<T>('#'+id)!;
 return {panel,checking:el('payroll-cloud-checking'),checkMessage:el('payroll-cloud-check-message'),retry:el('payroll-cloud-check-retry'),reload:el('payroll-cloud-check-reload'),id:el('payroll-client-id'),settings:el('payroll-cloud-config'),editSettings:el('payroll-cloud-edit-id'),password:el('payroll-passphrase'),browser:el('payroll-remember-browser'),remembered:el('payroll-open-remembered'),loginError:el('payroll-login-error'),unlockError:el('payroll-unlock-error'),button:el('payroll-unlock'),login:el('payroll-login'),loginForm:el('payroll-cloud-login-form'),unlockForm:el('payroll-cloud-unlock-form')};
}
function showAccount(ui:GateUI, state:'checking'|'connected'|'disconnected'|'reauth'|'temporary'|'error'):void {
 ui.loginForm.dataset.connectionState=state;
 ui.checking.hidden=state!=='checking';
 if(state==='checking'){ui.checkMessage.textContent='Microsoftへの接続状態を確認中…';ui.retry.hidden=true;ui.reload.hidden=true;}
 ui.loginForm.hidden=state==='connected'||state==='checking';
 ui.unlockForm.hidden=state!=='connected';
 ui.login.disabled=state==='checking'||state==='connected';
 ui.login.textContent=state==='temporary'?'接続を再確認':state==='reauth'?'Microsoftに再接続':'Microsoftに接続';
 ui.button.disabled=state!=='connected';
 if(state!=='connected')ui.remembered.hidden=true;
}
async function showRememberedOption(ui:GateUI):Promise<void>{
 ui.remembered.hidden=true;
 try {
  const app=await getMsal(),user=account(app);if(!user||ui.unlockForm.hidden)return;
  const scope=sessionScope(clientId(),user);
  if(await readRememberedBrowserKey(scope)){
   ui.remembered.hidden=false;
   // Already-trusted browsers default to the previously chosen mode on manual reauthentication.
   ui.browser.checked=true;
  }
 }catch{ /* IndexedDB unavailable: password unlock remains available. */ }
}
function clearGateError(target:HTMLElement):void {target.textContent='';target.hidden=true;}
function showGateError(target:HTMLElement, message:string):void {target.textContent=message;target.hidden=false;}
type GateCheck={app?:Msal;error?:unknown;current:()=>boolean};
async function beginUnlock(canStartupReconnect?:()=>boolean,checked?:GateCheck):Promise<PayrollVault> {
 const ui=mount();ui.id.value=clientId();
 const hasClientId=validId(clientId());
 // UI-only generation token. A delayed MSAL result must not overwrite a
 // manual recovery choice, even after the original Promise eventually settles.
 let checkVersion=0;
 let checkSlowTimer:ReturnType<typeof setTimeout>|undefined;
 const cancelCheck=()=>{
  ++checkVersion;
  if(checkSlowTimer!==undefined){clearTimeout(checkSlowTimer);checkSlowTimer=undefined;}
 };
 const allowCheckUpdate=(version:number)=>version===checkVersion&&ui.panel.isConnected;
 ui.retry.addEventListener('click',()=>{
  if(ui.checking.hidden)return;
  cancelCheck();
  showAccount(ui,'temporary');
  clearGateError(ui.loginError);
 });
 ui.reload.addEventListener('click',()=>{cancelCheck();window.location.reload();});
 ui.settings.hidden=hasClientId;
 ui.editSettings.hidden=!hasClientId;
 ui.editSettings.addEventListener('click',()=>{
  ui.settings.hidden=!ui.settings.hidden;
  ui.editSettings.textContent=ui.settings.hidden?'接続の詳細設定':'詳細設定を閉じる';
 });
 if(!hasClientId)showAccount(ui,'disconnected');
 const onClientIdEdited=()=>{
  clearGateError(ui.loginError);
  if(ui.id.value.trim()!==clientId()){cancelCheck();showAccount(ui,'disconnected');}
 };
 // 1Password等の補完はinput/changeのどちらかだけを発火する場合がある。
 ui.id.addEventListener('input',onClientIdEdited);
 ui.id.addEventListener('change',onClientIdEdited);
 const ready=new Promise<PayrollVault>((resolve)=>{
  const onOnline=()=>{
   if(!ui.panel.isConnected){window.removeEventListener('online',onOnline);return;}
   const state=ui.loginForm.dataset.connectionState;
   if(!['temporary','reauth','error'].includes(state??'')||ui.login.disabled||ui.id.value.trim()!==clientId()||ui.password.value||!previousAccountId(clientId())||!tabLocks.check())return;
   cancelCheck();const version=++checkVersion;
   showAccount(ui,'checking');clearGateError(ui.loginError);
   void (async()=>{
    try{
     const restored=await resumeOrPrompt(false,()=>allowCheckUpdate(version));
     if(!allowCheckUpdate(version))return;
     window.removeEventListener('online',onOnline);ui.panel.remove();resolve(restored);
    }catch(error){
     if(!allowCheckUpdate(version))return;
     // A missing remembered key is not a login failure; keep actual password input available.
     try{await token();if(!allowCheckUpdate(version))return;showAccount(ui,'connected');void showRememberedOption(ui);}
     catch(authError){if(allowCheckUpdate(version)){showAccount(ui,authError instanceof MicrosoftSignInRequiredError?'reauth':'temporary');showGateError(ui.loginError,microsoftDiagnostic(authError,offline()).message);}}
    }
   })();
  };
  window.addEventListener('online',onOnline);
  ui.loginForm.addEventListener('submit',event=>{event.preventDefault();cancelCheck();void(async()=>{
   clearGateError(ui.loginError);
   ui.login.disabled=true;
   ui.login.textContent='Microsoft接続を確認中…';
   try{
    const id=ui.id.value.trim();if(!validId(id))throw new Error('Client IDの形式が不正です。');
    const direct=clientId()===id&&ui.loginForm.dataset.connectionState==='reauth';
    if(clientId()!==id)await saveCloudClientId(id);
    await reconnectMicrosoftAccount(direct);
    const app=await getMsal(),user=account(app);
    if(user){showAccount(ui,'connected');void showRememberedOption(ui);ui.password.focus();return;}
   }catch(e){
    showAccount(ui,e instanceof MicrosoftTemporaryError?'temporary':e instanceof MicrosoftSignInRequiredError||ui.loginForm.dataset.connectionState==='reauth'?'reauth':'error');
    showGateError(ui.loginError,microsoftDiagnostic(e,offline()).message);
   }
   finally{if(!ui.loginForm.hidden)ui.login.disabled=false;}
  })();});
  ui.unlockForm.addEventListener('submit',event=>{event.preventDefault();if(ui.button.disabled)return;void(async()=>{
   clearGateError(ui.unlockError);
   ui.button.disabled=true;
   ui.button.textContent='保管庫を確認しています…';
   try {
    if(ui.id.value.trim()!==clientId())throw new Error('接続設定を保存し、Microsoftアカウントへ接続してください。');
    const app=await getMsal();if(!account(app))throw new Error('Microsoftアカウントへの接続が必要です。');
    const startEpoch=tabLocks.epoch();
    const workerGeneration=await captureKeyGeneration();
    requireCurrentLockEpoch(startEpoch);
    const pass=ui.password.value;if([...pass].length<12)throw new Error('パスフレーズは12文字以上にしてください。');
    const candidate=new PayrollVault(payrollGraph());
    const connected=account(app)!;
    const scope=sessionScope(clientId(),connected);
    const authorized=captureOperationAuthorization();
    const stillCurrent=()=>authorized()&&msal===app&&account(app)?.homeAccountId===connected.homeAccountId&&ui.id.value.trim()===clientId()&&ui.password.value===pass;
    candidate.setNavigationScope(scope);
    clearTabUnlock(); // Remove keys from previous releases before unlocking.
    let unlocked=false;
    let recoveryApproved=false;
    try { unlocked=await candidate.unlock(pass,false); }
    catch(e) {
     if(e instanceof InterruptedRotationError){
      if(!await confirmOperation({title:'中断した鍵変更を復旧',details:['ほかのタブで変更処理が実行中でないことを確認してください。','変更開始から30分以上経過していれば、旧鍵で保管庫の変更ロックを復旧できます。'],tone:'warning',acceptLabel:'変更ロックを復旧'},stillCurrent)||!stillCurrent())throw e;
      const restored=await candidate.recoverInterruptedChange(pass);
      if(!restored)throw new Error('復旧する変更処理が見つかりません。再度開いてください。');
      unlocked=await candidate.unlock(pass,false);
     } else if(!(e instanceof EmptyPayrollIndexError))throw e;
     else {
     const ok=await confirmOperation({title:'空のPayroll索引を復旧',subject:'OneDriveの payroll/index.enc が0バイトです。',details:['Payrollフォルダーに他の保存データがないことを再確認し、空ファイルを別名で退避します。','新しい暗号化索引を作成します。ファイルは削除せず、Financeのデータにも触れません。'],tone:'warning',acceptLabel:'空の索引を復旧'},stillCurrent);
     if(!ok||!stillCurrent())throw new Error('空ファイルの復旧を中止しました。OneDriveは変更していません。');
     await candidate.graph.archiveEmptyIndex();
     recoveryApproved=true;
     }
    }
    if(!unlocked){
     if(!recoveryApproved){
      // A previously trusted browser must never create an empty replacement vault
      // merely because the current remote index is missing/inaccessible.
      let previousVault=false;
      try{previousVault=Boolean(await readRememberedBrowserKey(scope));}catch{ /* storage errors leave the existing password path available */ }
      if(previousVault)throw new Error('以前に記憶したPayroll保管庫の索引が見つかりません。空の保管庫は作成せず、OneDriveの接続先と保存状態を確認してください。');
      const who=account(app)?.username??'Microsoftアカウント';
      if(!await confirmOperation({title:'暗号化保管庫を作成',subject:`接続先：${who}`,details:['OneDriveにPayroll保管庫がありません。','新しい暗号化保管庫を作成します。接続先を確認してください。'],tone:'warning',acceptLabel:'保管庫を作成'},stillCurrent)||!stillCurrent())throw new Error('保管庫の新規作成を取り消しました。');
     }
     if(!stillCurrent())throw new Error('接続状態または入力内容が変更されました。');
     unlocked=await candidate.unlock(pass,true);
    }
    if(!unlocked)throw new Error('保管庫を解除できませんでした。');
    requireCurrentLockEpoch(startEpoch);
    const session=candidate.sessionKey();
    await rememberKey(scope,session.key,session.salt,workerGeneration);
    requireCurrentLockEpoch(startEpoch);
    if(!tabLocks.acceptUnlock(startEpoch))throw new Error('保管庫のロック状態が変更されました。再度開いてください。');
    // Permission is separate from the persisted key. Do not accidentally re-enable an old key.
    tabLocks.suspendPersistentAutoResume();
    let storageNotice='';
    let storedSuccessfully=false;
    if(ui.browser.checked){
     try {
      await rememberBrowserForEpoch(scope,session.key,session.salt,candidate.rememberedKeyGeneration(),startEpoch);
      if(!tabLocks.permitPersistentAutoResume(startEpoch))throw new Error('ロック状態が変更されました。');
      storedSuccessfully=true;storageNotice='このブラウザを記憶しました。';
     }catch{storageNotice='保管庫は開きましたが、このブラウザに鍵を保存できませんでした。';}
    }else{
     // An explicit "do not remember" choice revokes older durable consent.
     try {await forgetRememberedBrowserKey(scope);}catch{storageNotice='以前のブラウザ記憶を削除できませんでした。設定から解除してください。';}
    }
    requireCurrentLockEpoch(startEpoch);
    ui.password.value='';vault=candidate;window.removeEventListener('online',onOnline);ui.panel.remove();installHomeLock(scope);resolve(candidate);
    if(storageNotice){const status=createAppStatus(document.querySelector<HTMLElement>('.app-status'));if(storedSuccessfully)status.success(storageNotice);else status.error(storageNotice);}

   }catch(e){
    if(e instanceof MicrosoftSignInRequiredError||e instanceof MicrosoftTemporaryError){
     showAccount(ui,e instanceof MicrosoftSignInRequiredError?'reauth':'temporary');
     showGateError(ui.loginError,e.message);
    }else showGateError(ui.unlockError,e instanceof Error?e.message:'保管庫を開けませんでした。');
    ui.button.disabled=false;ui.button.textContent='保管庫を開く';
   }
  })();});
  ui.remembered.addEventListener('click',()=>{void(async()=>{
   if(ui.remembered.disabled)return;
   ui.remembered.disabled=true;clearGateError(ui.unlockError);
   try {
    const app=await getMsal(),user=account(app);if(!user)throw new Error('Microsoftアカウントへ接続してください。');
    const scope=sessionScope(clientId(),user),startEpoch=tabLocks.epoch();
    const workerGeneration=await captureKeyGeneration();
    requireCurrentLockEpoch(startEpoch);
    const stored=await readRememberedBrowserKey(scope);
    if(!stored)throw new Error('記憶した鍵がありません。パスフレーズを入力してください。');
    const candidate=new PayrollVault(payrollGraph());
    candidate.setNavigationScope(scope);
    try {
     await candidate.unlockWithKey(stored.key,stored.salt);
     if(candidate.rememberedKeyGeneration()!==stored.generation)throw new RememberedKeyMismatchError();
    }catch(error){
     if(error instanceof RememberedKeyMismatchError){
      // A mismatching remote index may itself be damaged. A user-visible
      // failure must not destroy a locally valid recovery key.
      tabLocks.suspendPersistentAutoResume();
      try{await clearDisplayCacheForScope(scope);}catch{/* Automatic access is already suspended. */}
     }
     throw error;
    }
    requireCurrentLockEpoch(startEpoch);
    const session=candidate.sessionKey();await rememberKey(scope,session.key,session.salt,workerGeneration);
    requireCurrentLockEpoch(startEpoch);
    if(!tabLocks.acceptUnlock(startEpoch))throw new Error('保管庫のロック状態が変更されました。');
    const automaticAllowed=tabLocks.permitPersistentAutoResume(startEpoch);
    vault=candidate;window.removeEventListener('online',onOnline);ui.panel.remove();installHomeLock(scope);resolve(candidate);
    if(!automaticAllowed)createAppStatus(document.querySelector<HTMLElement>('.app-status')).error('鍵は利用できましたが、自動解除の許可を保存できませんでした。');
   }catch(error){
    if(error instanceof MicrosoftSignInRequiredError||error instanceof MicrosoftTemporaryError){
     showAccount(ui,error instanceof MicrosoftSignInRequiredError?'reauth':'temporary');
     showGateError(ui.loginError,error.message);
    }else showGateError(ui.unlockError,error instanceof Error?error.message:'鍵で開けませんでした。');
   }
   finally{ui.remembered.disabled=false;}
  })();});
 });
 if(hasClientId) {
  showAccount(ui,'checking');
  const currentCheck=++checkVersion;
  const active=()=>allowCheckUpdate(currentCheck);
  checkSlowTimer=setTimeout(()=>{
   if(active()&&!ui.checking.hidden){
    ui.checkMessage.textContent='Microsoftの応答に時間がかかっています。';ui.retry.hidden=false;ui.reload.hidden=false;
   }
  },7000);
  // Reuse the completed authentication check from the same unlock attempt.
  const connection=checked
   ?checked.current()?(checked.app?Promise.resolve(checked.app):Promise.reject(checked.error)):Promise.reject(new MicrosoftSignInRequiredError())
   :getMsal();
  void connection.then(async app=>{
   if(!active())return;
   if(checked&&!checked.current())throw new MicrosoftSignInRequiredError();
   const user=account(app);
   if(!user){
    const error=checked?.error??(offline()?new MicrosoftTemporaryError('ネットワークに接続されていません。','network'):new MicrosoftSignInRequiredError());
    await recoverMicrosoftRead(error,()=>active()&&(canStartupReconnect?.()??true)&&ui.id.value.trim()===clientId());
    if(active()){
     const pinned=Boolean(previousAccountId(clientId()));
     showAccount(ui,pinned?(error instanceof MicrosoftTemporaryError?'temporary':'reauth'):'disconnected');
     if(pinned)showGateError(ui.loginError,microsoftDiagnostic(error,offline()).message);
    }
    return;
   }
   try{
    if(checked?.error)throw checked.error;
    if(!checked)await token();
    if(!active())return;
    showAccount(ui,'connected');void showRememberedOption(ui);ui.password.focus();
   }catch(error){
    if(!active())return;
    await recoverMicrosoftRead(error,()=>active()&&(canStartupReconnect?.()??true)&&ui.id.value.trim()===clientId());
    if(!active())return;
    showAccount(ui,error instanceof MicrosoftSignInRequiredError?'reauth':'temporary');
    showGateError(ui.loginError,microsoftDiagnostic(error,offline()).message);
   }
  }).catch(e=>{
   if(!active())return;
   showAccount(ui,e instanceof MicrosoftSignInRequiredError?'reauth':e instanceof MicrosoftTemporaryError?'temporary':'error');showGateError(ui.loginError,microsoftDiagnostic(e,offline()).message);
  }).finally(()=>{
   if(active()&&checkSlowTimer!==undefined){clearTimeout(checkSlowTimer);checkSlowTimer=undefined;}
  });
 }
 return ready;
}
/** A lock action is available on the home page without adding clutter to each subpage. */
function installHomeLock(scope:string):void {
 const authorized=captureOperationAuthorization();
 const opened=vault;
 opened?.setDisplayCacheCapture((salt,generation)=>captureDisplayCachePublisher(scope,salt,generation,()=>{
  const user=msal&&account(msal);
  return authorized()&&tabLocks.canAutoResumePersistent()&&opened===vault&&opened.isUnlocked()&&Boolean(user&&sessionScope(clientId(),user)===scope&&previousAccountId(clientId())===user.homeAccountId);
 }));
 activateNotificationHistory(()=>authorized()&&Boolean(vault?.isUnlocked()&&msal&&account(msal)&&sessionScope(clientId(),account(msal)!)===scope));
 installVaultLockButton();
}
function installVaultLockButton():void {
 const footerActions=document.querySelector<HTMLElement>('.site-footer__actions');
 if(!footerActions||footerActions.querySelector('#payroll-cloud-lock'))return;
 const button=document.createElement('button');button.id='payroll-cloud-lock';
 button.type='button';button.className='payroll-cloud-lock site-footer__button';button.textContent='保管庫をロック';
 button.title='開いているすべてのPayrollタブをロックします';
 button.addEventListener('click',()=>{void(async()=>{
  button.disabled=true;
  tabLocks.broadcast();
  clearTabUnlock();invalidateAuthSession();
  vault?.lock();vault=undefined;unlocking=undefined;backgroundUnlocking=undefined;
  tokenCache=undefined;tokenPending=undefined;
  document.documentElement.style.visibility='hidden';
  try{await clearAllKeys();}finally{window.location.reload();}
 })();});
 footerActions.append(button);
}

/** ページ移動時は同じMicrosoftアカウントとSharedWorkerのメモリ鍵を照合。
 * 別途明示的に記憶したブラウザ鍵以外は永続化しない。 */
async function resumeOrPrompt(allowPrompt=true,canStartupReconnect?:()=>boolean):Promise<PayrollVault> {
 const id=clientId();
 const reportResume=(route:'shared-worker'|'remembered-browser'):void=>{
  try{if(sessionStorage.getItem('payroll-perf-diagnostics')==='1')console.info(`[Payroll startup] key-source=${route}`);}catch{/* optional diagnostics only */}
 };
 clearTabUnlock();
 const startEpoch=tabLocks.epoch();
 const workerGeneration=await measureAuth('worker-key-generation',()=>captureKeyGeneration());
 let checked:GateCheck|undefined;
 let indexReadFailure:VaultIndexReadError|undefined;
 let resumeFailure:unknown;
 if(validId(id)) {
  try {
   const authorized=captureOperationAuthorization();
   let app:Msal;
   try{app=await getMsal();}catch(error){checked={error,current:authorized};throw error;}
   const user=account(app);
   checked={app,current:()=>authorized()&&msal===app&&account(app)?.homeAccountId===user?.homeAccountId};
   if(!user&&previousAccountId(id)){
    checked.error=offline()?new MicrosoftTemporaryError('ネットワークに接続されていません。','network'):new MicrosoftSignInRequiredError();
    throw checked.error;
   }
   if(user) {
    // Before restoring a memory or remembered key, validate MSAL identity.
    // Silent acquisition first; a pinned session can recover automatically on failure.
    try{await token();}catch(error){checked.error=error;throw error;}
    const scope=sessionScope(id,user);
    // The discontinued tab storage is never read; expire all old raw-key records.
    clearTabUnlock();
    const eligible=tabLocks.canResume();
    const session=eligible?await measureAuth('worker-key-restore',()=>restoredKey(scope,workerGeneration)):null;
    if(session) {
     try {
      const candidate=new PayrollVault(payrollGraph());
      candidate.setNavigationScope(scope);
      await measureAuth('vault-unlock',()=>candidate.unlockWithKey(session.key,session.salt));
      requireCurrentLockEpoch(startEpoch);
      if(!tabLocks.acceptUnlock(startEpoch))throw new Error('別のタブで保管庫がロックされました。');
      vault=candidate;
      await measureAuth('worker-key-save',()=>rememberKey(scope,session.key,session.salt,workerGeneration));
      requireCurrentLockEpoch(startEpoch);
      installHomeLock(scope);reportResume('shared-worker');
      return candidate;
     } catch(error) {
      if(!tabLocks.check())throw error;
      resumeFailure=error;
      if(error instanceof VaultIndexReadError)indexReadFailure=error;
      // A remote index parse/decrypt failure is not evidence that the
      // in-memory key is invalid. Do not clear an otherwise valid key.
      // The current navigation still falls back to explicit unlock.
     }
    }
    // Only a separately approved, per-browser CryptoKey may unlock across restarts.
    // The live vault still requires the current OneDrive index, even with cached display.
    if(!indexReadFailure&&tabLocks.canAutoResumePersistent()){
     try {
      const stored=await readRememberedBrowserKey(scope);
      if(stored){
       const candidate=new PayrollVault(payrollGraph());
       candidate.setNavigationScope(scope);
       try {
        await measureAuth('vault-unlock',()=>candidate.unlockWithKey(stored.key,stored.salt));
        if(candidate.rememberedKeyGeneration()!==stored.generation)throw new RememberedKeyMismatchError();
       }catch(error){
        if(error instanceof RememberedKeyMismatchError){
         // Suspend repeated automatic attempts but preserve the browser key;
         // a corrupt index and a genuinely rotated key are indistinguishable.
         tabLocks.suspendPersistentAutoResume();
         try{await clearDisplayCacheForScope(scope);}catch{/* Automatic access is already suspended. */}
        }
        throw error;
       }
       requireCurrentLockEpoch(startEpoch);
       const session=candidate.sessionKey();
       await measureAuth('worker-key-save',()=>rememberKey(scope,session.key,session.salt,workerGeneration));
       requireCurrentLockEpoch(startEpoch);
       if(!tabLocks.acceptUnlock(startEpoch))throw new Error('ロック状態が変更されました。');
       vault=candidate;installHomeLock(scope);reportResume('remembered-browser');return candidate;
      }
      // Browser storage was evicted or the local key was corrupt. No automatic retry.
      tabLocks.suspendPersistentAutoResume();
     }catch(error){
      resumeFailure=error;
      if(error instanceof VaultIndexReadError)indexReadFailure=error;
      /* Graph/MSAL/IndexedDB temporary errors must not erase a valid saved key. */
     }
    }
   }
  }catch(error) { resumeFailure=error; /* Microsoft認証が必要ならモーダルで案内する */ }
 }
 // Both cache-backed and ordinary startup use the same bounded recovery.
 // Missing keys, explicit locks and other vault failures are not OAuth errors.
 if(resumeFailure){
  await recoverMicrosoftRead(resumeFailure,canStartupReconnect);
  if(checked&&isCachedDisplayReauth(resumeFailure)&&!isCachedDisplayRevoked(resumeFailure))checked.error=resumeFailure;
 }
 if(indexReadFailure&&!allowPrompt)throw indexReadFailure;
 if(!allowPrompt)throw resumeFailure??new Error('保管庫を開くには暗号鍵の確認が必要です。');
 return beginUnlock(canStartupReconnect,checked);
}
/** An asynchronous confirmation must not authorize an operation after an account or lock change. */
export function captureOperationAuthorization():()=>boolean {
 const startEpoch=tabLocks.epoch(),identity=authEpoch(),id=clientId();
 return ()=>tabLocks.check()&&tabLocks.epoch()===startEpoch&&authEpoch()===identity&&clientId()===id;
}
/** A PDF may leave the opener only while the exact unlocked vault and lock
 * generation from the initiating click are still current. This guard runs
 * synchronously again after the awaited original download/verification.
 * Nothing sensitive is serialized or sent to the viewer by this guard. */
export function capturePdfHandoffAuthorization():()=>boolean {
 const sourceVault=vault;
 const startEpoch=tabLocks.epoch();
 return ()=>Boolean(sourceVault && sourceVault===vault && sourceVault.isUnlocked() &&
  tabLocks.check() && tabLocks.epoch()===startEpoch);
}

export async function cloudVault(onConnectStart?:()=>void,canStartupReconnect?:()=>boolean):Promise<PayrollVault> {
 if(typeof window!=='undefined'&&window.top!==window.self)throw new Error('埋め込まれたページでは保管庫を開けません。');
 if(!tabLocks.check())throw new Error('別のタブで保管庫がロックされました。再度開いてください。');
 if(vault?.isUnlocked()){
  if(msal){const user=account(msal);if(user)installHomeLock(sessionScope(clientId(),user));}
  return vault;
 }
 onConnectStart?.();
 // A silent probe cannot satisfy an interactive request if it fails.
 let failedIndexRead=false;
 let failedAuth:GateCheck|undefined;
 if(backgroundUnlocking){
  const probe=backgroundUnlocking,authorized=captureOperationAuthorization();
  try{await probe;}catch(error){
   failedIndexRead=error instanceof VaultIndexReadError;
   if(error instanceof MicrosoftSignInRequiredError||error instanceof MicrosoftTemporaryError){
    const app=msal,user=app&&account(app);
    failedAuth={app,error,current:()=>authorized()&&msal===app&&(!app||account(app)?.homeAccountId===user?.homeAccountId)};
   }
  }
  if(!authorized())throw new Error('別のタブで保管庫がロックされました。');
  if(vault?.isUnlocked())return vault;
 }
 if(!unlocking)unlocking=failedIndexRead?beginUnlock():failedAuth?beginUnlock(canStartupReconnect,failedAuth):resumeOrPrompt(true,canStartupReconnect);
 const operation=unlocking;
 try{return await operation;}finally{if(unlocking===operation)unlocking=undefined;}
}


/** Background directory loading can reuse an authorized session and bounded recovery, without opening the unlock gate. */
export async function tryResumeCloudVault():Promise<PayrollVault|undefined>{
 if(typeof window!=='undefined'&&window.top!==window.self)return undefined;
 if(!tabLocks.check())return undefined;
 if(vault?.isUnlocked())return vault;
 if(backgroundUnlocking){try{return await backgroundUnlocking;}catch{return undefined;}}
 if(unlocking||!validId(clientId()))return undefined;
 const pendingResume=resumeOrPrompt(false);unlocking=pendingResume;backgroundUnlocking=pendingResume;
 try{return await pendingResume;}catch{return undefined;}
 finally{if(unlocking===pendingResume)unlocking=undefined;if(backgroundUnlocking===pendingResume)backgroundUnlocking=undefined;}
}

/** Local consent and pinned identity are sufficient for DISPLAY, not for Graph. */
export interface CachedDashboardAccess {
 snapshot:DisplayCacheSnapshot;
 assertLive:(vault:PayrollVault)=>void;
 current:()=>boolean;
 revoke:()=>void;
}
export async function readCachedDashboard():Promise<CachedDashboardAccess|null>{
 if(typeof window==='undefined'||window.top!==window.self)return null;
 const id=clientId(),pinned=previousAccountId(id),authorized=captureOperationAuthorization();
 if(!validId(id)||!pinned)return null;
 const scope=sessionScope(id,{homeAccountId:pinned});
 const current=()=>{
  if(!authorized()||!tabLocks.canAutoResumePersistent()||previousAccountId(id)!==pinned)return false;
  try{
   const raw=sessionStorage.getItem(REDIRECT_INTENT_PREFIX+id);
   if(raw===null)return true;
   // While this document initiates a same-account recovery, its authorized
   // view remains visible. A returned/new document must validate MSAL first.
   const intent=JSON.parse(raw) as PayrollRedirectIntent;
   return Boolean(automaticReconnect&&intent.mode==='reconnect'&&intent.expectedAccountId===pinned);
  }catch{return false;}
 };
 // An OAuth return must validate the pinned account before restoring its cache.
 // Ordinary startup still displays the local cache without waiting for MSAL.
 try{if(sessionStorage.getItem(REDIRECT_INTENT_PREFIX+id)!==null)await getMsal();}catch{return null;}
 if(!current())return null;
 const opened=await openDisplayCache(scope,current);
 if(!opened?.snapshot||!current())return null;
 installVaultLockButton();
 return {snapshot:opened.snapshot,current,assertLive:live=>{
  const user=msal&&account(msal);
  if(!current()||!user||msalClientId!==id||sessionScope(id,user)!==scope||live!==vault||!live.isUnlocked())throw new MicrosoftAccountMismatchError();
  if(live.sessionKey().salt!==opened.lease.remembered.salt||live.rememberedKeyGeneration()!==opened.lease.remembered.generation)throw new RememberedKeyMismatchError();
 },revoke:()=>{
  if(!authorized()||previousAccountId(id)!==pinned)return;
  tabLocks.suspendPersistentAutoResume();
  void clearDisplayCacheForScope(scope).catch(()=>{});
 }};
}
/** A displayed cache never opens the unlock gate, but safe authentication recovery is shared. */
export async function cloudVaultForDisplaySync():Promise<PayrollVault>{
 if(offline())throw new MicrosoftTemporaryError('ネットワークに接続されていません。','network');
 if(typeof window!=='undefined'&&window.top!==window.self||!tabLocks.check())throw new MicrosoftSignInRequiredError();
 if(vault?.isUnlocked())return vault;
 if(unlocking)return unlocking;
 const operation=resumeOrPrompt(false);unlocking=operation;backgroundUnlocking=operation;
 try{return await operation;}finally{if(unlocking===operation)unlocking=undefined;if(backgroundUnlocking===operation)backgroundUnlocking=undefined;}
}
/** Retire a verified-revoked live vault as well as its local display permission. */
export function revokeDashboardAccess():void {
 const id=clientId(),pinned=previousAccountId(id);
 tabLocks.broadcast(true);
 vault?.lock();vault=undefined;invalidateAuthSession();
 if(pinned){const scope=sessionScope(id,{homeAccountId:pinned});void clearDisplayCacheForScope(scope).catch(()=>{});void clearKey(scope).catch(()=>{});}
}
/** A verified access denial or mismatched key is different from an expired token. */
export function isCachedDisplayRevoked(error:unknown):boolean {
 for(let depth=0;depth<6&&error instanceof Error;depth++,error=error.cause){
  if(error instanceof RememberedKeyMismatchError||error instanceof GraphError&&error.status===403||error instanceof MicrosoftAccountMismatchError)return true;
 }
 return false;
}
export function isCachedDisplayReauth(error:unknown):boolean {
 for(let depth=0;depth<6&&error instanceof Error;depth++,error=error.cause){
  if(error instanceof MicrosoftSignInRequiredError||error instanceof MicrosoftTemporaryError&&['timeout','other'].includes(error.reason)||error instanceof GraphError&&error.status===401)return true;
 }
 return false;
}
/** Inspect the current Microsoft account's browser key without reading payroll data. */
export async function currentBrowserRememberState():Promise<'saved'|'missing'|'unavailable'>{
 try {
  const app=await getMsal(),user=account(app);if(!user)return 'unavailable';
  return await readRememberedBrowserKey(sessionScope(clientId(),user))?'saved':'missing';
 }catch{return 'unavailable';}
}
/** Registration from settings requires an unlocked session and rechecks the live index. */
export async function rememberCurrentBrowser():Promise<void>{
 const app=await getMsal(),user=account(app);if(!user)throw new Error('Microsoftへ接続してください。');
 const startEpoch=tabLocks.epoch(),scope=sessionScope(clientId(),user);
 const opened=vault;
 if(!opened?.isUnlocked())throw new Error('保管庫をパスフレーズで開いてから登録してください。');
 const session=opened.sessionKey();
 const verified=new PayrollVault(payrollGraph());
 await verified.unlockWithKey(session.key,session.salt);
 requireCurrentLockEpoch(startEpoch);
 await rememberBrowserForEpoch(scope,session.key,session.salt,verified.rememberedKeyGeneration(),startEpoch);
 if(!tabLocks.permitPersistentAutoResume(startEpoch))throw new Error('ロック状態が変更されました。');
}
/** Forget locally, then explicitly lock every tab; no SharedWorker/tab-cache bypass. */
export async function forgetCurrentBrowser():Promise<void>{
 const app=await getMsal(),user=account(app);if(!user)throw new Error('Microsoftへ接続してください。');
 await forgetRememberedBrowserKey(sessionScope(clientId(),user));
 tabLocks.broadcast();clearTabUnlock();invalidateAuthSession();
 vault?.lock();vault=undefined;unlocking=undefined;backgroundUnlocking=undefined;
 tokenCache=undefined;tokenPending=undefined;
 if(typeof document!=='undefined')document.documentElement.style.visibility='hidden';
 try{await clearAllKeys();}catch{ /* Global lock epoch still blocks key reuse. */ }
}

/** 保管庫の鍵切替後、古いタブ鍵とSharedWorker鍵を無効化して新鍵に差し替える。 */
export async function refreshSessionAfterKeyRotation():Promise<'updated'|'not-registered'|'storage-warning'> {
 const app=await getMsal(),user=account(app);
 if(!user)throw new Error('Microsoft接続を確認できません。変更後の新しいパスフレーズで入り直してください。');
 const id=clientId(),scope=sessionScope(id,user),startEpoch=tabLocks.epoch(),startAuth=authEpoch();
 const opened=vault;
 if(!opened?.isUnlocked())throw new Error('鍵変更後の保管庫を確認できません。');
 const session=opened.sessionKey();
 let existed=false,storageFailure=false;
 try{existed=Boolean(await readRememberedBrowserKey(scope));}catch{storageFailure=true;}
 requireCurrentLockEpoch(startEpoch);
 if(vault!==opened||clientId()!==id||authEpoch()!==startAuth||account(app)?.homeAccountId!==user.homeAccountId)throw new MicrosoftSignInRequiredError();
 tabLocks.broadcast(true);
 const rotationEpoch=tabLocks.epoch();
 resetNotificationHistory();
 clearTabUnlock();clearNavigationSnapshot();
 opened.lock();vault=undefined;unlocking=undefined;backgroundUnlocking=undefined;
 await clearAllKeys();
 requireCurrentLockEpoch(rotationEpoch);
 if(clientId()!==id||authEpoch()!==startAuth||account(app)?.homeAccountId!==user.homeAccountId)throw new MicrosoftSignInRequiredError();
 const workerGeneration=await captureKeyGeneration();
 requireCurrentLockEpoch(rotationEpoch);
 const replacement=new PayrollVault(payrollGraph());
 replacement.setNavigationScope(scope);
 await replacement.unlockWithKey(session.key,session.salt);
 requireCurrentLockEpoch(rotationEpoch);
 vault=replacement;
 {
  await rememberKey(scope,session.key,session.salt,workerGeneration);
  requireCurrentLockEpoch(rotationEpoch);
  if(existed){
   try {
    await rememberBrowserForEpoch(scope,session.key,session.salt,vault.rememberedKeyGeneration(),rotationEpoch);
    if(!tabLocks.permitPersistentAutoResume(rotationEpoch))throw new Error('ロック状態が変更されました。');
   }catch{
    storageFailure=true;
    try{await forgetRememberedBrowserKey(scope);}catch{}
   }
  }else if(storageFailure){
   // Failure to inspect the old key: attempt deletion after a confirmed rotation.
   try{await forgetRememberedBrowserKey(scope);}catch{}
  }
 }
 installHomeLock(scope);
 return storageFailure?'storage-warning':existed?'updated':'not-registered';
}

/** Settings page can inspect MSAL account selection without unlocking salary data. */
export async function cloudConnectionState():Promise<{clientId:string;user:string|null;status:MicrosoftConnectionStatus;error?:string;diagnosticCode?:string}> {
 const id=clientId();
 if(!validId(id))return {clientId:id,user:null,status:'disconnected'};
 try{
  const app=await getMsal(),user=account(app),label=user?.username??(user?'Microsoftアカウント':null);
  if(!user){
   if(!previousAccountId(id))return {clientId:id,user:null,status:'disconnected'};
   const error=offline()?new MicrosoftTemporaryError('ネットワークに接続されていません。','network'):new MicrosoftSignInRequiredError();
   await recoverMicrosoftRead(error);
   const diagnostic=microsoftDiagnostic(error,offline());
   return {clientId:id,user:null,status:offline()?'temporary':'reauth',error:diagnostic.message,diagnosticCode:diagnostic.code};
  }
  try {await token();return {clientId:id,user:label,status:'connected'};}
  catch(error){
   await recoverMicrosoftRead(error);
   const diagnostic=microsoftDiagnostic(error,offline());
   const status=error instanceof MicrosoftSignInRequiredError?'reauth':'temporary';
   return {clientId:id,user:label,status,error:diagnostic.message,diagnosticCode:diagnostic.code};
  }
 }catch(error){
  const diagnostic=microsoftDiagnostic(error,offline());
  return {clientId:id,user:null,status:error instanceof MicrosoftSignInRequiredError?'reauth':'temporary',error:diagnostic.message,diagnosticCode:diagnostic.code};
 }
}
/** Client ID is public configuration, not a credential. Other settings are never overwritten. */
export async function saveCloudClientId(input:string):Promise<'unchanged'|'changed'> {
 const id=input.trim();if(!validId(id))throw new Error('Client IDはUUID形式で指定してください。');
 if(id===clientId())return 'unchanged';
 const oldId=clientId(),oldAccount=previousAccountId(oldId);
 tabLocks.broadcast(true);clearTabUnlock();invalidateAuthSession();
 vault?.lock();vault=undefined;unlocking=undefined;backgroundUnlocking=undefined;
 tokenCache=undefined;tokenPending=undefined;msal=undefined;msalClientId=undefined;pending=undefined;
 const changedEpoch=tabLocks.epoch();
 if(oldAccount)try{await clearDisplayCacheForScope(`${oldId}:${oldAccount}`);}catch{/* Permission and epoch were revoked first. */}
 await clearAllKeys();
 requireCurrentLockEpoch(changedEpoch);
 localStorage.setItem(CLIENT_KEY,id);
 return 'changed';
}
/** Explicit switch/login button. OAuth tokens remain exclusively under MSAL. */
export async function chooseMicrosoftAccount():Promise<void> {
 const app=await getMsal();
 const oldId=clientId(),oldAccount=previousAccountId(oldId);
 // Mask all decrypted UI before starting any redirect or awaiting a worker lock.
 if(typeof document!=='undefined')document.documentElement.style.visibility='hidden';
 tabLocks.broadcast(true);clearTabUnlock();invalidateAuthSession();vault?.lock();vault=undefined;unlocking=undefined;backgroundUnlocking=undefined;
 tokenCache=undefined;tokenPending=undefined;
 try{
  if(oldAccount)try{await clearDisplayCacheForScope(`${oldId}:${oldAccount}`);}catch{/* Permission and epoch were revoked first. */}
  await clearAllKeys();
  stageRedirectIntent(clientId(),{mode:'switch'});
  await app.loginRedirect({scopes:SCOPES,prompt:'select_account'});
 }catch(error){
  clearRedirectIntent(clientId());
  if(typeof window!=='undefined')window.location.reload();
  throw error;
 }
}

/** Exact SPA redirect URI shown so the user can register the single expected URL. */
export function cloudRedirectUri():string{return redirectUri();}

/** Explicit Payroll sign-out. Revoke access synchronously and clear both local
 * key stores before attempting any asynchronous Microsoft/MSAL operation.
 * If either store cannot confirm erasure, stay locked and do not redirect. */
export async function signOutMicrosoftAccount(onRedirectReady?:()=>void):Promise<void> {
 await signOutLocallyFirst({
  lockImmediately:()=>{
   // Mask salary data and broadcast the lock before even initializing MSAL.
   if(typeof document!=='undefined')document.documentElement.style.visibility='hidden';
   tabLocks.broadcast();
   clearTabUnlock();invalidateAuthSession();clearNavigationSnapshot();
   vault?.lock();vault=undefined;unlocking=undefined;backgroundUnlocking=undefined;
   tokenCache=undefined;tokenPending=undefined;mustRefreshToken=false;
   try{localStorage.removeItem(rememberedAccountKey(clientId()));}catch{}
  },
  clearSharedWorkerKeys:()=>clearAllKeys(),
  clearRememberedBrowserKeys:()=>forgetAllRememberedBrowserKeys(),
  logoutMicrosoft:async()=>{
   const app=await getMsal();
   // getMsal may pin an account during initialization: remove that pin as well.
   try{localStorage.removeItem(rememberedAccountKey(clientId()));}catch{}
   // Disable the edit-page navigation warning only after local keys are erased.
   onRedirectReady?.();
   await app.logoutRedirect({postLogoutRedirectUri:new URL('./',import.meta.url).href});
  },
 });
}
