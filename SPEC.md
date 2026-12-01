# GAMA Sniper Bot — SPEC (draft, paper dulu)

Status: BUILD — disetujui Ndan 29 Nov 2026 21:57 WIB, mode PAPER dulu (tanpa uang jalan).
**PAPER BOT JALAN LIVE sejak 29 Nov 22:01 WIB (PID 5626, ~/workspace/gama-sniper/paper-bot.mjs):** poll 5 detik via raw RPC, ledger paper-ledger.jsonl, state state.json (resumable). Verifikasi awal: nangkap LOAFT + FAUCEID, evaluasi 60 detik jalan (LOAFT SKIP: 1,04x, 2 buyers). Tanpa key, tanpa signing, tanpa trade nyata.
Tujuan: pantau tile baru GAMA Tiles live, filter, simulasi beli/jual, buktikan filter sebelum live.

## Chain & kontrak
- Chain: GIWA Sepolia, chain ID 91342, RPC https://sepolia-rpc.giwa.io
- Explorer: https://sepolia-explorer.giwa.io (Blockscout API tersedia)
- Factory (dari creation AF 0x66ae…3894, contractFactory): 0x7abbc4bb4fb7aa2cea082697e87b828a691141cb — VERIFIKASI ulang sebelum dipakai (cek ABI/event di explorer)
- Referensi token: AF 0x66ae12790aaac660a907fb1278dfbc58027a3894, kreator 0xfeb720071c8b1ebba9f6e745c2c59c31eb16e94c

## Mekanik kurva (docs.gama.win, 29 Nov 2026)
- Supply 1.000.000.000; dijual kurva 780.000.000 (78%); 220 jt ke pool saat graduasi
- Target graduasi ETH: 7,8 ETH (docs + network status) — CATATAN: UI situs sempat tampil 4,2 ETH; selisih ini harus diverifikasi on-chain, jangan hardcode
- Harga pertama ~0,0000000028 ETH, terakhir ~0,000000035 ETH (12,57x)
- Buy limit: maks 2% supply per beli, maks 2% per wallet (berakhir saat graduasi)
- Fee standard 1% (70% kreator / 30% GAMA) + creator tax 0–9%
- Creation fee (rilis 12 Nov 2026): 0,00078 ETH (UI sempat tampil 0,0005 — verifikasi)
- Anti-snipe tax: default OFF (bila ON, beli di blok awal kena fee lebih tinggi)
- Event First Firing: kiln tutup ~24 Des 2026

## Aturan bot (disetujui Ndan)
- Mode PAPER dulu: listener live + filter + ledger simulasi; TIDAK ada key, TIDAK ada signing, TIDAK ada trade nyata
- Wallet trading khusus (baru, hanya isi modal bot) — **0xe5581aA4Cc98952D640e8010799581FD1483CfA7** (dibuat 29 Nov 22:04 WIB; key di bot-wallet.json 0600, TIDAK PERNAH ditampilkan/dikirim); Ndan kirim saldo ke alamat itu; Ndan TIDAK PERNAH kirim private key/seed. **MODAL MASUK: 1,0 ETH (terverifikasi live 29 Nov 22:05 WIB)** — dana diam selama paper test.
- Registrasi/daftar pakai link referral Ndan: https://launch.gamatiles.com/firing?ref=calmlet
- Profit sweep: profit (saldo di atas modal kerja) dikirim ke wallet GIWA Ndan **0xBd6239C56a7127CD583b10eD460c4E73BC91b866** (diberikan 29 Nov 22:02 WIB; saldo GIWA saat dicek live 1,214 ETH, 1031 tx)
- Batas live (rencana, konfirmasi sebelum live): maks 0,05–0,1 ETH per beli; target jual + stop jelas; lapor tiap trade
- Stop: Ndan bisa stop kapan saja dengan satu kata
- Scope: GAMA Tiles dulu; Gasok.fun kolam kedua (pantau saja)

## Filter (draft — divalidasi paper test)
- Beli hanya tile < X menit, momentum awal (mcap naik cepat 1–2 menit pertama), holder bertumbuh
- Bandingkan hit rate vs beli-buta (baseline)
- Posisi simulasi: 0,05 ETH; exit: TP +100% / SL -50% / time-exit 30 mnt (tuning dari data paper)

## Data live (dicek 29 Nov 21:39–21:43 WIB)
- GAMA: 8.026 tile, 1.033 lulus (~13%), 134 tile baru/jam, vol 24j $10–31 jt
- 6.508 dari 6.949 tile in-kiln nyangkut di chamber 1 (0–17%)
- Gasok.fun: 305.782 token dibuat, cuma 3.250 pernah diperdagangkan, 24 lulus; vol 24j ~99% token $GASOK sendiri (-71,7%/24j)
- MoraLume: launch gratis, lulus 0,05 ETH, mode anti-sniper fee 50% → 1% dalam 2 mnt

## Feed live (TERVERIFIKASI on-chain 29 Nov ~22:00 WIB)
- Kontrak feed: **0x7abbc4bb4fb7aa2cea082697e87b828a691141cb (GamaLaunchpad, verified)** — emit TokenCreated + Trade + PoolTrade + Graduated
- TokenCreated topic0: 0x7073be125de4e2e7c98f6b818d7d0ff8fbc71384e2a45c83d54c8ffcb0c3912e
- Laju launch GAMA terukur: **~11/jam** (11 TokenCreated dalam 3600 blok terakhir) — angka 134/jam itu chain-wide semua launchpad, BUKAN GAMA
- Docs factory 0x01f7c446: 0 log dalam 50 blok — BUKAN jalur launch live; pakai 0x7abbc4bb
- Polling: raw JSON-RPC eth_getLogs (ethers getLogs flaky: "could not coalesce error"); decode pakai ethers Interface (offline, OK)
- Poll interval: 5 detik (launch ~1 per 5,5 menit — cukup)
- Kurva: harga ≈ virtualEth/virtualToken (dari event Trade); mcap ETH = harga × 1e9
