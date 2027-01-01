import assert from 'assert';
import fs from 'fs';
import vm from 'vm';
const src=fs.readFileSync(new URL('../src/web/server.js',import.meta.url),'utf8');
function extract(name){
 const start=src.indexOf('function '+name+'(');
 assert(start>=0,name);
 let i=src.indexOf('{',start), depth=0;
 for(;i<src.length;i++){
   if(src[i]==='{')depth++;
   else if(src[i]==='}'&&--depth===0)return src.slice(start,i+1);
 }
 throw new Error(name);
}
const names=['fmt','fmtN','sumMarkets','projectOf','projLines','walletNum','walletPct','walletEquityOf','fmtWalletPct','walletPctHtml','walletCompoundOf','walletCompoundHtml','walletPctSpark','rateSeries','sparkDigits','sparkSvg','startMs'];
const ctx=vm.createContext({Date,Map,Number,Math,Array});
vm.runInContext(names.map(extract).join('\n'),ctx);
const now=Date.now();
const b={pnl:{startedAt:new Date(now-7200000).toISOString(),walletGain:1,lastEquity:60,pending:10},kpiSpark:{wallet:[{t:now-120000,p:null},{t:now-60000,p:0.5},{t:now,p:1}],walletEquity:[{t:now-120000,p:50},{t:now-60000,p:50},{t:now,p:50}]}};
assert.equal(ctx.walletEquityOf(b),50);
const q=ctx.projectOf(b);
const html=ctx.projLines(q,'wallet',b.kpiSpark.wallet,ctx.startMs(b),true,b);
assert(html.includes('+1.00%/h'),html);
assert(html.includes('+24.0%/d'),html);
assert.equal((html.match(/class="wallet-pct"/g)||[]).length,5);
assert(html.includes('wallet %/h')&&html.includes('<svg'),html);
assert(!/NaN|Infinity/.test(html),html);
const other=ctx.projLines({price:1},'price',[],now,true);
assert(!other.includes('wallet-pct'));
for(const equity of [0,null]){
 const z={...b,pnl:{...b.pnl,lastEquity:equity,pending:0},kpiSpark:{}};
 const h=ctx.projLines(ctx.projectOf(z),'wallet',[],now,true,z);
 assert.equal((h.match(/\(n\/a\)/g)||[]).length,5,h);
 assert(!/NaN|Infinity/.test(ctx.walletPctSpark(z)),h);
}
const young={pnl:{startedAt:new Date(now).toISOString(),walletGain:0,lastEquity:50},kpiSpark:{wallet:[{t:now,p:0}]}};
const yh=ctx.projLines(ctx.projectOf(young),'wallet',young.kpiSpark.wallet,now,true,young);
assert(yh.includes('+0.00%/h')&&!/NaN|Infinity/.test(yh),yh);
const missing={pnl:{lastEquity:50,walletGain:0}};
assert(ctx.walletPctHtml(missing,0,1,'h').includes('n/a'));
let checked=0;
for(const m of src.matchAll(/<script>([\s\S]*?)<\/script>/g)){
 if(m[1].includes('function projLines')){new vm.Script(m[1].replace(/^const TOKEN_Q=.*$/m, 'const TOKEN_Q="";'));checked++;}
}
assert.equal(checked,1);
console.log('ok wallet percentage rates and sparkline');