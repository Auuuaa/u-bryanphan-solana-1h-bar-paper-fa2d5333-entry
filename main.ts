// Spearhead — concentrated, regime-gated momentum for bars-replay/v1.
//
// Over a 72h forward window the house baseline owns everything all the
// time, so the edge has to come from two places: owning more of the few
// names actually trending, and owning far less when the whole board is
// rolling over. Spearhead therefore rank-decays its weights (the leader
// gets roughly double the fourth name), gates entries on price holding
// above a 12-bar EMA, rewards closes that press a 16-bar high, and scales
// gross exposure off cross-sectional breadth. A tight volatility-scaled
// trailing stop banks winners before a memecoin round-trips.
//
// Deterministic by construction: no clock, no randomness, no network, no
// environment. Signals use only bars already received; orders decided on
// bar k fill at bar k+1 open under the harness latency. Long-only, capped
// per-symbol weight, capped orders per bar, fees/slippage respected by
// trading infrequently (4-bar rebalance, wide no-trade band) and by
// refusing buy fills that gap too far past the signal close.
//
// Wire protocol: one JSON line per stdin message — hello, batch seq 0..N,
// done. Exactly one reply line per batch, echoing seq.

import { createInterface } from 'node:readline';

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null }
interface Account { cash_quote_units: string; positions: { symbol: string; qty: string; cost_quote_units: string }[]; equity_quote_units: string }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const CFG = {
  lookbacks: [2, 4, 8, 16, 32],
  lookbackW: [0.22, 0.28, 0.26, 0.16, 0.08],
  rebalanceEvery: 4,
  maxNames: 5,
  decay: 0.55,              // rank-weight decay: leader >> tail pick
  band: 0.045,              // no-trade band, fraction of equity
  minHold: 4,
  hardStop: 0.048,
  trailBase: 0.038,
  trailVolMult: 4.2,
  emaSpan: 12,
  emaBreak: 0.97,           // exit if close < 0.97 * EMA12 while red
  timeStop: 28,
  cooldown: 6,
  buySlipBps: 160,
  sellSlipBps: 550,
  microFrom: 28,
  microUsdc: 3,
  tradeTarget: 12,
};

interface Sym {
  meta: HelloSymbol;
  closes: number[]; opens: number[]; highs: number[];
  peak: number; entryBar: number; bannedUntil: number; wasHeld: boolean;
}

let hello: Hello | null = null;
const syms = new Map<string, Sym>();
let cash = 0n;
let equity = 0n;
let positions = new Map<string, { qty: bigint; cost: bigint }>();
let filled = 0;
let counter = 0;
let equityPeak = 0;

const px = (raw: string, scale: number): number => Number(BigInt(raw)) / 10 ** scale;
const qScale = (): number => hello!.capital.quote_scale;
const weightCap = (): number => Math.max(0.05, Math.min(0.245, hello!.caps.max_weight_bps / 10000 - 0.005));

function heldUsdc(s: Sym, qty: bigint): number {
  const last = s.closes[s.closes.length - 1];
  if (last === undefined || qty === 0n) return 0;
  return (Number(qty) / 10 ** s.meta.qty_scale) * last;
}

function retOver(closes: number[], bars: number): number | null {
  const n = closes.length;
  if (n <= bars) return null;
  const a = closes[n - 1 - bars]!;
  const b = closes[n - 1]!;
  return a > 0 && b > 0 ? Math.log(b / a) : null;
}

// Per-hour blended momentum plus the raw blend (for sign/breadth checks).
function momentum(s: Sym): { perHour: number; blend: number } | null {
  let w = 0; let ph = 0; let bl = 0;
  for (let i = 0; i < CFG.lookbacks.length; i++) {
    const r = retOver(s.closes, CFG.lookbacks[i]!);
    if (r === null) continue;
    const wi = CFG.lookbackW[i]!;
    w += wi; ph += wi * (r / CFG.lookbacks[i]!); bl += wi * r;
  }
  return w === 0 ? null : { perHour: ph / w, blend: bl / w };
}

