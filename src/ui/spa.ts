import {pendingReconnectView} from '../cloud/auth';
import {createAppStatus,disposeAppStatuses} from './appStatus';
import {activateScreenLocation,navigationLocation,readNavigationParams} from './navigationParams';
// esbuild embeds these reviewed local files as text. No runtime HTML request is
// necessary; only the canonical application HTML is published.
import mainHtml from '../../public/index.html';
import uploadHtml from '../../public/upload/index.html';
import editHtml from '../../public/edit/index.html';
import backupHtml from '../../public/backup/index.html';
import yearEndHtml from '../../public/year-end-assist/index.html';
// Screen-specific CSS is part of the same build as the screen templates.
// Common styles still live in the original persistent head. No CSS fetch
// or stylesheet load-event timeout can prevent opening an editor.
import dashboardCss from '../../public/styles/dashboard.css';
import uploadCss from '../../public/styles/upload.css';
import vaultCss from '../../public/styles/vault.css';
import yearEndCss from '../../public/styles/year-end-assist.css';
/** Same-document screen lifecycle; all screens share the canonical entry. */
export type PayrollPage='main'|'upload'|'edit'|'backup'|'year-end-assist';
const pages:readonly PayrollPage[]=['main','upload','edit','backup','year-end-assist'];
function routeUrl(root:URL,page:PayrollPage):URL{
 const url=new URL('index.html',root);
 if(page!=='main')url.searchParams.set('screen',page);
 return url;
}
export function payrollRoute(root:URL,url:URL):PayrollPage|undefined{
 if(root.origin!==url.origin||!(url.pathname===root.pathname||url.pathname===new URL('index.html',root).pathname))return undefined;
 const screens=url.searchParams.getAll('screen');
 if(!screens.length)return 'main';
 return screens.length===1&&pages.includes(screens[0] as PayrollPage)?screens[0] as PayrollPage:undefined;
}
const routeKeys:Partial<Record<PayrollPage,readonly string[]>>={main:['mode','year','fy','bonus','forecast','kind'],edit:['id','mode','year','fy','hintYear','bonus','forecast','kind']};
export function screenRouteUrl(root:URL,url:URL):URL|undefined{
 const page=payrollRoute(root,url);if(!page)return undefined;
 const clean=routeUrl(root,page),keys=routeKeys[page]??[];
 for(const key of keys){for(const value of url.searchParams.getAll(key))if(value.length<=32)clean.searchParams.append(key,value);}
 const fragment=new URLSearchParams(url.hash.slice(1)),safe=new URLSearchParams();
 for(const key of keys)for(const value of fragment.getAll(key))if(value.length<=32)safe.append(key,value);
 clean.hash=page==='backup'&&['#employers','#auth','#backup','#maintenance','#notifications'].includes(url.hash)?url.hash:safe.toString();
 return clean;
}
export function screenHistoryRoute(root:URL,visible:URL,state:unknown):URL|undefined{
 if(visible.href!==routeUrl(root,'main').href||!state||typeof state!=='object')return undefined;
 const raw=(state as {payrollRoute?:unknown}).payrollRoute;
 if(typeof raw!=='string'||raw.length>2048||!raw.startsWith('/')||raw.startsWith('//'))return undefined;
 return screenRouteUrl(root,new URL(raw,root));
}
/** Home presentation state is part of the existing route history, not a data cache. */
export function homeRouteFor(root:URL,current:URL,previous?:URL):URL{
 const page=payrollRoute(root,current),home=routeUrl(root,'main');
 if(page==='main')return screenRouteUrl(root,current)!;
 if(page==='edit'){
  const params=readNavigationParams(current,routeKeys.main!);
  if(params.size){home.hash=params.toString();return screenRouteUrl(root,home)!;}
 }
 return previous??home;
}
function rememberedHome(root:URL,state:unknown):URL|undefined{
 if(!state||typeof state!=='object')return undefined;
 const raw=(state as {payrollHomeRoute?:unknown}).payrollHomeRoute;
 if(typeof raw!=='string'||raw.length>2048||!raw.startsWith('/')||raw.startsWith('//'))return undefined;
 const url=screenRouteUrl(root,new URL(raw,root));
 return url&&payrollRoute(root,url)==='main'?url:undefined;
}
export class ScreenScope {
 private controller=new AbortController();
 private exits:Array<()=>void>=[];
 private guards:Array<(event:Event)=>void>=[];
 private blocked:()=>boolean=()=>false;
 private disabledNavigation=new Set<HTMLButtonElement>();
 get signal(){return this.controller.signal;}
 get active(){return !this.signal.aborted;}
 on(target:Window,type:'storage',listener:(event:StorageEvent)=>void,options?:boolean|AddEventListenerOptions):void;
 on(target:Window,type:'pageshow'|'pagehide',listener:(event:PageTransitionEvent)=>void,options?:boolean|AddEventListenerOptions):void;
 on(target:Window,type:'beforeunload',listener:(event:BeforeUnloadEvent)=>void,options?:boolean|AddEventListenerOptions):void;
 on<K extends keyof WindowEventMap>(target:Window,type:K,listener:(event:WindowEventMap[K])=>void,options?:boolean|AddEventListenerOptions):void;
 on<K extends keyof DocumentEventMap>(target:Document,type:K,listener:(event:DocumentEventMap[K])=>void,options?:boolean|AddEventListenerOptions):void;
 on(target:EventTarget,type:string,listener:(event:any)=>void,options?:boolean|AddEventListenerOptions):void;
 on(target:EventTarget,type:string,listener:(event:any)=>void,options: boolean|AddEventListenerOptions={}):void{
  if(type==='beforeunload')this.guards.push(listener);
  if(type==='pagehide')this.exits.push(()=>listener(new Event('pagehide')));
  target.addEventListener(type,listener,{...(typeof options==='boolean'?{capture:options}:options),signal:this.signal});
 }
 onExit(callback:()=>void){this.exits.push(callback);}
 blockWhile(check:()=>boolean){this.blocked=check;this.syncNavigation();}
 /** Use the same busy predicate as canLeave; do not disable unrelated controls
  * or bypass the native unsaved-change confirmation. */
 syncNavigation(){
  if(!this.active)return;
  if(!this.blocked()){this.restoreNavigation();return;}
  for(const button of Array.from(document.querySelectorAll<HTMLButtonElement>('.app-shell button[data-payroll-screen]'))){
   if(!button.disabled){button.disabled=true;this.disabledNavigation.add(button);}
  }
 }
 private restoreNavigation(){
  for(const button of this.disabledNavigation)button.disabled=false;
  this.disabledNavigation.clear();
 }
 canLeave():boolean{
  if(this.blocked()||document.querySelector('dialog[open],#payroll-cloud-gate'))return false;
  const event=new Event('beforeunload',{cancelable:true});
  for(const guard of this.guards)guard(event);
  return !event.defaultPrevented||window.confirm('保存していない変更があります。変更を破棄して移動しますか？');
 }
 close(){
  if(!this.active)return;
  this.controller.abort();
  this.restoreNavigation();
  for(const exit of this.exits.splice(0))exit();
  this.guards.length=0;
 }
}
type Mount=(scope:ScreenScope)=>void;
const mounts=new Map<PayrollPage,Mount>();
const templates=new Map<PayrollPage,Document>();
let homeFooter:HTMLElement|undefined;
const screenHtml:Record<PayrollPage,string>={main:mainHtml,upload:uploadHtml,edit:editHtml,backup:backupHtml,'year-end-assist':yearEndHtml};
function screenTemplate(page:PayrollPage):Document{
 let template=templates.get(page);
 if(!template){
  template=new DOMParser().parseFromString(screenHtml[page],'text/html');
  // The static notice belongs to the initial document, not an SPA template.
  template.getElementById('payroll-startup-status')?.remove();
  if(!template.body.querySelector('.app-shell > .site-header')||!template.body.querySelector('.app-shell > main'))throw Error('画面の構成が不正です。');
  templates.set(page,template);
 }
 return template;
}
/** Only replace the screen-owned nodes. The real body, app shell and header
 * never leave the document. Inactive forms are detached to avoid duplicate IDs. */
