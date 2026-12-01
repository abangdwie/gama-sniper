import { ethers } from "ethers";
import fs from "fs";
const RPC = "https://sepolia-rpc.giwa.io";
const LAUNCHPAD = "0x7abbc4bb4fb7aa2cea082697e87b828a691141cb";
const provider = new ethers.JsonRpcProvider(RPC);
const ABI = JSON.parse(fs.readFileSync("./factory-abi.json", "utf8"));
const lp = new ethers.Contract(LAUNCHPAD, ABI, provider);
const iface = new ethers.Interface(ABI);
console.log("tokenCount:", await lp.tokenCount());
const latest = await provider.getBlockNumber();
for (const [from, to] of [[latest-9000, latest],[latest-18000, latest-9000],[latest-27000, latest-18000]]) {
  const logs = await provider.getLogs({ address: LAUNCHPAD, topics: [iface.getEvent("TokenCreated").topicHash], fromBlock: from, toBlock: to });
  console.log(`blocks ${from}-${to}: ${logs.length} launches`);
}
