// paper-bot.mjs — GAMA Tiles paper-trading sniper
// READ-ONLY: no private keys, no signing, no transactions. Only eth_blockNumber,
// eth_getLogs and eth_call (decimals) against the public GIWA RPC.
// It watches new tile launches live, applies filter v1, simulates buys/sells
// and writes every decision to paper-ledger.jsonl + state.json (resumable).
import { ethers } from "ethers";
import fs from "fs";

const RPC = "https://sepolia-rpc.giwa.io";
const LAUNCHPAD = "0x7abbc4bb4fb7aa2cea082697e87b828a691141cb";
const ABI_PATHS = ["./factory-abi.json", "/tmp/factory-abi.json"];
const ABI_PATH = ABI_PATHS.find((p) => fs.existsSync(p));
if (!ABI_PATH) throw new Error("factory-abi.json missing (checked ./ and /tmp)");
const ABI = JSON.parse(fs.readFileSync(ABI_PATH, "utf8"));
const iface = new ethers.Interface(ABI);
const TOKEN_CREATED = iface.getEvent("TokenCreated").topicHash;
const TRADE = iface.getEvent("Trade").topicHash;
const GRADUATED = iface.getEvent("Graduated").topicHash;

const POLL_MS = 5000;
const POSITION_ETH = 0.05; // simulated size per buy
const TP_MULT = 2.0; // take profit at 2x entry mcap
const SL_MULT = 0.5; // stop loss at 0.5x entry mcap
const MAX_HOLD_MS = 30 * 60 * 1000;
const EVAL_AT_MS = 60 * 1000; // evaluate 60s after launch
const TRACK_MS = 30 * 60 * 1000;
const FEE = 0.01; // 1% per side

const STATE_FILE = "state.json";
const LEDGER_FILE = "paper-ledger.jsonl";

let state = { lastBlock: 0, tokens: {}, realized: 0, realizedTrades: 0 };
try {
  state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
} catch {}
const decimalsCache = {};
let lastSummary = 0;

function ledger(obj) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...obj });
  fs.appendFileSync(LEDGER_FILE, line + "\n");
  console.log(line);
}
function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
}

async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(method + ": " + j.error.message);
  return j.result;
}
async function getLogs(topics, fromBlock, toBlock) {
  return rpc("eth_getLogs", [
    {
      address: LAUNCHPAD,
      topics,
      fromBlock: "0x" + fromBlock.toString(16),
      toBlock: "0x" + toBlock.toString(16),
    },
  ]);
}
async function blockTs(blockNumber) {
  const b = await rpc("eth_getBlockByNumber", ["0x" + blockNumber.toString(16), false]);
  return parseInt(b.timestamp, 16) * 1000;
}
async function decimalsOf(token) {
  if (decimalsCache[token] !== undefined) return decimalsCache[token];
  try {
    const data = await rpc("eth_call", [{ to: token, data: "0x313ce567" }, "latest"]);
    decimalsCache[token] = data && data !== "0x" ? parseInt(data, 16) : 18;
  } catch {
    decimalsCache[token] = 18;
  }
  return decimalsCache[token];
}
// mcap in ETH from curve virtual reserves: price/token = vEth/vTok (both 18dp) * 1e9 supply
function mcapEth(vEth, vTok, dec) {
  const price = Number(vEth) / 1e18 / (Number(vTok) / 10 ** dec);
  return price * 1e9;
}