function replaceScreen(body:HTMLElement,incoming:HTMLElement,page:PayrollPage):void{
 const shell=body.querySelector<HTMLElement>(':scope > .app-shell');
 const nextShell=incoming.querySelector<HTMLElement>(':scope > .app-shell');
 const header=shell?.querySelector<HTMLElement>(':scope > .site-header');
 const nextHeader=nextShell?.querySelector<HTMLElement>(':scope > .site-header');
 const main=nextShell?.querySelector(':scope > main');
 if(!shell||!nextShell||!header||!nextHeader||!main)throw Error('共通画面の構成が不正です。');
 for(const button of Array.from(header.querySelectorAll<HTMLButtonElement>('.site-nav button[data-payroll-screen]'))){
  if(button.dataset.payrollScreen===page)button.setAttribute('aria-current','page');
  else button.removeAttribute('aria-current');
 }
 // Keep the existing footer node, including its layout inside the home main.
 // Its screen-specific controls must be rebuilt, not carry old callbacks.
 const previousFooter=shell.querySelector<HTMLElement>('.site-footer');
 if(previousFooter){homeFooter=previousFooter;homeFooter.querySelector('.site-footer__actions')?.replaceChildren();homeFooter.remove();}
 const nextFooter=nextShell.querySelector<HTMLElement>('.site-footer');
 if(nextFooter&&homeFooter)nextFooter.replaceWith(homeFooter);
 for(const child of Array.from(shell.children))if(child!==header)child.remove();
 for(const child of Array.from(nextShell.children))if(child!==nextHeader)shell.append(child);
 for(const child of Array.from(body.children))if(child!==shell)child.remove();
 let afterShell=false;
 for(const child of Array.from(incoming.children)){
  if(child===nextShell){afterShell=true;continue;}
  if(afterShell)body.append(child);else body.insertBefore(child,shell);
 }
 body.className=incoming.className;
}
let router:Router|undefined;
// Root-level entry files and shared chunks are emitted beside index.html.
const appRoot=()=>new URL('./',import.meta.url);
const routeIndex='payrollRouteIndex';
function historyIndex():number|undefined{const value=history.state?.[routeIndex];return Number.isSafeInteger(value)?value:undefined;}
function setIndex(index:number,url:URL,replace:boolean,home?:URL){
 const state={...(replace?history.state:null),[routeIndex]:index,payrollRoute:url.pathname+url.search+url.hash,payrollHomeRoute:home?home.pathname+home.search+home.hash:undefined};
 const visible=routeUrl(appRoot(),'main');
 if(replace)history.replaceState(state,'',visible.href);else history.pushState(state,'',visible.href);
 activateScreenLocation(url,index);
}
function absoluteHead(){
 for(const link of Array.from(document.head.querySelectorAll<HTMLLinkElement>('link[href]'))){
  const href=link.href,name=new URL(href).pathname.split('/').pop()!;
  if(link.rel==='stylesheet'&&Object.hasOwn(screenCss,name)){
   // Use the same synchronous sheet as later visits.
   link.replaceWith(embeddedSheet(href));
  }else link.href=href;
 }
}
/** Keep the original common CSS nodes and the reviewed cascade order. The
 * page-specific sheets are already in the bundle, so switching is synchronous. */
