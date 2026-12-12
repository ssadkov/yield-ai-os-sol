/**
 * Local Surfpool fork of mainnet. Talks only to 127.0.0.1:8899.
 * Does not load the upgrade key and does not send anything to mainnet.
 *
 *   NODE_PATH=/tmp/markets-fork/node_modules node scripts/markets-fork.cjs
 */
const fs = require("fs");
const {
  Connection, Keypair, PublicKey, Transaction, TransactionInstruction,
  SystemProgram, ComputeBudgetProgram, AddressLookupTableProgram,
  TransactionMessage, VersionedTransaction,
} = require("@solana/web3.js");

const bs58mod = require("bs58");
const bs58 = bs58mod.decode ? bs58mod : bs58mod.default;

const RPC = "http://127.0.0.1:8899";
const conn = new Connection(RPC, "confirmed");

const PROGRAM = new PublicKey("yie1Jjq6y3rjsiGkgMYnwTveSgpSrSh4n41JHRNyBih");
const CONFIG = new PublicKey("8MzeS2fxHGw35et7rQAqA4TJ8mw7p7CMP1rH1C5iRbk2");
const OWNER = new PublicKey("EP9fKzBpQzyZC2GYjjAF9tKEeUwi7dqNqMStmxdYu4h2");
const SAFE = new PublicKey("FuDCEZBgp8gxP3gafnHbUJRgGW63VAmtZwsjus1U5qSZ");
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const KAMINO = new PublicKey("KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd");
const PRIVATE_CREDIT = new PublicKey("91b1opzHNUQobfLZxGMNYT5qDRKoqV8FdsdQBmH4wBxy");
const PRIVATE_SHARES = new PublicKey("B9t9wg8r39Lxm2D9Gmqn2rJ5pVQQwjtGBfSsHAXSEnVe");
const STEAK = new PublicKey("HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E");
const JUPITER = new PublicKey("jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9");
const JUP_LENDING = new PublicKey("2vVYHYM8VYnvZqQWpTJSj8o8DBf1wM8pVs3bsTgYZiqJ");
const JUP_FTOKEN = new PublicKey("9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D");
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const FEE_LOCK_OFFSET = 661;
const MIGRATED = Buffer.from([0x47, 0x4d, 0x49, 0x59]); // 0x59494d47 le
const ELF = process.env.ELF || "/mnt/c/work/yield-ai-os-sol/.worktrees/markets-registry/target/deploy/yield_vault.so";
const IDL = "/mnt/c/work/yield-ai-os-sol/.worktrees/markets-registry/target/idl/yield_vault.json";
const USDC_UNITS = 1_000_000n;

const idl = JSON.parse(fs.readFileSync(IDL, "utf8"));
const disc = Object.fromEntries(idl.instructions.map((ix) => [ix.name, Buffer.from(ix.discriminator)]));
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("/tmp/markets-fork/payer.json"))));
const agent = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("/tmp/markets-fork/agent.json"))));

function pda(seeds) {
  return PublicKey.findProgramAddressSync(seeds, PROGRAM)[0];
}
function ata(owner, mint, tokenProgram) {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()],
    ATA_PROGRAM,
  )[0];
}
function u64(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}
function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}
function meta(pubkey, writable = false) {
  return { pubkey, isSigner: false, isWritable: writable };
}
function ix(name, keys, data) {
  return new TransactionInstruction({ programId: PROGRAM, keys, data: Buffer.concat([disc[name], data]) });
}
async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(method + " " + JSON.stringify(body.error));
  return body.result;
}
async function account(pubkey) {
  const info = await conn.getAccountInfo(pubkey, "confirmed");
  if (!info) throw new Error("missing " + pubkey.toBase58());
  return info;
}
function anchorCode(logs) {
  const line = (logs || []).find((l) => l.includes("Error Code:"));
  const match = line && line.match(/Error Code: ([A-Za-z0-9]+)/);
  return match ? match[1] : null;
}
function anchorLine(logs) {
  return (logs || []).filter((l) => /Error|failed|success/.test(l)).slice(-8).join(" | ");
}

async function setAccount(pubkey, info, data) {
  await rpc("surfnet_setAccount", [pubkey.toBase58(), {
    lamports: info.lamports,
    data: Buffer.from(data).toString("hex"),
    owner: info.owner.toBase58(),
    executable: info.executable,
  }]);
}