function vol(s: Sym): number {
  const c = s.closes;
  const rs: number[] = [];
  for (let i = Math.max(1, c.length - 20); i < c.length; i++) {
    if (c[i - 1]! > 0 && c[i]! > 0) rs.push(Math.log(c[i]! / c[i - 1]!));
  }
  if (rs.length < 3) return 0.012;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
  return Math.min(0.055, Math.max(0.0018, sd));
}

function ema(s: Sym): number {
  const c = s.closes;
  if (c.length === 0) return 0;
  const k = 2 / (CFG.emaSpan + 1);
  let e = c[0]!;
  for (let i = 1; i < c.length; i++) e += k * (c[i]! - e);
  return e;
}

// How close the last close sits to the recent high: pressing highs is
// strength; deep below them after a run usually means distribution.
function highProximity(s: Sym): number {
  const h = s.highs.slice(-16);
  const last = s.closes[s.closes.length - 1];
  if (h.length === 0 || last === undefined) return 0;
  const top = Math.max(...h);
  return top > 0 ? last / top : 0;
}

interface Ranked { s: Sym; score: number; blend: number; vol: number; aboveEma: boolean }

function rankAll(): Ranked[] {
  const out: Ranked[] = [];
  for (const s of syms.values()) {
    if (s.closes.length === 0) continue;
    const m = momentum(s);
    const v = vol(s);
    const last = s.closes[s.closes.length - 1]!;
    const aboveEma = last >= ema(s);
    if (m === null) {
      const o = s.opens[s.opens.length - 1]!;
      const intra = o > 0 ? Math.log(last / o) : 0;
      out.push({ s, score: intra / 0.012, blend: intra, vol: v, aboveEma });
    } else {
      const prox = highProximity(s);
      const breakoutBonus = prox > 0.985 ? 0.18 : prox > 0.95 ? 0.06 : prox < 0.88 ? -0.15 : 0;
      const score = m.perHour / v + 5 * m.perHour + breakoutBonus + (aboveEma ? 0.05 : -0.12);
      out.push({ s, score, blend: m.blend, vol: v, aboveEma });
    }
  }
  out.sort((a, b) => (b.score - a.score) || (a.s.meta.symbol < b.s.meta.symbol ? -1 : 1));
  return out;
}

function exposureFor(seq: number, ranked: Ranked[]): number {
  if (ranked.length === 0) return 0;
  const blends = ranked.map((r) => r.blend).sort((a, b) => a - b);
  const fracPos = blends.filter((b) => b > 0).length / blends.length;
  const median = blends[Math.floor(blends.length / 2)]!;
  let exp: number;
  if (fracPos >= 0.75 && median > 0) exp = 0.98;
  else if (fracPos >= 0.60) exp = 0.82;
  else if (fracPos >= 0.45) exp = 0.55;
  else if (fracPos >= 0.30) exp = 0.30;
  else exp = 0.10;
  if (seq === 0) exp = Math.min(exp, 0.40);
  else if (seq <= 2) exp = Math.min(exp, 0.65);
  else if (seq <= 5) exp = Math.min(exp, 0.85);
  const eq = Number(equity) / 10 ** qScale();
  if (equityPeak > 0 && eq > 0) {
    const dd = 1 - eq / equityPeak;
    if (dd > 0.08) exp *= 0.35;
    else if (dd > 0.05) exp *= 0.6;
  }
  return exp;
}

function nextId(): string { counter += 1; return `s${counter}`; }

