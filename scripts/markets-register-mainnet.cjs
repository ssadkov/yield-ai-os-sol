/**
 * Registers the three v3 markets confirmed by Sergei on 2026-12-12 on MAINNET.
 * Run by the Config admin only, after the yie1 upgrade that adds `register_market`.
 * Without --send it only simulates and prints. The key file stays where it is; nothing prints it.
 *
 *   SOLANA_RPC=<rpc url> node scripts/markets-register-mainnet.cjs ~/.config/solana/id.json          # simulate
 *   SOLANA_RPC=<rpc url> node scripts/markets-register-mainnet.cjs ~/.config/solana/id.json --send   # send
 */
const fs = require("fs");
const os = require("os");
const {
  Connection, Keypair, PublicKey, Transaction, TransactionInstruction, SystemProgram,
} = require("@solana/web3.js");

const PROGRAM = new PublicKey("yie1Jjq6y3rjsiGkgMYnwTveSgpSrSh4n41JHRNyBih");
const CONFIG = new PublicKey("8MzeS2fxHGw35et7rQAqA4TJ8mw7p7CMP1rH1C5iRbk2");
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const REGISTER_MARKET = Buffer.from([24, 163, 183, 185, 145, 243, 36, 146]);
const KAMINO_KVAULT = 0;
const JUPITER_EARN = 1;
const NO_LEGACY_ROUTE = 255;
const USDC_UNITS = 1_000_000n;

// TVL cap / per-Safe cap in USDC. Private Credit replaces legacy route 0.
const MARKETS = [
  { name: "Kamino Private Credit", kind: KAMINO_KVAULT, market: "91b1opzHNUQobfLZxGMNYT5qDRKoqV8FdsdQBmH4wBxy",
    receipt: "B9t9wg8r39Lxm2D9Gmqn2rJ5pVQQwjtGBfSsHAXSEnVe", tvl: 50_000n, safe: 5_000n, legacy: 0 },
  { name: "Kamino Steakhouse USDC", kind: KAMINO_KVAULT, market: "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E",
    receipt: "7D8C5pDFxug58L9zkwK7bCiDg4kD4AygzbcZUmf5usHS", tvl: 25_000n, safe: 2_500n, legacy: NO_LEGACY_ROUTE },
  { name: "Jupiter Earn USDC", kind: JUPITER_EARN, market: "2vVYHYM8VYnvZqQWpTJSj8o8DBf1wM8pVs3bsTgYZiqJ",
    receipt: "9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D", tvl: 50_000n, safe: 5_000n, legacy: NO_LEGACY_ROUTE },
];

const rpcUrl = process.env.SOLANA_RPC;
const keyPath = (process.argv[2] || "").replace(/^~(?=\/)/, os.homedir());
const send = process.argv.includes("--send");
if (!rpcUrl || !keyPath) {
  console.error("usage: SOLANA_RPC=<url> node scripts/markets-register-mainnet.cjs <admin keypair path> [--send]");
  process.exit(2);
}
const conn = new Connection(rpcUrl, "confirmed");
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keyPath, "utf8"))));
const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, PROGRAM)[0];
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
const meta = (pubkey, isWritable = false) => ({ pubkey, isSigner: false, isWritable });

function registerIx(m) {
  const market = new PublicKey(m.market);
  const receipt = new PublicKey(m.receipt);
  const data = Buffer.concat([REGISTER_MARKET, Buffer.from([m.kind, 1]), u64(m.tvl * USDC_UNITS),
    u64(m.safe * USDC_UNITS), Buffer.from([m.legacy])]);
  return new TransactionInstruction({ programId: PROGRAM, data, keys: [
    { pubkey: admin.publicKey, isSigner: true, isWritable: true },
    meta(CONFIG), meta(market), meta(USDC), meta(receipt),
    meta(pda([Buffer.from("market"), market.toBuffer()]), true),
    meta(pda([Buffer.from("receipt"), receipt.toBuffer()]), true),
    meta(SystemProgram.programId),
  ] });
}

(async () => {
  const config = await conn.getAccountInfo(CONFIG);
  const configAdmin = new PublicKey(config.data.subarray(8, 40)); // 8-byte discriminator, then admin
  console.log("signer", admin.publicKey.toBase58(), "config admin", configAdmin.toBase58());
  if (!configAdmin.equals(admin.publicKey)) throw new Error("signer is not the Config admin");

  const todo = [];
  for (const m of MARKETS) {
    const marketPda = pda([Buffer.from("market"), new PublicKey(m.market).toBuffer()]);
    const done = await conn.getAccountInfo(marketPda);
    console.log(`${m.name}: ${done ? "already registered" : "to register"} (${m.tvl} / ${m.safe} USDC) ${marketPda.toBase58()}`);
    if (!done) todo.push(registerIx(m));
  }
  if (todo.length === 0) return;

  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: admin.publicKey, blockhash, lastValidBlockHeight }).add(...todo);
  tx.sign(admin);
  const sim = await conn.simulateTransaction(tx);
  console.log("simulation", sim.value.err ? JSON.stringify(sim.value.err) : "ok");
  (sim.value.logs || []).filter((l) => /Error|failed|invoke \[1\]|success/.test(l)).forEach((l) => console.log("  ", l));
  if (sim.value.err) process.exit(1);
  if (!send) { console.log("simulated only; add --send to submit"); return; }
  const sig = await conn.sendRawTransaction(tx.serialize());
  await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  console.log("sent", sig);
})().catch((e) => { console.error(e.message || e); process.exit(1); });