async function writeProgram() {
  const bytes = fs.readFileSync(ELF);
  const program = await account(PROGRAM);
  const tag = program.data.readUInt32LE(0);
  const programData = new PublicKey(program.data.subarray(4, 36));
  console.log("program tag", tag, "programdata", programData.toBase58(), "elf", bytes.length);
  const chunk = 200_000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const hex = bytes.subarray(offset, Math.min(bytes.length, offset + chunk)).toString("hex");
    await rpc("surfnet_writeProgram", [PROGRAM.toBase58(), hex, offset]);
    console.log("wrote", Math.min(bytes.length, offset + chunk), "/", bytes.length);
  }
  const data = await account(programData);
  const elf = data.data.subarray(45, 45 + bytes.length);
  if (elf.length < bytes.length || !elf.subarray(0, 32).equals(bytes.subarray(0, 32))) {
    throw new Error("program data does not start with the local ELF, data len " + data.data.length);
  }
  console.log("PASS program bytes", data.data.length);
}

async function patchAdmin() {
  const info = await account(CONFIG);
  const data = Buffer.from(info.data);
  const before = new PublicKey(data.subarray(8, 40));
  data.set(payer.publicKey.toBytes(), 8);
  await setAccount(CONFIG, info, data);
  const after = new PublicKey((await account(CONFIG)).data.subarray(8, 40));
  if (!after.equals(payer.publicKey)) throw new Error("admin patch failed, still " + after.toBase58());
  console.log("PASS config admin patched locally, was", before.toBase58());
}

async function loadLuts(addresses) {
  const tables = [];
  for (const address of addresses || []) {
    const found = await conn.getAddressLookupTable(new PublicKey(address));
    if (found.value) tables.push(found.value);
  }
  return tables;
}

async function sendRaw(raw, blockhash, lastValidBlockHeight) {
  const signature = await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 2 });
  try {
    await conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  } catch (error) {
    console.log("confirm", signature, error && (error.message || JSON.stringify(error)));
  }
  const info = await conn.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 1 });
  return { signature, info };
}

async function dispatch(instructions, ownerSigns, luts) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const payerSigns = ownerSigns ? [payer] : [payer];
  const legacy = new Transaction();
  legacy.feePayer = payer.publicKey;
  legacy.recentBlockhash = blockhash;
  for (const item of instructions) legacy.add(item);
  legacy.partialSign(...payerSigns);
  try {
    const raw = legacy.serialize({ requireAllSignatures: false, verifySignatures: false });
    if (raw.length <= 1232) return sendRaw(raw, blockhash, lastValidBlockHeight);
  } catch (error) {
    if (!String(error.message || error).includes("too large")) throw error;
  }
  const message = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: blockhash,
    instructions,
  }).compileToV0Message(luts || []);
  const vtx = new VersionedTransaction(message);
  vtx.sign([payer]);
  for (let i = 0; i < vtx.signatures.length; i++) {
    if (!vtx.signatures[i]) vtx.signatures[i] = new Uint8Array(64);
  }
  return sendRaw(Buffer.from(vtx.serialize()), blockhash, lastValidBlockHeight);
}

async function exists(pubkey) {
  return conn.getAccountInfo(pubkey, "confirmed").then((info) => info !== null);
}

async function run(label, instructions, ownerSigns, luts) {
  const { signature, info } = await dispatch(instructions, ownerSigns, luts);
  if (!info) throw new Error(label + " landed without a receipt " + signature);
  if (info.meta.err) {
    const error = new Error(label + " failed " + anchorCode(info.meta.logMessages) + " " + anchorLine(info.meta.logMessages));
    error.logs = info.meta.logMessages;
    error.code = anchorCode(info.meta.logMessages);
    throw error;
  }
  console.log("PASS", label, signature);
  return info;
}

async function expectFail(label, code, instructions, ownerSigns, luts) {
  try {
    await run(label, instructions, ownerSigns, luts);
  } catch (error) {
    if (error.code === code) {
      console.log("PASS", label, code);
      return;
    }
    throw error;
  }
  throw new Error(label + " unexpectedly succeeded");
}

function budget() {
  return ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
}

