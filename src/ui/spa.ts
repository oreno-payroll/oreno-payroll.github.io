import {createAppStatus,disposeAppStatuses} from './appStatus';
import {activateScreenLocation,navigationLocation,readNavigationParams} from './navigationParams';
// esbuild embeds these reviewed local files as text. No runtime HTML request is
// necessary; legacy URLs load the same canonical application.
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
/** Same-document screen lifecycle. The existing static URLs remain valid entry points. */
export type PayrollPage='main'|'upload'|'edit'|'backup'|'year-end-assist';
const paths:Record<PayrollPage,string>={main:'index.html',upload:'upload/index.html',edit:'edit/index.html',backup:'backup/index.html','year-end-assist':'year-end-assist/index.html'};
export function payrollRoute(root:URL,url:URL):PayrollPage|undefined{
 if(root.origin!==url.origin||!url.pathname.startsWith(root.pathname))return undefined;
 const relative=url.pathname.slice(root.pathname.length);
 return (Object.keys(paths) as PayrollPage[]).find(page=>relative===paths[page]||relative===paths[page].replace(/index\.html$/,''));
}
const routeKeys:Partial<Record<PayrollPage,readonly string[]>>={main:['mode','year','fy','bonus','forecast','kind'],edit:['id','mode','year','fy','hintYear','bonus','forecast','kind']};
export function screenRouteUrl(root:URL,url:URL):URL|undefined{
 const page=payrollRoute(root,url);if(!page)return undefined;
 const clean=new URL(paths[page],root),keys=routeKeys[page]??[];
 for(const key of keys){for(const value of url.searchParams.getAll(key))if(value.length<=32)clean.searchParams.append(key,value);}
 const fragment=new URLSearchParams(url.hash.slice(1)),safe=new URLSearchParams();
 for(const key of keys)for(const value of fragment.getAll(key))if(value.length<=32)safe.append(key,value);
 clean.hash=page==='backup'&&['#employers','#auth','#backup','#maintenance','#notifications'].includes(url.hash)?url.hash:safe.toString();
 return clean;
}
export function screenHistoryRoute(root:URL,visible:URL,state:unknown):URL|undefined{
 if(visible.href!==new URL(paths.main,root).href||!state||typeof state!=='object')return undefined;
 const raw=(state as {payrollRoute?:unknown}).payrollRoute;
 if(typeof raw!=='string'||raw.length>2048||!raw.startsWith('/')||raw.startsWith('//'))return undefined;
 return screenRouteUrl(root,new URL(raw,root));
}
/** Home presentation state is part of the existing route history, not a data cache. */
export function homeRouteFor(root:URL,current:URL,previous?:URL):URL{
 const page=payrollRoute(root,current),home=new URL(paths.main,root);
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
 blockWhile(check:()=>boolean){this.blocked=check;}
 canLeave():boolean{
  if(this.blocked()||document.querySelector('dialog[open],#payroll-cloud-gate'))return false;
  const event=new Event('beforeunload',{cancelable:true});
  for(const guard of this.guards)guard(event);
  return !event.defaultPrevented||window.confirm('保存していない変更があります。変更を破棄して移動しますか？');
 }
 close(){
  if(!this.active)return;
  this.controller.abort();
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
  if(!template.body.querySelector('.app-shell > .site-header')||!template.body.querySelector('.app-shell > main'))throw Error('画面の構成が不正です。');
  templates.set(page,template);
 }
 return template;
}
/** Only replace the screen-owned nodes. The real body, app shell and header
 * never leave the document. Inactive forms are detached to avoid duplicate IDs. */
