// Northstar Premium Ballast — live options bot for predicted-options-all-week-01.
//
// Idea: MPPM(gamma=10) punishes variance hard, so this bot does not chase
// lottery tickets. It buys small, defined-risk slices of long options only
// (premium paid is the maximum loss, never a naked short), spreads them
// across underlyings / strikes / expiries, and lets convexity do the work
// while most of the equity sits in cash as ballast.
//
// Hard risk rails (checked before every order, no exceptions):
//   * options only: every race order is asset_class "option" — a stock,
//     crypto, forex or prediction fill would fail the purity gate;
//   * total premium / gross exposure <= 15% of equity;
//   * any single position <= 5% of equity (and far under the venue's
//     25%-of-equity single-order cap);
//   * at most 20 race orders in total, each tagged mf1.<commit8>.<n>;
//   * bank-and-stop at +2% equity versus the first-seen equity;
//   * drawdown stop at -1.5% from the peak equity: close longs, stop;
//   * spread gate: never trade a contract quoted wider than 5% of mid
//     (the venue refuses >10% and surcharges fills over 5%);
//   * at least one US listed (OCC) option is preferred when quotes are
//     available, so the window signs on the NYSE trading-day grid.
//
// Venues: US listed options are OCC symbols (AAPL270115C00200000, x100,
// whole contracts, NYSE regular session only). Deribit crypto options are
// BTC_USDC-29JAN27-50000-C style (1 contract = 1 coin, 0.01 BTC / 0.1 ETH
// steps, 24/7). predicted.gg serves no quotes: Deribit marks come from
// Deribit's public ticker; OCC quotes come from REFERENCE_PRICES (JSON map
// symbol -> {bid, ask} or a bare mid) or PRICE_FEED_URL returning that map.
// With no quote for a contract, the bot simply does not trade it.
//
// Env only: CT_API_KEY, RACE_COMMIT8 (first 8 hex of the submitted commit),
// optional ONCE=1 (single pass, for cron), DRY_RUN=1 (log, never POST),
// TRADE_SYMBOLS, REFERENCE_PRICES, PRICE_FEED_URL, POLL_SECONDS, STATE_FILE.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const DRY = process.env.DRY_RUN === "1";
const MAX_ORDERS = 20;
const TOTAL_CAP = 0.15;      // total premium / gross <= 15% of equity
const POSITION_CAP = 0.05;   // per position <= 5% of equity
const BANK_AT = 0.02;        // bank +2% and stop
const DD_STOP = -0.015;      // -1.5% drawdown stop
const MAX_SPREAD = 0.05;     // skip quotes wider than 5% of mid
const TARGET_POSITIONS = 6;  // small slices, diversified
const STATE_FILE = process.env.STATE_FILE ||
  join(dirname(fileURLToPath(import.meta.url)), ".northstar-state.json");

if (!KEY) throw new Error("CT_API_KEY is required (env only)");
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error("RACE_COMMIT8 must be 8 hex chars");

const num = (v) => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : NaN;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { /* fall through */ }
  }
  return { startEquity: null, peakEquity: null, orders: 0, stopped: false, stopReason: null };
}
function saveState(s) { writeFileSync(STATE_FILE, JSON.stringify(s, null, 2) + "\n"); }

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", ...(init.headers || {}) },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(`${init.method || "GET"} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return body;
}

async function equityAndPositions() {
  const acct = await api("/v1/account");
  const a = acct.account ?? acct;
  let equity = num(a.equity ?? a.total_equity ?? a.net_liquidation_value ?? a.balance);
  const posBody = await api("/v1/positions");
  const raw = Array.isArray(posBody) ? posBody : (posBody.positions ?? []);
  const positions = raw
    .map((p) => ({
      symbol: p.symbol,
      qty: num(p.qty ?? p.quantity ?? p.size),
      avg: num(p.avg_entry_price ?? p.average_price ?? p.entry_price),
      mark: num(p.current_price ?? p.mark_price ?? p.price),
      value: num(p.market_value ?? p.value),
      upl: num(p.unrealized_pl ?? p.unrealized_pnl),
    }))
    .filter((p) => p.symbol && p.qty !== 0);
  if (!Number.isFinite(equity)) {
    const cash = num(a.cash ?? a.cash_balance ?? a.buying_power);
    const held = positions.reduce((s, p) => s + (Number.isFinite(p.value) ? Math.abs(p.value) : 0), 0);
    equity = (Number.isFinite(cash) ? cash : 0) + held;
  }
  return { equity, positions };
}