function registerIx(market, receiptMint, kind, executorAllowed, tvl, safeCap, legacyRoute) {
  const data = Buffer.concat([
    Buffer.from([kind]),
    Buffer.from([executorAllowed ? 1 : 0]),
    u64(tvl),
    u64(safeCap),
    Buffer.from([legacyRoute]),
  ]);
  return ix("register_market", [
    { pubkey: payer.publicKey, isSigner: true, isWritable: true },
    meta(CONFIG),
    meta(market),
    meta(USDC),
    meta(receiptMint),
    { pubkey: pda([Buffer.from("market"), market.toBuffer()]), isSigner: false, isWritable: true },
    { pubkey: pda([Buffer.from("receipt"), receiptMint.toBuffer()]), isSigner: false, isWritable: true },
    meta(SystemProgram.programId),
  ], data);
}

function migrateIx() {
  return ix("migrate_kamino_route", [
    { pubkey: OWNER, isSigner: true, isWritable: true },
    { pubkey: SAFE, isSigner: false, isWritable: true },
    meta(CONFIG),
    { pubkey: pda([Buffer.from("market"), PRIVATE_CREDIT.toBuffer()]), isSigner: false, isWritable: true },
    { pubkey: pda([Buffer.from("position"), SAFE.toBuffer(), PRIVATE_CREDIT.toBuffer()]), isSigner: false, isWritable: true },
    { pubkey: pda([Buffer.from("book"), SAFE.toBuffer()]), isSigner: false, isWritable: true },
    meta(SystemProgram.programId),
  ], Buffer.alloc(0));
}

function setMarketIx(market, status, executorAllowed, tvl, safeCap) {
  const data = Buffer.concat([
    Buffer.from([status]),
    Buffer.from([executorAllowed ? 1 : 0]),
    u64(tvl),
    u64(safeCap),
  ]);
  return ix("set_market", [
    { pubkey: payer.publicKey, isSigner: true, isWritable: true },
    meta(CONFIG),
    { pubkey: pda([Buffer.from("market"), market.toBuffer()]), isSigner: false, isWritable: true },
  ], data);
}

function protocolMetas(accounts) {
  return accounts.map((account) => meta(new PublicKey(account.address), String(account.role).includes("WRITABLE")));
}

async function kaminoIx(op, kvault, amount) {
  const res = await fetch("https://api.kamino.finance/ktx/kvault/" + op + "-instructions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: SAFE.toBase58(), kvault: kvault.toBase58(), amount }),
  });
  if (!res.ok) throw new Error("kamino " + op + " " + res.status + " " + (await res.text()).slice(0, 300));
  const body = await res.json();
  const found = (body.instructions || []).filter((item) => item.programAddress === KAMINO.toBase58());
  if (!found.length) throw new Error("kamino " + op + " returned no kvault instruction");
  return { instructions: found, luts: Object.keys(body.lutsByAddress || {}) };
}

function lendDepositIx(authority, market, protocolAccounts, limits) {
  const tail = limits ? [{ pubkey: limits, isSigner: false, isWritable: true }] : [];
  return ix("lend_deposit", [
    { pubkey: authority, isSigner: true, isWritable: true },
    { pubkey: SAFE, isSigner: false, isWritable: true },
    meta(pda([Buffer.from("executor_registry")])),
    meta(CONFIG),
    { pubkey: pda([Buffer.from("market"), market.toBuffer()]), isSigner: false, isWritable: true },
    { pubkey: pda([Buffer.from("position"), SAFE.toBuffer(), market.toBuffer()]), isSigner: false, isWritable: true },
    { pubkey: pda([Buffer.from("book"), SAFE.toBuffer()]), isSigner: false, isWritable: true },
    meta(SystemProgram.programId),
    meta(protocolOf(market)),
    ...protocolMetas(protocolAccounts),
    ...tail,
  ], u64(USDC_UNITS));
}

function protocolOf(market) {
  return market.equals(JUP_LENDING) ? JUPITER : KAMINO;
}

