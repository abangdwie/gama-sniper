# GAMA Sniper — autonomous trading agent for onchain launchpads

An autonomous agent that watches new token launches on the
[GAMA Tiles](https://launch.gamatiles.com) launchpad (GIWA Sepolia
testnet), evaluates each launch against a fixed filter, and trades it
— paper mode first, live mode when the operator says so.

Built for **ETHGlobal Agentic Markets 2026** (Continuity track):
the agent already trades live; this repo is the open-source
continuation of that running system.

## Two modes

| Mode | File | What it does |
| --- | --- | --- |
| Paper | `paper-bot.mjs` | Read-only. No keys, no signing, no transactions. Simulates buys/sells and logs every decision to `paper-ledger.jsonl`. |
| Live | `live-bot.mjs` | Real trades from the operator's wallet. Key is read from `bot-wallet.json` at startup and never logged. |

## Strategy (filter v1)

- Evaluate a launch 60 s after it appears: market cap ≥ 1.5x the
  launch mcap, ≥ 3 buyers, volume ≥ 0.02 ETH.
- Buy 0.05 ETH (dynamic-sized, ≤ 1.9% of supply), one position max.
- Exit: take profit 2x, stop loss 0.5x, or 30-minute timeout.
- Stops buying below 0.10 ETH balance. No auto-sweep — profit stays
  in the bot wallet until the operator moves it.

Safety checks before every buy: quote via `quoteBuyFor` +
`staticCall`, snipe tax must be 0, `ethToGraduate` ≥ 1.0 ETH.

## Run it

```sh
npm install
# Paper (no key needed):
node paper-bot.mjs
# Live (needs ./bot-wallet.json with {"address","privateKey"} — NEVER commit it):
node live-bot.mjs
```

`supervise.sh` keeps the live bot alive (respawn loop);
`watchdog.sh` keeps the supervisor alive. Both use end-anchored
`pgrep` patterns so they never match their own shell.

## Status

- Live since 30 Nov 2026 on GIWA Sepolia testnet (wallet
  `0xe5581aA4Cc98952D640e8010799581FD1483CfA7`, bankroll 1.0 ETH
  testnet). 91 launches evaluated by 1 Dec 2026, 0 buys — the
  filter is strict and launch rate is ~2/hour.
- Paper bot: +0.01817 ETH realized over 2 closed paper trades
  (30 Nov 2026).

## Files

- `live-bot.mjs` / `paper-bot.mjs` — the agent.
- `factory-abi.json` — GAMA factory ABI (events `TokenCreated`,
  `Trade`, `Graduated`).
- `probe-*.mjs` — read-only probes (factory, rate, live).
- `SPEC.md` — the original build spec.

## License

MIT.