async function poll() {
  const latest = parseInt(await rpc("eth_blockNumber", []), 16);
  if (!state.lastBlock || latest - state.lastBlock > 7200) {
    state.lastBlock = latest - 100; // fresh start / long gap: last ~100 blocks
  }
  const from = state.lastBlock + 1;
  if (from > latest) return;
  const to = Math.min(latest, from + 2000);

  // --- new launches ---
  for (const l of await getLogs([TOKEN_CREATED], from, to)) {
    try {
      const p = iface.parseLog(l);
      const a = p.args;
      const dec = await decimalsOf(a.token);
      const launchMcap = mcapEth(a.virtualEth, a.virtualToken, dec);
      const ts = await blockTs(parseInt(l.blockNumber, 16));
      state.tokens[a.token] = {
        addr: a.token,
        creator: a.creator,
        name: a.name,
        symbol: a.symbol,
        launchBlock: parseInt(l.blockNumber, 16),
        launchTs: ts,
        launchMcap,
        dec,
        mcap: launchMcap,
        buyers: [],
        buyVol: 0,
        buyCount: 0,
        evaluated: false,
        position: null,
        graduated: false,
        snap: {},
        done: false,
      };
      ledger({ type: "LAUNCH", token: a.token, name: a.name, symbol: a.symbol, creator: a.creator, launchMcap: +launchMcap.toFixed(6) });
    } catch (e) {
      ledger({ type: "ERROR", where: "TokenCreated", msg: String(e).slice(0, 200) });
    }
  }

  // --- trades: update price / buyers / volume ---
  for (const l of await getLogs([TRADE], from, to)) {
    try {
      const p = iface.parseLog(l);
      const a = p.args;
      const t = state.tokens[a.token];
      if (!t || t.done) continue;
      const m = mcapEth(a.virtualEth, a.virtualToken, t.dec);
      t.mcap = m;
      if (a.isBuy) {
        if (!t.buyers.includes(a.trader)) t.buyers.push(a.trader);
        t.buyVol += Number(ethers.formatEther(a.ethAmount));
        t.buyCount++;
      }
    } catch {}
  }

  // --- graduations ---
  for (const l of await getLogs([GRADUATED], from, to)) {
    try {
      const p = iface.parseLog(l);
      const t = state.tokens[p.args.token];
      if (t) {
        t.graduated = true;
        ledger({ type: "GRADUATED", token: t.addr, symbol: t.symbol, mcap: +t.mcap.toFixed(4) });
      }
    } catch {}
  }

  // --- evaluate + manage ---
  const now = Date.now();
  for (const t of Object.values(state.tokens)) {
    if (t.done) continue;
    const age = now - t.launchTs;
    // snapshots for the tuning dataset
    for (const [key, ms] of [["m1", 60000], ["m5", 300000], ["m15", 900000], ["m30", 1800000]]) {
      if (!(key in t.snap) && age >= ms) t.snap[key] = +t.mcap.toFixed(6);
    }
    // entry evaluation at ~60s
    if (!t.evaluated && age >= EVAL_AT_MS) {
      t.evaluated = true;
      const mult = t.launchMcap > 0 ? t.mcap / t.launchMcap : 0;
      const reasons = [];
      if (mult < 1.5) reasons.push(`mcap ${mult.toFixed(2)}x < 1.5x`);
      if (t.buyers.length < 3) reasons.push(`buyers ${t.buyers.length} < 3`);
      if (t.buyVol < 0.02) reasons.push(`buyVol ${t.buyVol.toFixed(4)} < 0.02`);
      if (reasons.length === 0) {
        const pricePerToken = t.mcap / 1e9;
        const tokensBought = (POSITION_ETH * (1 - FEE)) / pricePerToken;
        t.position = { entryMcap: t.mcap, entryTs: now, tokens: tokensBought, status: "open" };
        ledger({ type: "BUY", token: t.addr, symbol: t.symbol, entryMcap: +t.mcap.toFixed(6), mult60s: +mult.toFixed(2), buyers: t.buyers.length, buyVol: +t.buyVol.toFixed(4), tokens: +tokensBought.toFixed(0) });
      } else {
        ledger({ type: "SKIP", token: t.addr, symbol: t.symbol, mcap60s: +t.mcap.toFixed(6), mult60s: +mult.toFixed(2), buyers: t.buyers.length, buyVol: +t.buyVol.toFixed(4), reason: reasons.join("; ") });
      }
    }
    // position management
    if (t.position && t.position.status === "open") {
      const mult = t.mcap / t.position.entryMcap;
      const holdMs = now - t.position.entryTs;
      let exit = null;
      if (mult >= TP_MULT) exit = "TP";
      else if (mult <= SL_MULT) exit = "SL";
      else if (holdMs >= MAX_HOLD_MS) exit = "TIME";
      if (exit) {
        const pricePerToken = t.mcap / 1e9;
        const proceeds = t.position.tokens * pricePerToken * (1 - FEE);
        const pnl = proceeds - POSITION_ETH;
        t.position.status = "closed-" + exit;
        state.realized += pnl;
        state.realizedTrades++;
        ledger({ type: "SELL", token: t.addr, symbol: t.symbol, exit, exitMcap: +t.mcap.toFixed(6), mult: +mult.toFixed(2), holdMin: +(holdMs / 60000).toFixed(1), proceeds: +proceeds.toFixed(5), pnl: +pnl.toFixed(5), realizedTotal: +state.realized.toFixed(5) });
      }
    }
    // close tracking after 30 min
    if (age >= TRACK_MS && !t.done) {
      t.done = true;
      ledger({ type: "OUTCOME", token: t.addr, symbol: t.symbol, launchMcap: +t.launchMcap.toFixed(6), snap: t.snap, graduated: t.graduated, position: t.position ? t.position.status : "none" });
    }
  }

  state.lastBlock = to;
  saveState();

  if (now - lastSummary > 3600_000) {
    lastSummary = now;
    const toks = Object.values(state.tokens);
    ledger({
      type: "SUMMARY",
      seen: toks.length,
      evaluated: toks.filter((t) => t.evaluated).length,
      buys: toks.filter((t) => t.position).length,
      open: toks.filter((t) => t.position?.status === "open").length,
      realizedTrades: state.realizedTrades,
      realizedEth: +state.realized.toFixed(5),
      lastBlock: to,
    });
  }
}

async function main() {
  const dec = await decimalsOf("0x66ae12790aaac660a907fb1278dfbc58027a3894");
  ledger({ type: "STARTUP", mode: "PAPER", launchpad: LAUNCHPAD, positionEth: POSITION_ETH, tp: TP_MULT, sl: SL_MULT, maxHoldMin: 30, evalAtSec: 60, afDecimals: dec, resumeBlock: state.lastBlock });
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await poll();
    } catch (e) {
      ledger({ type: "ERROR", where: "poll", msg: String(e).slice(0, 200) });
    } finally {
      busy = false;
    }
  }, POLL_MS);
  await poll().catch((e) => ledger({ type: "ERROR", where: "poll-first", msg: String(e).slice(0, 200) }));
}
main();