function lendWithdrawIx(authority, market, protocolAccounts, receiptAmount, full, treasury) {
  const tail = authority.equals(OWNER) ? [] : [
    { pubkey: pda([Buffer.from("executor_limits"), SAFE.toBuffer()]), isSigner: false, isWritable: true },
  ];
  return ix("lend_withdraw", [
    { pubkey: authority, isSigner: true, isWritable: false },
    { pubkey: SAFE, isSigner: false, isWritable: true },
    meta(pda([Buffer.from("executor_registry")])),
    meta(CONFIG),
    { pubkey: pda([Buffer.from("market"), market.toBuffer()]), isSigner: false, isWritable: true },
    { pubkey: pda([Buffer.from("position"), SAFE.toBuffer(), market.toBuffer()]), isSigner: false, isWritable: true },
    { pubkey: pda([Buffer.from("book"), SAFE.toBuffer()]), isSigner: false, isWritable: true },
    { pubkey: treasury, isSigner: false, isWritable: true },
    meta(TOKEN),
    meta(protocolOf(market)),
    ...protocolMetas(protocolAccounts),
    ...tail,
  ], Buffer.concat([u64(receiptAmount), Buffer.from([full ? 1 : 0]), u64(1)]));
}

function pickWithdraw(instructions) {
  const tagged = instructions.map((item) => ({
    disc: Buffer.from(item.data, "base64").subarray(0, 8).toString("hex"),
    accounts: item.accounts,
  }));
  // Live ktx withdraw-from-available is 18 accounts (the program's fixed 14 is the prefix it checks).
  const available = tagged.find((item) => item.disc === "1383709baadc2239" && item.accounts.length > 14);
  const full = tagged.find((item) => item.disc === "b712469c946da122" && item.accounts.length > 25);
  if (full) return { full: true, accounts: full.accounts };
  if (available) return { full: false, accounts: available.accounts };
  throw new Error("withdraw shape " + tagged.map((item) => item.disc + ":" + item.accounts.length).join(","));
}

async function tokenBalance(pubkey) {
  try {
    const amount = await conn.getTokenAccountBalance(pubkey, "confirmed");
    return BigInt(amount.value.amount);
  } catch {
    return null;
  }
}

async function ensureAta(mint) {
  const mintInfo = await account(mint);
  const address = ata(SAFE, mint, mintInfo.owner);
  const existing = await conn.getAccountInfo(address, "confirmed");
  if (!existing) {
    const create = new TransactionInstruction({
      programId: ATA_PROGRAM,
      data: Buffer.from([1]),
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: address, isSigner: false, isWritable: true },
        meta(SAFE),
        meta(mint),
        meta(SystemProgram.programId),
        meta(mintInfo.owner),
      ],
    });
    await run("create ATA " + mint.toBase58().slice(0, 4), [budget(), create], false, []);
  }
  return { address, tokenProgram: mintInfo.owner };
}

async function setBalance(mint, amount) {
  const { address, tokenProgram } = await ensureAta(mint);
  const info = await account(address);
  const data = Buffer.from(info.data);
  data.writeBigUInt64LE(BigInt(amount), 64);
  if (data[108] !== 1) data[108] = 1;
  await setAccount(address, info, data);
  const got = await tokenBalance(address);
  if (got !== BigInt(amount)) throw new Error("balance " + mint.toBase58() + " is " + got);
  console.log("PASS balance", mint.toBase58().slice(0, 4), got.toString(), "program", tokenProgram.toBase58().slice(0, 4));
  return address;
}

function readU64(data, offset) {
  return data.readBigUInt64LE(offset);
}

async function vaultView() {
  const data = (await account(SAFE)).data;
  const programs = data.readUInt32LE(97);
  const principalAt = 101 + programs * 32;
  return {
    agent: new PublicKey(data.subarray(41, 73)),
    allocation0: data.readUInt16LE(73),
    kaminoPrincipal: readU64(data, principalAt),
    migrated: data.subarray(FEE_LOCK_OFFSET, FEE_LOCK_OFFSET + 4).equals(MIGRATED),
    programs,
  };
}

async function positionPrincipal(market) {
  const address = pda([Buffer.from("position"), SAFE.toBuffer(), market.toBuffer()]);
  const info = await conn.getAccountInfo(address, "confirmed");
  if (!info) return null;
  return readU64(info.data, 73);
}

