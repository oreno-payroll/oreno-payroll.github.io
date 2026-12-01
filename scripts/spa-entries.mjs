/** The four historical URLs are compatibility entries, not separate apps.
 * Generate them from the canonical head so CSP, frame guard, manifest and
 * entry bundle cannot diverge. The checked-in screen HTML remains a build
 * template (also used by isolated business-handler tests). */
export const legacyScreenEntries=['upload/index.html','edit/index.html','backup/index.html','year-end-assist/index.html'];
export function legacyEntryHtml(canonical){
 const end=canonical.indexOf('</head>');
 if(end<0||!canonical.includes('src="./main.js"'))throw Error('SPAの共通HTMLが不正です。');
 const head=canonical.slice(0,end+7).replace(/\b(href|src)="\.\//g,'$1="../');
 return head+'\n<body data-payroll-legacy-entry><p role="status">Payrollを読み込んでいます…</p></body>\n</html>\n';
}