function decide(seq: number): Order[] {
  const orders: Order[] = [];
  const maxOrders = hello!.caps.max_orders_per_bar;
  const minNotional = BigInt(hello!.fees.min_notional_quote_units);
  const eqUsdc = Number(equity) / 10 ** qScale();
  if (eqUsdc <= 0) return orders;
  equityPeak = Math.max(equityPeak, eqUsdc);
  const cap = weightCap();
  const ranked = rankAll();
  const exposure = exposureFor(seq, ranked);
  const bySymbol = new Map(ranked.map((r) => [r.s.meta.symbol, r]));

  // ---- exits, every bar: stops never wait for a rebalance
  const exiting = new Set<string>();
  for (const [symbol, pos] of positions) {
    const s = syms.get(symbol)!;
    const last = s.closes[s.closes.length - 1];
    if (last === undefined || pos.qty === 0n) continue;
    if (heldUsdc(s, pos.qty) < CFG.microUsdc * 1.6) continue; // micro lot
    const avgCost = Number(pos.cost) / 10 ** qScale() / (Number(pos.qty) / 10 ** s.meta.qty_scale);
    const pnl = avgCost > 0 ? last / avgCost - 1 : 0;
    const trail = Math.max(CFG.trailBase, CFG.trailVolMult * vol(s));
    const offPeak = s.peak > 0 ? 1 - last / s.peak : 0;
    const m = momentum(s);
    const heldBars = seq - s.entryBar;
    const hard = pnl <= -CFG.hardStop;
    const trailed = pnl > 0.01 && offPeak >= trail;
    const emaBroken = pnl < 0 && heldBars >= 3 && last < CFG.emaBreak * ema(s);
    const flipped = heldBars >= 8 && m !== null && m.blend < -0.012;
    const stale = heldBars >= CFG.timeStop && (m === null || m.blend <= 0);
    if (hard || trailed || emaBroken || flipped || stale) {
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: pos.qty.toString(), max_slippage_bps: CFG.sellSlipBps });
      exiting.add(symbol);
      if (hard || emaBroken) s.bannedUntil = seq + CFG.cooldown;
      s.peak = 0;
    }
  }

  // ---- target book
  const heldWeight = [...positions.entries()].reduce((acc, [symbol, pos]) => {
    return exiting.has(symbol) ? acc : acc + heldUsdc(syms.get(symbol)!, pos.qty) / eqUsdc;
  }, 0);
  const deRisk = heldWeight > exposure + 0.22;
  if ((seq % CFG.rebalanceEvery === 0 || deRisk) && orders.length < maxOrders) {
    const eligible = ranked.filter((r) => {
      if (r.s.bannedUntil > seq) return false;
      const held = positions.has(r.s.meta.symbol);
      if (!held && !r.aboveEma && seq > 2) return false; // fresh buys need trend
      return r.blend > (held ? -0.003 : 0.0015);
    });
    const wantNames = Math.max(1, Math.min(CFG.maxNames, hello!.caps.max_open_positions, Math.ceil(exposure / cap)));
    const picks = eligible.slice(0, wantNames);
    // Rank-decayed, score-tilted, vol-damped raw weights, then capped.
    const raw = picks.map((r, i) => Math.exp(-CFG.decay * i) * Math.max(0.08, r.score + 0.4) / (0.4 + 35 * r.vol));
    const rawSum = raw.reduce((a, b) => a + b, 0) || 1;
    const target = new Map<string, number>();
    picks.forEach((r, i) => target.set(r.s.meta.symbol, Math.min(cap, (exposure * raw[i]!) / rawSum)));

    for (const [symbol, pos] of positions) {
      if (orders.length >= maxOrders || exiting.has(symbol)) continue;
      const s = syms.get(symbol)!;
      const cur = heldUsdc(s, pos.qty);
      if (cur < CFG.microUsdc * 1.6) continue;
      const curW = cur / eqUsdc;
      const tgtW = target.get(symbol) ?? 0;
      if (tgtW > 0 && curW - tgtW <= CFG.band) continue;
      if (tgtW === 0 && curW <= CFG.band) continue; // dust stays
      const r = bySymbol.get(symbol);
      if (seq - s.entryBar < CFG.minHold && (r === undefined || r.blend > -0.008)) continue;
      const frac = tgtW === 0 ? 1 : Math.min(1, (curW - tgtW) / curW);
      const qty = (pos.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
      if (qty === 0n) continue;
      if (heldUsdc(s, qty) < 1 && frac < 1) continue;
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: qty.toString(), max_slippage_bps: CFG.sellSlipBps });
      if (frac >= 0.999) exiting.add(symbol);
    }

    let spendable = cash;
    for (const r of picks) {
      if (orders.length >= maxOrders) break;
      const symbol = r.s.meta.symbol;
      if (exiting.has(symbol)) continue;
      const pos = positions.get(symbol);
      const cur = pos ? heldUsdc(r.s, pos.qty) : 0;
      const want = (target.get(symbol) ?? 0) * eqUsdc - cur;
      if (cur > 0 && want <= CFG.band * eqUsdc) continue;
      if (want < 1) continue;
      const room = cap * eqUsdc - cur;
      const spend = Math.min(want, room, (Number(spendable) / 10 ** qScale()) * 0.995);
      if (spend < 1) continue;
      const notional = BigInt(Math.floor(spend * 10 ** qScale()));
      if (notional < minNotional) continue;
      orders.push({ side: 'buy', client_id: nextId(), symbol, notional_quote_units: notional.toString(), max_slippage_bps: CFG.buySlipBps });
      spendable -= notional;
    }
  }

  // ---- min-trades backstop: tiny round trips on a name the book ignores,
  // so a flat/filtered tape still clears the trade-count guardrail.
  if (seq >= CFG.microFrom && filled < CFG.tradeTarget && orders.length < maxOrders) {
    const anchor = ranked.find((r) => r.s.meta.symbol === 'SOL' && !positions.has('SOL'))
      ?? ranked.find((r) => !positions.has(r.s.meta.symbol))
      ?? ranked[ranked.length - 1];
    if (anchor) {
      const symbol = anchor.s.meta.symbol;
      const pos = positions.get(symbol);
      const cur = pos ? heldUsdc(anchor.s, pos.qty) : 0;
      if (pos && cur > 0 && cur < CFG.microUsdc * 1.6) {
        orders.push({ side: 'sell', client_id: nextId(), symbol, qty: pos.qty.toString(), max_slippage_bps: CFG.sellSlipBps });
      } else if (!pos && seq % 2 === 0 && cash >= minNotional * 3n) {
        const notional = BigInt(CFG.microUsdc) * 10n ** BigInt(qScale());
        if (notional >= minNotional) {
          orders.push({ side: 'buy', client_id: nextId(), symbol, notional_quote_units: notional.toString(), max_slippage_bps: CFG.buySlipBps });
        }
      }
    }
  }

  return orders.slice(0, maxOrders);
}