async function jupiterAccounts(signature, which) {
  let tx = null;
  for (const url of [RPC, "https://api.mainnet-beta.solana.com"]) {
    const body = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "getTransaction",
        params: [signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }],
      }),
    }).then((res) => res.json());
    if (body.result) { tx = body.result; break; }
  }
  if (!tx) throw new Error("missing jupiter tx " + signature);
  const message = tx.transaction.message;
  const loaded = tx.meta.loadedAddresses || { writable: [], readonly: [] };
  const keys = message.accountKeys.concat(loaded.writable, loaded.readonly);
  const header = message.header;
  function writable(index) {
    if (index < header.numRequiredSignatures) {
      return index < header.numRequiredSignatures - header.numReadonlySignedAccounts;
    }
    if (index < message.accountKeys.length) {
      return index < message.accountKeys.length - header.numReadonlyUnsignedAccounts;
    }
    return index < message.accountKeys.length + loaded.writable.length;
  }
  const want = which === "deposit"
    ? Buffer.from([242, 35, 198, 137, 82, 225, 242, 182])
    : Buffer.from([184, 12, 86, 149, 70, 196, 97, 225]);
  const all = (message.instructions || []).concat(
    (tx.meta.innerInstructions || []).flatMap((group) => group.instructions || []),
  );
  const found = all.find((item) => {
    const program = keys[item.programIdIndex];
    const data = Buffer.from(bs58.decode(item.data));
    return program === JUPITER.toBase58() && data.subarray(0, 8).equals(want);
  });
  if (!found) throw new Error("jupiter " + which + " instruction not in " + signature);
  return found.accounts.map((index) => ({
    address: keys[index],
    role: writable(index) ? "WRITABLE" : "READONLY",
  }));
}

function retarget(accounts, replacements) {
  return accounts.map((account, index) => (
    replacements[index] ? { address: replacements[index].toBase58(), role: account.role } : account
  ));
}

async function roundTrip(label, market, depositAccounts, withdrawChoice, luts) {
  const before = await tokenBalance(ata(SAFE, USDC, TOKEN));
  const depositLuts = await loadLuts(luts);
  await run(label + " deposit", [
    budget(),
    lendDepositIx(OWNER, market, depositAccounts),
  ], true, depositLuts);
  const principal = await positionPrincipal(market);
  if (principal !== USDC_UNITS) throw new Error(label + " principal " + principal);
  const sharesMint = market.equals(JUP_LENDING) ? JUP_FTOKEN : (market.equals(PRIVATE_CREDIT) ? PRIVATE_SHARES : steakShares);
  const shares = await tokenBalance(ata(SAFE, sharesMint, (await account(sharesMint)).owner));
  if (!shares || shares <= 0n) throw new Error(label + " minted no receipt");
  const treasury = ata(new PublicKey((await account(CONFIG)).data.subarray(40, 72)), USDC, TOKEN);
  await account(treasury);
  await run(label + " withdraw", [
    budget(),
    lendWithdrawIx(OWNER, market, withdrawChoice.accounts, shares, withdrawChoice.full, treasury),
  ], true, depositLuts);
  const left = await positionPrincipal(market);
  if (left !== 0n) throw new Error(label + " principal left " + left);
  const after = await tokenBalance(ata(SAFE, USDC, TOKEN));
  console.log("PASS", label, "usdc", before.toString(), "->", after.toString(), "shares burned", shares.toString());
}

let steakShares;

