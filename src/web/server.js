import http from 'http';
import { createHash, timingSafeEqual } from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { WebSocketServer } from 'ws';
import { loadProjectEnv } from '../shared/env.js';
import { backtestRungs } from '../shared/rungs.js';
import { cachedSessionSummaries } from '../shared/session-summary.js';
import { apeBuy, apeMove, apePage, apePortfolios, apePositions, apeReady, apeSell } from '../manual/ape.js';
import { loadEnvFile } from '../shared/env.js';

loadProjectEnv(process.env.BOT_CONFIG || 'configs/web.env');
loadEnvFile('configs/ape.env', { override: false });
loadEnvFile('data/keys.env', { override: true });

const PORT = Number(process.env.STATUS_PORT || 8787);
const TOKEN = process.env.STATUS_TOKEN || '';
const bots = new Map();
const venueBooks = new Map();
const venueScans = new Map();
const botKids = new Map();
const botLogs = new Map();
function pushLog(name, line) {
  const arr = botLogs.get(name) || [];
  arr.push(String(line).replace(/\s+$/, '').slice(0, 180));
  while (arr.length > 200) arr.shift();
  botLogs.set(name, arr);
}
function startBot(name) {
  if (REQUIRE_DASHBOARD_TOKEN) throw new Error('Starting bots from the dashboard is disabled on this deployment');
  const spec = BOT_CMDS[name];
  if (!spec) throw new Error('unknown bot ' + name);
  const cur = botKids.get(name);
  if (cur && cur.exitCode == null && !cur.killed) return { ok: true, already: true };
  const kid = spawn(process.execPath, [spec[0]], {
    cwd: process.cwd(),
    env: { ...process.env, BOT: name, BOT_CONFIG: spec[1], STATUS_URL: 'http://127.0.0.1:' + (process.env.STATUS_PORT || 8787) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const take = (buf) => String(buf).split(/\n/).forEach((line) => { if (line) pushLog(name, line); });
  kid.stdout.on('data', take);
  kid.stderr.on('data', take);
  kid.on('exit', (code) => {
    pushLog(name, 'exit ' + code);
    if (botKids.get(name) === kid) botKids.delete(name);
  });
  botKids.set(name, kid);
  pushLog(name, 'started pid ' + kid.pid);
  return { ok: true, pid: kid.pid };
}
const BOT_CMDS = {
  ladder: ['src/bots/ladder/index.js', 'configs/ladder.env'],
  grid: ['src/bots/grid/index.js', 'configs/grid.env'],
  comp: ['src/bots/comp/index.js', 'configs/comp.env'],
};
let maskedCache = { at: 0, masked: {} };
function maskedBots() {
  const now = Date.now();
  if (now - maskedCache.at < 60000) return maskedCache.masked;
  const masked = {};
  for (const name of Object.keys(BOT_CMDS)) {
    try {
      const r = spawnSync('systemctl', ['is-enabled', 'crypto-mm-' + name], { encoding: 'utf8', timeout: 3000 });
      masked[name] = String(r.stdout || '').trim() === 'masked';
    } catch { masked[name] = false; }
  }
  maskedCache = { at: now, masked };
  return masked;
}
function botRunning() {
  const out = {};
  for (const name of Object.keys(BOT_CMDS)) {
    const kid = botKids.get(name);
    out[name] = !!(kid && kid.exitCode == null && !kid.killed);
  }
  out.masked = maskedBots();
  return out;
}
function reloadBot(name) {
  if (REQUIRE_DASHBOARD_TOKEN) throw new Error('Reloading bots from the dashboard is disabled on this deployment');
  const kid = botKids.get(name);
  if (!kid) return { ok: false, error: 'not running from UI' };
  kid.kill('SIGUSR2');
  return { ok: true };
}
function stopBot(name) {
  const kid = botKids.get(name);
  if (!kid) return { ok: true, already: true };
  kid.kill('SIGINT');
  return { ok: true };
}
const pendingLive = new Map();
const sparks = new Map();
const volSparks = new Map();
const rangeSparks = new Map();
const sparkFills = new Map();
const SPARK_MS = Number(process.env.SPARK_WINDOW_MS || 15 * 60 * 1000);
const SPARK_GAP = Number(process.env.SPARK_SAMPLE_MS || 1000);
const KPI_SPARK_MS = Number(process.env.KPI_SPARK_MS || 6 * 60 * 60 * 1000);
const KPI_SPARK_GAP = Number(process.env.KPI_SPARK_GAP_MS || 60 * 1000);
const kpiSparks = new Map();
const lastMovers = new Map();
function noteKpiSpark(bot, snap) {
  if (!bot || !snap) return;
  const now = Date.now();
  const arr = kpiSparks.get(bot) || [];
  const last = arr[arr.length - 1];
  if (last && now - last.t < KPI_SPARK_GAP) {
    last.v = snap;
    kpiSparks.set(bot, arr);
    return;
  }
  arr.push({ t: now, v: snap });
  while (arr.length && now - arr[0].t > KPI_SPARK_MS) arr.shift();
  kpiSparks.set(bot, arr);
}
const kpiSparkFile = path.join(process.cwd(), 'data', 'web-kpi-sparks.json');
try {
  if (fs.existsSync(kpiSparkFile)) {
    const saved = JSON.parse(fs.readFileSync(kpiSparkFile, 'utf8'));
    const now = Date.now();
    for (const [bot, rows] of Object.entries(saved || {})) {
      if (Array.isArray(rows)) kpiSparks.set(bot, rows.filter((x) => x && Number.isFinite(x.t) && now - x.t <= KPI_SPARK_MS && x.v));
    }
  }
} catch (e) { console.warn('kpi spark restore', e.message); }
function saveKpiSparks() {
  try {
    fs.mkdirSync(path.dirname(kpiSparkFile), { recursive: true });
    const tmp = kpiSparkFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(kpiSparks)), { mode: 0o600 });
    fs.renameSync(tmp, kpiSparkFile);
  } catch (e) { console.warn('kpi spark save', e.message); }
}
setInterval(saveKpiSparks, 60000).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { saveKpiSparks(); process.exit(0); });

function kpiWalletEquity(pnl) {
  if (!pnl || pnl.lastEquity == null) return null;
  const eq = Number(pnl.lastEquity) - (Number(pnl.pending) || 0);
  return Number.isFinite(eq) && eq > 0 ? eq : null;
}
function kpiSeries(bot, key) {
  return (kpiSparks.get(bot) || []).map((x) => {
    const v = (x.v || {})[key];
    return { t: x.t, p: v == null || !Number.isFinite(Number(v)) ? null : Number(v) };
  });
}

function noteSparks(bot, markets) {
  const now = Date.now();
  const seen = new Set();
  for (const m of markets || []) {
    const mid = parseFloat(m.mid);
    if (!(mid > 0) || !m.symbol) continue;
    const k = bot + ':' + m.symbol;
    seen.add(k);
    const arr = sparks.get(k) || [];
    const last = arr[arr.length - 1];
    if (!last || now - last.t >= SPARK_GAP) arr.push({ t: now, p: mid });
    else { last.p = mid; last.t = now; }
    while (arr.length && now - arr[0].t > SPARK_MS) arr.shift();
    sparks.set(k, arr);
  }
  if (bot) {
    const prefix = String(bot) + ':';
    for (const [k, arr] of sparks) {
      if (!k.startsWith(prefix) || seen.has(k) || !arr.length) continue;
      const last = arr[arr.length - 1];
      if (now - last.t >= SPARK_GAP) arr.push({ t: now, p: last.p, held: true });
    }
  }
  pruneSparks();
}
function holdAllSparks() {
  const now = Date.now();
  for (const [, arr] of sparks) {
    if (!arr.length) continue;
    const last = arr[arr.length - 1];
    if (now - last.t >= SPARK_GAP) arr.push({ t: now, p: last.p, held: true });
  }
  pruneSparks();
}
setInterval(holdAllSparks, SPARK_GAP);

function noteRangeSparks(bot, movers) {
  const now = Date.now();
  for (const m of movers || []) {
    const rng = Number(m.rangePct || 0);
    if (!m.symbol) continue;
    const k = bot + ':' + String(m.symbol).toUpperCase();
    const arr = rangeSparks.get(k) || [];
    const last = arr[arr.length - 1];
    if (!last || now - last.t >= SPARK_GAP) arr.push({ t: now, p: rng });
    else last.p = rng;
    while (arr.length && now - arr[0].t > SPARK_MS) arr.shift();
    rangeSparks.set(k, arr);
  }
}
function noteVolSparks(bot, markets) {
  const now = Date.now();
  for (const m of markets || []) {
    if (!m.symbol) continue;
    const vol = Number(m.buyUsd || 0) + Number(m.sellUsd || 0);
    const k = bot + ':' + m.symbol;
    const arr = volSparks.get(k) || [];
    const last = arr[arr.length - 1];
    if (!last || now - last.t >= SPARK_GAP) arr.push({ t: now, p: vol });
    else last.p = vol;
    while (arr.length && now - arr[0].t > SPARK_MS) arr.shift();
    volSparks.set(k, arr);
  }
}

function downsample(points, maxPts) {
  const arr = points || [];
  if (arr.length <= maxPts) return arr;
  const out = [];
  const step = (arr.length - 1) / (maxPts - 1);
  for (let i = 0; i < maxPts; i++) out.push(arr[Math.round(i * step)]);
  return out;
}
function pruneSparks() {
  const cut = Date.now() - SPARK_MS;
  for (const [k, arr] of sparks) {
    while (arr.length && arr[0].t < cut) arr.shift();
    if (!arr.length) sparks.delete(k);
  }
  for (const [k, arr] of sparkFills) {
    const keep = (arr || []).filter((f) => Date.parse(f.ts || 0) >= cut);
    if (keep.length) sparkFills.set(k, keep);
    else sparkFills.delete(k);
  }
}
function sparkSeries(bot, symbol) {
  return downsample(sparks.get(bot + ':' + symbol) || [], Number(process.env.SPARK_UI_POINTS || 180));
}
function noteSparkFill(bot, fill) {
  const sym = String(fill.symbol || '').toUpperCase() || String(fill.pair || '').split('-')[0].toUpperCase();
  if (!sym) return;
  const k = bot + ':' + sym;
  const arr = sparkFills.get(k) || [];
  arr.push({ ...fill, ts: fill.ts || new Date().toISOString() });
  const cut = Date.now() - SPARK_MS;
  sparkFills.set(k, arr.filter((f) => Date.parse(f.ts || 0) >= cut));
}
function sparkFillsFor(bot, symbol) {
  const cut = Date.now() - SPARK_MS;
  return (sparkFills.get(bot + ':' + String(symbol || '').toUpperCase()) || []).filter((f) => Date.parse(f.ts || 0) >= cut);
}

