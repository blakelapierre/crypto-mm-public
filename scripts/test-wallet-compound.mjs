import assert from 'assert';
import fs from 'fs';
import vm from 'vm';

const src=fs.readFileSync(new URL('../src/web/server.js',import.meta.url),'utf8');
function extract(source,name){
 const start=source.indexOf('function '+name+'(');
 assert(start>=0,name);
 let i=source.indexOf('{',start),depth=0;
 for(;i<source.length;i++){
  if(source[i]==='{')depth++;
  else if(source[i]==='}'&&--depth===0)return source.slice(start,i+1);
 }
 throw new Error(name);
}
const now=Date.now();
class FixedDate extends Date {static now(){return now;}}
const names=['fmt','fmtN','sumMarkets','projectOf','projLines','walletNum','walletPct','walletEquityOf','fmtWalletPct','walletPctHtml','walletCompoundOf','walletCompoundHtml','walletPctSpark','rateSeries','sparkDigits','sparkSvg','startMs'];
const ctx=vm.createContext({Date:FixedDate,Map,Number,Math,Array});
vm.runInContext(names.map(n=>extract(src,n)).join('\n'),ctx);
const make=(overrides={},age=10*3600000)=>({pnl:{startedAt:new Date(now-age).toISOString(),walletGain:0.5,lastEquity:60,pending:10,...overrides},kpiSpark:{}});
const render=b=>ctx.walletCompoundHtml(b,ctx.projectOf(b).wallet);
const b=make();
const html=ctx.projLines(ctx.projectOf(b),'wallet',[],ctx.startMs(b),true,b);
for(const h of [24,168,720,8760]){
 const c=ctx.walletCompoundOf(b,ctx.projectOf(b).wallet,h);
 const expected=50*((1+0.05/50)**h-1);
 assert(Math.abs(c.dollars-expected)<1e-8*Math.max(1,Math.abs(expected)));
}
assert.equal((html.match(/class="wallet-compound-line"/g)||[]).length,4);
assert(html.includes('<span class="pd">/d +1.2000<span class="wallet-pct"'));
assert(html.includes('<span class="py">/365d +438.0000<span class="wallet-pct"'));
assert(!ctx.projLines({price:1},'price',[],now,true).includes('wallet-compound'));
assert(src.includes("walletPctSpark(b,{w:56,h:16})+walletCompoundHtml(b,q.wallet)"));

for(const z of [make({lastEquity:0,pending:0}),make({lastEquity:10,pending:10}),make({lastEquity:null}),make({walletGain:null}),make({},30000),make({},-10000),{pnl:{lastEquity:50,walletGain:1}}]){
 assert.equal((render(z).match(/compounded n\/a<\/span>/g)||[]).length,4,render(z));
}
assert(!render(make({},60000)).includes('n/a'));
const huge=render(make({walletGain:1000}));
assert(huge.includes('&gt;+9999%/365d'),huge);
assert(!/NaN|Infinity/.test(render(make({lastEquity:1e308,pending:0,walletGain:1}))));
for(const gain of [-0.5,-500,-50000,0,1e308]){
 const h=render(make({walletGain:gain}));
 assert(!/NaN|Infinity/.test(h),h);
 console.log(gain,h.replace(/<div[^>]*>/,'').replace(/<\/?span[^>]*>/g,' ').replace('</div>',''));
}
assert(render(make({walletGain:-500})).includes('-$50.0000 (-100.0%/d)'));
assert(render(make({walletGain:0})).includes('+$0.0000 (+0.0%/d)'));
let checked=0;
for(const m of src.matchAll(/<script>([\s\S]*?)<\/script>/g)){
 if(m[1].includes('function projLines')){new vm.Script(m[1].replace(/^const TOKEN_Q=.*$/m,'const TOKEN_Q="";'));checked++;}
}
assert.equal(checked,1);
console.log(render(b));
console.log('ok compounded wallet projections');