async function main() {
  console.log("payer", payer.publicKey.toBase58());
  console.log("agent", agent.publicKey.toBase58());
  const skip = process.env.SKIP_SETUP === "1";
  if (skip) {
    steakShares = new PublicKey("7D8C5pDFxug58L9zkwK7bCiDg4kD4AygzbcZUmf5usHS");
    console.log("SKIP setup");
  } else {
  await rpc("requestAirdrop", [OWNER.toBase58(), 2_000_000_000]);
  await writeProgram();
  await patchAdmin();

  const steak = await fetch("https://api.kamino.finance/kvaults/vaults/" + STEAK.toBase58()).then((res) => res.json());
  steakShares = new PublicKey(steak.sharesMint || steak.state?.sharesMint || steak.vault?.sharesMint);
  console.log("steakhouse shares", steakShares.toBase58());

  await setBalance(USDC, 30n * USDC_UNITS);
  await ensureAta(PRIVATE_SHARES);
  await ensureAta(steakShares);
  await ensureAta(JUP_FTOKEN);

  async function registerOnce(label, market, mint, kind, tvl, safeCap, legacy) {
    const address = pda([Buffer.from("market"), market.toBuffer()]);
    if (await exists(address)) { console.log("SKIP", label); return; }
    await run(label, [budget(), registerIx(market, mint, kind, 1, tvl, safeCap, legacy)], false, []);
  }
  await registerOnce("register private credit", PRIVATE_CREDIT, PRIVATE_SHARES, 0, 50_000n * USDC_UNITS, 5_000n * USDC_UNITS, 0);
  await registerOnce("register steakhouse", STEAK, steakShares, 0, 25_000n * USDC_UNITS, 2_500n * USDC_UNITS, 255);
  await registerOnce("register jupiter", JUP_LENDING, JUP_FTOKEN, 1, 50_000n * USDC_UNITS, 5_000n * USDC_UNITS, 255);

  const before = await vaultView();
  console.log("before migrate", JSON.stringify({ ...before, agent: before.agent.toBase58(), kaminoPrincipal: before.kaminoPrincipal.toString() }));
  if (before.migrated) console.log("SKIP migrate FuDCEZ");
  else await run("migrate FuDCEZ", [budget(), migrateIx()], true, []);
  const after = await vaultView();
  if (!after.migrated) throw new Error("migration marker missing");
  if (after.kaminoPrincipal !== 0n) throw new Error("legacy principal not cleared: " + after.kaminoPrincipal);
  const copied = await positionPrincipal(PRIVATE_CREDIT);
  if (copied !== before.kaminoPrincipal) throw new Error("position principal " + copied + " != " + before.kaminoPrincipal);
  console.log("PASS migrate marker, principal copied", copied.toString());

  const privateDeposit = await kaminoIx("deposit", PRIVATE_CREDIT, "1");
  const privateWithdraw = pickWithdraw((await kaminoIx("withdraw", PRIVATE_CREDIT, "1")).instructions);
  await roundTrip("private credit", PRIVATE_CREDIT, privateDeposit.instructions[0].accounts, privateWithdraw, privateDeposit.luts);

  const steakDeposit = await kaminoIx("deposit", STEAK, "1");
  const steakWithdraw = pickWithdraw((await kaminoIx("withdraw", STEAK, "1")).instructions);
  await roundTrip("steakhouse", STEAK, steakDeposit.instructions[0].accounts, steakWithdraw, steakDeposit.luts);
  }

  const usdcAta = ata(SAFE, USDC, TOKEN);
  const fTokenAta = ata(SAFE, JUP_FTOKEN, (await account(JUP_FTOKEN)).owner);
  const privateDeposit = await kaminoIx("deposit", PRIVATE_CREDIT, "1");
  const depositAccounts = retarget(await jupiterAccounts(
    "4QgkAVL1zCkbKAKsWAcuV3gZGqxgqfwGoq2tUz1CZXZFBKNS2jaLJaXisRCqDf7uVSUFFwja2MjtAnt2Da64LSup",
    "deposit",
  ), { 0: SAFE, 1: usdcAta, 2: fTokenAta });
  if (depositAccounts[5].address !== JUP_LENDING.toBase58() || depositAccounts.length !== 17) {
    throw new Error("jupiter deposit layout " + depositAccounts.length + " lending " + depositAccounts[5].address);
  }
  const redeemAccounts = retarget(await jupiterAccounts(
    "VyzuuCtowLfrdF22xt5D7Erad42AjQwPfxF6oYimTorSXF9BasCCJme65QNntYpdDPmfHecUvxYpLE1ZycxdADQ",
    "redeem",
  ), { 0: SAFE, 1: fTokenAta, 2: usdcAta });
  if (redeemAccounts[4].address !== JUP_LENDING.toBase58() || redeemAccounts.length !== 18) {
    throw new Error("jupiter redeem layout " + redeemAccounts.length + " lending " + redeemAccounts[4].address);
  }
  console.log("jupiter redeem[11]", redeemAccounts[11].address, "redeem[12]", redeemAccounts[12].address);
  console.log("jupiter deposit accounts", depositAccounts.length, "redeem", redeemAccounts.length);
  await roundTrip("jupiter", JUP_LENDING, depositAccounts, { full: false, accounts: redeemAccounts }, []);

  const foreign = privateDeposit.instructions[0].accounts.map((account, index) => (
    index === 1 ? { address: STEAK.toBase58(), role: account.role } : account
  ));
  await expectFail("foreign market", "MarketMismatch", [
    budget(), lendDepositIx(OWNER, PRIVATE_CREDIT, foreign),
  ], true, await loadLuts(privateDeposit.luts));

  await run("lower safe cap", [budget(), setMarketIx(PRIVATE_CREDIT, 0, 1, 50_000n * USDC_UNITS, 1n)], false, []);
  await expectFail("safe cap", "SafeCapExceeded", [
    budget(), lendDepositIx(OWNER, PRIVATE_CREDIT, privateDeposit.instructions[0].accounts),
  ], true, await loadLuts(privateDeposit.luts));
  await run("lower market cap", [budget(), setMarketIx(PRIVATE_CREDIT, 0, 1, 1n, 5_000n * USDC_UNITS)], false, []);
  await expectFail("market cap", "MarketCapExceeded", [
    budget(), lendDepositIx(OWNER, PRIVATE_CREDIT, privateDeposit.instructions[0].accounts),
  ], true, await loadLuts(privateDeposit.luts));
  await run("restore caps", [budget(), setMarketIx(PRIVATE_CREDIT, 0, 1, 50_000n * USDC_UNITS, 5_000n * USDC_UNITS)], false, []);

  const registry = pda([Buffer.from("executor_registry")]);
  const registryInfo = await account(registry);
  const registryData = Buffer.from(registryInfo.data);
  const approved = registryData.readUInt32LE(41);
  let listed = false;
  for (let i = 0; i < approved; i++) {
    const key = new PublicKey(registryData.subarray(45 + i * 32, 77 + i * 32));
    if (key.equals(agent.publicKey)) listed = true;
  }
  if (!listed) {
    if (approved >= 16) throw new Error("executor registry is full");
    registryData.writeUInt32LE(approved + 1, 41);
    registryData.set(agent.publicKey.toBytes(), 45 + approved * 32);
    await setAccount(registry, registryInfo, registryData);
  }
  const vaultInfo = await account(SAFE);
  const vaultData = Buffer.from(vaultInfo.data);
  vaultData.set(agent.publicKey.toBytes(), 41);
  await setAccount(SAFE, vaultInfo, vaultData);
  const limits = pda([Buffer.from("executor_limits"), SAFE.toBuffer()]);
  if (!(await conn.getAccountInfo(limits, "confirmed"))) {
    throw new Error("FuDCEZ has no executor_limits account; agent tail cannot be tested");
  }
  const agentDeposit = lendDepositIx(agent.publicKey, PRIVATE_CREDIT, privateDeposit.instructions[0].accounts, limits);
  await expectFail("agent outside owner set", "ExecutorMarketNotAllowed", [budget(), agentDeposit], false, await loadLuts(privateDeposit.luts));

  if ((await vaultView()).allocation0 === 0) {
    const data = Buffer.concat([u16(10_000), Buffer.alloc(14)]);
    await run("set allocation for legacy rejection", [budget(), ix("set_allocation", [
      { pubkey: OWNER, isSigner: true, isWritable: false },
      { pubkey: SAFE, isSigner: false, isWritable: true },
    ], data)], true, []);
  }
  const legacyDeposit = ix("kamino_deposit", [
    { pubkey: OWNER, isSigner: true, isWritable: false },
    { pubkey: SAFE, isSigner: false, isWritable: true },
    meta(registry),
    meta(CONFIG),
    meta(KAMINO),
    ...protocolMetas(privateDeposit.instructions[0].accounts),
  ], u64(USDC_UNITS));
  await expectFail("legacy kamino_deposit after migrate", "LegacyRouteMigrated", [budget(), legacyDeposit], true, await loadLuts(privateDeposit.luts));

  console.log("ALL PASS");
}

main().catch((error) => {
  console.error("FAIL", error && (error.stack || error.message || JSON.stringify(error)));
  if (error && error.logs) console.error(error.logs.filter((line) => /Error|failed|Program log/.test(line)).join("\n"));
  process.exit(1);
});