type ScreenSheet=HTMLLinkElement|HTMLStyleElement;
const screenCss:Readonly<Record<string,string>>={'dashboard.css':dashboardCss,'upload.css':uploadCss,'vault.css':vaultCss,'year-end-assist.css':yearEndCss};
const screenSheets=()=>Array.from(document.head.querySelectorAll<ScreenSheet>('link[rel="stylesheet"],style[data-payroll-style-href]'));
const sheetHref=(sheet:ScreenSheet)=>sheet instanceof HTMLLinkElement?sheet.href:sheet.dataset.payrollStyleHref!;
function embeddedSheet(href:string):HTMLStyleElement{
 const name=new URL(href).pathname.split('/').pop()!,css=screenCss[name];
 if(!Object.hasOwn(screenCss,name)||!css)throw Error('画面スタイルがビルドにありません。');
 const style=document.createElement('style');style.dataset.payrollStyleHref=href;style.textContent=css;return style;
}
function stylesFor(template:Document,url:URL):ScreenSheet[]{
 const links=screenSheets(),shared=(href:string)=>/\/(?:ress|style|cloud|theme)\.css$/.test(new URL(href).pathname);
 const common=links.filter(link=>shared(sheetHref(link)));
 const wanted:ScreenSheet[]=[];
 const hrefs=Array.from(template.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),link=>{
  const href=new URL(link.getAttribute('href')!,url);
  if(href.origin!==url.origin||!href.pathname.startsWith(new URL('styles/',appRoot()).pathname))throw Error('画面スタイルの参照先が不正です。');
  return href.href;
 });
 if(hrefs.filter(shared).join('\n')!==common.map(sheetHref).join('\n'))throw Error('共通スタイルの順序が不正です。');
 let previous:ScreenSheet|undefined;
 for(const href of hrefs){
  const index=hrefs.indexOf(href),nextCommon=common.find(link=>hrefs.indexOf(sheetHref(link))>index);
  const existing=links.find(link=>sheetHref(link)===href&&!wanted.includes(link)&&
   (!previous||!previous.isConnected||Boolean(previous.compareDocumentPosition(link)&Node.DOCUMENT_POSITION_FOLLOWING))&&
   (!nextCommon||Boolean(link.compareDocumentPosition(nextCommon)&Node.DOCUMENT_POSITION_FOLLOWING)));
  if(existing){wanted.push(existing);previous=existing;continue;}
  const style=embeddedSheet(href);
  wanted.push(style);previous=style;
 }
 return wanted;
}
function activateStyles(wanted:ScreenSheet[]):void{
 let next:ScreenSheet|null=null;
 for(const sheet of [...wanted].reverse()){if(!sheet.isConnected)document.head.insertBefore(sheet,next);next=sheet;}
 for(const sheet of screenSheets()){
  const enabled=wanted.includes(sheet);
  if(sheet.sheet)sheet.sheet.disabled=!enabled;
  else sheet.media=enabled?'':'not all';
 }
}
// Bound a resource wait, not the screen's authenticated data operations. A
// late import may register a mount, but cannot commit an obsolete navigation.
const MODULE_TIMEOUT=12_000;
async function loadScreenModule(page:PayrollPage):Promise<void>{
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{
  await Promise.race([
   import(new URL(`${page}.js`,appRoot()).href),
   new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('画面の読み込みがタイムアウトしました。')),MODULE_TIMEOUT);}),
  ]);
 }finally{if(timer!==undefined)clearTimeout(timer);}
}
// Use the existing notification UI without recording routine route failures
// or overwriting a save/read notification owned by the current screen.
function routeProgress(initial:boolean):()=>void{
 let status:ReturnType<typeof createAppStatus>|undefined;
 const paint=()=>{
  if(document.documentElement.style.visibility==='hidden'||document.querySelector('.app-status:not([hidden])'))return;
  status=createAppStatus();status.loading('画面を読み込んでいます…');
 };
 // On restoration there is no previous screen to show during the delay.
 const timer=initial?undefined:setTimeout(paint,300);
 if(initial)paint();
 return ()=>{if(timer!==undefined)clearTimeout(timer);status?.dispose();status?.element.remove();};
}
function showRouteError(message:string){
 const status=createAppStatus(document.querySelector<HTMLElement>('.app-status'));
 status.show('error',message,false,{record:false});
}
class Router{
 private scope=new ScreenScope();
 private page:PayrollPage;
 private index:number;
 private home:URL;
 private request=0;
 private moving=false;
 private ready=false;
 private restoring=false;
 private failedModules=new Set<PayrollPage>();
 private stopProgress?:()=>void;
 constructor(page:PayrollPage,mount:Mount){
  this.page=page;this.index=historyIndex()??0;
  const physical=new URL(location.href),reconnect=pendingReconnectView();
  const returnedRoute=reconnect&&screenHistoryRoute(appRoot(),physical,reconnect);
  const restored=returnedRoute??screenHistoryRoute(appRoot(),physical,history.state);
  const requested=restored??screenRouteUrl(appRoot(),physical)??routeUrl(appRoot(),'main');
  this.home=homeRouteFor(appRoot(),requested,rememberedHome(appRoot(),returnedRoute?reconnect:history.state));
  absoluteHead();
  // Reloading the fixed URL uses the root HTML. Restore the selected screen
  // without starting the dashboard's authentication/read before that screen.
  setIndex(this.index,requested,true,this.home);
  if(returnedRoute&&reconnect&&payrollRoute(appRoot(),requested)==='main')history.replaceState({...history.state,payrollReconnectScroll:reconnect.scrollY},'');
  document.addEventListener('click',this.click);
  window.addEventListener('popstate',this.pop);
  document.getElementById('payroll-startup-status')?.remove();
  if(payrollRoute(appRoot(),requested)!==page){
   // Do not display the dashboard while restoring another screen.
   const main=document.querySelector<HTMLElement>('.app-shell > main');if(main)main.hidden=true;
   void this.go(requested,payrollRoute(appRoot(),requested)!,true,true,this.index,true);
  }else {
   try{mount(this.scope);this.ready=true;this.mounted(false);}catch{this.recoverHome();}
  }
 }
 private mounted(changed:boolean){
  document.dispatchEvent(new Event('payroll:screen-mounted'));
  // Build information remains the existing audited static script.
  if(changed&&this.page==='backup'){
   const script=document.createElement('script');script.src=new URL('build-info.js',appRoot()).href;document.body.append(script);
  }
 }
 private click=(event:MouseEvent)=>{
  if(event.defaultPrevented||event.button!==0||!(event.target instanceof Element))return;
  const button=event.target.closest<HTMLButtonElement>('button[data-payroll-screen]');
  if(!button||button.disabled)return;
  const page=button.dataset.payrollScreen as PayrollPage;
  if(!pages.includes(page))return;
  const destination=routeUrl(appRoot(),page);
  if(button.dataset.payrollParams)destination.hash=button.dataset.payrollParams;
  let url=screenRouteUrl(appRoot(),destination);if(!url)return;
  if(this.ready&&!this.moving&&page===this.page&&(url.href===navigationLocation().href||(!url.hash&&url.search===routeUrl(appRoot(),page).search)))return;
  url=this.destination(url,page);
  void this.go(url,page,false,false);
 };
 private pop=()=>{
  if(this.restoring){this.restoring=false;return;}
  const url=screenHistoryRoute(appRoot(),new URL(location.href),history.state),page=url&&payrollRoute(appRoot(),url),target=historyIndex();
  if(!url||!page||target===undefined){location.reload();return;}
  void this.go(url,page,true,false,target);
 };
 private restoreHistory(){
  const target=historyIndex();
  if(target!==undefined&&target!==this.index&&!this.restoring){this.restoring=true;history.go(this.index-target);}
 }
 private destination(url:URL,page:PayrollPage):URL{
  return page==='main'&&!url.search&&!url.hash?homeRouteFor(appRoot(),new URL(navigationLocation().href),this.home):url;
 }
 navigate(href:string){const destination=new URL(href,navigationLocation().href),url=screenRouteUrl(appRoot(),destination);if(!url){location.assign(destination.href);return;}const page=payrollRoute(appRoot(),url)!;void this.go(this.destination(url,page),page,false,true);}
 /** A failed initial restore or partial mount must not leave a hidden,
  * uninitialized screen pretending to be the current home. */
 private recoverHome(){
  this.stopProgress?.();this.stopProgress=undefined;
  if(document.documentElement.style.visibility==='hidden')return;
  this.ready=false;
  try{
   this.scope.close();disposeAppStatuses(document.body);
   const page='main',url=this.home,template=screenTemplate(page);
   const wanted=stylesFor(template,routeUrl(appRoot(),page));
   const body=document.importNode(template.body,true);
   body.querySelectorAll('script').forEach(script=>script.remove());
   this.index=historyIndex()??this.index;setIndex(this.index,url,true,url);
   activateStyles(wanted);replaceScreen(document.body,body,page);
   document.title=template.title;this.page=page;this.scope=new ScreenScope();
   mounts.get(page)!(this.scope);this.ready=true;this.mounted(true);window.scrollTo(0,0);
  }catch{
   this.scope.close();disposeAppStatuses(document.body);this.scope=new ScreenScope();
   const main=document.querySelector<HTMLElement>('.app-shell > main');if(main)main.hidden=true;
   showRouteError('画面を読み込めませんでした。ホームを選択するか、再読み込みしてください。');return;
  }
  // Do not replace the restored dashboard's own read/authentication notice.
  if(!document.querySelector('.app-status:not([hidden])'))showRouteError('画面を復元できなかったため、ホームに戻りました。');
 }
 private async go(url:URL,page:PayrollPage,pop:boolean,approved:boolean,target?:number,initial=false){
  // A later navigation supersedes an unfinished module load. Do not disable
  // the document, pause the current screen, or hold navigation behind a read.
  const request=++this.request;this.moving=true;
  this.stopProgress?.();this.stopProgress=undefined;
  const oldBody=document.body,oldScope=this.scope;
  let stage='template';
  try{
   const templateUrl=routeUrl(appRoot(),page),template=screenTemplate(page);
   stage='module';
   if(!mounts.has(page)){
    // A rejected ESM can stay failed for the lifetime of the document.
    // An explicit retry may reload the document, but never discard drafts
    // or bypass a write/modal guard. Initial restoration never reload-loops.
    if(!initial&&this.failedModules.has(page)){
     if(!approved&&this.ready&&!oldScope.canLeave()){this.restoreHistory();return;}
     if(document.documentElement.style.visibility==='hidden')return;
     this.home=homeRouteFor(appRoot(),url,this.home);
     this.index=pop?target!:(historyIndex()??this.index)+1;
     setIndex(this.index,url,pop,this.home);location.reload();return;
    }
    this.stopProgress=routeProgress(initial||!this.ready);
    await loadScreenModule(page);
   }
   if(request!==this.request)return;
   const mount=mounts.get(page);if(!mount)throw Error('画面の初期化処理がありません。');
   // Check write/draft/modal guards immediately before the switch, not before
   // waiting for a resource: the user may have started editing meanwhile.
   if(!approved&&this.ready&&!oldScope.canLeave()){this.restoreHistory();return;}
   stage='style';
   const wanted=this.ready&&page===this.page?[]:stylesFor(template,templateUrl);
   const body=document.importNode(template.body,true);
   body.querySelectorAll('script').forEach(script=>script.remove());
   if(document.documentElement.style.visibility==='hidden')return;
   stage='mount';
   this.stopProgress?.();this.stopProgress=undefined;this.ready=false;
   this.scope.close();disposeAppStatuses(oldBody);
   const previousHome=pop?rememberedHome(appRoot(),history.state)??this.home:homeRouteFor(appRoot(),new URL(navigationLocation().href),this.home);
   this.home=homeRouteFor(appRoot(),url,previousHome);
   if(!pop){this.index=(historyIndex()??this.index)+1;setIndex(this.index,url,false,this.home);}else {this.index=target!;setIndex(this.index,url,true,this.home);}
   if(wanted.length)activateStyles(wanted);
   replaceScreen(oldBody,body,page);document.title=template.title;this.page=page;this.scope=new ScreenScope();
   mount(this.scope);this.ready=true;this.failedModules.delete(page);this.mounted(true);window.scrollTo(0,0);
  }catch{
   if(request!==this.request)return;
   this.stopProgress?.();this.stopProgress=undefined;
   if(document.documentElement.style.visibility==='hidden')return;
   if(stage==='module'&&!mounts.has(page))this.failedModules.add(page);
   if(!this.ready||!oldScope.active){this.recoverHome();return;}
   this.restoreHistory();
   // A completed write may reopen the canonical entry at its destination.
   // Ordinary navigation leaves the previous screen and offers a safe retry.
   if(approved&&!pop){location.assign(url.href);return;}
   showRouteError('画面を読み込めませんでした。もう一度画面を選択してください。');
  }finally{if(request===this.request){this.stopProgress?.();this.stopProgress=undefined;this.moving=false;}}
 }

}
export function registerPage(page:PayrollPage,mount:Mount){
 mounts.set(page,mount);
 if(router||typeof window==='undefined'||window.top!==window.self)return;
 if(page==='main')router=new Router(page,mount);
}
/** Existing successful save/delete flows may leave despite their own busy flag. */
export function navigatePage(href:string){if(router)router.navigate(href);else window.location.assign(href);}
