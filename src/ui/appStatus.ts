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
function makeStatus(element:HTMLElement,defaultCode:NoticeCode){
 element.classList.add('app-status');
 element.setAttribute('role','status');element.setAttribute('aria-live','polite');element.setAttribute('aria-atomic','true');
 const messageNode=document.createElement('span');messageNode.className='app-status__message';
 const dismiss=document.createElement('button');dismiss.type='button';dismiss.className='app-status__dismiss';dismiss.textContent='×';dismiss.setAttribute('aria-label','通知を閉じる');
 element.replaceChildren(messageNode,dismiss);
 // Keep one fixed card in its original DOM location. Protect common action
 // regions and the focused control, without changing the document's layout.
 const doc=element.ownerDocument,win=doc?.defaultView;
 const actions=doc?Array.from(doc.querySelectorAll<HTMLElement>('[data-status-actions]')):[];
 let anchor:number|undefined;
 let scheduled=false,keepAnchor=true;
 const position=(preserve=false)=>{
  if(!win||!doc||element.hidden)return;
  const viewport=win.visualViewport;
  const margin=win.innerWidth<=680?12:14;
  const top=(viewport?.offsetTop??0)+margin;
  const bottom=Math.min(win.innerHeight,(viewport?.offsetTop??0)+(viewport?.height??win.innerHeight))-margin;
  const right=Math.min(win.innerWidth,(viewport?.offsetLeft??0)+(viewport?.width??win.innerWidth));
  const width=Math.max(1,right-(viewport?.offsetLeft??0)-2*margin);
  const height=Math.max(1,bottom-top);
  element.style.setProperty('--status-right',`${Math.max(0,win.innerWidth-right)+margin}px`);
  element.style.setProperty('--status-width',`${Math.min(380,width)}px`);
  const limit=Math.min(240,height);
  // Measure the content without expanding a previously clipped message.
  const rect=element.getBoundingClientRect();
  const padding=rect.height-messageNode.clientHeight;
  const desired=Math.min(limit,Math.max(rect.height,messageNode.scrollHeight+Math.max(0,padding)));
  const left=right-margin-rect.width;
  const focus=doc.activeElement;
  const protectedNodes:Element[]=[...actions];
  if(focus&&focus!==doc.body&&focus!==doc.documentElement&&!element.contains(focus))protectedNodes.push(focus);
  const blocks=protectedNodes.map(node=>node.getBoundingClientRect())
   .filter(r=>r.width>0&&r.height>0&&r.left<right-margin&&r.right>left&&r.top<bottom&&r.bottom>top)
   .map(r=>({top:Math.max(top,r.top-8),bottom:Math.min(bottom,r.bottom+8)})).sort((a,b)=>a.top-b.top);
  const gaps:{top:number;bottom:number}[]=[];
  let cursor=top;
  for(const block of blocks){if(block.top>cursor)gaps.push({top:cursor,bottom:block.top});cursor=Math.max(cursor,block.bottom);}
  if(cursor<bottom)gaps.push({top:cursor,bottom});
  const minRoom=Math.min(58,height);
  const suitable=gaps.filter(g=>g.bottom-g.top>=minRoom);
  const preferred=preserve&&anchor!==undefined?suitable.find(g=>anchor!>=g.top+minRoom&&anchor!<=g.bottom):undefined;
  const gap=preferred??[...suitable].reverse().find(g=>g.bottom-g.top>=desired)??suitable.reduce<{top:number;bottom:number}|undefined>((best,g)=>!best||g.bottom-g.top>=best.bottom-best.top?g:best,undefined);
  // With no physical gap, remain dismissible and allow pointer events through
  // the card's noninteractive area rather than moving it into a scroll panel.
  anchor=preferred?anchor:gap?.bottom??bottom;
  const room=gap?anchor!-gap.top:height;
  element.style.setProperty('--status-bottom',`${Math.max(0,win.innerHeight-anchor!)}px`);
  element.style.setProperty('--status-max-height',`${Math.max(1,Math.min(limit,room))}px`);
  const scrollable=messageNode.scrollHeight>messageNode.clientHeight+1;
  messageNode.toggleAttribute('data-scrollable',scrollable);
  if(scrollable)messageNode.setAttribute('tabindex','0');else messageNode.removeAttribute('tabindex');
 };
 const schedule=(preserve=false)=>{
  if(!win||element.hidden)return;
  keepAnchor=keepAnchor&&preserve;
  if(scheduled)return;
  scheduled=true;win.requestAnimationFrame(()=>{scheduled=false;const keep=keepAnchor;keepAnchor=true;position(keep);});
 };
 if(win){
  win.addEventListener('scroll',event=>{if(!(event.target instanceof Node)||!element.contains(event.target))schedule();},{capture:true,passive:true});win.addEventListener('resize',()=>schedule());
  win.visualViewport?.addEventListener('resize',()=>schedule());win.visualViewport?.addEventListener('scroll',()=>schedule());
  doc?.addEventListener('focusin',()=>schedule(true));doc?.addEventListener('focusout',()=>schedule(true));doc?.addEventListener('toggle',()=>schedule(),true);
  if(typeof ResizeObserver!=='undefined'){const observer=new ResizeObserver(()=>schedule(true));for(const action of actions)observer.observe(action);}
 }
 let timer: ReturnType<typeof setTimeout>|undefined;
 let version=0,loadingDismissed=false,loadingActive=false;
 type Scope={generation:number;code:NoticeCode;target?:object|string;result?:ResultKind;dismissed:boolean};
 type Toast={kind:AppStatusKind;message:string;sticky:boolean;scope?:Scope};
 let shown:Toast|undefined;
 let latestScope:Scope|undefined;
 const hide=()=>{version++;if(timer!==undefined)clearTimeout(timer);timer=undefined;shown=undefined;element.hidden=true;anchor=undefined;messageNode.textContent='';dismiss.hidden=true;element.removeAttribute('data-state');};
 function paint(item:Toast){
  // Progress is one visible notification, not a sequence of replacements.
  // Keep the anchor while it remains safe; genuine collisions can reposition it.
  if(shown?.kind==='loading'&&item.kind==='loading'&&shown.scope===item.scope&&!element.hidden){
   shown=item;messageNode.textContent=item.message;position(true);return;
  }
  hide();shown=item;const current=version;
  element.dataset.state=item.kind;messageNode.textContent=item.message;element.hidden=false;dismiss.hidden=false;position();
  if(item.kind!=='loading'&&!item.sticky)timer=setTimeout(()=>{if(current===version)hide();},item.kind==='warning'?9000:3500);
 }
 function reset(){latestScope=undefined;loadingDismissed=false;loadingActive=false;hide();}
 subscribeNotificationReset(reset);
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
  if(!notificationAllowed())return;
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
 return {element,clear,begin,show,locked(){reset();paint({kind:'error',message:'保管庫がロックされました。このPDFは閉じてください。',sticky:true});},info:(message:string)=>show('info',message),warning:(message:string,persistent=false)=>show('warning',message,persistent),partial:(message:string)=>show('partial',message),loading:(message:string)=>show('loading',message),success:(message:string)=>show('success',message),error:(message:string)=>show('error',message)};
}