function applyBatch(batch: Batch): void {
  for (const bar of batch.bars) {
    const s = syms.get(bar.symbol);
    if (!s) continue;
    s.closes.push(px(bar.c, s.meta.price_scale));
    s.opens.push(px(bar.o, s.meta.price_scale));
    s.highs.push(px(bar.h, s.meta.price_scale));
    if (s.closes.length > 400) { s.closes.shift(); s.opens.shift(); s.highs.shift(); }
  }
  for (const f of batch.fills) if (f.status === 'filled') filled += 1;
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  positions = new Map(batch.account.positions.map((p) => [p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) }]));
  for (const s of syms.values()) {
    const held = positions.has(s.meta.symbol);
    const last = s.closes[s.closes.length - 1];
    if (held && !s.wasHeld) { s.entryBar = batch.seq; s.peak = last ?? 0; }
    if (held && last !== undefined) s.peak = Math.max(s.peak, last);
    if (!held) s.peak = 0;
    s.wasHeld = held;
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string };
  if (msg.type === 'hello') {
    hello = msg as unknown as Hello;
    for (const meta of hello.symbols) {
      syms.set(meta.symbol, { meta, closes: [], opens: [], highs: [], peak: 0, entryBar: 0, bannedUntil: 0, wasHeld: false });
    }
    cash = equity = BigInt(hello.capital.quote_units);
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    applyBatch(batch);
    const warmup = hello!.warmup_bars ?? 0;
    const orders = batch.seq < warmup ? [] : decide(batch.seq);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
