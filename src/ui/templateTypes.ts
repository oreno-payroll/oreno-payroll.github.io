/** Local static HTML is bundled as text by the reviewed esbuild configuration. */
declare module '*.html' {
 const source:string;
 export default source;
}

declare module '*.css' {
 const source:string;
 export default source;
}
