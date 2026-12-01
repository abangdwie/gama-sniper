// live-bot.mjs — GAMA Tiles LIVE trading sniper (filter v1)
// REAL MONEY (GIWA Sepolia testnet ETH, bot wallet 0xe558...CfA7, 1.0 ETH bankroll).
// Same watch/filter as paper-bot.mjs, plus: signer, quote-checked buys/sells,
// 2% supply cap sizing, snipe-tax guard, graduation guard, V2-router exit
// after graduation, max 1 open position, stop-buying below 0.10 ETH.
// NO auto-sweep: profits stay in the bot wallet until Ndan orders a sweep.
// Key is read from bot-wallet.json (0600) at startup and NEVER logged.
import { ethers } from "ethers";
import fs from "fs";
import http from "http";

const RPC = "https://sepolia-rpc.giwa.io";
const LAUNCHPAD = "0x7abbc4bb4fb7aa2cea082697e87b828a691141cb";
const NDAN_GIWA = "0xBd6239C56a7127CD583b10eD460c4E73BC91b866";
const ABI = JSON.parse(fs.readFileSync("./factory-abi.json", "utf8"));
const iface = new ethers.Interface(ABI);
const TOKEN_CREATED = iface.getEvent("TokenCreated").topicHash;
const TRADE = iface.getEvent("Trade").topicHash;
const GRADUATED = iface.getEvent("Graduated").topicHash;

const POLL_MS = 5000;
const POSITION_ETH = ethers.parseEther("0.05");
const MIN_BALANCE_TO_BUY = ethers.parseEther("0.10");
const TP_MULT = 2.0;
const SL_MULT = 0.5;
const MAX_HOLD_MS = 30 * 60 * 1000;
const EVAL_AT_MS = 60 * 1000;
const TRACK_MS = 30 * 60 * 1000;
const SLIPPAGE_BPS = 500; // 5%
const MAX_SUPPLY_TOKENS = 19_000_000n; // 1.9% of 1e9 supply (cap is 2%)
const MIN_GRADUATE_LEFT = ethers.parseEther("1.0");
const MAX_GAS_GWEI = 1.0;

const STATE_FILE = "live-state.json";
const LEDGER_FILE = "live-ledger.jsonl";
const STATUS_PORT = 3001;

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function decimals() view returns (uint8)",
];
const ROUTER_ABI = [
  "function swapExactTokensForETH(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline) returns (uint[] memory amounts)",
  "function getAmountsOut(uint amountIn, address[] calldata path) view returns (uint[] memory amounts)",
];
const PAIR_ABI = [
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function token0() view returns (address)",
];

const walletJson = JSON.parse(fs.readFileSync("./bot-wallet.json", "utf8"));
const provider = new ethers.JsonRpcProvider(RPC);
const signer = new ethers.Wallet(walletJson.privateKey, provider);
const BOT = signer.address;
if (BOT.toLowerCase() !== walletJson.address.toLowerCase()) {
  throw new Error("bot-wallet.json address mismatch — refusing to start");
}
const lp = new ethers.Contract(LAUNCHPAD, ABI, signer);
const lpRead = new ethers.Contract(LAUNCHPAD, ABI, provider);

let routerAddr = null;
let wethAddr = null;

