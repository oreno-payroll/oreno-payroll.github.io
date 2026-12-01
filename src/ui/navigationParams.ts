/** The normal screens share one address. Only presentation route metadata is
 * retained in browser history; the viewer has its own independent URL. */
let activeScreen:{url:URL;index:number}|undefined;
export function navigationLocation():Pick<Location,'href'|'search'|'hash'>{return activeScreen?.url??window.location;}
export function activateScreenLocation(url:URL,index:number):void{activeScreen={url:new URL(url.href),index};}
export function resolveScreenHref(href:string):string{return activeScreen?new URL(href,activeScreen.url).href:href;}
export function replaceScreenFragment(hash:string):void{
 if(!activeScreen){window.history.replaceState(window.history.state,'',hash);return;}
 const url=new URL(activeScreen.url.href);url.hash=hash;replaceScreenLocation(url);
}
function replaceScreenLocation(url:URL):void{
 if(!activeScreen||window.history.state?.payrollRouteIndex!==activeScreen.index)return;
 activeScreen.url=url;
 window.history.replaceState({...window.history.state,payrollRoute:url.pathname+url.search+url.hash},'');
}
/** Navigation metadata belongs in the client-side fragment, not HTTP requests.
 * Accept old links without interpreting a query-string handoff as a ticket. */
export function readNavigationParams(location:Pick<Location,'search'|'hash'>,keys:readonly string[]):URLSearchParams {
 if(activeScreen&&location===window.location)location=activeScreen.url;
 const query=new URLSearchParams(location.search);
 const fragment=new URLSearchParams(location.hash.slice(1));
 const params=new URLSearchParams();
 // If a new-format route selects an original, never mix in an old route's ID.
 const fragmentRoute=fragment.has('id')||fragment.has('yearend');
 for(const key of keys){
  const source=fragment.has(key)?fragment:
   key==='handoff'||(fragmentRoute&&(key==='id'||key==='yearend'))?null:query;
  for(const value of source?.getAll(key)??[])params.append(key,value);
 }
 return params;
}
/** Replace only this page's navigation fields; never put them into search. */
export function replaceNavigationParams(params:URLSearchParams,keys:readonly string[]):void {
 const url=new URL(navigationLocation().href);
 for(const key of keys)url.searchParams.delete(key);
 url.hash=params.toString();
 if(activeScreen){replaceScreenLocation(url);return;}
 if(url.href!==window.location.href)window.history.replaceState(window.history.state,'',url.href);
}
export function migrateLegacyNavigation(params:URLSearchParams,keys:readonly string[]):void {
 const query=new URLSearchParams(navigationLocation().search);
 if(keys.some(key=>query.has(key)))replaceNavigationParams(params,keys);
}