function replaceScreen(body:HTMLElement,incoming:HTMLElement,page:PayrollPage,root:URL):void{
 const shell=body.querySelector<HTMLElement>(':scope > .app-shell');
 const nextShell=incoming.querySelector<HTMLElement>(':scope > .app-shell');
 const header=shell?.querySelector<HTMLElement>(':scope > .site-header');
 const nextHeader=nextShell?.querySelector<HTMLElement>(':scope > .site-header');
 const main=nextShell?.querySelector(':scope > main');
 if(!shell||!nextShell||!header||!nextHeader||!main)throw Error('共通画面の構成が不正です。');
 // The original header links were made absolute before the first URL change.
 for(const link of Array.from(header.querySelectorAll<HTMLAnchorElement>('.site-nav a[href]'))){
  if(payrollRoute(root,new URL(link.href))===page)link.setAttribute('aria-current','page');
  else link.removeAttribute('aria-current');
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
 const visible=new URL(paths.main,appRoot());
 if(replace)history.replaceState(state,'',visible.href);else history.pushState(state,'',visible.href);
 activateScreenLocation(url,index);
}
function absoluteHead(){
 for(const link of Array.from(document.head.querySelectorAll<HTMLLinkElement>('link[href]'))){
  const href=link.href,name=new URL(href).pathname.split('/').pop()!;
  if(link.rel==='stylesheet'&&Object.hasOwn(screenCss,name)){
   // The first page's native link can be reloaded when its href is rewritten
   // for a legacy entry. Use the same synchronous sheet as later visits.
   link.replaceWith(embeddedSheet(href));
  }else link.href=href;
 }
 for(const link of Array.from(document.querySelectorAll<HTMLAnchorElement>('.site-header a[href]')))link.href=link.href;
}
// Relative links from the original templates must continue to resolve against
// their original screen, not the fixed visible address. Fragment-only controls
// and inline SVG references must keep their local-document semantics.
function normalizeScreenLinks(url:URL){
 for(const link of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))){
  const href=link.getAttribute('href');if(href&&!href.startsWith('#'))link.href=new URL(href,url).href;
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
// Do not expose a URL fragment, record identifier, or arbitrary exception text.
function showRouteError(page:PayrollPage,stage:string){createAppStatus(document.querySelector<HTMLElement>('.app-status')).error(`画面を読み込めませんでした。もう一度お試しください。（画面：${page} / 処理：${stage}）`);}
class Router{
 private scope=new ScreenScope();
 private page:PayrollPage;
 private index:number;
 private home:URL;
 private request=0;
 private moving=false;
 private restoring=false;
 constructor(page:PayrollPage,mount:Mount){
  this.page=page;this.index=historyIndex()??0;
  const physical=new URL(location.href),restored=screenHistoryRoute(appRoot(),physical,history.state);
  const requested=restored??screenRouteUrl(appRoot(),physical)!;
  this.home=homeRouteFor(appRoot(),requested,rememberedHome(appRoot(),history.state));
  absoluteHead();
  // Reloading the fixed URL uses the root HTML. Restore the selected screen
  // without starting the dashboard's authentication/read before that screen.
  setIndex(this.index,requested,true,this.home);
  document.addEventListener('click',this.click);
  window.addEventListener('popstate',this.pop);
  if(payrollRoute(appRoot(),requested)!==page){
   // Do not display the dashboard while restoring another screen.
   const main=document.querySelector<HTMLElement>('.app-shell > main');if(main)main.hidden=true;
   void this.go(requested,payrollRoute(appRoot(),requested)!,true,true,this.index,true);
  }else {mount(this.scope);normalizeScreenLinks(requested);this.mounted(false);}
 }
 private mounted(changed:boolean){
  document.dispatchEvent(new Event('payroll:screen-mounted'));
  // Build information remains the existing audited static script.
  if(changed&&this.page==='backup'){
   const script=document.createElement('script');script.src=new URL('build-info.js',appRoot()).href;document.body.append(script);
  }
 }
 private click=(event:MouseEvent)=>{
  if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey||!(event.target instanceof Element))return;
  const a=event.target.closest<HTMLAnchorElement>('a[href]');
  if(!a||a.hasAttribute('download')||a.target&&a.target!=='_self'||a.relList.contains('external'))return;
  let url=screenRouteUrl(appRoot(),new URL(a.href));if(!url)return;
  const page=payrollRoute(appRoot(),url)!;
  event.preventDefault();
  if(!this.moving&&page===this.page&&(url.href===navigationLocation().href||(!url.search&&!url.hash)))return;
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
 private async go(url:URL,page:PayrollPage,pop:boolean,approved:boolean,target?:number,initial=false){
  // A later navigation supersedes an unfinished module load. Do not disable
  // the document, pause the current screen, or hold navigation behind a read.
  const request=++this.request;this.moving=true;
  const oldBody=document.body,oldScope=this.scope;
  let stage='template';
  try{
   const templateUrl=new URL(paths[page],appRoot()),template=screenTemplate(page);
   stage='module';
   if(!mounts.has(page))await import(new URL(`${page}.js`,appRoot()).href);
   if(request!==this.request)return;
   const mount=mounts.get(page);if(!mount)throw Error('画面の初期化処理がありません。');
   // Check write/draft/modal guards immediately before the switch, not before
   // waiting for a resource: the user may have started editing meanwhile.
   if(!approved&&!oldScope.canLeave()){this.restoreHistory();return;}
   stage='style';
   const wanted=page===this.page?[]:stylesFor(template,templateUrl);
   const body=document.importNode(template.body,true);
   body.querySelectorAll('script').forEach(script=>script.remove());
   if(document.documentElement.style.visibility==='hidden')return;
   stage='mount';
   this.scope.close();disposeAppStatuses(oldBody);
   const previousHome=pop?rememberedHome(appRoot(),history.state)??this.home:homeRouteFor(appRoot(),new URL(navigationLocation().href),this.home);
   this.home=homeRouteFor(appRoot(),url,previousHome);
   if(!pop){this.index=(historyIndex()??this.index)+1;setIndex(this.index,url,false,this.home);}else {this.index=target!;setIndex(this.index,url,true,this.home);}
   if(wanted.length)activateStyles(wanted);
   replaceScreen(oldBody,body,page,appRoot());document.title=template.title;this.page=page;this.scope=new ScreenScope();
   try{mount(this.scope);normalizeScreenLinks(url);this.mounted(true);window.scrollTo(0,0);}catch{
    // A partly mounted form is not usable. Keep the header operable and show
    // the safe diagnostic instead of repeatedly reloading a broken screen.
    this.scope.close();disposeAppStatuses(oldBody);this.scope=new ScreenScope();
    const main=oldBody.querySelector<HTMLElement>('.app-shell > main');if(main)main.hidden=true;
    showRouteError(page,stage);
   }
  }catch{
   if(request!==this.request)return;
   if(initial){setIndex(this.index,new URL(paths.main,appRoot()),true);location.reload();return;}
   if(!oldScope.active){location.reload();return;}
   this.restoreHistory();
   // A completed write must still reach its original destination even if a
   // static module failed. Ordinary navigation leaves the previous screen.
   if(approved&&!pop){location.assign(url.href);return;}
   showRouteError(page,stage);
  }finally{if(request===this.request)this.moving=false;}
 }

}
export function registerPage(page:PayrollPage,mount:Mount){
 mounts.set(page,mount);
 if(router||typeof window==='undefined'||window.top!==window.self)return;
 if(page!=='main'&&document.body.hasAttribute('data-payroll-legacy-entry'))return;
 const requested=payrollRoute(appRoot(),new URL(location.href));
 if(page==='main'&&requested&&document.body.hasAttribute('data-payroll-legacy-entry')){
  // Restore the canonical shell before mounting any business screen. The
  // original physical URL remains available to Router for legacy parameters.
  const body=document.importNode(screenTemplate('main').body,true);
  body.querySelectorAll('script').forEach(script=>script.remove());
  document.body.replaceChildren(...Array.from(body.childNodes));
  document.body.className=body.className;
  document.body.removeAttribute('data-payroll-legacy-entry');
  normalizeScreenLinks(new URL(paths.main,appRoot()));
  router=new Router(page,mount);
 }else if(requested===page)router=new Router(page,mount);
}
/** Existing successful save/delete flows may leave despite their own busy flag. */
export function navigatePage(href:string){if(router)router.navigate(href);else window.location.assign(href);}