let state = { lastBlock: 0, tokens: {}, realized: "0", realizedTrades: 0, buys: 0, sells: 0, stoppedBuying: false };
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
function openPosition() {
  for (const t of Object.values(state.tokens)) {
    if (t.position && t.position.status === "open") return t;
  }
  return null;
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
    { address: LAUNCHPAD, topics, fromBlock: "0x" + fromBlock.toString(16), toBlock: "0x" + toBlock.toString(16) },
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
function mcapEth(vEth, vTok, dec) {
  const price = Number(vEth) / 1e18 / (Number(vTok) / 10 ** dec);
  return price * 1e9;
}
async function gasOk() {
  const fee = await provider.getFeeData();
  const gwei = fee.gasPrice ? Number(ethers.formatUnits(fee.gasPrice, "gwei")) : 0;
  return { ok: gwei <= MAX_GAS_GWEI, gwei };
}
async function tokenBalance(token) {
  const c = new ethers.Contract(token, ERC20_ABI, provider);
  return c.balanceOf(BOT);
}
async function ensureApproval(token, spender, amount) {
  const c = new ethers.Contract(token, ERC20_ABI, signer);
  const cur = await c.allowance(BOT, spender);
  if (cur >= amount) return null;
  const tx = await c.approve(spender, amount);
  const rc = await tx.wait();
  ledger({ type: "APPROVE", token, spender, amount: amount.toString(), tx: tx.hash, status: rc.status });
  return tx.hash;
}

// --- live buy: quote -> staticCall -> send -> confirm -> approve launchpad ---
async function liveBuy(t) {
  const g = await gasOk();
  if (!g.ok) { ledger({ type: "BUY-ABORT", token: t.addr, symbol: t.symbol, reason: `gas ${g.gwei} gwei > cap` }); return false; }
  let buyEth = POSITION_ETH;
  let quote;
  try {
    quote = await lpRead.quoteBuyFor(t.addr, buyEth, BOT);
  } catch (e) {
    ledger({ type: "BUY-ABORT", token: t.addr, symbol: t.symbol, reason: "quoteBuyFor failed: " + String(e).slice(0, 150) });
    return false;
  }
  const dec = t.dec;
  const tokensOut = quote[0];
  const maxTokens = MAX_SUPPLY_TOKENS * 10n ** BigInt(dec);
  if (tokensOut > maxTokens) {
    // shrink buy so tokens stay <= 1.9% of supply
    buyEth = (buyEth * maxTokens) / tokensOut;
    if (buyEth < ethers.parseEther("0.01")) {
      ledger({ type: "BUY-ABORT", token: t.addr, symbol: t.symbol, reason: "2% cap forces buy < 0.01 ETH" });
      return false;
    }
    quote = await lpRead.quoteBuyFor(t.addr, buyEth, BOT);
  }
  const minOut = (quote[0] * BigInt(10000 - SLIPPAGE_BPS)) / 10000n;
  try {
    await lp.buy.staticCall(t.addr, minOut, { value: buyEth });
  } catch (e) {
    ledger({ type: "BUY-ABORT", token: t.addr, symbol: t.symbol, reason: "buy staticCall reverted: " + String(e).slice(0, 200) });
    return false;
  }
  const tx = await lp.buy(t.addr, minOut, { value: buyEth });
  const rc = await tx.wait();
  if (rc.status !== 1) {
    ledger({ type: "BUY-FAILED", token: t.addr, symbol: t.symbol, tx: tx.hash, reason: "receipt status 0" });
    return false;
  }
  const bal = await tokenBalance(t.addr);
  const pricePerToken = t.mcap / 1e9;
  t.position = {
    entryMcap: t.mcap, entryTs: Date.now(), tokens: bal.toString(),
    buyEth: ethers.formatEther(buyEth), buyTx: tx.hash, status: "open", sellAttempts: 0,
  };
  state.buys++;
  ledger({ type: "BUY", token: t.addr, symbol: t.symbol, entryMcap: +t.mcap.toFixed(6), buyEth: ethers.formatEther(buyEth), tokens: bal.toString(), tx: tx.hash, pricePerToken });
  saveState();
  // pre-arm the exit: approve launchpad to pull our tokens
  try {
    await ensureApproval(t.addr, LAUNCHPAD, bal);
  } catch (e) {
    ledger({ type: "ERROR", where: "approve-launchpad", token: t.addr, msg: String(e).slice(0, 200) });
  }
  return true;
}

// --- live sell, pre-graduation via launchpad ---
async function liveSellCurve(t, exit) {
  const bal = await tokenBalance(t.addr);
  if (bal === 0n) {
    ledger({ type: "SELL-SKIP", token: t.addr, symbol: t.symbol, exit, reason: "on-chain balance 0" });
    return false;
  }
  let quote;
  try {
    quote = await lpRead.quoteSell(t.addr, bal);
  } catch (e) {
    ledger({ type: "SELL-ABORT", token: t.addr, symbol: t.symbol, exit, reason: "quoteSell failed: " + String(e).slice(0, 150) });
    return false;
  }
  const minEth = (quote[0] * BigInt(10000 - SLIPPAGE_BPS)) / 10000n;
  try {
    await lp.sell.staticCall(t.addr, bal, minEth);
  } catch (e) {
    ledger({ type: "SELL-ABORT", token: t.addr, symbol: t.symbol, exit, reason: "sell staticCall reverted: " + String(e).slice(0, 200) });
    return false;
  }
  const tx = await lp.sell(t.addr, bal, minEth);
  const rc = await tx.wait();
  if (rc.status !== 1) {
    ledger({ type: "SELL-FAILED", token: t.addr, symbol: t.symbol, exit, tx: tx.hash });
    return false;
  }
  return { tx: tx.hash, ethOut: quote[0] };
}

// --- live sell, post-graduation via V2 router ---
async function liveSellRouter(t, exit) {
  if (!routerAddr || !wethAddr) {
    ledger({ type: "SELL-ABORT", token: t.addr, symbol: t.symbol, exit, reason: "router/weth unknown" });
    return false;
  }
  const bal = await tokenBalance(t.addr);
  if (bal === 0n) {
    ledger({ type: "SELL-SKIP", token: t.addr, symbol: t.symbol, exit, reason: "on-chain balance 0" });
    return false;
  }
  const router = new ethers.Contract(routerAddr, ROUTER_ABI, signer);
  const routerRead = new ethers.Contract(routerAddr, ROUTER_ABI, provider);
  let amounts;
  try {
    amounts = await routerRead.getAmountsOut(bal, [t.addr, wethAddr]);
  } catch (e) {
    ledger({ type: "SELL-ABORT", token: t.addr, symbol: t.symbol, exit, reason: "getAmountsOut failed: " + String(e).slice(0, 150) });
    return false;
  }
  const minEth = (amounts[1] * BigInt(10000 - SLIPPAGE_BPS)) / 10000n;
  try {
    await ensureApproval(t.addr, routerAddr, bal);
  } catch (e) {
    ledger({ type: "SELL-ABORT", token: t.addr, symbol: t.symbol, exit, reason: "router approve failed: " + String(e).slice(0, 150) });
    return false;
  }
  const deadline = Math.floor(Date.now() / 1000) + 600;
  let tx;
  try {
    tx = await router.swapExactTokensForETH(bal, minEth, [t.addr, wethAddr], BOT, deadline);
  } catch (e) {
    ledger({ type: "SELL-ABORT", token: t.addr, symbol: t.symbol, exit, reason: "router swap reverted: " + String(e).slice(0, 200) });
    return false;
  }
  const rc = await tx.wait();
  if (rc.status !== 1) {
    ledger({ type: "SELL-FAILED", token: t.addr, symbol: t.symbol, exit, tx: tx.hash });
    return false;
  }
  return { tx: tx.hash, ethOut: amounts[1] };
}

async function closePosition(t, exit) {
  const pos = t.position;
  const balBefore = await provider.getBalance(BOT);
  const res = t.graduated ? await liveSellRouter(t, exit) : await liveSellCurve(t, exit);
  if (!res) {
    pos.sellAttempts = (pos.sellAttempts || 0) + 1;
    if (pos.sellAttempts >= 3) {
      ledger({ type: "ALERT", token: t.addr, symbol: t.symbol, exit, msg: "SELL FAILED 3x — position stuck, needs manual handling" });
      pos.status = "stuck";
    }
    saveState();
    return;
  }
  // true proceeds = wallet balance change (nets the ~1e-7 ETH gas)
  const balAfter = await provider.getBalance(BOT);
  const proceeds = Number(ethers.formatEther(balAfter - balBefore));
  const pnl = proceeds - Number(pos.buyEth);
  pos.status = "closed-" + exit;
  pos.sellTx = res.tx;
  pos.proceeds = proceeds;
  pos.pnl = pnl;
  state.realized = (Number(state.realized) + pnl).toString();
  state.realizedTrades++;
  state.sells++;
  ledger({ type: "SELL", token: t.addr, symbol: t.symbol, exit, exitMcap: +t.mcap.toFixed(6), mult: +(t.mcap / pos.entryMcap).toFixed(2), proceeds: +proceeds.toFixed(5), pnl: +pnl.toFixed(5), realizedTotal: +Number(state.realized).toFixed(5), tx: res.tx });
  saveState();
}

async function poolMcap(t) {
  // post-graduation price from V2 pair reserves
  if (!t.pair) return null;
  try {
    const pair = new ethers.Contract(t.pair, PAIR_ABI, provider);
    const [r0, r1] = await pair.getReserves();
    const t0 = (await pair.token0()).toLowerCase();
    const ethReserve = t.addr.toLowerCase() === t0 ? r1 : r0;
    const tokReserve = t.addr.toLowerCase() === t0 ? r0 : r1;
    if (tokReserve === 0n) return null;
    const price = Number(ethReserve) / 1e18 / (Number(tokReserve) / 10 ** t.dec);
    return price * 1e9;
  } catch {
    return null;
  }
}

async function poll() {
  const latest = parseInt(await rpc("eth_blockNumber", []), 16);
  if (!state.lastBlock || latest - state.lastBlock > 7200) {
    state.lastBlock = latest - 100;
  }
  const from = state.lastBlock + 1;
  if (from > latest) return;
  const to = Math.min(latest, from + 2000);

  for (const l of await getLogs([TOKEN_CREATED], from, to)) {
    try {
      const p = iface.parseLog(l);
      const a = p.args;
      const dec = await decimalsOf(a.token);
      const launchMcap = mcapEth(a.virtualEth, a.virtualToken, dec);
      const ts = await blockTs(parseInt(l.blockNumber, 16));
      state.tokens[a.token] = {
        addr: a.token, creator: a.creator, name: a.name, symbol: a.symbol,
        pair: a.pair || null,
        launchBlock: parseInt(l.blockNumber, 16), launchTs: ts, launchMcap, dec,
        mcap: launchMcap, buyers: [], buyVol: 0, buyCount: 0,
        evaluated: false, position: null, graduated: false, snap: {}, done: false,
      };
      ledger({ type: "LAUNCH", token: a.token, name: a.name, symbol: a.symbol, creator: a.creator, launchMcap: +launchMcap.toFixed(6) });
    } catch (e) {
      ledger({ type: "ERROR", where: "TokenCreated", msg: String(e).slice(0, 200) });
    }
  }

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

  for (const l of await getLogs([GRADUATED], from, to)) {
    try {
      const p = iface.parseLog(l);
      const t = state.tokens[p.args.token];
      if (t) {
        t.graduated = true;
        if (p.args.pair) t.pair = p.args.pair;
        ledger({ type: "GRADUATED", token: t.addr, symbol: t.symbol, mcap: +t.mcap.toFixed(4), pair: t.pair });
      }
    } catch {}
  }

  const now = Date.now();
  const balance = await provider.getBalance(BOT);
  for (const t of Object.values(state.tokens)) {
    if (t.done) continue;
    const age = now - t.launchTs;
    for (const [key, ms] of [["m1", 60000], ["m5", 300000], ["m15", 900000], ["m30", 1800000]]) {
      if (!(key in t.snap) && age >= ms) t.snap[key] = +t.mcap.toFixed(6);
    }
    if (!t.evaluated && age >= EVAL_AT_MS) {
      t.evaluated = true;
      const mult = t.launchMcap > 0 ? t.mcap / t.launchMcap : 0;
      const reasons = [];
      if (mult < 1.5) reasons.push(`mcap ${mult.toFixed(2)}x < 1.5x`);
      if (t.buyers.length < 3) reasons.push(`buyers ${t.buyers.length} < 3`);
      if (t.buyVol < 0.02) reasons.push(`buyVol ${t.buyVol.toFixed(4)} < 0.02`);
      if (reasons.length === 0) {
        if (openPosition()) {
          reasons.push("position already open");
        } else if (balance < MIN_BALANCE_TO_BUY) {
          reasons.push(`balance ${ethers.formatEther(balance)} < 0.10 ETH — buying stopped`);
          state.stoppedBuying = true;
        } else {
          // live guards: snipe tax + graduation distance
          let tax = 0n;
          let left = 0n;
          try { tax = await lpRead.snipeTaxBps(t.addr, BOT); } catch {}
          try { left = await lpRead.ethToGraduate(t.addr); } catch {}
          if (tax > 0n) reasons.push(`snipe tax ${tax} bps > 0`);
          if (left < MIN_GRADUATE_LEFT) reasons.push(`ethToGraduate ${ethers.formatEther(left)} < 1.0 ETH`);
        }
      }
      if (reasons.length === 0) {
        await liveBuy(t);
      } else {
        ledger({ type: "SKIP", token: t.addr, symbol: t.symbol, mcap60s: +t.mcap.toFixed(6), mult60s: +mult.toFixed(2), buyers: t.buyers.length, buyVol: +t.buyVol.toFixed(4), reason: reasons.join("; ") });
      }
    }
    if (t.position && t.position.status === "open") {
      // refresh mcap from pool after graduation
      if (t.graduated) {
        const pm = await poolMcap(t);
        if (pm !== null) t.mcap = pm;
      }
      const mult = t.mcap / t.position.entryMcap;
      const holdMs = now - t.position.entryTs;
      let exit = null;
      if (mult >= TP_MULT) exit = "TP";
      else if (mult <= SL_MULT) exit = "SL";
      else if (holdMs >= MAX_HOLD_MS) exit = "TIME";
      if (exit) await closePosition(t, exit);
    }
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
      type: "SUMMARY", mode: "LIVE", balance: ethers.formatEther(balance),
      seen: toks.length, evaluated: toks.filter((t) => t.evaluated).length,
      buys: state.buys, sells: state.sells,
      open: toks.filter((t) => t.position?.status === "open").length,
      realizedTrades: state.realizedTrades, realizedEth: +Number(state.realized).toFixed(5),
      lastBlock: to,
    });
  }
}