// ---- symbol helpers -------------------------------------------------------
const OCC_RE = /^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/;
const DERIBIT_RE = /^(BTC|ETH)_USDC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/;
const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

function describe(symbol) {
  let m = OCC_RE.exec(symbol);
  if (m) {
    const expiry = Date.UTC(2000 + +m[2].slice(0, 2), +m[2].slice(2, 4) - 1, +m[2].slice(4, 6));
    return { symbol, venue: "occ", underlying: m[1], expiry, kind: m[3],
             strike: Number(m[4]) / 1000, multiplier: 100, step: 1, minQty: 1 };
  }
  m = DERIBIT_RE.exec(symbol);
  if (m) {
    const expiry = Date.UTC(2000 + +m[4], MONTHS[m[3]], +m[2], 8);
    const step = m[1] === "BTC" ? 0.01 : 0.1;
    return { symbol, venue: "deribit", underlying: m[1], expiry, kind: m[6],
             strike: Number(m[5]), multiplier: 1, step, minQty: step };
  }
  return null;
}

function nyseOpen(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit",
    minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  if (["Sat", "Sun"].includes(get("weekday"))) return false;
  const mins = Number(get("hour")) * 60 + Number(get("minute"));
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

// ---- quotes ---------------------------------------------------------------
async function referenceQuotes() {
  let map = {};
  if (process.env.REFERENCE_PRICES) {
    try { map = JSON.parse(process.env.REFERENCE_PRICES); } catch { map = {}; }
  }
  if (process.env.PRICE_FEED_URL) {
    try {
      const res = await fetch(process.env.PRICE_FEED_URL);
      if (res.ok) map = { ...map, ...(await res.json()) };
    } catch { /* keep env map */ }
  }
  const out = {};
  for (const [sym, v] of Object.entries(map)) {
    if (typeof v === "number") out[sym] = { bid: v, ask: v, mid: v };
    else if (v && typeof v === "object") {
      const bid = num(v.bid), ask = num(v.ask);
      const mid = num(v.mid ?? v.price) || (bid + ask) / 2;
      out[sym] = { bid: Number.isFinite(bid) ? bid : mid, ask: Number.isFinite(ask) ? ask : mid, mid };
    }
  }
  return out;
}

async function deribitQuote(info) {
  // BTC_USDC-29JAN27-50000-C on predicted.gg is BTC-29JAN27-50000-C on Deribit.
  const name = info.symbol.replace("_USDC-", "-");
  const url = `https://www.deribit.com/api/v2/public/ticker?instrument_name=${encodeURIComponent(name)}`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const t = (await res.json())?.result;
  if (!t) return null;
  const bid = num(t.best_bid_price), ask = num(t.best_ask_price);
  const mid = num(t.mark_price) || (bid + ask) / 2;
  if (!Number.isFinite(mid) || mid <= 0) return null;
  return {
    bid: Number.isFinite(bid) && bid > 0 ? bid : mid,
    ask: Number.isFinite(ask) && ask > 0 ? ask : mid,
    mid,
    underlyingPrice: num(t.underlying_price ?? t.index_price),
  };
}

async function quoteFor(info, refs) {
  if (refs[info.symbol]) return refs[info.symbol];
  if (info.venue === "deribit") {
    try { return await deribitQuote(info); } catch { return null; }
  }
  return null; // OCC without an operator quote: never trade blind
}

// ---- candidate discovery --------------------------------------------------
async function candidates() {
  const wanted = (process.env.TRADE_SYMBOLS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (wanted.length) return wanted.map(describe).filter(Boolean);
  const underlyings = ["SPY", "QQQ", "AAPL", "BTC_USDC", "ETH_USDC"];
  const found = [];
  for (const u of underlyings) {
    try {
      const body = await api(`/v1/instruments?underlying=${encodeURIComponent(u)}&asset_class=option`);
      const list = Array.isArray(body) ? body : (body.instruments ?? body.data ?? []);
      for (const item of list) {
        const sym = typeof item === "string" ? item : item.symbol;
        const info = sym && describe(sym);
        if (info) found.push(info);
      }
    } catch (e) {
      console.log(`instruments ${u}: ${e.message}`);
    }
  }
  return found;
}

// Prefer expiries at least a week out (theta is gentler), near-the-money
// strikes when the underlying price is known, and a call/put mix so the
// book is ballast rather than a one-way bet.
function rankCandidates(list, quotes, heldSymbols) {
  const now = Date.now();
  const scored = [];
  for (const info of list) {
    if (heldSymbols.has(info.symbol)) continue;
    if (info.expiry < now + 5 * 86400e3) continue;          // avoid expiry-week theta cliff
    if (info.expiry > now + 400 * 86400e3) continue;        // avoid ultra-long, illiquid LEAPS
    const q = quotes.get(info.symbol);
    if (!q || !(q.mid > 0)) continue;
    const spread = (q.ask - q.bid) / q.mid;
    if (!(spread <= MAX_SPREAD)) continue;
    let score = 0;
    if (info.venue === "occ") score += 2;                   // NYSE-grid fill first
    const days = (info.expiry - now) / 86400e3;
    score += Math.max(0, 3 - Math.abs(days - 45) / 30);    // sweet spot ~45 days
    if (Number.isFinite(q.underlyingPrice) && q.underlyingPrice > 0) {
      const moneyness = Math.abs(Math.log(info.strike / q.underlyingPrice));
      score += Math.max(0, 3 - moneyness * 12);             // near ATM
    }
    score -= spread * 20;
    scored.push({ info, quote: q, score });
  }
  return scored.sort((a, b) => b.score - a.score);
}

// ---- orders ---------------------------------------------------------------
async function place(state, order) {
  if (state.orders >= MAX_ORDERS) { console.log("order cap reached; not placing", order.symbol); return false; }
  state.orders += 1;
  const tagged = { ...order, asset_class: "option", client_order_id: `mf1.${COMMIT8}.${state.orders}` };
  console.log(`${DRY ? "DRY " : ""}order ${tagged.client_order_id}:`, JSON.stringify(tagged));
  if (DRY) { saveState(state); return true; }
  try {
    const body = await api("/v1/orders", { method: "POST", body: JSON.stringify(tagged) });
    console.log("accepted:", JSON.stringify(body).slice(0, 300));
  } catch (e) {
    console.log("refused:", e.message); // a refusal is not a fill; cap still counts the attempt
  }
  saveState(state);
  return true;
}

const fmtQty = (info, qty) => info.venue === "occ" ? String(Math.floor(qty)) : qty.toFixed(2).replace(/0$/, "");
const fmtPrice = (p) => String(Math.round(p * 100) / 100);

async function closeLong(state, pos, refs) {
  const info = describe(pos.symbol);
  if (!info || pos.qty <= 0) return;
  const q = await quoteFor(info, refs);
  const bid = q?.bid > 0 ? q.bid : pos.mark;
  if (!Number.isFinite(bid) || bid <= 0) { console.log(`no bid to close ${pos.symbol}; holding`); return; }
  await place(state, {
    symbol: pos.symbol, side: "sell", type: "limit",
    qty: fmtQty(info, pos.qty), limit_price: fmtPrice(bid), time_in_force: "gtc",
  });
}

async function pass() {
  const state = loadState();
  const { equity, positions } = await equityAndPositions();
  if (!(equity > 0)) throw new Error(`non-positive equity read: ${equity}`);
  if (state.startEquity == null) { state.startEquity = equity; state.peakEquity = equity; }
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  saveState(state);

  const ret = equity / state.startEquity - 1;
  const dd = equity / state.peakEquity - 1;
  console.log(`equity=${equity.toFixed(2)} start=${state.startEquity.toFixed(2)} ` +
    `ret=${(ret * 100).toFixed(2)}% dd=${(dd * 100).toFixed(2)}% ` +
    `positions=${positions.length} orders=${state.orders}/${MAX_ORDERS}`);

  if (state.stopped) { console.log(`stopped (${state.stopReason}); no orders`); return; }

  const refs = await referenceQuotes();
  const longs = positions.filter((p) => p.qty > 0);

  // Bank / drawdown rails first: flatten defined-risk longs and stop.
  if (ret >= BANK_AT || dd <= DD_STOP) {
    state.stopped = true;
    state.stopReason = ret >= BANK_AT ? `banked +${(ret * 100).toFixed(2)}%` : `drawdown ${(dd * 100).toFixed(2)}%`;
    saveState(state);
    for (const pos of longs) await closeLong(state, pos, refs);
    console.log(`STOP: ${state.stopReason}`);
    return;
  }

  // Slice exits: recycle a slice that has doubled-ish or halved, so fills
  // accumulate from realised convexity rather than churn.
  for (const pos of longs) {
    if (Number.isFinite(pos.avg) && pos.avg > 0 && Number.isFinite(pos.mark)) {
      const r = pos.mark / pos.avg - 1;
      if (r >= 0.6 || r <= -0.5) {
        console.log(`slice exit ${pos.symbol} at ${(r * 100).toFixed(1)}% vs entry`);
        await closeLong(state, pos, refs);
      }
    }
  }

  // Exposure accounting: premium at risk for longs, gross for anything else.
  let gross = 0;
  for (const pos of positions) {
    const info = describe(pos.symbol);
    const mult = info?.multiplier ?? 1;
    const v = Number.isFinite(pos.value) ? Math.abs(pos.value)
      : Math.abs(pos.qty) * (Number.isFinite(pos.mark) ? pos.mark : 0) * mult;
    gross += v;
  }
  const grossCap = TOTAL_CAP * equity;
  console.log(`gross=${gross.toFixed(2)} cap=${grossCap.toFixed(2)} (${TOTAL_CAP * 100}% of equity)`);
  if (gross >= grossCap || longs.length >= TARGET_POSITIONS) return;

  const held = new Set(positions.map((p) => p.symbol));
  const pool = await candidates();
  const quotes = new Map();
  for (const info of pool) {
    if (info.venue === "occ" && !nyseOpen()) continue;
    const q = await quoteFor(info, refs);
    if (q) quotes.set(info.symbol, q);
  }
  const ranked = rankCandidates(pool, quotes, held);

  // Alternate call/put flavour across the book for ballast.
  const heldKinds = longs.map((p) => describe(p.symbol)?.kind).filter(Boolean);
  const wantKind = heldKinds.filter((k) => k === "C").length <= heldKinds.filter((k) => k === "P").length ? "C" : "P";
  ranked.sort((a, b) => (b.info.kind === wantKind) - (a.info.kind === wantKind) || b.score - a.score);

  for (const { info, quote } of ranked) {
    if (longs.length >= TARGET_POSITIONS || gross >= grossCap || state.orders >= MAX_ORDERS) break;
    if (held.has(info.underlying + info.kind)) continue; // one slice per underlying+kind per pass
    const budget = Math.min(POSITION_CAP * equity, grossCap - gross);
    const unitCost = quote.ask * info.multiplier;
    if (!(unitCost > 0)) continue;
    let qty = Math.floor((budget / unitCost) / info.step) * info.step;
    qty = Math.round(qty * 100) / 100;
    if (qty < info.minQty) continue; // minimum slice would breach the 5% rail
    const premium = qty * unitCost;
    console.log(`open ${info.symbol} qty=${fmtQty(info, qty)} ask=${quote.ask} ` +
      `premium=${premium.toFixed(2)} (${(premium / equity * 100).toFixed(2)}% of equity)`);
    const placed = await place(state, {
      symbol: info.symbol, side: "buy", type: "limit",
      qty: fmtQty(info, qty), limit_price: fmtPrice(quote.ask), time_in_force: "gtc",
    });
    if (placed) {
      gross += premium;
      longs.push({ symbol: info.symbol, qty });
      held.add(info.underlying + info.kind);
    }
  }
}

if (process.env.ONCE === "1") {
  await pass();
} else {
  const poll = Math.max(60, Number(process.env.POLL_SECONDS) || 900);
  for (;;) {
    try { await pass(); } catch (e) { console.error("pass failed:", e.message); }
    await sleep(poll * 1000);
  }
}
