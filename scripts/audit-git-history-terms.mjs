/** Read every reachable commit tree, every distinct pathname and text blob, and
 * commit subjects/bodies. Never print untrusted paths or matched dictionary terms. */
import {execFileSync} from 'node:child_process';
const textFile=/\.(?:ts|tsx|mjs|cjs|js|json|webmanifest|md|html|css|yml|yaml|xml|txt|sh|py)$/i;
const textSpecial=new Set(['.gitignore','.gitleaksignore','.githooks/pre-commit','.githooks/pre-push']);
// Reviewed binary assets only; a historical filename alone is not authorization.
const approvedIcons=new Map([
 ['public/favicon.ico',new Set(['84117581fc615f7e9b2906a9e7da76faa9653cd4','2a748866ddf56c73a6e79cbb87b22b5ab0a987ac'])],
 ['public/apple-touch-icon.png',new Set(['6c6b6ba16012e26aed9cee88e2c5bb131824d2dc','b0d860f9d8fff750b6d6be9c1501c09aa4aca8d3'])],
 ['public/icon-192.png',new Set(['aad7298c0be11eb176e33aabdbea84c1935a3687','69bbbd9c527df655ba9db6d42f4028ece50ef798'])],
 ['public/icon-512.png',new Set(['378493a170c1798ff334bb81c6a195df29ab0aeb','8cd111bfd3466082962f333bd0e5ba0ae7e75afe'])],
]);
const decoder=new TextDecoder('utf-8',{fatal:true});
export function scanGitHistoryTerms(root,dictionary,refs=['--all','HEAD']){
 const command=(args,options={})=>execFileSync('git',args,{cwd:root,maxBuffer:64*1024*1024,...options});
 const lowered=dictionary.map(x=>x.toLocaleLowerCase('ja'));
 const matches=s=>lowered.some(term=>s.toLocaleLowerCase('ja').includes(term));
 const findings=[],trees=new Set(),textBlobs=new Set(),paths=new Set(),badEntries=new Set();
 const commits=command(['rev-list',...refs],{encoding:'utf8'}).trim().split('\n').filter(Boolean);
 // Fetch groups of objects in one Git process; preserve byte framing, limits and order.
 function* objects(ids,type){
  for(let i=0;i<ids.length;i+=4){
   const group=ids.slice(i,i+4),buf=command(['cat-file','--batch'],{input:group.join('\n')+'\n'});let offset=0;
   for(const id of group){
    const end=buf.indexOf(10,offset),m=/^([a-f0-9]{40}) (blob|commit) (\d+)$/.exec(buf.subarray(offset,end).toString());
    if(end<0||!m||m[1]!==id||m[2]!==type)throw Error('invalid batch object');
    const start=end+1;offset=start+Number(m[3])+1;
    if(offset>buf.length||buf[offset-1]!==10)throw Error('invalid batch size');
    yield [id,buf.subarray(start,offset-1)];
   }
   if(offset!==buf.length)throw Error('invalid batch trailing bytes');
  }
 }
 let scanned=0;
 for(const [commit,bytes] of objects(commits,'commit')){
  if(!/^[a-f0-9]{40}$/.test(commit))throw Error('invalid commit ID');
  const obj=decoder.decode(bytes);
  const split=obj.indexOf('\n\n');
  const tree=/^tree ([a-f0-9]{40})$/m.exec(obj.slice(0,split))?.[1];
  if(split<0||!tree)throw Error('invalid commit object');
  if(matches(obj.slice(split+2)))findings.push(`Git履歴のコミットメッセージに個別禁止語句：${commit.slice(0,12)}（値非表示）`);
  if(trees.has(tree))continue;
  trees.add(tree);
  for(const entry of decoder.decode(command(['ls-tree','-r','-z',tree])).split('\0').filter(Boolean)){
   const parsed=/^(\d{6}) (blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(entry);
   if(!parsed)throw Error('invalid tree entry');
   const [,mode,type,id,name]=parsed;
   if(!paths.has(name)){
    paths.add(name);
    if(matches(name))findings.push(`Git履歴の過去パスに個別禁止語句：${commit.slice(0,12)}（パス非表示）`);
   }
   const executableAllowed=/^\.githooks\/(?:pre-commit|pre-push)$/.test(name)||/^scripts\/[^/]+\.sh$/.test(name);
   const validMode=type==='blob'&&(mode==='100644'||(mode==='100755'&&executableAllowed));
   const icon=approvedIcons.get(name);
   if(!validMode || (icon ? mode!=='100644'||!icon.has(id) : !textFile.test(name)&&!textSpecial.has(name)&&name!=='public/favicon.svg')){
    const key=`${mode}:${id}:${name}`;
    if(!badEntries.has(key)){badEntries.add(key);findings.push(`Git履歴に不許可の形式・特殊ファイル：${id.slice(0,12)}（パス非表示）`);}
    continue;
   }
   if(!icon)textBlobs.add(id);
  }
 }
 // Batch-check object lengths before reading; fail closed on an unknown object.
 const ids=[...textBlobs];
 if(ids.length){
  const types=command(['cat-file','--batch-check=%(objectname) %(objecttype) %(objectsize)'],{input:ids.join('\n')+'\n',encoding:'utf8'}).trim().split('\n');
  if(types.length!==ids.length)throw Error('incomplete object inventory');
  const readable=[];
  for(let i=0;i<types.length;i++){
   const match=/^([a-f\d]{40}) blob (\d+)$/.exec(types[i]);
   if(!match||match[1]!==ids[i])throw Error('invalid blob inventory');
   const [,id,size]=match;
   if(Number(size)>8*1024*1024){findings.push(`Git履歴に検査上限を超えるテキストblob：${id.slice(0,12)}（内容非表示）`);continue;}
   readable.push(id);
  }
  for(const [id,bytes] of objects(readable,'blob')){
   let body;
   try{body=decoder.decode(bytes);}catch{findings.push(`Git履歴のテキストblobを解釈できません：${id.slice(0,12)}（内容非表示）`);continue;}
   if(body.includes('\0')||body.startsWith('%PDF-')||body.startsWith('PK\u0003\u0004')){
    findings.push(`Git履歴のテキストblobに非テキスト形式：${id.slice(0,12)}（内容非表示）`);continue;
   }
   scanned++;
   if(matches(body))findings.push(`Git履歴の過去ファイルに個別禁止語句が存在：blob ${id.slice(0,12)}（値・ファイル名非表示）`);
  }
 }
 return {scanned,commits:commits.length,paths:paths.size,findings};
}
