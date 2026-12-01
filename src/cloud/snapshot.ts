/** Cross-tab mutation and identity epochs. No salary data or encrypted display cache. */
import {resetNotificationHistory} from '../ui/notificationHistory.ts';
import {clearNavigationNotice} from '../ui/navigationNotice.ts';
import {dismissOperationDialog} from '../ui/operationDialog.ts';
import {dismissRecordDiagnostic} from '../ui/recordDiagnostic.ts';
const CACHE='payroll-navigation-snapshot-v1';
// Remove the old year-end ciphertext on upgrade; never read or write this slot.
const LEGACY_PEOPLE_CACHE='payroll-yearend-navigation-snapshot-v1';
export const NAVIGATION_MUTATION_KEY='payroll-navigation-write-epoch-v1';
const EPOCH=NAVIGATION_MUTATION_KEY;
const AUTH_EPOCH='payroll-navigation-identity-epoch-v1';
function storage():Storage|null {try{return typeof sessionStorage==='undefined'?null:sessionStorage;}catch{return null;}}
export function clearNavigationSnapshot():void {try{const store=storage();store?.removeItem(CACHE);store?.removeItem(LEGACY_PEOPLE_CACHE);}catch{}}
// Discard ciphertext left by older versions; never deserialize it.
clearNavigationSnapshot();
/** Mutations invalidate on *attempt*, including a partially completed multi-file restore. */
export function invalidateNavigationSnapshot():void {
 clearNavigationSnapshot();
 const epoch=crypto.randomUUID();
 try{storage()?.setItem(EPOCH,epoch);}catch{}
 try{if(typeof localStorage!=='undefined')localStorage.setItem(EPOCH,epoch);}catch{}
}
export function sharedNavigationEpoch():string {
 try{return typeof localStorage==='undefined'?'':localStorage.getItem(EPOCH)??'';}catch{return '';}
}
export function mutationEpoch():string {
 let shared=sharedNavigationEpoch(),tab='';
 try{tab=storage()?.getItem(EPOCH)??'';}catch{}
 return JSON.stringify([shared,tab]);
}
// The storage event carries only a random invalidation token. The epoch is also
// checked synchronously when reusing memory, so missed events/BFCache cannot revive a stale cache.
if(typeof window!=='undefined')window.addEventListener('storage',event=>{
 if(event.key===EPOCH||event.key===null)clearNavigationSnapshot();
});
export function authEpoch():string {try{return storage()?.getItem(AUTH_EPOCH)??'';}catch{return '';}}
/** A changed Microsoft identity invalidates any bfcache page holding the previous account. */
export function invalidateAuthSession():void {
 dismissOperationDialog();
 dismissRecordDiagnostic();
 clearNavigationNotice();
 resetNotificationHistory();
 invalidateNavigationSnapshot();
 try{storage()?.setItem(AUTH_EPOCH,crypto.randomUUID());}catch{}
}
