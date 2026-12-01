import {notificationAllowed,notificationGeneration,recordNotification,subscribeNotificationReset,type NoticeCode,type ResultKind,type NoticeReason} from './notificationHistory.ts';
/** All Payroll pages use the same bottom-right, non-blocking operation status card. */
export type AppStatusKind = 'loading'|'success'|'info'|'warning'|'partial'|'error';
// Auth and page code may refer to the same status node. Share its timer/controller.
const controllers=new WeakMap<HTMLElement,ReturnType<typeof makeStatus>>();
export function createAppStatus(existing?: HTMLElement | null, code:NoticeCode='general') {
 const element = existing ?? document.createElement('div');
 const current=controllers.get(element);if(current)return current;
 if(!existing)document.body.append(element);
 const controller=makeStatus(element,code);controllers.set(element,controller);return controller;
}
/** Remove viewport subscriptions before the screen DOM is discarded. */
export function disposeAppStatuses(root:ParentNode):void{
 for(const element of Array.from(root.querySelectorAll<HTMLElement>('.app-status'))){
  controllers.get(element)?.dispose();controllers.delete(element);
 }
}
function makeStatus(element:HTMLElement,defaultCode:NoticeCode){
 element.classList.add('app-status');
 element.setAttribute('role','status');element.setAttribute('aria-live','polite');element.setAttribute('aria-atomic','true');
 const messageNode=document.createElement('span');messageNode.className='app-status__message';
 const dismiss=document.createElement('button');dismiss.type='button';dismiss.className='app-status__dismiss';dismiss.textContent='×';dismiss.setAttribute('aria-label','通知を閉じる');
 element.replaceChildren(messageNode,dismiss);
 // Keep notices at the visible viewport bottom-right. On phone editors,
 // leave the complete sticky save surface accessible.
 const win=element.ownerDocument?.defaultView;
 const saveSurface=element.ownerDocument?.querySelector<HTMLElement>('body.payroll-upload-viewport .upload-page .save-bar, body.payroll-edit-viewport .edit-page .vault-bottom');
 let scheduled=false,disposed=false;
 let observer:ResizeObserver|undefined;
 const position=()=>{
  if(disposed||!win||element.hidden)return;
  const viewport=win.visualViewport;
  const margin=win.innerWidth<=680?12:14;
  const top=(viewport?.offsetTop??0)+margin;
  let bottom=Math.min(win.innerHeight,(viewport?.offsetTop??0)+(viewport?.height??win.innerHeight))-margin;
  if(saveSurface&&win.getComputedStyle(saveSurface).position==='sticky'){
   const rect=saveSurface.getBoundingClientRect();
   if(rect.height>0&&rect.top<bottom&&rect.bottom>top)bottom=Math.max(top+1,Math.min(bottom,rect.top-8));
  }
  const right=Math.min(win.innerWidth,(viewport?.offsetLeft??0)+(viewport?.width??win.innerWidth));
  const width=Math.max(1,right-(viewport?.offsetLeft??0)-2*margin);
  element.style.setProperty('--status-right',`${Math.max(0,win.innerWidth-right)+margin}px`);
  element.style.setProperty('--status-bottom',`${Math.max(0,win.innerHeight-bottom)}px`);
  element.style.setProperty('--status-width',`${Math.min(380,width)}px`);
  element.style.setProperty('--status-max-height',`${Math.max(1,Math.min(240,bottom-top))}px`);
  const scrollable=messageNode.scrollHeight>messageNode.clientHeight+1;
  messageNode.toggleAttribute('data-scrollable',scrollable);
  if(scrollable)messageNode.setAttribute('tabindex','0');else messageNode.removeAttribute('tabindex');
 };
 const schedule=()=>{
  if(disposed||!win||element.hidden||scheduled)return;
  scheduled=true;win.requestAnimationFrame(()=>{scheduled=false;position();});
 };
 if(win){
  win.addEventListener('resize',schedule);
  if(saveSurface){
   win.addEventListener('scroll',schedule,{passive:true});
   if(typeof ResizeObserver!=='undefined'){observer=new ResizeObserver(schedule);observer.observe(saveSurface);}
  }
  win.visualViewport?.addEventListener('resize',schedule);win.visualViewport?.addEventListener('scroll',schedule);
 }
 let timer: ReturnType<typeof setTimeout>|undefined;
 let version=0,loadingDismissed=false,loadingActive=false;
 type Scope={generation:number;code:NoticeCode;target?:object|string;result?:ResultKind;dismissed:boolean};
 type Toast={kind:AppStatusKind;message:string;sticky:boolean;scope?:Scope};
 let shown:Toast|undefined;
 let latestScope:Scope|undefined;
 const hide=()=>{version++;if(timer!==undefined)clearTimeout(timer);timer=undefined;shown=undefined;element.hidden=true;messageNode.textContent='';dismiss.hidden=true;element.removeAttribute('data-state');};
 function paint(item:Toast){
  // Progress is one visible notification, not a sequence of replacements.
  // Keep the same bottom-right card throughout the operation.
  if(shown?.kind==='loading'&&item.kind==='loading'&&shown.scope===item.scope&&!element.hidden){
   shown=item;messageNode.textContent=item.message;position();return;
  }
  hide();shown=item;const current=version;
  element.dataset.state=item.kind;messageNode.textContent=item.message;element.hidden=false;dismiss.hidden=false;position();
  if(item.kind!=='loading'&&!item.sticky)timer=setTimeout(()=>{if(current===version)hide();},item.kind==='warning'?9000:3500);
 }
 function reset(){latestScope=undefined;loadingDismissed=false;loadingActive=false;hide();}
 const unsubscribe=subscribeNotificationReset(reset);
 const clear=(scope?:Scope)=>{if(scope){scope.dismissed=true;if(shown?.scope!==scope)return;}loadingDismissed=false;loadingActive=false;hide();};
 dismiss.addEventListener('click',()=>{
  if(shown?.kind==='loading'){if(shown.scope)shown.scope.dismissed=true;else loadingDismissed=true;}
  hide();
 });hide();
 // Explicit operation identity is in memory only; it is never a history field.
 function begin(code:NoticeCode=defaultCode,target?:object|string){
  loadingDismissed=false;loadingActive=true;
  const scope:Scope={generation:notificationGeneration(),code,target,dismissed:false};latestScope=scope;return scope;
 }
 function show(kind:AppStatusKind,message:string,persistent=false,options:{scope?:Scope;code?:NoticeCode;record?:boolean;reason?:NoticeReason}={}) {
  if(disposed||!notificationAllowed())return;
  const scope=options.scope;
  if(scope&&scope.generation!==notificationGeneration())return;
  const outdated=!!scope&&!!latestScope&&scope!==latestScope;
  if(kind==='loading'){
   if(outdated)return;
   if(scope){if(scope.dismissed||scope.result)return;}
   else{if(!loadingActive){loadingActive=true;loadingDismissed=false;}if(loadingDismissed)return;}
  }else{
   if(kind!=='info'&&!outdated){loadingActive=false;loadingDismissed=false;}
   if(kind!=='info'){
    if(scope?.result===kind)return; // the same typed result from the same operation
    if(scope)scope.result=kind as ResultKind;
    if(options.record!==false)recordNotification(options.code??scope?.code??defaultCode,kind as ResultKind,options.reason);
   }
  }
  const sticky=kind==='error'||kind==='partial'||(kind==='warning'&&persistent);
  const item={kind,message,sticky,scope};
  // Older scoped operations still record their outcomes, but cannot cover a newer one.
  if(outdated)return;
  paint(item);
 }
 function dispose(){
  if(disposed)return;disposed=true;reset();unsubscribe?.();observer?.disconnect();
  win?.removeEventListener('resize',schedule);win?.removeEventListener('scroll',schedule);
  win?.visualViewport?.removeEventListener('resize',schedule);win?.visualViewport?.removeEventListener('scroll',schedule);
 }
 return {element,clear,begin,show,dispose,locked(){reset();paint({kind:'error',message:'保管庫がロックされました。このPDFは閉じてください。',sticky:true});},info:(message:string)=>show('info',message),warning:(message:string,persistent=false)=>show('warning',message,persistent),partial:(message:string)=>show('partial',message),loading:(message:string)=>show('loading',message),success:(message:string)=>show('success',message),error:(message:string)=>show('error',message)};
}
