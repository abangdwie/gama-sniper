import { ethers } from "ethers";
import fs from "fs";
const RPC = "https://sepolia-rpc.giwa.io";
const LAUNCHPAD = "0x7abbc4bb4fb7aa2cea082697e87b828a691141cb";
const BOT = "0xe5581aA4Cc98952D640e8010799581FD1483CfA7";
const provider = new ethers.JsonRpcProvider(RPC);
const ABI = JSON.parse(fs.readFileSync("./factory-abi.json", "utf8"));
const lp = new ethers.Contract(LAUNCHPAD, ABI, provider);
const latest = await provider.getBlockNumber();
console.log("latest:", latest, "| gasPrice:", ethers.formatUnits(await provider.getFeeData().then(f=>f.gasPrice ?? 0n), "gwei"), "gwei");
console.log("tradeFeeBps:", await lp.tradeFeeBps(), "| creationFee:", ethers.formatEther(await lp.creationFee()), "| SNIPE_WINDOW:", await lp.SNIPE_WINDOW());
const iface = new ethers.Interface(ABI);
const logs = await provider.getLogs({ address: LAUNCHPAD, topics: [iface.getEvent("TokenCreated").topicHash], fromBlock: latest - 9000, toBlock: "latest" });
console.log("TokenCreated last 9000 blocks:", logs.length);
if (logs.length) {
  const last = iface.parseLog(logs[logs.length - 1]);
  const tok = last.args.token;
  console.log("most recent token:", tok, last.args.name, last.args.symbol, "block", logs[logs.length-1].blockNumber);
  const buyEth = ethers.parseEther("0.05");
  try { const q = await lp.quoteBuy(tok, buyEth); console.log("quoteBuy 0.05 ETH ->", ethers.formatEther(q), "tokens"); } catch (e) { console.log("quoteBuy ERR:", e.message?.slice(0,150)); }
  try { const qf = await lp.quoteBuyFor(tok, buyEth, BOT); console.log("quoteBuyFor 0.05 ETH ->", ethers.formatEther(qf), "tokens"); } catch (e) { console.log("quoteBuyFor ERR:", e.message?.slice(0,150)); }
  try { console.log("snipeTaxBps(bot):", await lp.snipeTaxBps(tok, BOT)); } catch (e) { console.log("snipeTax ERR:", e.message?.slice(0,150)); }
  try { console.log("ethToGraduate:", ethers.formatEther(await lp.ethToGraduate(tok)), "ETH"); } catch (e) { console.log("ethToGraduate ERR:", e.message?.slice(0,150)); }
  try { const c = await lp.curves(tok); console.log("curve: virtualEth", ethers.formatEther(c[0] ?? c.virtualEth ?? 0n), "virtualToken", ethers.formatEther(c[1] ?? c.virtualToken ?? 0n)); } catch (e) { console.log("curves ERR:", e.message?.slice(0,150)); }
}
