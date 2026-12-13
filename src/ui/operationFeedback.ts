/** Non-sensitive labels for already-existing Payroll operations. No I/O or storage. */
export type DashboardFreshness='checking'|'rechecking'|'verified'|'stale'|'unavailable';
export function dashboardFreshnessLabel(state:DashboardFreshness):string {
 switch(state){
  case 'checking':return 'データ未取得';
  case 'rechecking':return '取得済み・最新未確認';
  case 'verified':return '取得済みデータ';
  case 'stale':return '更新失敗・前回のデータ（変更操作は停止）';
  case 'unavailable':return '読み込み失敗・データは未表示';
 }
}
export type PayrollSavePhase=0|1|2|3|4;
export interface PayrollSaveFeedback {phase:PayrollSavePhase;title:string;count:string;percent:number|null}
/** Progress originates at the actual operation boundary, not from UI text. */
export type PayrollSaveProgress=(event:PayrollSaveFeedback)=>void;