const REQUIRE_DASHBOARD_TOKEN = process.env.DASHBOARD_REQUIRE_TOKEN === '1';
if (REQUIRE_DASHBOARD_TOKEN && !TOKEN) {
  console.error('STATUS_TOKEN is required');
  process.exit(1);
}
function auth(req) {
  if (!TOKEN) return !REQUIRE_DASHBOARD_TOKEN;
  const same = (v) => typeof v === 'string' && v.length > 0 &&
    timingSafeEqual(createHash('sha256').update(v).digest(), createHash('sha256').update(TOKEN).digest());
  let u;
  try { u = new URL(req.url, 'http://local'); } catch { return false; }
  if (same(req.headers['x-status-token']) || same(u.searchParams.get('token'))) return true;
  return String(req.headers.cookie || '').split(';').some((c) => {
    const t = c.trim();
    return t.startsWith('crypto_mm_status=') && same(t.slice('crypto_mm_status='.length));
  });
}
function mergeFills(prev, incoming) {
  const map = new Map();
  for (const f of [...(incoming || []), ...(prev || [])]) {
    const id = String(f.orderId || f.id || '') + '|' + String(f.ts || '') + '|' + String(f.price || '') + '|' + String(f.size || '');
    if (!map.has(id)) map.set(id, f);
  }
  return [...map.values()].sort((a, b) => Date.parse(b.ts || 0) - Date.parse(a.ts || 0)).slice(0, 10);
}
function mergeMarkets(prev, incoming) {
  const by = new Map((prev || []).map((m) => [String(m.symbol || '').toUpperCase(), { ...m }]));
  const seen = new Set();
  for (const m of incoming || []) {
    const k = String(m.symbol || '').toUpperCase();
    if (!k) continue;
    seen.add(k);
    const old = by.get(k) || {};
    const live = old.orderTs && Date.now() - old.orderTs < 20000;
    const orders = live && old.orders && old.orders.length ? old.orders : (m.orders || old.orders || []);
    const open = (orders || []).filter((o) => o.status === 'open');
    const fromBook = (side) => open.filter((o) => o.side === side).reduce((s, o) => s + Number(o.usd != null ? o.usd : Number(o.size) * Number(o.price) || 0), 0);
    by.set(k, {
      ...old,
      ...m,
      orders,
      orderTs: live ? old.orderTs : (m.orders ? Date.now() : old.orderTs),
      bidUsd: open.length ? fromBook('buy') : (Array.isArray(orders) && m.orders ? 0 : (m.bidUsd != null ? m.bidUsd : old.bidUsd)),
      askUsd: open.length ? fromBook('sell') : (Array.isArray(orders) && m.orders ? 0 : (m.askUsd != null ? m.askUsd : old.askUsd)),
      bids: open.length ? open.filter((o) => o.side === 'buy').length : (Array.isArray(orders) && m.orders ? 0 : m.bids),
      asks: open.length ? open.filter((o) => o.side === 'sell').length : (Array.isArray(orders) && m.orders ? 0 : m.asks),
    });
  }
  if (seen.size) {
    for (const k of [...by.keys()]) if (!seen.has(k)) by.delete(k);
  }
  return [...by.values()];
}
function dashEnrich(b) {
  if (!b || !/^as-/.test(String(b.bot || ''))) return b;
  const pnl = { ...(b.pnl || {}) };
  if (pnl.makerPnl == null && pnl.makerCapture != null) pnl.makerPnl = Number(pnl.makerCapture) || 0;
  if (pnl.walletGain == null && pnl.tradingPnl != null) pnl.walletGain = Number(pnl.tradingPnl) || 0;
  if (pnl.startedAt == null) pnl.startedAt = pnl.startTime || pnl.sessionStart || b.sessionStart || null;
  if (pnl.takerFees == null) pnl.takerFees = 0;
  const markets = (b.markets || []).map((m) => {
    const orders = (m.orders || []).map((o) => ({ ...o, usd: o.usd != null ? o.usd : (Number(o.price) || 0) * (Number(o.size) || 0), level: o.level != null ? o.level : 1 }));
    const open = orders.filter((o) => String(o.status || 'open') === 'open');
    const out = { ...m, orders };
    if (!open.length) {
      if (!(Number(out.bids) > 0)) out.bidUsd = 0;
      if (!(Number(out.asks) > 0)) out.askUsd = 0;
    }
    if (out.fee == null && pnl.feeBps != null) out.fee = pnl.feeBps;
    return out;
  });
  let working = b.working;
  if (!working) {
    let bids = 0; let asks = 0;
    for (const m of markets) {
      const open = (m.orders || []).filter((o) => String(o.status || 'open') === 'open');
      if (open.length) {
        bids += open.filter((o) => o.side === 'buy').reduce((s, o) => s + Number(o.usd || 0), 0);
        asks += open.filter((o) => o.side === 'sell').reduce((s, o) => s + Number(o.usd || 0), 0);
      } else {
        bids += Number(m.bidUsd || 0); asks += Number(m.askUsd || 0);
      }
    }
    working = { bids, asks, fills: pnl.fills != null ? pnl.fills : (b.fills || []).length };
  }
  const fills = (b.fills || []).map((f) => ({ ...f, notional: f.notional != null ? f.notional : (Number(f.price) || 0) * (Number(f.size) || 0) }));
  return { ...b, pnl, markets, working, fills };
}
function collect() {
  return [...bots.values()].map(dashEnrich).sort((a, b) => String(a.bot).localeCompare(String(b.bot))).map((b) => ({
    ...b,
    kpiSpark: {
      wallet: kpiSeries(b.bot, 'wallet'),
      walletEquity: kpiSeries(b.bot, 'walletEquity'),
      price: kpiSeries(b.bot, 'price'),
      maker: kpiSeries(b.bot, 'maker'),
      fees: kpiSeries(b.bot, 'fees'),
      net: kpiSeries(b.bot, 'net'),
      vol: kpiSeries(b.bot, 'vol'),
      bank: kpiSeries(b.bot, 'bank'),
    },
    edgeBps: b.edgeBps,
    markets: (b.markets || []).map((m) => ({ ...m, spark: sparkSeries(b.bot, m.symbol), volSpark: volSparks.get(b.bot + ':' + m.symbol) || [], rangeSpark: rangeSparks.get(b.bot + ':' + String(m.symbol).toUpperCase()) || [], sparkFills: (Array.isArray(m.sparkFills) && m.sparkFills.length) ? m.sparkFills : sparkFillsFor(b.bot, m.symbol), rungs: backtestRungs(sparkSeries(b.bot, m.symbol), parseFloat(m.fee)), edgeBps: m.edgeBps })),
    movers: (b.movers || []).map((m) => ({ ...m, rangeSpark: rangeSparks.get(b.bot + ':' + String(m.symbol).toUpperCase()) || [] })),
    moversVol: (b.moversVol && b.moversVol.length) ? b.moversVol : (lastMovers.get(b.bot+':vol') || []),
    moversPrice: (b.moversPrice && b.moversPrice.length) ? b.moversPrice : (lastMovers.get(b.bot+':px') || []),
  }));
}

const MARKET_PAGE = `<!doctype html><html><head><meta charset="utf-8"/><title>market</title>
<style>body{font:14px ui-sans-serif,system-ui;background:#0e1116;color:#e7ecf3;margin:16px}a{color:#79c0ff;text-decoration:none}.card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:12px;margin:10px 0}table{border-collapse:collapse;width:100%}td,th{padding:4px 6px;border-bottom:1px solid #30363d;text-align:left}th{color:#8b98a5}.up{color:#3fb950}.dn{color:#f85149}svg{width:100%;height:180px;background:#0e1116}</style>
</head><body>
<p><a href="/">status</a> <a href="/slow">1-minute</a></p>
<h1 id="title">market</h1>
<div id="root">loading</div>
<script>
const q=new URLSearchParams(location.search);
const bot=q.get('bot')||'';
const symbol=(q.get('symbol')||'').toUpperCase();
function esc(s){return String(s??'').replace(/&/g,'&').replace(/</g,'<');}
function n(v){return Number.isFinite(Number(v))?Number(v).toFixed(2):'';}
function spark(pts,fills){
  const p=(pts||[]).map(x=>Number(x.p||x.mid)).filter(x=>x>0);
  if(p.length<2) return '';
  const lo=Math.min.apply(null,p), hi=Math.max.apply(null,p), w=640, h=160;
  const d=p.map((v,i)=>((i/(p.length-1))*w).toFixed(1)+','+(h-4-((v-lo)/Math.max(hi-lo,1e-9))*(h-8)).toFixed(1)).join(' ');
  return '<svg viewBox="0 0 '+w+' '+h+'"><polyline fill="none" stroke="#79c0ff" stroke-width="2" points="'+d+'"/></svg><div>lo '+lo+' hi '+hi+' n='+p.length+'</div>';
}
function draw(d){
  const b=(d.bots||[]).find(x=>x.bot===bot)||(d.bots||[])[0];
  if(!b){document.getElementById('root').textContent='no bot';return;}
  const m=(b.markets||[]).find(x=>String(x.symbol).toUpperCase()===symbol);
  document.getElementById('title').textContent=(b.bot||'')+' '+symbol;
  if(!m){document.getElementById('root').textContent='not in the current set';return;}
  const fills=(b.fills||[]).filter(f=>String(f.symbol||'').toUpperCase()===symbol).slice(-20).reverse();
  const orders=(m.orders||[]).slice().sort((a,c)=>Number(c.price)-Number(a.price));
  document.getElementById('root').innerHTML=
    '<div class="card"><p>mid '+(m.closed&&!(Number(m.mid)>0)?'—':esc(m.mid))+'  weight '+esc(m.w||'')+'  vol '+esc(m.vol||'')+'  fee '+esc(m.fee||'')+'  edge '+(m.edgeBps==null?'':m.edgeBps)+'</p><p>'+esc(m.why||'')+'</p>'+
    '<p>maker '+n(m.makerPnl)+'  price '+n(m.pricePnl)+'  fees '+n(m.fees)+'  inv $'+n(m.invUsd)+'  buy $'+n(m.buyUsd)+'  sell $'+n(m.sellUsd)+'</p>'+
    spark(m.spark,m.sparkFills)+spark(m.volSpark)+spark(m.rangeSpark)+'</div>'+
    '<div class="card"><h2>orders</h2><table><tr><th>side</th><th>lvl</th><th>px</th><th>size</th><th>$</th><th>status</th></tr>'+
    orders.map(o=>'<tr><td class="'+(o.side==='buy'?'up':'dn')+'">'+esc(o.side)+'</td><td>'+esc(o.level)+'</td><td>'+esc(o.price)+'</td><td>'+esc(o.size)+'</td><td>'+n(o.usd)+'</td><td>'+esc(o.status)+'</td></tr>').join('')+
    '</table></div>'+
    '<div class="card"><h2>fills</h2><table><tr><th>side</th><th>px</th><th>size</th><th>fee</th></tr>'+
    fills.map(f=>'<tr><td>'+esc(f.side)+'</td><td>'+esc(f.price)+'</td><td>'+esc(f.size)+'</td><td>'+esc(f.fee)+'</td></tr>').join('')+
    '</table></div>';
}
function tick(){fetch('/api/status').then(r=>r.json()).then(draw).catch(e=>{document.getElementById('root').textContent=e.message;});}
tick(); setInterval(tick, 5000);
</script></body></html>`;

const SLOW_PAGE = `<!doctype html><html><head><meta charset="utf-8"/><title>crypto-mm 1m</title>
<style>body{font:13px ui-sans-serif,system-ui;background:#0e1116;color:#e7ecf3;margin:16px}a{color:#79c0ff}table{border-collapse:collapse;width:100%;margin:8px 0}td,th{padding:3px 6px;border-bottom:1px solid #30363d;text-align:left}th{color:#8b98a5}.card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:10px;margin:10px 0}.up{color:#3fb950}.dn{color:#f85149}</style>
</head><body>
<h1>1-minute status <a href="/">live</a></h1>
<p id="meta">loading</p>
<div id="root"></div>
<script>
function esc(s){return String(s??'').replace(/&/g,'&').replace(/</g,'<');}
function n(v){return Number.isFinite(Number(v))?Number(v).toFixed(2):'';}
function s(v){if(!Number.isFinite(Number(v)))return 'n/a';const x=Number(v);return (x>=0?'+':'')+x.toFixed(4);}
function draw(d){
  const rows=d.bots||[];
  document.getElementById('meta').textContent=new Date().toLocaleTimeString()+'  '+rows.length+' bot(s)  next refresh 60s';
  document.getElementById('root').innerHTML=rows.map(function(b){
    const p=b.pnl||{}; const w=b.working||{};
    const mk=(b.markets||[]).map(function(m){
      return '<tr'+(m.closed?' style="opacity:.45" title="not quoted now"':'')+'><td>'+esc(m.symbol)+(m.closed?' (not quoted)':'')+'</td><td>'+(m.closed&&!(Number(m.mid)>0)?'—':esc(m.mid))+'</td><td>'+esc(m.w||'')+'</td><td>'+(m.bids||0)+'/'+(m.asks||0)+'</td><td>'+n(m.bidUsd)+'</td><td>'+n(m.askUsd)+'</td><td>'+n(m.buyUsd)+'</td><td>'+n(m.sellUsd)+'</td></tr>';
    }).join('');
    return '<div class="card"><h2>'+esc(b.bot)+' '+esc(b.exchange||'')+'</h2><p>wallet '+s(p.walletGain)+'  price '+s(p.pricePnl)+'  maker '+s(p.makerPnl)+'  fees '+s(-(p.fees||0))+'  cash '+n(w.cash)+'  inv '+n(w.inventory)+'  eq '+n(w.equity)+'</p><table><tr><th>mkt</th><th>mid</th><th>w</th><th>b/a</th><th>bid$</th><th>ask$</th><th>buy$</th><th>sell$</th></tr>'+mk+'</table></div>';
  }).join('')||'<p>no bot reports</p>';
}
function tick(){fetch('/api/status').then(r=>r.json()).then(draw).catch(function(e){document.getElementById('meta').textContent=e.message;});}
tick(); setInterval(tick, 60000);
</script></body></html>`;

const PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8"/>
<title>crypto-mm status</title>
<style>
:root{color-scheme:dark}
body{font-family:ui-sans-serif,system-ui,sans-serif;background:#0e1116;color:#e7ecf3;margin:0;font-size:13px}
#chrome{position:sticky;top:0;z-index:30;background:#0e1116;padding:10px 14px 6px}
#shell{display:flex;align-items:flex-start;gap:12px;padding:0 14px 0}
#pin{flex:1;min-width:0;max-height:40vh;overflow-y:auto;background:#0e1116;padding:0 0 8px;border-bottom:1px solid #30363d}
#bank.bank-card,#hold.bank-card{position:sticky;top:10px;flex:0 0 200px;max-height:40vh;overflow:hidden;display:flex;flex-direction:column;background:#161b22;border:1px solid #30363d;border-radius:12px;padding:8px 10px}
#root{padding:10px 14px 24px}
h1{font-size:17px;font-weight:600;margin:0 0 8px}
h2{font-size:13px;margin:0 0 8px}
h2 small,.age{color:#8b98a5;font-weight:400;margin-left:8px}
.card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:10px 12px;margin:10px 0}
.kpi{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:8px}
.kpi div{min-width:72px}
.kpi label{display:block;font-size:10px;color:#8b98a5;text-transform:uppercase}
.kpi b{font-size:14px}
.kpi span{display:block;font-size:11px;color:#8b98a5}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{text-align:left;padding:3px 6px;border-bottom:1px solid #30363d}
th{color:#8b98a5;font-weight:500}
.ord,tr.orders td{color:#8b98a5;font-size:12px;font-family:ui-monospace,monospace}
.api-wrap{display:flex;gap:24px;flex-wrap:wrap;margin:8px 0 14px}
.api{font-size:12px;color:#8b98a5;flex:1;min-width:260px}
.api h3{margin:0 0 6px;font-size:12px;color:#c8d1da;text-transform:uppercase;letter-spacing:.04em}
.api ul{margin:4px 0 0 16px;font-family:ui-monospace,monospace}
.mid{color:#79c0ff}
.sell{color:#f85149}
.buy{color:#3fb950}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:#f85149}
.dot.ok{background:#3fb950}
.split{display:flex;gap:20px;align-items:flex-start;flex-wrap:wrap}
.split .wallet{flex:0 0 280px;max-width:320px}
.split .markets{flex:1;min-width:420px}
.book{width:auto;min-width:280px;font-family:ui-monospace,monospace;font-size:11px}
.book th,.book td{border:0;padding:1px 6px;line-height:1.25}
.book td.px{text-align:right;font-variant-numeric:tabular-nums}
tr.sell,tr.sell td{color:#f85149}
tr.buy,tr.buy td{color:#3fb950}
tr.mid,tr.mid td{color:#79c0ff;font-weight:600}
.spark{vertical-align:middle;display:block}.spark-wrap{display:flex;flex-direction:column;align-items:flex-start;gap:0}.spark-row{display:flex;flex-direction:row;align-items:center;gap:2px}.spark-time{font-size:7px;opacity:.75;writing-mode:vertical-rl;transform:rotate(180deg);line-height:1;letter-spacing:.02em;flex:0 0 auto}.spark-hl{font-size:7px;opacity:.75;line-height:1.1;font-variant-numeric:tabular-nums}.spark-hl.hi{color:#3fb950}.spark-hl.lo{color:#f85149}
.book-wrap{display:flex;gap:12px;align-items:flex-start}
.book-wrap .mfills{font-size:11px;min-width:160px}.book-wrap .mpnl{font-size:11px;min-width:110px;font-variant-numeric:tabular-nums}
.book-wrap .mfills .buy{color:#3fb950}.book-wrap .mfills .sell{color:#f85149}
.sess{margin:10px 0;font-size:11px;overflow:auto}.sess table{width:100%;border-collapse:collapse}.sess td,.sess th{padding:2px 6px;text-align:left}.sess tfoot td,.sess tr.sum td{font-weight:600;border-top:1px solid #30363d;background:#0d1117}.live-cfg{margin:10px 0;padding:8px;background:#111827;border-radius:8px}.live-cfg form{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:6px}.live-cfg label{font-size:10px;color:#9ca3af;display:flex;flex-direction:column}.live-cfg input{background:#0b1220;border:1px solid #1f2937;color:#e5e7eb;padding:3px 5px;font-size:11px}.live-cfg button{grid-column:1/-1;padding:6px}.fills{margin-top:12px;font-size:12px}
.fills td{font-family:ui-monospace,monospace}
#board.board{display:flex;flex-direction:row;flex-wrap:wrap;align-items:flex-start;justify-content:center;gap:12px;margin:8px 0 14px;width:100%}
#board .board-card{flex:0 1 auto;width:auto;max-width:100%;display:inline-flex;flex-direction:column;align-items:center;background:#161b22;border:1px solid #30363d;border-radius:12px;padding:8px 10px;margin:0;box-sizing:border-box}
.board-card h2{margin:0 0 6px;text-align:center}
.hdr-stats{display:flex;gap:12px;margin:0 0 6px;font-size:11px;justify-content:center;flex-wrap:wrap}
.hdr-stats .col{display:flex;flex-direction:column;gap:1px}
.hdr-stats label{color:#8b98a5;font-size:10px}
.hdr-stats b{font-size:13px}
.hdr-stats span{color:#8b98a5}
.kpi span.wallet-pct,.hdr-stats span.wallet-pct{display:inline;font-size:inherit;opacity:1}
.wallet-compound{display:flex;flex-direction:column;gap:1px;margin-top:4px;padding-top:4px;border-top:1px solid #30363d;font-size:11px;color:#79c0ff;text-align:left;white-space:nowrap}
.kpi .wallet-compound span,.hdr-stats .wallet-compound span{display:block;font-size:11px;color:#79c0ff;opacity:1}
.kpi .wallet-compound span.wallet-compound-title,.hdr-stats .wallet-compound span.wallet-compound-title{font-weight:600}
.kpi span.ph{font-size:12px}.kpi span.pd{font-size:11px;opacity:.95}
.kpi span.pw{font-size:10px;opacity:.85}.kpi span.pm{font-size:9px;opacity:.75}
.kpi span.py{font-size:8px;opacity:.65}
.hdr-stats .pw{font-size:10px}.hdr-stats .pm{font-size:9px}.hdr-stats .py{font-size:8px;opacity:.7}
.hold-card{display:flex;flex-wrap:wrap;gap:6px;justify-content:center;margin:0 0 6px;font-size:11px}
.hold-card .hr{background:#161b22;border:1px solid #30363d;border-radius:6px;padding:3px 7px}
.hold-card .hr b{margin-right:4px}
.board-card .sparks{display:flex;flex-direction:row;flex-wrap:wrap;align-items:stretch;justify-content:center;gap:8px;line-height:normal;width:100%}
.board-card .why{font-size:11px;color:#8b98a5;margin:4px 0 8px;line-height:1.4}
.board-card .cell .sym{font-size:12px;font-weight:600}
.board-card .cell .sz{font-size:10px;color:#8b98a5;line-height:1.2;min-height:2.2em;margin-top:auto}
.movers{display:flex;flex-direction:row;flex-wrap:wrap;justify-content:center;align-items:flex-start;gap:6px;margin:6px 0 4px;width:100%}
.movers .row{display:flex;flex-wrap:nowrap;justify-content:flex-start;align-items:flex-end;gap:6px;max-width:100%;overflow-x:auto}
.movers .mv{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:4px 6px;min-width:72px;text-align:center;flex:0 0 auto}
.movers .mv .s{font-weight:600;font-size:11px}
.movers .mv .r{font-size:10px;font-variant-numeric:tabular-nums}
.movers .up{color:#3fb950}.movers .dn{color:#f85149}
.movers h3{margin:0;font-size:11px;color:#8b98a5;font-weight:600;text-align:center;width:100%}
.movers .botg{display:flex;flex-direction:column;align-items:center;background:#161b22;border:1px solid #30363d;border-radius:10px;padding:6px 8px;margin:0 4px;width:auto;max-width:100%;flex:0 1 auto;box-sizing:border-box}
.movers .botg .bn{width:100%;text-align:center;font-size:10px;color:#8b98a5}
.movers .botg .sub{width:100%;text-align:center;font-size:9px;color:#8b98a5;margin-top:4px}
#top-row{display:flex;flex-wrap:nowrap;justify-content:flex-start;align-items:stretch;gap:12px;width:100%;flex:1;min-height:0;overflow:hidden}
#board.board{flex:1 1 auto;min-width:0}
#bank .bank-list,#hold .bank-list{overflow-y:auto;flex:1;min-height:0;font-size:11px;font-variant-numeric:tabular-nums}
#bank table,#hold table{width:100%;border-collapse:collapse}
#bank td,#hold td{padding:1px 4px}
#bank h3,#hold h3{margin:0 0 2px;font-size:12px}
#bank .bank-total,#hold .bank-total{font-size:16px;font-weight:700;margin:0 0 6px;font-variant-numeric:tabular-nums}
</style>
</head>
<body>
<div id="chrome">
<h1>crypto-mm status <span class="age" id="conn"><span class="dot"></span>connecting</span> <a href="/ape">manual ape</a> <a href="/slow">1-minute status</a></h1>
<p class="age" id="meta">waiting for bots</p>
<div id="botctl" class="age"></div>
<div id="botlogs" style="display:flex;gap:8px;align-items:stretch;flex-wrap:wrap"></div>
</div>
<div id="shell">
<div id="pin">
<div id="movers" class="movers"></div>
<div id="top-row">
<div id="board" class="board"></div>
</div>
</div>
<div id="hold" class="bank-card"></div>
<div id="bank" class="bank-card"></div>
</div>
<div id="root"></div>
<div id="sessions"></div>
<div class="card" id="keys">
  <h2>API keys</h2>
  <p class="age">Saved on this box only, in data/keys.env. Leave a field blank to keep the current value.</p>
  <form id="keyform">
    <label>as-coinbase key <input name="COINBASE_API_KEY" autocomplete="off"/></label>
    <label>as-coinbase secret <input name="COINBASE_API_SECRET" type="password" autocomplete="off"/></label>
    <label>grid key <input name="GRID_COINBASE_API_KEY" autocomplete="off"/></label>
    <label>grid secret <input name="GRID_COINBASE_API_SECRET" type="password" autocomplete="off"/></label>
    <label>ape key <input name="APE_COINBASE_API_KEY" autocomplete="off"/></label>
    <label>ape secret <input name="APE_COINBASE_API_SECRET" type="password" autocomplete="off"/></label>
    <label>ape portfolio uuid <input name="APE_PORTFOLIO_UUID" autocomplete="off"/></label>
    <label>bank key <input name="BANK_COINBASE_API_KEY" autocomplete="off"/></label>
    <label>bank secret <input name="BANK_COINBASE_API_SECRET" type="password" autocomplete="off"/></label>
    <label>bank portfolio uuid <input name="BANK_PORTFOLIO_UUID" autocomplete="off"/></label>
    <button type="submit">save keys</button>
    <span class="age" id="keymsg"></span>
  </form>
</div>
<script>
function esc(s){return String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function fmt(n){if(n==null||!Number.isFinite(Number(n)))return 'n/a';const x=Number(n);return (x>=0?'+':'')+x.toFixed(4);}
function fmtN(n){if(n==null||!Number.isFinite(Number(n)))return '';return Number(n).toFixed(2);}
function sumMarkets(b,key){return (b.markets||[]).reduce((s,m)=>s+Number(m[key]||0),0);}
function weightOf(m){return Number(m.wNum||parseFloat(m.w)||0);}
function ourSpread(m){
  if(m.spreadBps!=null&&Number.isFinite(Number(m.spreadBps))) return Number(m.spreadBps);
  const buys=(m.orders||[]).filter(o=>String(o.side).toLowerCase()==='buy');
  const sells=(m.orders||[]).filter(o=>String(o.side).toLowerCase()==='sell');
  const bid=buys.reduce((x,o)=>Math.max(x,Number(o.price)||0),0);
  const ask=sells.reduce((x,o)=>{const p=Number(o.price);return p>0&&(x===0||p<x)?p:x;},0);
  const mid=Number(m.mid)||((bid&&ask)?(bid+ask)/2:0);
  if(!(bid>0&&ask>0&&mid>0)) return null;
  return ((ask-bid)/mid)*10000;
}
function feeBpsOf(m){
  const n=parseFloat(m.fee);
  return Number.isFinite(n)?n:null;
}
function fmtSpread(m){
  const spr=ourSpread(m);
  if(spr==null) return '';
  const pct=(spr/100).toFixed(2)+'%';
  const fee=feeBpsOf(m);
  if(fee==null) return pct+' ('+spr.toFixed(0)+'bps)';
  const extra=spr-fee;
  const rel=(extra>=0?'+':'')+extra.toFixed(0)+'bps vs fee';
  return pct+' ('+rel+')';
}

function projectOf(b){
  const started=startMs(b);
  const hours=Math.max((Date.now()-(started||Date.now()))/3600000, 1/60);
  const vol=sumMarkets(b,'buyUsd')+sumMarkets(b,'sellUsd');
  const pnl=b.pnl||{};
  const bankRun=Number(b.bankedRun||0);
  return {
    hours,
    vol: vol/hours,
    maker: Number(pnl.makerPnl||0)/hours,
    fees: Number(pnl.fees||0)/hours,
    net: (Number(pnl.makerPnl||0)-Number(pnl.fees||0))/hours,
    wallet: Number(pnl.walletGain||0)/hours,
    price: Number(pnl.pricePnl||0)/hours,
    bank: bankRun/hours,
  };
}
function projLines(q, key, sparkPts, t0, money, walletBot){
  const h=q[key], d=h*24, w=h*24*7, m=h*24*30, y=h*24*365;
  const show=money?fmt:fmtN;
  const pre=money?'':'$';
  const sign=function(v){return money?show(v):pre+show(v);};
  const pct=function(mult,unit){return walletBot?walletPctHtml(walletBot,h,mult,unit):'';};
  return '<span class="ph">/h '+sign(h)+pct(1,'h')+'</span>'+sparkSvg(rateSeries(sparkPts,t0,false))+
    '<span class="pd">/d '+sign(d)+pct(24,'d')+'</span>'+sparkSvg(rateSeries(sparkPts,t0,true))+
    '<span class="pw">/7d '+sign(w)+pct(24*7,'7d')+'</span>'+
    '<span class="pm">/30d '+sign(m)+pct(24*30,'30d')+'</span>'+
    '<span class="py">/365d '+sign(y)+pct(24*365,'365d')+'</span>'+
    (walletBot?walletPctSpark(walletBot)+walletCompoundHtml(walletBot,h):'');
}
function walletNum(v){
  if(v==null||v==='') return null;
  const n=Number(v);
  return Number.isFinite(n)?n:null;
}
function walletPct(rate,eq){
  const r=walletNum(rate), e=walletNum(eq);
  if(r==null||e==null||!(e>0)) return null;
  const v=r/e*100;
  return Number.isFinite(v)?v:null;
}
function walletEquityOf(b){
  const p=(b&&b.pnl)||{};
  let eq=walletNum(p.lastEquity);
  if(eq==null) eq=walletNum(b&&b.working&&b.working.equity);
  if(eq==null||!(eq>0)) return null;
  // Exclude transfers that have not been booked yet.
  const adjusted=eq-(walletNum(p.pending)||0);
  return Number.isFinite(adjusted)&&adjusted>0?adjusted:null;
}
function fmtWalletPct(v,unit){
  if(v==null||!Number.isFinite(v)) return 'n/a';
  const digits=unit==='h'?2:1;
  const fixed=v.toFixed(digits);
  const clean=Number(fixed)===0?(0).toFixed(digits):fixed;
  return (Number(clean)>=0?'+':'')+clean+'%/'+unit;
}
function walletPctHtml(b,rate,mult,unit){
  const p=(b&&b.pnl)||{};
  const r=walletNum(rate);
  const available=startMs(b)!=null&&walletNum(p.walletGain)!=null&&r!=null;
  const v=available?walletPct(r*mult,walletEquityOf(b)):null;
  return '<span class="wallet-pct" title="Wallet change rate as a percentage of current equity, excluding pending transfers"> ('+fmtWalletPct(v,unit)+')</span>';
}
function walletCompoundOf(b,rate,mult){
  const p=(b&&b.pnl)||{};
  const start=startMs(b), r=walletNum(rate), eq=walletEquityOf(b);
  if(start==null||!Number.isFinite(Number(start))||walletNum(p.walletGain)==null||r==null||eq==null) return null;
  // Extrapolating a session under one minute old is unreliable.
  const age=Date.now()-Number(start);
  if(!Number.isFinite(age)||age<60000) return null;
  const hourly=r/eq;
  if(Number.isNaN(hourly)) return null;
  if(hourly<=-1) return {dollars:-eq,pct:-100,eq:eq,capped:false};
  let pct;
  if(hourly===Infinity) pct=Infinity;
  else pct=Math.expm1(mult*Math.log1p(hourly))*100;
  if(Number.isNaN(pct)) return null;
  const dollars=eq*pct/100;
  return {dollars:dollars,pct:pct,eq:eq,capped:pct>9999};
}
function walletCompoundHtml(b,rate){
  const title='Hypothetical projection from current equity excluding pending transfers, compounding the hourly wallet change rate. Not a guarantee of future results.';
  let html='<div class="wallet-compound" title="'+title+'"><span class="wallet-compound-title">Compounded projections</span>';
  for(const [mult,unit] of [[24,'d'],[168,'7d'],[720,'30d'],[8760,'365d']]){
    const c=walletCompoundOf(b,rate,mult);
    let value='n/a';
    if(c){
      const amount=c.capped?c.eq*99.99:c.dollars;
      const abs=Math.abs(amount);
      let dollars;
      if(!Number.isFinite(abs)||abs>=1000000000){
        dollars=(amount<0?'&lt;-':'&gt;+')+'$999,999,999';
      }else{
        const shown=abs<0.00005?0:abs;
        const text=shown.toLocaleString('en-US',{minimumFractionDigits:4,maximumFractionDigits:4});
        dollars=(c.capped?'&gt;+':(amount<0&&shown!==0?'-':'+'))+'$'+text;
      }
      const pct=c.pct<0&&c.pct>-0.05?0:c.pct;
      const percent=c.capped?'&gt;+9999%/'+unit:(pct>=0?'+':'')+pct.toFixed(1)+'%/'+unit;
      value=dollars+' ('+percent+')';
    }
    html+='<span class="wallet-compound-line">/'+unit+' compounded '+value+'</span>';
  }
  return html+'</div>';
}
function walletPctSpark(b,opt){
  const k=(b&&b.kpiSpark)||{};
  const points=Array.isArray(k.wallet)?k.wallet:[];
  const equities=new Map();
  for(const x of (Array.isArray(k.walletEquity)?k.walletEquity:[])) if(x) equities.set(x.t,x.p);
  const current=walletEquityOf(b);
  const p=(b&&b.pnl)||{};
  const nowGain=walletNum(p.walletGain);
  const start=startMs(b);
  const series=points.map(function(x){
    const t=x?Number(x.t):0;
    const gain=x?walletNum(x.p):null;
    if(!x||start==null||gain==null||!Number.isFinite(t)||t<start) return {t:Number.isFinite(t)?t:0,p:null};
    let eq;
    if(equities.has(x.t)&&equities.get(x.t)!=null) eq=walletNum(equities.get(x.t));
    else if(equities.has(x.t)) eq=null;
    else eq=(current!=null&&nowGain!=null)?current-(nowGain-gain):null;
    const hours=Math.max((t-start)/3600000,1/60);
    return {t:t,p:walletPct(gain/hours,eq)};
  });
  const svg=sparkSvg(series,null,null,opt);
  return svg?'<div class="wallet-pct-spark"><span>wallet %/h</span>'+svg+'</div>':'';
}
function rateSeries(points, startedAt, daily){
  const t0=startedAt||((points&&points[0]&&points[0].t)||Date.now());
  return (points||[]).filter(function(x){return Number.isFinite(Number(x.p));}).map(function(x){
    const hours=Math.max((x.t-t0)/3600000, 1/60);
    return {t:x.t,p:Number(x.p)/hours*(daily?24:1)};
  });
}
function projBlock(b){
  const q=projectOf(b);
  const h=q.hours>=1?q.hours.toFixed(2)+'h':(q.hours*60).toFixed(0)+'m';
  return '';
}

function sparkDigits(vals){
  const span=Math.max.apply(null,vals)-Math.min.apply(null,vals);
  if(!(span>0)) return 4;
  if(span>=10) return 2;
  if(span>=1) return 3;
  if(span>=0.1) return 4;
  if(span>=0.01) return 5;
  return 6;
}
function sparkSvg(points, fills, orders, opt){
  const ptsIn=(!points||!points.length)?[]:(typeof points[0]==='object'&&points[0]!==null?points:points.map(function(p){return {t:0,p:p};})).filter(function(x){return x&&x.p!=null&&Number.isFinite(Number(x.p));}).map(function(x){return {t:x.t,p:Number(x.p)};});
  if(ptsIn.length<2) return '';
  const w=(opt&&opt.w)||88,h=(opt&&opt.h)||28;
  const t0=ptsIn[0].t, t1=ptsIn[ptsIn.length-1].t || t0+1;
  const spanT=Math.max(1,t1-t0);
  const marks=(fills||[]).map(function(f){
    const ts=f.ts?Date.parse(f.ts):NaN;
    const px=Number(f.price);
    if(!Number.isFinite(px)) return null;
    if(Number.isFinite(ts) && (ts<t0-5000 || ts>t1+5000)) return null;
    return {t:Number.isFinite(ts)?ts:t1,p:px,side:String(f.side||'').toLowerCase()};
  }).filter(Boolean);
  const working=(orders||[]).map(function(o){
    const px=Number(o.price);
    if(!Number.isFinite(px)) return null;
    return {p:px,side:String(o.side||'').toLowerCase()};
  }).filter(Boolean);
  const vals=ptsIn.map(function(x){return x.p;}).concat(marks.map(function(m){return m.p;})).concat(working.map(function(m){return m.p;}));
  const lo=Math.min.apply(null,vals), hi=Math.max.apply(null,vals);
  const span=(hi-lo)||1e-12;
  function X(t,i){
    if(t0 && t) return ((t-t0)/spanT)*(w-10);
    return (i/(ptsIn.length-1))*(w-10);
  }
  function Y(p){ return h-3-((p-lo)/span)*(h-6); }
  const line=ptsIn.map(function(pt,i){ return X(pt.t,i).toFixed(1)+','+Y(pt.p).toFixed(1); }).join(' ');
  const up=ptsIn[ptsIn.length-1].p>=ptsIn[0].p;
  const dots=marks.map(function(m){
    const fill=m.side==='sell'?'#f85149':'#3fb950';
    return '<circle cx="'+X(m.t,ptsIn.length-1).toFixed(1)+'" cy="'+Y(m.p).toFixed(1)+'" r="2.2" fill="'+fill+'" stroke="#0e1116" stroke-width="0.6"/>';
  }).join('');
  const ticks=working.map(function(o){
    const y=Y(o.p).toFixed(1);
    const col=o.side==='sell'?'#f85149':'#3fb950';
    return '<line x1="'+(w-9)+'" y1="'+y+'" x2="'+w+'" y2="'+y+'" stroke="'+col+'" stroke-width="1.6"/>';
  }).join('');
  const d=sparkDigits(vals);
  function spanLabel(ms){
    const s=Math.max(0,Number(ms)||0);
    if(s>=86400000) return (s/86400000).toFixed(2)+'d';
    if(s>=3600000) return (s/3600000).toFixed(1)+'h';
    return Math.max(1,Math.round(s/60000))+'m';
  }
  return '<div class="spark-wrap"><div class="spark-hl hi">H '+hi.toFixed(d)+'</div>'+
    '<div class="spark-row"><div class="spark-time">'+spanLabel(spanT)+'</div>'+
    '<svg class="spark" width="'+w+'" height="'+h+'" viewBox="0 0 '+w+' '+h+'"><polyline fill="none" stroke="'+(up?'#3fb950':'#f85149')+'" stroke-width="1.2" points="'+line+'"/>'+dots+ticks+'</svg></div>'+
    '<div class="spark-hl lo">L '+lo.toFixed(d)+'</div></div>';
}
function apiBlock(b){
  const a=b.api||{};
  const routes=a.routes||[];
  const last=a.last||[];
  const tally='<div class="api"><h3>API tally</h3>'+
    'n='+esc(a.n||0)+' http · cache '+esc(a.cacheHits||0)+' · '+esc(a.perMin||0)+'/min · avg '+esc(a.avg||0)+'ms max '+esc(a.max||0)+'ms'+
    '<ul>'+routes.slice(0,12).map(r=>'<li>'+r.n+'× avg '+r.avg+'ms max '+r.max+'ms '+esc(r.key)+'</li>').join('')+'</ul></div>';
  const times='<div class="api"><h3>API timings</h3><ul>'+
    last.slice().reverse().map(c=>'<li>'+c.ms+'ms '+esc(c.venue)+' '+esc(c.label)+(c.ok===false?' FAIL':'')+'</li>').join('')+
    '</ul></div>';
  return '<div class="api-wrap">'+tally+times+'</div>';
}
function priceDigits(ords){
  let d=0;
  for(const o of ords||[]){
    const s=String(o.price??'');
    const i=s.indexOf('.');
    if(i>=0) d=Math.max(d,s.length-i-1);
  }
  if(!d) d=4;
  return Math.min(8,d);
}
function fmtPx(px,d){
  const n=Number(px);
  if(!Number.isFinite(n)) return px==null?'':String(px);
  const dd=Math.min(8, d==null?6:d);
  return dd>0?n.toFixed(dd):String(Math.round(n));
}
function orderBook(m){
  const ords=(m.orders||[]).filter(function(o){return String(o.status||'open').toLowerCase()==='open';});
  const d=priceDigits(ords);
  const sells=ords.filter(o=>String(o.side).toLowerCase()==='sell').sort((a,b)=>Number(b.price)-Number(a.price));
  const buys=ords.filter(o=>String(o.side).toLowerCase()==='buy').sort((a,b)=>Number(b.price)-Number(a.price));
  function pctMid(px){
    const p=Number(px), mid=Number(m.mid);
    if(!(p>0&&mid>0)) return '';
    const pct=(p-mid)/mid*100;
    const dd=Math.abs(pct)>=1?2:3;
    return (pct>=0?'+':'')+pct.toFixed(dd)+'%';
  }
  const row=(cls,side,px,vs,size,usd,st,id,proj)=>
    '<tr class="'+cls+'"><td>'+side+'</td><td class="px">'+esc(px)+'</td><td>'+esc(vs)+'</td><td>'+esc(size)+'</td><td>'+esc(usd)+'</td><td>'+(proj!=null&&proj!==''?'<span class="'+(Number(proj)>=0?'up':'dn')+'">'+fmt(Number(proj))+'</span>':'')+'</td><td>'+esc(st)+'</td><td>'+esc(id)+'</td></tr>';
  const lines=sells.map(o=>row('sell','SELL'+(o.level!=null?' L'+o.level:''),fmtPx(o.price,d),pctMid(o.price),o.size,'$'+Number(o.usd!=null?o.usd:(Number(o.price)||0)*(Number(o.size)||0)).toFixed(2),o.status||'',o.id||'',o.proj));
  lines.push(row('mid','MID',(m.closed&&!(Number(m.mid)>0)?'—':fmtPx(m.mid,d)),fmtSpread(m),'','','','',''));
  buys.forEach(o=>lines.push(row('buy','BUY'+(o.level!=null?' L'+o.level:''),fmtPx(o.price,d),pctMid(o.price),o.size,'$'+Number(o.usd!=null?o.usd:(Number(o.price)||0)*(Number(o.size)||0)).toFixed(2),o.status||'',o.id||'','')));
  const fills=(m.sparkFills||[]).slice().sort(function(a,c){return Date.parse(c.ts||0)-Date.parse(a.ts||0);}).slice(0,5);
  const fl=fills.map(function(f){
    const side=String(f.side||'').toLowerCase();
    const when=ptTime(f.time||f.ts);
    const usd=fillUsd(f);
    return '<div class="'+side+'">'+when+' '+side.toUpperCase()+' '+esc(f.price)+' × '+esc(f.size)+' $'+usd.toFixed(2)+'</div>';
  }).join('')||'<div class="age">no fills</div>';
  const rg=m.rungs; const rtxt=rg?('L'+rg.levels+' @ '+rg.stepBps+'bps · '+rg.touches+' x · edge '+Number(rg.edgePct).toFixed(2)+'%'):'rungs n/a';
  const net=Number(m.makerPnl||0)+Number(m.pricePnl||0)-Math.abs(Number(m.fees||0));
  const pnl='<div class="mpnl"><div>price '+fmt(m.pricePnl)+'</div><div>maker '+fmt(m.makerPnl)+'</div><div>fees '+fmt(m.fees!=null?-Number(m.fees):null)+'</div><div>net '+fmt(net)+'</div><div>hold $'+fmtN(m.heldUsd)+' gain '+fmt(m.heldGain)+'</div><div class="age">'+rtxt+'</div></div>';
  return '<div class="book-wrap"><table class="book"><thead><tr><th></th><th class="px">Price</th><th>vs mid</th><th>Size</th><th>$</th><th></th><th>id</th></tr></thead><tbody>'+
    lines.join('')+'</tbody></table><div class="mfills"><div class="age">fills</div>'+fl+'</div>'+pnl+'</div>';
}
function walletTable(b){
  const rows=[...(b.wallet||[])].sort((a,c)=>Number(c.value||0)-Number(a.value||0));
  if(!rows.length) return '<h2>Wallet</h2><p class="age">no positions</p>';
  const body=rows.map(w=>'<tr><td>'+esc(w.asset)+'</td><td>'+esc(w.amount)+'</td><td class="px">'+esc(fmtPx(w.mid,6))+'</td><td>'+fmtN(w.value)+'</td></tr>').join('');
  const tot=rows.reduce((s,w)=>s+Number(w.value||0),0);
  return '<h2>Wallet</h2><table><thead><tr><th>Asset</th><th>Amount</th><th>Mid</th><th>Value '+esc(b.quote||'')+'</th></tr></thead><tbody>'+
    body+'<tr><td colspan="3">Total</td><td>'+fmtN(tot)+'</td></tr></tbody></table>';
}
function fillsTable(b){
  const rows=(b.fills||[]).slice(0,10);
  if(!rows.length) return '<div class="fills"><h2>Fills</h2><p class="age">none yet</p></div>';
  const body=rows.map(f=>{
    const side=String(f.side||'').toUpperCase();
    const cls=side==='SELL'?'sell':'buy';
    const when=ptTime(f.time||f.ts)+' PT';
    const notion=fillUsd(f);
    const feeN=Number(f.fee||0);
    const bps=notion>0&&feeN?((feeN/notion)*10000).toFixed(1)+'bps':'';
    return '<tr class="'+cls+'"><td>'+esc(when)+'</td><td>'+side+'</td><td>'+esc(f.symbol||f.pair||'')+'</td><td class="px">'+esc(f.price)+'</td><td>'+esc(f.size)+'</td><td>'+fmtN(notion)+'</td><td>'+(feeN?feeN.toFixed(6):'')+'</td><td>'+bps+'</td></tr>';
  }).join('');
  const h=b.feesHist||{};
  const hist=h.n?('realized '+(h.bps!=null?Number(h.bps).toFixed(1):'n/a')+'bps on '+h.n+' fills · fee '+fmtN(h.fee)+' / '+fmtN(h.notional)):'';
  return '<div class="fills"><h2>Fills</h2><p class="age">'+hist+'</p><table><thead><tr><th>Time</th><th></th><th>Mkt</th><th>Price</th><th>Size</th><th>$</th><th>Fee</th><th>bps</th></tr></thead><tbody>'+body+'</tbody></table></div>';
}
function botRank(b){const n=String(b.bot||'').toLowerCase();if(n==='ladder')return 0;if(n==='comp')return 2;return 1;}
function tierCd(b){
  const n=Number(b.tierNextAt||(b.feeTier&&b.feeTier.nextAt)||0);
  if(!n) return '';
  const s=Math.max(0,Math.floor((n-Date.now())/1000));
  return Math.floor(s/60)+'m'+(s%60).toString().padStart(2,'0')+'s';
}
function startMs(b){
  const p=(b&&b.pnl)||{};
  const cands=[p.startedAt,p.startTime,p.sessionStart,b&&b.sessionStart,b&&b.startedAt];
  for(const c of cands){
    if(c==null||c==='') continue;
    const t=typeof c==='number'?c:Date.parse(c);
    if(Number.isFinite(t)&&t>0) return t;
  }
  return (b&&b.ts)||null;
}
function ptTime(ts){
  const t=typeof ts==='number'?ts:Date.parse(ts||'');
  if(!Number.isFinite(t)) return '';
  try{ return new Date(t).toLocaleTimeString('en-US',{timeZone:'America/Los_Angeles',hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit'}).replace(/^24:/,'00:'); }catch(e){ return new Date(t).toISOString().slice(11,19); }
}
function fillUsd(f){
  const n=Number(f.notional||f.filledValue||0);
  if(n>0) return n;
  return (Number(f.price)||0)*(Number(f.size)||0);
}
function sessAge(b){
  const t0=startMs(b);
  if(!t0) return '';
  const s=Math.max(0,Math.floor((Date.now()-Number(t0))/1000));
  if(s<90) return s+'s';
  if(s<3600) return (s/60).toFixed(0)+'m';
  if(s<86400) return (s/3600).toFixed(1)+'h';
  return (s/86400).toFixed(2)+'d';
}
function sessionsHtml(rows){
  if(!rows||!rows.length) return '';
  const groups={};
  rows.forEach(function(s){const k=s.bot||'bot';(groups[k]=groups[k]||[]).push(s);});
  return Object.keys(groups).sort().map(function(bot){
    const body=groups[bot].slice(0,24).map(function(s){
      const when=(s.start||'').replace('T',' ').slice(5,16);
      const mins=s.mins!=null?s.mins.toFixed(0)+'m':'';
      return '<tr><td>'+esc(when)+'</td><td>'+mins+'</td><td>'+fmt(s.wallet)+'</td><td>'+fmt(s.price)+'</td><td>'+fmt(s.maker)+'</td><td>'+fmt(s.fees!=null?-s.fees:null)+'</td><td>'+fmt(s.net)+'</td><td>'+fmtN(s.vol)+'</td><td>'+(s.fills||0)+'</td><td>'+(s.parks||0)+'</td><td>'+esc((s.top||[]).join(', '))+'</td></tr>';
    }).join('');
    const list=groups[bot];
    const n=list.length||1;
    const sum=function(k){return list.reduce(function(s,r){return s+Number(r[k]||0);},0);};
    const roll='<p class="age">n='+list.length+'  wallet '+fmt(sum('wallet'))+'  price '+fmt(sum('price'))+'  maker '+fmt(sum('maker'))+'  fees '+fmt(-Math.abs(sum('fees')))+'  net '+fmt(sum('net'))+'  vol $'+fmtN(sum('vol'))+'  fills '+sum('fills')+'  avg wallet '+fmt(sum('wallet')/n)+'</p>';
    const foot='<tr class="sum"><td>sum</td><td>'+sum('mins').toFixed(0)+'m</td><td>'+fmt(sum('wallet'))+'</td><td>'+fmt(sum('price'))+'</td><td>'+fmt(sum('maker'))+'</td><td>'+fmt(-Math.abs(sum('fees')))+'</td><td>'+fmt(sum('net'))+'</td><td>'+fmtN(sum('vol'))+'</td><td>'+sum('fills')+'</td><td>'+sum('parks')+'</td><td></td></tr>';
    return '<div class="sess card"><h2>'+esc(bot)+' sessions</h2>'+roll+'<table><thead><tr><th>start</th><th>len</th><th>wallet</th><th>price</th><th>maker</th><th>fees</th><th>net</th><th>vol</th><th>fills</th><th>parks</th><th>top</th></tr></thead><tbody>'+body+'</tbody><tfoot>'+foot+'</tfoot></table></div>';
  }).join('');
}
function liveCfgForm(b){
  const rows=b.liveConfig||[];
  if(!rows.length) return '';
  const fields=rows.map(function(r){
    return '<label>'+esc(r.key)+(r.hint?' <small>'+esc(r.hint)+'</small>':'')+'<input data-k="'+esc(r.key)+'" value="'+esc(r.value)+'"/></label>';
  }).join('');
  return '<div class="live-cfg"><h2>Live config</h2><form data-bot="'+esc(b.bot)+'" onsubmit="return window.__saveCfg(event)">'+fields+'<button type="submit">Apply</button></form><p class="age">applies on next bot tick · written to .env on stop</p></div>';
}
function holdFillsTable(b){
  const rows=((b.working||{}).holdFills||[]).slice(-10).reverse();
  if(!rows.length) return '<div class="fills"><h2>Hold sells</h2><p class="age">none yet</p></div>';
  const body=rows.map(function(f){
    const when=new Date(f.ts||Date.now()).toISOString().slice(11,19);
    return '<tr class="sell"><td>'+esc(when)+'</td><td>'+esc(f.symbol)+'</td><td class="px">'+esc(f.price)+'</td><td>'+esc(f.size)+'</td><td>'+fmt(f.pnl)+'</td></tr>';
  }).join('');
  return '<div class="fills"><h2>Hold sells</h2><table><thead><tr><th>Time</th><th>Mkt</th><th>Px</th><th>Size</th><th>PnL $</th></tr></thead><tbody>'+body+'</tbody></table></div>';
}
function card(b){
  const p=b.pnl||{};
  const w=b.working||{};
  const mk=[...(b.markets||[])].sort((x,y)=>(x.closed?1:0)-(y.closed?1:0)||weightOf(y)-weightOf(x)).map(m=>
    '<tr'+(m.closed?' style="opacity:.45" title="not quoted now"':'')+'><td><a href="/market?bot='+encodeURIComponent(b.bot)+'&symbol='+encodeURIComponent(m.symbol)+'">'+esc(m.symbol)+'</a>'+(m.closed?' <small>not quoted</small>':'')+'<div>'+sparkSvg(m.spark, m.sparkFills, m.orders)+'</div></td><td>'+(m.closed&&!(Number(m.mid)>0)?'—':esc(fmtPx(m.mid,priceDigits(m.orders))))+'</td><td>'+esc(fmtSpread(m))+'</td><td>'+(m.edgeBps==null?'':((Number(m.edgeBps)>=0?'+':'')+Number(m.edgeBps).toFixed(0)))+'</td><td>'+m.bids+'/'+m.asks+
    '<div class="ord">bid $'+fmtN(m.bidUsd)+' / ask $'+fmtN(m.askUsd)+'</div></td>'+
    '<td>'+fmtN(m.bidUsd)+'</td><td>'+fmtN(m.askUsd)+'</td><td>'+fmtN(m.invUsd)+'</td><td>'+fmtN(m.fills)+'</td><td>'+fmtN(m.buyUsd)+'</td><td>'+fmtN(m.sellUsd)+
    '</td><td>'+esc(m.vol)+'</td><td>'+esc(m.fee)+'</td><td>'+esc(m.w)+'</td></tr>'+
    '<tr class="orders"><td></td><td colspan="11">'+orderBook(m)+'</td></tr>'
  ).join('');
  const age=b.ts?Math.round((Date.now()-b.ts)/1000)+'s ago':'';
  const q=projectOf(b);
  const t0=startMs(b)||Date.now();
  return '<section class="card"><h2>'+esc(b.bot)+' <small>'+esc(b.exchange||'')+' '+esc(b.quote||'')+
    ' · '+sessAge(b)+'</small> <span class="age">'+age+'</span></h2><div class="kpi">'+
    '<div><label>Wallet</label><b>'+fmt(p.walletGain)+'</b><span>'+fmtN(p.lastEquity)+'</span>'+sparkSvg((b.kpiSpark||{}).wallet)+projLines(q,'wallet',(b.kpiSpark||{}).wallet,t0,true,b)+'</div>'+
    '<div><label>PRICE</label><b>'+fmt(p.pricePnl)+'</b>'+sparkSvg((b.kpiSpark||{}).price)+projLines(q,'price',(b.kpiSpark||{}).price,t0,true)+'</div>'+
    '<div><label>MAKER</label><b>'+fmt(p.makerPnl)+'</b>'+sparkSvg((b.kpiSpark||{}).maker)+projLines(q,'maker',(b.kpiSpark||{}).maker,t0,true)+'</div>'+
    '<div><label>FEES</label><b>'+fmt(p.fees!=null?-p.fees:null)+'</b>'+sparkSvg((b.kpiSpark||{}).fees)+projLines({fees:q.fees!=null?-q.fees:0},'fees',(b.kpiSpark||{}).fees,t0,true)+'</div>'+
    '<div><label>NET</label><b>'+fmt(p.netMaker!=null?p.netMaker:(Number(p.makerPnl||0)-Number(p.fees||0)))+'</b>'+sparkSvg((b.kpiSpark||{}).net)+projLines(q,'net',(b.kpiSpark||{}).net,t0,true)+'</div>'+
    '<div><label>TAKER</label><b>'+fmt(p.takerFees!=null?-p.takerFees:null)+'</b></div>'+
    (p.otherPnl==null&&/^as-/.test(String(b.bot||''))?'':'<div><label>GAP</label><b>'+fmt(p.otherPnl)+'</b></div>')+
    '<div><label>BANK</label><b>'+fmt(b.banked)+'</b></div>'+
    '<div><label>Buy orders</label><b>$'+fmtN(w.bids)+'</b></div>'+
    '<div><label>Sell orders</label><b>$'+fmtN(w.asks)+'</b></div>'+
    '<div><label>Book</label><b>$'+fmtN(Number(w.bids||0)+Number(w.asks||0))+'</b></div>'+
    '<div><label>Inventory</label><b>$'+fmtN(w.inventory)+'</b></div>'+
    '<div><label>Hold</label><b>$'+fmtN(w.holdUsd)+'</b><span>'+fmt(w.holdGain)+'</span></div>'+
    '<div><label>Hold x</label><b>'+fmt(w.holdRealized)+'</b></div>'+
    '<div><label>Cash '+esc(b.quote||'')+'</label><b>$'+fmtN(w.cash)+'</b></div>'+
    '<div><label>Cash on bids</label><b>$'+fmtN(w.cashHold)+'</b></div>'+
    '<div><label>Equity</label><b>$'+fmtN(w.equity||p.lastEquity)+'</b><span>eq $'+fmtN(p.lastEquity)+' capital $'+fmtN(p.capitalBaseline)+' trading '+fmt(p.tradingPnl)+' ('+(Number(p.lifetimePct)>=0?'+':'')+Number(p.lifetimePct||0).toFixed(1)+'%) resid $'+fmtN(p.resid)+' pending $'+fmtN(p.pending)+(p.feeBps!=null?' fee '+Number(p.feeBps).toFixed(0)+'bp '+esc(p.feeSrc||''):'')+(p.releaseLoss!=null?' rel $'+fmtN(p.releaseLoss):'')+(p.parkedN!=null?' parked '+p.parkedN+'/$'+fmtN(p.parkedUsd):'')+(p.probation!=null?' probation '+p.probation:'')+(p.stopDistPp!=null?' stopDist '+Number(p.stopDistPp).toFixed(1)+'pp':'')+(p.best?' best '+esc(p.best):'')+(p.carryBps!=null?' carry '+Number(p.carryBps).toFixed(2)+'bp/h':'')+'</span></div>'+
    '<div><label>Fills</label><b>'+(w.fills!=null?String(w.fills):String((b.fills||[]).length))+'</b></div>'+
    '<div><label>Vol buy</label><b>'+fmtN(sumMarkets(b,'buyUsd'))+'</b></div>'+
    '<div><label>Vol sell</label><b>'+fmtN(sumMarkets(b,'sellUsd'))+'</b></div>'+
    '<div><label>Vol</label><b>'+fmtN(sumMarkets(b,'buyUsd')+sumMarkets(b,'sellUsd'))+'</b>'+sparkSvg((b.kpiSpark||{}).vol)+projLines(q,'vol',(b.kpiSpark||{}).vol,t0,false)+'</div>'+
    '<div><label>Bank run</label><b>'+fmt(b.bankedRun)+'</b>'+sparkSvg((b.kpiSpark||{}).bank)+projLines(q,'bank',(b.kpiSpark||{}).bank,t0,true)+'</div>'+
    (b.edgeBps==null&&/^as-/.test(String(b.bot||''))?'':'<div><label>Edge 1h</label><b>'+(b.edgeBps==null?'n/a':(Number(b.edgeBps)>=0?'+':'')+Number(b.edgeBps).toFixed(0)+'bps')+'</b></div>')+'</div>'+
    
    '<div class="split"><div class="wallet">'+walletTable(b)+'</div><div class="markets"><table><thead><tr><th>Mkt</th><th>mid</th><th>spr</th><th>edge</th><th>bid/ask</th><th>bid$</th><th>ask$</th><th>inv$</th><th>fills</th><th>buy vol</th><th>sell vol</th><th>vol</th><th>fee</th><th>w</th></tr></thead><tbody>'+
    (mk||'<tr><td colspan="10">no markets</td></tr>')+'</tbody></table></div></div>'+liveCfgForm(b)+holdFillsTable(b)+fillsTable(b)+apiBlock(b)+'</section>';
}
function boardHtml(rows){
  return (rows||[]).map(function(b){
    const cells=(b.markets||[]).map(function(m){
      const open=(m.orders||[]).filter(function(o){return o.status==='open';});
      const from=function(side){return open.filter(function(o){return o.side===side;}).reduce(function(s,o){return s+Number(o.usd!=null?o.usd:Number(o.size)*Number(o.price)||0);},0);};
      const bidU=open.length?from('buy'):Number(m.bidUsd||0);
      const askU=open.length?from('sell'):Number(m.askUsd||0);
      const work=bidU+askU;
      const vol=Number(m.buyUsd||0)+Number(m.sellUsd||0);
      return {m,work,vol,w:weightOf(m)};
    }).sort(function(a,c){return c.w-a.w||c.work-a.work;});
    if(!cells.length) return '';
    const inner=cells.map(function(c){
      const e=c.m.edgeBps==null?'':((Number(c.m.edgeBps)>=0?'+':'')+Number(c.m.edgeBps).toFixed(0)+'e');
      const rng=c.m.vol&&String(c.m.vol).indexOf('%')>=0?c.m.vol:(c.m.rangePct!=null?Number(c.m.rangePct).toFixed(2)+'%':'');
      const maker=Number(c.m.makerPnl||0), fees=Number(c.m.fees||0), price=Number(c.m.pricePnl||0);
      const net=maker+price+(-Math.abs(fees));
      const netCls=net>0?'up':(net<0?'dn':'');
      return '<a class="cell" '+(c.m.closed?'style="opacity:.45" title="not quoted now" ':'')+'href="/market?bot='+encodeURIComponent(b.bot)+'&symbol='+encodeURIComponent(c.m.symbol)+'"><div class="sym">'+esc(c.m.symbol)+'</div>'+
        sparkSvg(c.m.spark,c.m.sparkFills,c.m.orders,{w:88,h:28})+
        sparkSvg(c.m.volSpark,null,null,{w:88,h:16})+
        sparkSvg(c.m.rangeSpark,null,null,{w:88,h:16})+
        '<div class="sz">$'+fmtN(c.work)+' v$'+fmtN(c.vol)+(rng?' · '+esc(rng):'')+'<br>w '+esc(c.m.w||'')+(e?' '+e:'')+
        '<br><span class="'+netCls+'">net '+fmt(net)+'</span><br>'+esc(c.m.why||'')+'</div></a>';
    }).join('');
    const q=projectOf(b);
    const volNow=sumMarkets(b,'buyUsd')+sumMarkets(b,'sellUsd');
    const wal=b.pnl&&b.pnl.walletGain;
    const eq=b.pnl&&b.pnl.lastEquity;
    const edge=b.edgeBps;
    return '<section class="board-card"><h2>'+esc(b.bot)+' <small>'+esc(b.exchange||'')+' '+esc(b.quote||'')+' · '+sessAge(b)+'</small></h2>'+
      '<div class="why">'+(b.selection&&b.selection.rows||[]).map(function(r){return esc(r.symbol)+' '+esc(r.state)+': '+esc(r.why);}).join(' · ')+'</div>'+
      '<div class="hdr-stats">'+
        '<div class="col"><label>wallet</label><b>'+fmt(wal)+'</b><span>$'+fmtN(eq)+'</span>'+sparkSvg((b.kpiSpark||{}).wallet,null,null,{w:56,h:16})+'<span>/h '+fmt(q.wallet)+walletPctHtml(b,q.wallet,1,'h')+'</span><span>/d '+fmt(q.wallet*24)+walletPctHtml(b,q.wallet,24,'d')+'</span><span class="pw">/7d '+fmt(q.wallet*24*7)+walletPctHtml(b,q.wallet,24*7,'7d')+'</span><span class="pm">/30d '+fmt(q.wallet*24*30)+walletPctHtml(b,q.wallet,24*30,'30d')+'</span><span class="py">/365d '+fmt(q.wallet*24*365)+walletPctHtml(b,q.wallet,24*365,'365d')+'</span>'+walletPctSpark(b,{w:56,h:16})+walletCompoundHtml(b,q.wallet)+'</div>'+
        (edge==null&&/^as-/.test(String(b.bot||''))?'':'<div class="col"><label>edge 1h</label><b>'+(edge==null?'n/a':(Number(edge)>=0?'+':'')+Number(edge).toFixed(0)+'bps')+'</b></div>')+
        '<div class="col"><label>vol</label><b>$'+fmtN(volNow)+'</b>'+sparkSvg((b.kpiSpark||{}).vol,null,null,{w:56,h:18})+'<span>/h $'+fmtN(q.vol)+'</span><span>/d $'+fmtN(q.vol*24)+'</span><span class="pw">/7d $'+fmtN(q.vol*24*7)+'</span><span class="pm">/30d $'+fmtN(q.vol*24*30)+'</span><span class="py">/365d $'+fmtN(q.vol*24*365)+'</span></div>'+
        '<div class="col"><label>buys</label><b>$'+fmtN((b.working||{}).bids)+'</b></div>'+
        '<div class="col"><label>sells</label><b>$'+fmtN((b.working||{}).asks)+'</b></div>'+
        '<div class="col"><label>book</label><b>$'+fmtN(Number((b.working||{}).bids||0)+Number((b.working||{}).asks||0))+'</b></div>'+
        '<div class="col"><label>cash</label><b>$'+fmtN((b.working||{}).cash)+'</b></div>'+
        '<div class="col"><label>inv</label><b>$'+fmtN((b.working||{}).inventory)+'</b></div>'+
        '<div class="col"><label>fills</label><b>'+((b.working&&b.working.fills)!=null?String(b.working.fills):String((b.pnl&&b.pnl.fills)!=null?b.pnl.fills:(b.fills||[]).length))+'</b></div>'+
        '<div class="col"><label>bank</label><b>$'+fmtN(b.bankedRun)+'</b><span>/h '+fmt(q.bank)+'</span><span>/d '+fmt(q.bank*24)+'</span><span class="pw">/7d '+fmt(q.bank*24*7)+'</span><span class="pm">/30d '+fmt(q.bank*24*30)+'</span><span class="py">/365d '+fmt(q.bank*24*365)+'</span></div>'+
        '<div class="col"><label>hold</label><b>$'+fmtN((b.working||{}).holdUsd)+'</b><span>gain '+fmt((b.working||{}).holdGain)+'</span></div>'+
        '<div class="col"><label>hold x</label><b>'+fmt((b.working||{}).holdRealized)+'</b></div>'+
        (b.feeTier?'<div class="col"><label>tier</label><b>'+esc(b.feeTier.tier||'')+'</b><span>$'+fmtN(b.feeTier.volume)+' / $'+fmtN(b.feeTier.volTo)+'</span><span>'+(b.tierEtaH!=null?(Number(b.tierEtaH).toFixed(1)+'h to next'):'')+'</span><span>ref '+tierCd(b)+'</span></div>':'')+
      '</div>'+
      '<div class="hold-card">'+((b.markets||[]).filter(function(m){return Number(m.heldUsd||0)>0;}).map(function(m){
        return '<div class="hr"><b>'+esc(m.symbol)+'</b> $'+fmtN(m.heldUsd)+' <span class="'+(Number(m.heldGain)>=0?'up':'dn')+'">'+fmt(m.heldGain)+'</span></div>';
      }).join('')||'<div class="age">no hold</div>')+'</div>'+
      '<div class="sparks">'+inner+'</div></section>';
  }).join('');
}
function moversHtml(rows, scans){
  function cell(x, kind){
    const ret=x.ret, cls=ret>0?'up':(ret<0?'dn':'');
    const extra=kind==='vol'
      ? ((x.rangePct||0).toFixed(2)+'% rng')
      : (ret==null?'':((ret>=0?'+':'')+(ret*100).toFixed(2)+'%'));
    return '<div class="mv"><div class="s">'+esc(x.symbol)+'</div>'+(x.spark?sparkSvg(x.spark,x.sparkFills,x.orders,{w:40,h:14}):'')+'<div class="r '+cls+'">'+extra+'</div></div>';
  }
  function itemsOf(b, kind){
    const items=[];
    const seen={};
    function add(row){
      const k=String(row.symbol||'').toUpperCase();
      if(!k) return;
      const prev=seen[k];
      if(!prev){ seen[k]=row; items.push(row); return; }
      if(kind==='vol' && (row.rangePct||0)>(prev.rangePct||0)) Object.assign(prev,row);
      if(kind!=='vol' && Math.abs(row.ret||0)>Math.abs(prev.ret||0)) Object.assign(prev,row);
    }
    const src=kind==='vol'?(b.moversVol||[]):(b.moversPrice||[]);
    src.forEach(function(m){
      add({symbol:m.symbol,rangePct:Number(m.rangePct||0),ret:Number(m.ret||0),spark:m.spark||[],sparkFills:null,orders:null});
    });
    if(kind==='vol') items.sort(function(a,c){return (c.rangePct||0)-(a.rangePct||0);});
    else items.sort(function(a,c){return Math.abs(c.ret||0)-Math.abs(a.ret||0);});
    return items.slice(0,8);
  }
  const cards = [];
  const byEx = new Map();
  Object.keys(scans || {}).forEach(function(ex){
    const ranked = (scans[ex] && scans[ex].ranked) || [];
    byEx.set(ex, { exchange: ex, moversVol: ranked, moversPrice: ranked });
  });
  if (!byEx.size) {
    (rows || []).forEach(function(b){
      const ex = String(b.exchange || 'venue').toLowerCase();
      if (byEx.has(ex)) return;
      byEx.set(ex, { exchange: ex, moversVol: b.moversVol || [], moversPrice: b.moversPrice || [] });
    });
  }
  byEx.forEach(function(g){
    const fake = { bot: '', exchange: g.exchange, moversVol: g.moversVol, moversPrice: g.moversPrice };
    const vols = itemsOf(fake, 'vol');
    const moves = itemsOf(fake, 'move');
    if (!vols.length && !moves.length) return;
    cards.push('<div class="botg"><div class="bn">'+esc(g.exchange)+'</div>'+
      '<div class="sub">15m vol</div><div class="row">'+vols.map(function(x){return cell(x,'vol');}).join('')+'</div>'+
      '<div class="sub">15m price</div><div class="row">'+moves.map(function(x){return cell(x,'move');}).join('')+'</div></div>');
  });
  return '<div class="row">'+cards.join('')+'</div>';
}
function bankHtml(rows){
  const mids={};
  const hold={};
  (rows||[]).forEach(function(b){
    (b.markets||[]).forEach(function(m){ const p=parseFloat(m.mid); if(m.symbol&&p>0) mids[String(m.symbol).toUpperCase()]=p; });
    (b.wallet||[]).forEach(function(w){ const p=Number(w.mid); if(w.asset&&p>0) mids[String(w.asset).toUpperCase()]=p; });
    (b.bankHoldings||[]).forEach(function(h){
      const a=String(h.asset||'').toUpperCase();
      if(!a) return;
      hold[a]=(hold[a]||0)+Number(h.qty||0);
    });
  });
  const rowsH=Object.keys(hold).map(function(a){
    const qty=hold[a], mid=mids[a]||(a==='USDC'||a==='USD'||a==='USDT'?1:0);
    return {a,qty,usd:qty*mid};
  }).filter(function(x){return x.qty>0;}).sort(function(x,y){return y.usd-x.usd;});
  const tot=rowsH.reduce(function(s,x){return s+x.usd;},0);
  if ((rows || []).some(function(b){ return b.bankUnreadable; }) && !rowsH.length) return '<h3>bank</h3><div class="age">bank: unreadable</div>';
  if(!rowsH.length) return '<h3>bank</h3><div class="age">no bank snapshot yet</div>';
  return '<h3>bank</h3><div class="bank-total">$'+fmtN(tot)+'</div><div class="bank-list"><table>'+rowsH.map(function(x){
    return '<tr><td>'+esc(x.a)+'</td><td>'+esc(x.qty.toPrecision(6))+'</td><td>$'+fmtN(x.usd)+'</td></tr>';
  }).join('')+'</table></div>';
}
function holdHtml(rows){
  const items=[];
  (rows||[]).forEach(function(b){
    (b.markets||[]).forEach(function(m){
      if(Number(m.heldUsd||0)>0) items.push({bot:b.bot,sym:m.symbol,usd:Number(m.heldUsd||0),gain:Number(m.heldGain||0)});
    });
  });
  items.sort(function(a,c){return c.usd-a.usd;});
  const tot=items.reduce(function(s,x){return s+x.usd;},0);
  const g=items.reduce(function(s,x){return s+x.gain;},0);
  if(!items.length) return '<h3>hold</h3><div class="age">no rise hold</div>';
  return '<h3>hold</h3><div class="bank-total">$'+fmtN(tot)+'</div><div class="'+(g>=0?'up':'dn')+'">gain '+fmt(g)+'</div><div class="bank-list"><table>'+items.map(function(x){
    return '<tr><td>'+esc(x.sym)+'</td><td>$'+fmtN(x.usd)+'</td><td class="'+(x.gain>=0?'up':'dn')+'">'+fmt(x.gain)+'</td></tr>';
  }).join('')+'</table></div>';
}
function render(data){
  if(data&&data.logs){
    const box=document.getElementById('botlogs');
    const names=Object.keys(data.logs||{});
    names.forEach(function(k){
      let card=document.getElementById('log-'+k);
      if(!card){
        card=document.createElement('div');
        card.id='log-'+k;
        card.style.cssText='flex:1;min-width:240px;background:#161b22;border:1px solid #30363d;border-radius:8px;padding:6px';
        card.innerHTML='<div style="display:flex;justify-content:space-between;align-items:center"><b>'+k+'</b><button type="button" data-logpause="'+k+'">pause</button></div><pre data-log="'+k+'" style="max-height:140px;overflow:auto;font-size:11px;margin:4px 0 0;white-space:pre-wrap"></pre>';
        box.appendChild(card);
      }
      if(window._logPause&&window._logPause[k]) return;
      const pre=card.querySelector('pre');
      const atBottom=pre.scrollTop+pre.clientHeight>=pre.scrollHeight-8;
      pre.textContent=(data.logs[k]||[]).slice(-200).join('\\n');
      if(atBottom) pre.scrollTop=pre.scrollHeight;
    });
  }
  if(data&&data.logs && !data.bots) return;
  if(data&&data.running) botCtl(data.running);
  const rows=(data.bots||[]).slice().sort(function(a,c){return botRank(a)-botRank(c);});
  document.getElementById('meta').textContent=rows.length?rows.length+' bot(s) · live websocket':'waiting for bot POSTs';
  const mv=document.getElementById('movers');
  if(mv) mv.innerHTML=moversHtml(rows, data.scans);
  const board=document.getElementById('board');
  if(board) board.innerHTML=boardHtml(rows);
  const sess=document.getElementById('sessions');
  if(sess) sess.innerHTML=data.sessions?sessionsHtml(data.sessions):'';
  const bank=document.getElementById('bank');
  if(bank){
    const snap=JSON.stringify((rows||[]).map(function(b){return b.bankHoldings||[];}));
    if(window._bankSnap!==snap){ window._bankSnap=snap; bank.innerHTML=bankHtml(rows); }
  }
  const holdEl=document.getElementById('hold');
  if(holdEl) holdEl.innerHTML=holdHtml(rows);
  document.getElementById('root').innerHTML=rows.map(card).join('')||'<p>No reports yet.</p>';
}
function connect(){
  const q=TOKEN_Q;
  const proto=location.protocol==='https:'?'wss':'ws';
  const ws=new WebSocket(proto+'://'+location.host+'/ws'+q);
  const dot=document.getElementById('conn');
  ws.onopen=()=>{dot.innerHTML='<span class="dot ok"></span>live';};
  let last=null;
  ws.onmessage=(ev)=>{try{
    const msg=JSON.parse(ev.data);
    if(msg&&msg.type==='orders'&&last){
      const bot=(last.bots||[]).find(b=>b.bot===msg.bot);
      if(bot){
        let m=(bot.markets||[]).find(x=>String(x.symbol).toUpperCase()===String(msg.symbol||'').toUpperCase());
        if(!m){m={symbol:msg.symbol,orders:[]};bot.markets=bot.markets||[];bot.markets.push(m);}
        m.orders=msg.orders||[];
        if(msg.mid)m.mid=msg.mid;
      }
      render(last);return;
    }
    if(msg&&msg.bots) last=msg;
    render(msg);
  }catch(e){}};
  ws.onclose=()=>{dot.innerHTML='<span class="dot"></span>reconnect';setTimeout(connect,1500);};
  ws.onerror=()=>ws.close();
}
const TOKEN_Q=${JSON.stringify(TOKEN ? '?token=' + TOKEN : '')};
function botCtl(running){
  const names=['ladder','grid','comp'];
  document.getElementById('botctl').innerHTML=names.filter(function(n){return !(running&&running.masked&&running.masked[n]);}).map(function(n){
    const on=running&&running[n];
    return '<button data-bot="'+n+'" data-act="'+(on?'stop':'start')+'">'+(on?'stop ':'start ')+n+'</button>'+(on?'<button data-bot="'+n+'" data-act="reload">reload '+n+'</button>':'');
  }).join(' ');
}
document.getElementById('botlogs').addEventListener('click', function(ev){
  const b=ev.target.closest('button[data-logpause]');
  if(!b) return;
  window._logPause=window._logPause||{};
  const k=b.getAttribute('data-logpause');
  window._logPause[k]=!window._logPause[k];
  b.textContent=window._logPause[k]?'resume':'pause';
});
document.getElementById('botctl').addEventListener('click', function(ev){
  const b=ev.target.closest('button');
  if(!b) return;
  fetch('/bots', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({bot:b.dataset.bot, action:b.dataset.act})})
    .then(r=>r.json()).then(j=>botCtl(j.bots)).catch(()=>{});
});
fetch('/bots').then(r=>r.json()).then(j=>botCtl(j.bots)).catch(()=>{});
fetch('/api/status').then(r=>r.json()).then(render).catch(()=>{});
setInterval(function(){ fetch('/logs').then(r=>r.json()).then(render).catch(()=>{}); }, 2000);
window.__saveCfg=function(ev){
  ev.preventDefault();
  const f=ev.target;
  const values={};
  f.querySelectorAll('input[data-k]').forEach(function(i){values[i.getAttribute('data-k')]=i.value;});
  fetch('/live-config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({bot:f.getAttribute('data-bot'),values:values})}).then(function(){f.querySelector('button').textContent='Queued';});
  return false;
};
connect();
document.getElementById('keyform').addEventListener('submit', function(ev){
  ev.preventDefault();
  const body={};
  new FormData(ev.target).forEach(function(v,k){ if(String(v).trim()) body[k]=String(v).trim(); });
  fetch('/setup-keys',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).then(r=>r.json()).then(function(j){
    document.getElementById('keymsg').textContent=j.ok?('saved '+j.saved.join(', ')):(j.error||'failed');
    ev.target.reset();
  }).catch(function(e){ document.getElementById('keymsg').textContent=e.message; });
});
setInterval(function(){ fetch('/health').then(r=>r.json()).then(function(h){ if(window._boot && h.boot!==window._boot) location.reload(); window._boot=h.boot; }).catch(function(){}); }, 15000);
</script>
</body></html>`;

function payload() {
  const scans = {};
  for (const [ex, row] of venueScans) scans[ex] = { ranked: (row.ranked || []).slice(0, 8), ts: row.ts };
  return JSON.stringify({ bots: collect(), sessions: cachedSessionSummaries(), running: botRunning(), scans });
}
let journalCache = { at: 0, lines: null };
function journalLines(unit) {
  const now = Date.now();
  if (journalCache.lines && now - journalCache.at < 4000) return journalCache.lines;
  try {
    const r = spawnSync('journalctl', ['-u', unit, '-n', '150', '--no-pager', '-o', 'short-iso'], { encoding: 'utf8', timeout: 4000, maxBuffer: 4 * 1024 * 1024 });
    const txt = String(r.stdout || '');
    if (r.status !== 0 || !txt.trim() || /No journal files were opened|insufficient permissions/i.test(String(r.stderr || ''))) {
      journalCache = { at: now, lines: ['journal unavailable: ' + String(r.stderr || r.error || 'no output').trim().slice(0, 160)] };
    } else {
      journalCache = { at: now, lines: txt.trim().split('\n').map((l) => l.replace(/^\S+ \S+ /, '').replace(/^node\[\d+\]: /, '').slice(0, 220)) };
    }
  } catch (e) {
    journalCache = { at: now, lines: ['journal error: ' + String(e && e.message || e).slice(0, 160)] };
  }
  return journalCache.lines;
}
function logsPayload() {
  const logs = {};
  for (const [k, v] of botLogs) logs[k] = v.slice(-200);
  if (!logs['as-coinbase']) logs['as-coinbase'] = journalLines('crypto-mm-as-coinbase');
  return JSON.stringify({ logs });
}
const feedFile = path.resolve(process.cwd(), 'data', 'feed', 'coinbase.json');
let lastFeed = { ranked: [], sparks: {}, mids: {}, updated: 0 };
function loadFeed() {
  try {
    const row = JSON.parse(fs.readFileSync(feedFile, 'utf8'));
    lastFeed = row;
    if (row.ranked && row.ranked.length) {
      const ranked = row.ranked.slice(0, 20).map(({ spark, ...rest }) => rest);
      venueScans.set('coinbase', { ranked, ts: row.updated || Date.now(), bot: 'feed' });
    }
    if (row.sparks) {
      const slim = {};
      for (const [k, v] of Object.entries(row.sparks)) slim[k] = (v || []).slice(-60);
      row.sparks = slim;
    }
    lastFeed = row;
  } catch { /* feed not started */ }
}
const BOOT = String(Date.now());
loadFeed();
setInterval(loadFeed, 1000);

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://local'); } catch { res.writeHead(400); res.end('bad request'); return; }
  if (!auth(req)) { res.writeHead(401, { 'Cache-Control': 'no-store' }); res.end('unauthorized'); return; }
  if (TOKEN) {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      let cross = req.headers['sec-fetch-site'] === 'cross-site';
      if (origin) { try { cross = cross || new URL(origin).host !== req.headers.host; } catch { cross = true; } }
      if (cross) { res.writeHead(403); res.end('forbidden'); return; }
    }
    if (url.searchParams.get('token') === TOKEN) {
      res.setHeader('Set-Cookie', 'crypto_mm_status=' + TOKEN + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000');
    }
  }
  if (req.method === 'POST' && url.pathname === '/setup-keys') {
    let body = '';
    for await (const c of req) body += c;
    try {
      const msg = JSON.parse(body || '{}');
      const allow = ['COINBASE_API_KEY', 'COINBASE_API_SECRET', 'GRID_COINBASE_API_KEY', 'GRID_COINBASE_API_SECRET', 'APE_COINBASE_API_KEY', 'APE_COINBASE_API_SECRET', 'APE_PORTFOLIO_UUID', 'PORTFOLIO_UUID', 'BANK_COINBASE_API_KEY', 'BANK_COINBASE_API_SECRET', 'BANK_PORTFOLIO_UUID'];
      const file = path.resolve(process.cwd(), 'data', 'keys.env');
      const cur = {};
      if (fs.existsSync(file)) {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          const i = line.indexOf('=');
          if (i > 0) cur[line.slice(0, i)] = line.slice(i + 1);
        }
      }
      const saved = [];
      for (const k of allow) {
        if (msg[k]) { cur[k] = String(msg[k]).replace(/\n/g, ''); process.env[k] = cur[k]; saved.push(k); }
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Object.entries(cur).map(([k, v]) => k + '=' + v).join('\n') + '\n', { mode: 0o600 });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, saved }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }
  if (req.method === 'GET' && url.pathname === '/market') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(MARKET_PAGE);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/slow') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(SLOW_PAGE);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, boot: BOOT, rss: process.memoryUsage().rss }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/ape') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(apePage());
    return;
  }
  if (req.method === 'GET' && url.pathname === '/ape/state') {
    const scan = venueScans.get('coinbase');
    const rising = ((scan && scan.ranked) || lastFeed.ranked || [])
      .map((r) => ({ symbol: r.symbol, ret: Number(r.ret || 0), rangePct: Number(r.rangePct || 0), mid: Number(r.mid || lastFeed.mids && lastFeed.mids[r.symbol] || 0), spark: (lastFeed.sparks && lastFeed.sparks[r.symbol]) || r.spark || [] }))
      .filter((r) => r.ret > 0)
      .sort((a, b) => b.ret - a.ret)
      .slice(0, 12);
    const positions = apePositions().map((p) => {
      const mid = Number(lastFeed.mids && lastFeed.mids[p.symbol] || 0);
      const avg = p.qty > 0 ? p.cost / p.qty : 0;
      return { ...p, mid, avg, gain: mid && p.qty ? p.qty * mid - p.cost : 0, spark: (lastFeed.sparks && lastFeed.sparks[p.symbol]) || [] };
    });
    let portfolios = [];
    try { portfolios = (await apePortfolios()).portfolios; } catch (e) { portfolios = []; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ready: apeReady(), boot: BOOT, key: process.env.APE_COINBASE_API_KEY ? process.env.APE_COINBASE_API_KEY.slice(-8) : 'missing', rising, positions, portfolios, feedAt: lastFeed.updated || 0 }));
    return;
  }
  if (req.method === 'POST' && (url.pathname === '/ape/buy' || url.pathname === '/ape/sell' || url.pathname === '/ape/move')) {
    let body = '';
    for await (const c of req) body += c;
    try {
      const msg = JSON.parse(body || '{}');
      const out = url.pathname === '/ape/buy'
        ? await apeBuy(msg.symbol, msg.usd)
        : url.pathname === '/ape/sell'
          ? await apeSell(msg.symbol)
          : await apeMove(msg.source, msg.target, msg.currency, msg.amount);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message, detail: e.detail || null }));
    }
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/status.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/live-config') {
    const bot = url.searchParams.get('bot') || '';
    const pending = pendingLive.get(bot) || null;
    if (pending) pendingLive.delete(bot);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ bot, values: pending }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/live-config') {
    let body = '';
    for await (const c of req) body += c;
    try {
      const msg = JSON.parse(body || '{}');
      const bot = String(msg.bot || '');
      if (!bot) { res.writeHead(400); res.end('bot required'); return; }
      pendingLive.set(bot, msg.values || {});
      const prev = bots.get(bot);
      if (prev) {
        const next = (prev.liveConfig || []).map((row) => ({
          ...row,
          value: msg.values && msg.values[row.key] != null ? String(msg.values[row.key]) : row.value,
        }));
        bots.set(bot, { ...prev, liveConfig: next });
      }
      broadcast();
      res.writeHead(204); res.end();
    } catch { res.writeHead(400); res.end('bad json'); }
    return;
  }
  if (req.method === 'GET' && url.pathname === '/scan') {
    const ex = String(url.searchParams.get('exchange') || 'coinbase').toLowerCase();
    const row = venueScans.get(ex) || { ranked: [], ts: 0 };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(row));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/scan') {
    if (!auth(req)) { res.writeHead(401); res.end('unauthorized'); return; }
    let body = '';
    for await (const c of req) body += c;
    try {
      const msg = JSON.parse(body || '{}');
      const ex = String(msg.exchange || '').toLowerCase();
      if (ex) venueScans.set(ex, { ranked: msg.ranked || [], ts: Date.now(), bot: msg.bot || '' });
      res.writeHead(204); res.end();
    } catch { res.writeHead(400); res.end('bad json'); }
    return;
  }
  if (req.method === 'GET' && url.pathname === '/logs') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(logsPayload());
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(payload());
    return;
  }
  if (req.method === 'POST' && url.pathname === '/status') {
    if (!auth(req)) { res.writeHead(401); res.end('unauthorized'); return; }
    let body = '';
    for await (const c of req) body += c;
    try {
      const msg = JSON.parse(body || '{}');
      const id = String(msg.bot || 'unknown');
      const prev = bots.get(id) || {};
      if (msg.moversVol && msg.moversVol.length) lastMovers.set(id+':vol', msg.moversVol);
      if (msg.moversPrice && msg.moversPrice.length) lastMovers.set(id+':px', msg.moversPrice);
      bots.set(id, { ...prev, ...msg, markets: mergeMarkets(prev.markets, msg.markets), fills: mergeFills(prev.fills, msg.fills), bankHoldings: (msg.bankHoldings && msg.bankHoldings.length) ? msg.bankHoldings : (prev.bankHoldings || []), bot: id, ts: Date.now() });
      noteSparks(id, msg.markets || prev.markets);
      noteVolSparks(id, msg.markets || prev.markets);
      noteRangeSparks(id, msg.movers || []);
      noteRangeSparks(id, (msg.markets || prev.markets || []).map(function(m){
        return { symbol: m.symbol, rangePct: parseFloat(m.vol) || m.rangePct || 0 };
      }));
      const pnl = msg.pnl || prev.pnl || {};
      const vol = (msg.markets || prev.markets || []).reduce((s, m) => s + Number(m.buyUsd || 0) + Number(m.sellUsd || 0), 0);
      noteKpiSpark(id, {
        wallet: pnl.walletGain,
        walletEquity: kpiWalletEquity(pnl),
        price: pnl.pricePnl,
        maker: pnl.makerPnl,
        fees: pnl.fees != null ? -pnl.fees : 0,
        net: Number(pnl.makerPnl||0)-Number(pnl.fees||0),
        vol,
        bank: Number(msg.bankedRun != null ? msg.bankedRun : prev.bankedRun || 0),
      });
      broadcast();
      res.writeHead(204); res.end();
    } catch { res.writeHead(400); res.end('bad json'); }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/mids') {
    if (!auth(req)) { res.writeHead(401); res.end('unauthorized'); return; }
    let body = '';
    for await (const c of req) body += c;
    try {
      const msg = JSON.parse(body || '{}');
      const id = String(msg.bot || 'unknown');
      const prev = bots.get(id) || { bot: id, markets: [] };
      const incoming = msg.mids || [];
      const bySym = new Map((prev.markets || []).map((m) => [String(m.symbol || '').toUpperCase(), { ...m }]));
      for (const row of incoming) {
        const sym = String(row.symbol || '').toUpperCase();
        if (!sym || !(Number(row.mid) > 0)) continue;
        const cur = bySym.get(sym) || { symbol: sym, orders: [] };
        cur.mid = row.mid;
        if (row.bid != null) cur.bid = row.bid;
        if (row.ask != null) cur.ask = row.ask;
        bySym.set(sym, cur);
      }
      prev.markets = [...bySym.values()];
      bots.set(id, prev);
      const ex = String(msg.exchange || '').toLowerCase();
      if (ex) {
        const book = venueBooks.get(ex) || new Map();
        for (const row of incoming) {
          const sym = String(row.symbol || '').toUpperCase();
          if (!sym || !(Number(row.mid) > 0)) continue;
          book.set(sym, { ...row, symbol: sym, ts: Date.now(), bot: id });
        }
        venueBooks.set(ex, book);
      }
      noteSparks(id, incoming.map((r) => ({ symbol: r.symbol, mid: r.mid })));
      broadcast();
      res.writeHead(204); res.end();
    } catch { res.writeHead(400); res.end('bad json'); }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/orders') {
    if (!auth(req)) { res.writeHead(401); res.end('unauthorized'); return; }
    let body = '';
    for await (const c of req) body += c;
    try {
      const msg = JSON.parse(body || '{}');
      const id = String(msg.bot || 'unknown');
      const prev = bots.get(id) || { bot: id, markets: [] };
      const markets = [...(prev.markets || [])];
      let m = markets.find((x) => String(x.symbol).toUpperCase() === String(msg.symbol || '').toUpperCase());
      if (!m) {
        m = { symbol: msg.symbol, orders: [] };
        markets.push(m);
      }
      m.orders = msg.orders || [];
      m.orderTs = Date.now();
      if (msg.mid) m.mid = msg.mid;
      if (msg.pair) m.pair = msg.pair;
      const open = (m.orders || []).filter(function(o){ return o.status === 'open'; });
      m.bidUsd = open.filter(function(o){ return o.side === 'buy'; }).reduce(function(s,o){ return s + Number(o.usd != null ? o.usd : Number(o.size)*Number(o.price)); }, 0);
      m.askUsd = open.filter(function(o){ return o.side === 'sell'; }).reduce(function(s,o){ return s + Number(o.usd != null ? o.usd : Number(o.size)*Number(o.price)); }, 0);
      m.bids = open.filter(function(o){ return o.side === 'buy'; }).length;
      m.asks = open.filter(function(o){ return o.side === 'sell'; }).length;
      const working = { ...(prev.working || {}), bids: 0, asks: 0 };
      for (const x of markets) {
        working.bids += Number(x.bidUsd || 0);
        working.asks += Number(x.askUsd || 0);
      }
      bots.set(id, { ...prev, markets, working, bot: id });
      broadcast();
      try {
        const frame = JSON.stringify({ type: 'orders', bot: id, symbol: msg.symbol, orders: m.orders, mid: m.mid });
        for (const c of wss.clients) if (c.readyState === 1) c.send(frame);
      } catch { /* ignore */ }
      res.writeHead(204); res.end();
    } catch { res.writeHead(400); res.end('bad json'); }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/fill') {
    if (!auth(req)) { res.writeHead(401); res.end('unauthorized'); return; }
    let body = '';
    for await (const c of req) body += c;
    try {
      const msg = JSON.parse(body || '{}');
      const id = String(msg.bot || 'unknown');
      const prev = bots.get(id) || { bot: id };
      const fill = msg.fill || msg;
      const fid = String(fill.orderId || fill.id || '');
      let fills = prev.fills || [];
      const existing = fills.findIndex((f) => String(f.orderId || f.id || '') === fid && fid);
      if (existing >= 0) fills[existing] = { ...fills[existing], ...fill };
      else fills = [fill, ...fills];
      fills = mergeFills(fills, []);
      const markets = (prev.markets || []).map((m) => {
        const orders = (m.orders || []).filter((o) => {
          const oid = String(o.id || o.orderId || '');
          if (!fid || !oid) return true;
          return !(oid === fid || fid.startsWith(oid) || oid.startsWith(fid.slice(0, 8)));
        });
        return {
          ...m,
          orders,
          bids: orders.filter((o) => String(o.side).toLowerCase() === 'buy').length,
          asks: orders.filter((o) => String(o.side).toLowerCase() === 'sell').length,
        };
      });
      noteSparkFill(id, fill);
      bots.set(id, { ...prev, fills, markets, bot: id });
      broadcast();
      res.writeHead(204); res.end();
    } catch { res.writeHead(400); res.end('bad json'); }
    return;
  }
  if (req.method === 'GET' && url.pathname === '/mids') {
    const ex = String(url.searchParams.get('exchange') || '').toLowerCase();
    const book = venueBooks.get(ex);
    const mids = book ? [...book.values()] : [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ exchange: ex, mids }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/bots') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ bots: botRunning() }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/bots') {
    if (!auth(req)) { res.writeHead(401); res.end('unauthorized'); return; }
    let body = '';
    for await (const c of req) body += c;
    try {
      const msg = JSON.parse(body || '{}');
      const name = String(msg.bot || '').toLowerCase();
      const action = String(msg.action || '');
      const result = action === 'stop' ? stopBot(name) : action === 'reload' ? reloadBot(name) : startBot(name);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...result, bots: botRunning() }));
    } catch (e) {
      res.writeHead(400); res.end(e.message || 'bad');
    }
    return;
  }
  res.writeHead(404); res.end('not found');
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://local');
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  if (!auth(req)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});
wss.on('connection', (ws) => {
  try { ws.send(payload()); } catch { /* ignore */ }
});
function broadcast() {
  const msg = payload();
  for (const c of wss.clients) {
    if (c.readyState === 1) {
      try { c.send(msg); } catch { /* ignore */ }
    }
  }
}

server.keepAliveTimeout = 70000;
server.headersTimeout = 75000;
server.listen(PORT, () => console.log('status UI http://127.0.0.1:' + PORT + '/  (ws /ws)'));