async function main() {
  routerAddr = await lpRead.v2Router();
  wethAddr = await lpRead.weth();
  const bal = await provider.getBalance(BOT);
  const dec = await decimalsOf("0x66ae12790aaac660a907fb1278dfbc58027a3894");
  ledger({ type: "STARTUP", mode: "LIVE", launchpad: LAUNCHPAD, bot: BOT, balance: ethers.formatEther(bal), router: routerAddr, weth: wethAddr, positionEth: "0.05", tp: TP_MULT, sl: SL_MULT, maxHoldMin: 30, evalAtSec: 60, afDecimals: dec, resumeBlock: state.lastBlock, stoppedBuying: !!state.stoppedBuying });
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await poll(); } catch (e) {
      ledger({ type: "ERROR", where: "poll", msg: String(e).slice(0, 200) });
    } finally { busy = false; }
  }, POLL_MS);
  await poll().catch((e) => ledger({ type: "ERROR", where: "poll-first", msg: String(e).slice(0, 200) }));
}

// ---- /status endpoint ----
http.createServer((req, res) => {
  if (req.url !== "/status") { res.writeHead(404); res.end(); return; }
  provider.getBalance(BOT).then((bal) => {
    const toks = Object.values(state.tokens);
    const op = openPosition();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      mode: "LIVE", bot: BOT, balance: ethers.formatEther(bal),
      seen: toks.length, evaluated: toks.filter((t) => t.evaluated).length,
      buys: state.buys, sells: state.sells,
      open: op ? { token: op.addr, symbol: op.symbol, entryMcap: op.position.entryMcap, mcap: op.mcap, buyTx: op.position.buyTx } : null,
      realizedTrades: state.realizedTrades, realizedEth: +Number(state.realized).toFixed(5),
      stoppedBuying: !!state.stoppedBuying, lastBlock: state.lastBlock,
      recent: toks.slice(-10).map((t) => ({ symbol: t.symbol, mcap: +t.mcap.toFixed(4), evaluated: t.evaluated, position: t.position ? t.position.status : null })),
    }));
  }).catch(() => { res.writeHead(500); res.end(); });
}).listen(STATUS_PORT, "0.0.0.0", () => console.log(`live-bot status listening on 0.0.0.0:${STATUS_PORT} (mode LIVE)`));

main();
