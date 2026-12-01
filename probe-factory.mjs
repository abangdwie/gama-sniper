// Probe: which GAMA contract emits TokenCreated for new tiles?
// Candidates: 0x7abbc4bb... (AF token's contractFactory, ABI "GamaLaunchpad")
//             0x01f7c446... (docs "Launch factory", current release 12 Nov 2026)
import { ethers } from "ethers";

const RPC = "https://sepolia-rpc.giwa.io";
const provider = new ethers.JsonRpcProvider(RPC);

const CANDIDATES = {
  "0x7abbc4bb4fb7aa2cea082697e87b828a691141cb": "AF-factory (GamaLaunchpad ABI)",
  "0x01f7c44672fDB4c72B7489bc3f3b94Baf8c2053A": "docs Launch factory",
};

const ABI = JSON.parse(
  (await import("fs")).readFileSync("/tmp/factory-abi.json", "utf8")
);
const iface = new ethers.Interface(ABI);
const topic0 = iface.getEvent("TokenCreated").topicHash;
console.log("TokenCreated topic0:", topic0);

const latest = await provider.getBlockNumber();
console.log("latest block:", latest);
const fromBlock = latest - 600; // ~10 min at 1s blocks

for (const [addr, label] of Object.entries(CANDIDATES)) {
  try {
    const logs = await provider.getLogs({
      address: addr,
      topics: [topic0],
      fromBlock,
      toBlock: "latest",
    });
    console.log(`\n${label} ${addr}: ${logs.length} TokenCreated in last 600 blocks`);
    for (const log of logs.slice(-5)) {
      const parsed = iface.parseLog(log);
      console.log(
        `  #${log.blockNumber} token=${parsed.args.token} creator=${parsed.args.creator} name=${parsed.args.name} symbol=${parsed.args.symbol} pair=${parsed.args.pair} vEth=${ethers.formatEther(parsed.args.virtualEth)} vTok=${ethers.formatEther(parsed.args.virtualToken)}`
      );
    }
  } catch (e) {
    console.log(`\n${label} ${addr}: ERROR ${e.message?.slice(0, 200)}`);
  }
}
