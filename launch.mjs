#!/usr/bin/env node
// Pump.fun coin launcher. Runs locally and signs with the wallet in .env.
//
//   node launch.mjs --name "My Coin" --ticker MYC \
//     --description "What it is" --image ./logo.png
//
// Run `node launch.mjs --help` for every option.

import { readFile, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import process from "node:process";

import BN from "bn.js";
import bs58 from "bs58";
import dotenv from "dotenv";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

// The SDK's ESM build does not load under Node, so use its CommonJS build.
const { PUMP_SDK, OnlinePumpSdk, getBuyTokenAmountFromSolAmount } =
  createRequire(import.meta.url)("@pump-fun/pump-sdk");

const NATIVE_MINT = new PublicKey("So11111111111111111111111111111111111111112");
const IPFS_ENDPOINT = "https://pump.fun/api/ipfs";
const MAX_TX_BYTES = 1232;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const IMAGE_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const HELP = `Pump.fun coin launcher

Required:
  --name <text>          Coin name (max 32 bytes)
  --ticker <text>        Ticker / symbol (max 10 bytes)
  --description <text>   Coin description
  --image <path>         Logo: png, jpg, gif or webp, up to 15 MB

Optional:
  --fees <creator|holders>  Where the creator fee goes (default: creator)
                              creator = paid to your wallet
                              holders = paid out to the coin's holders. Permanent.
                            Trader Cashback can no longer be chosen for new coins.
  --buy <SOL>            Buy this much SOL of the coin in the launch transaction
  --slippage <percent>   Slippage allowed on that buy (default: 10)
  --twitter <url>        Shown on the coin page
  --telegram <url>
  --website <url>
  --mayhem               Launch in Mayhem mode
  --priority-fee <n>     Priority fee in micro-lamports per compute unit (default: 100000)
  --uri <url>            Use an existing metadata URI and skip the image upload
  --dry-run              Build and simulate only: nothing is uploaded or sent
  --confirm              Ask before sending (default: send once the simulation passes)
  --env <path>           Env file to read (default: .env)

Env file:
  PRIVATE_KEY   Wallet secret key, base58 or a JSON byte array
  RPC_URL       Solana RPC endpoint (default: https://api.mainnet-beta.solana.com)
`;

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function parseCli() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        name: { type: "string" },
        ticker: { type: "string" },
        description: { type: "string" },
        image: { type: "string" },
        fees: { type: "string", default: "creator" },
        buy: { type: "string", default: "0" },
        slippage: { type: "string", default: "10" },
        twitter: { type: "string" },
        telegram: { type: "string" },
        website: { type: "string" },
        mayhem: { type: "boolean", default: false },
        "priority-fee": { type: "string", default: "100000" },
        uri: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        confirm: { type: "boolean", default: false },
        env: { type: "string", default: ".env" },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    fail(`${error.message}\nRun with --help to see the options.`);
  }
  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }

  for (const key of ["name", "ticker", "description"]) {
    if (!values[key]?.trim()) fail(`--${key} is required.`);
  }
  if (!values.image && !values.uri) fail("--image is required (or pass --uri).");
  if (Buffer.byteLength(values.name) > 32) fail("--name is longer than 32 bytes.");
  if (Buffer.byteLength(values.ticker) > 10) fail("--ticker is longer than 10 bytes.");

  const fees = values.fees.toLowerCase();
  if (fees === "cashback") {
    fail(
      "Trader Cashback is closed to new launches: Pump.fun's program rejects it " +
        "(error 6082 CashbackDeprecated).\nUse --fees creator (fees to your wallet) " +
        "or --fees holders (fees to the coin's holders).",
    );
  }
  if (fees !== "creator" && fees !== "holders") fail("--fees must be creator or holders.");

  const buySol = Number(values.buy);
  if (!Number.isFinite(buySol) || buySol < 0) fail("--buy must be a number of SOL, 0 or more.");
  const slippage = Number(values.slippage);
  if (!Number.isFinite(slippage) || slippage < 0 || slippage > 100) {
    fail("--slippage must be a percentage between 0 and 100.");
  }
  const priorityFee = Number(values["priority-fee"]);
  if (!Number.isInteger(priorityFee) || priorityFee < 0) {
    fail("--priority-fee must be a whole number of micro-lamports.");
  }

  return {
    name: values.name.trim(),
    ticker: values.ticker.trim(),
    description: values.description.trim(),
    image: values.image,
    uri: values.uri,
    fees,
    buyLamports: new BN(Math.round(buySol * LAMPORTS_PER_SOL)),
    slippage,
    twitter: values.twitter,
    telegram: values.telegram,
    website: values.website,
    mayhem: values.mayhem,
    priorityFee,
    dryRun: values["dry-run"],
    confirm: values.confirm,
    envPath: values.env,
  };
}

// The key is read here and only ever handed to the signer. It is never
// printed, written to disk or sent over the network.
async function loadWallet(envPath) {
  const path = resolve(envPath);
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    fail(`No env file at ${path}. Copy .env.example to .env and add your key.`);
  }
  if (process.platform !== "win32") {
    const { mode } = await stat(path);
    if (mode & 0o077) {
      console.warn(`Warning: ${path} is readable by other users. Run: chmod 600 ${envPath}`);
    }
  }

  const env = dotenv.parse(raw);
  const secret = env.PRIVATE_KEY?.trim();
  if (!secret) fail(`PRIVATE_KEY is missing from ${path}.`);

  let bytes;
  try {
    bytes = secret.startsWith("[") ? Uint8Array.from(JSON.parse(secret)) : bs58.decode(secret);
  } catch {
    fail("PRIVATE_KEY is not valid base58 or a JSON byte array.");
  }
  if (bytes.length !== 64) {
    fail(`PRIVATE_KEY should decode to 64 bytes, but it decodes to ${bytes.length}.`);
  }
  let wallet;
  try {
    wallet = Keypair.fromSecretKey(bytes);
  } catch {
    fail("PRIVATE_KEY is not a valid Solana secret key.");
  }
  return { wallet, rpcUrl: env.RPC_URL?.trim() || "https://api.mainnet-beta.solana.com" };
}

async function checkImage(imagePath) {
  const type = IMAGE_TYPES[extname(imagePath).toLowerCase()];
  if (!type) fail("--image must be a png, jpg, gif or webp file.");
  let info;
  try {
    info = await stat(imagePath);
  } catch {
    fail(`Image not found: ${imagePath}`);
  }
  if (!info.isFile()) fail(`Image is not a file: ${imagePath}`);
  if (info.size > MAX_IMAGE_BYTES) fail("Image is larger than 15 MB.");
  return type;
}

async function uploadMetadata(options, imageType) {
  const form = new FormData();
  const image = await readFile(options.image);
  form.append("file", new Blob([image], { type: imageType }), basename(options.image));
  form.append("name", options.name);
  form.append("symbol", options.ticker);
  form.append("description", options.description);
  form.append("showName", "true");
  for (const key of ["twitter", "telegram", "website"]) {
    if (options[key]) form.append(key, options[key]);
  }

  const response = await fetch(IPFS_ENDPOINT, { method: "POST", body: form });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Metadata upload failed (HTTP ${response.status}): ${text.slice(0, 300)}`);
  }
  let uri;
  try {
    uri = JSON.parse(text).metadataUri;
  } catch {
    // handled below
  }
  if (!uri) throw new Error(`Metadata upload returned no metadataUri: ${text.slice(0, 300)}`);
  return uri;
}

async function buildInstructions({ options, sdk, global, wallet, mint, uri }) {
  const common = {
    mint: mint.publicKey,
    name: options.name,
    symbol: options.ticker,
    uri,
    creator: wallet.publicKey,
    user: wallet.publicKey,
    mayhemMode: options.mayhem,
    holderReward: options.fees === "holders",
  };

  if (options.buyLamports.isZero()) {
    return { instructions: [await PUMP_SDK.createV2Instruction(common)], tokens: null };
  }

  const feeConfig = await sdk.fetchFeeConfig();
  const tokens = getBuyTokenAmountFromSolAmount({
    global,
    feeConfig,
    mintSupply: null,
    bondingCurve: null,
    amount: options.buyLamports,
    quoteMint: NATIVE_MINT,
  });
  // The buy may spend up to this much; the token amount stays fixed.
  const maxSol = options.buyLamports
    .mul(new BN(Math.round((100 + options.slippage) * 100)))
    .div(new BN(10_000));
  const instructions = await PUMP_SDK.createV2AndBuyInstructions({
    ...common,
    global,
    amount: tokens,
    solAmount: maxSol,
  });
  return { instructions, tokens };
}

// Signs the launch transaction. `units` null leaves out the compute-budget
// instructions (and with them the priority fee) to save about 50 bytes.
function buildTransaction({ wallet, mint, instructions, options, blockhash, units }) {
  const budget =
    units === null
      ? []
      : [
          ComputeBudgetProgram.setComputeUnitLimit({ units }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: options.priorityFee }),
        ];
  const message = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: blockhash,
    instructions: [...budget, ...instructions],
  }).compileToV0Message();
  const transaction = new VersionedTransaction(message);
  transaction.sign([wallet, mint]);
  return transaction;
}

// web3.js throws when a transaction is over the size limit.
function fits(transaction) {
  try {
    return transaction.serialize().length <= MAX_TX_BYTES;
  } catch {
    return false;
  }
}

function sol(lamports) {
  return (Number(lamports) / LAMPORTS_PER_SOL).toFixed(4);
}

async function main() {
  const options = parseCli();
  const imageType = options.uri ? null : await checkImage(options.image);
  const { wallet, rpcUrl } = await loadWallet(options.envPath);

  const connection = new Connection(rpcUrl, "confirmed");
  const sdk = new OnlinePumpSdk(connection);
  const [global, balance] = await Promise.all([
    sdk.fetchGlobal(),
    connection.getBalance(wallet.publicKey),
  ]);

  if (options.fees === "holders" && !global.isHolderRewardEnabled) {
    fail("Holder-reward coins are currently switched off on Pump.fun. Use --fees creator.");
  }
  if (options.mayhem && !global.mayhemModeEnabled) {
    fail("Mayhem mode is currently switched off on Pump.fun.");
  }

  // Rent and fees for the launch measure about 0.006 SOL; keep a small margin.
  const needed = options.buyLamports
    .mul(new BN(Math.round((100 + options.slippage) * 100)))
    .div(new BN(10_000))
    .add(new BN(0.01 * LAMPORTS_PER_SOL));
  if (new BN(balance).lt(needed)) {
    fail(
      `Wallet ${wallet.publicKey.toBase58()} holds ${sol(balance)} SOL; ` +
        `this launch needs about ${sol(needed)} SOL. Nothing was sent.`,
    );
  }

  const mint = Keypair.generate();
  const feeLabel =
    options.fees === "holders"
      ? "Holder rewards (creator fee paid to holders, permanent)"
      : "Creator fees (paid to your wallet)";

  console.log(`
Wallet       ${wallet.publicKey.toBase58()}  (${sol(balance)} SOL)
RPC          ${new URL(rpcUrl).host}
Name         ${options.name}
Ticker       ${options.ticker}
Fee option   ${feeLabel}
Mayhem mode  ${options.mayhem ? "on" : "off"}
First buy    ${options.buyLamports.isZero() ? "none" : `${sol(options.buyLamports)} SOL (+${options.slippage}% max)`}
Mint         ${mint.publicKey.toBase58()}
`);

  let uri = options.uri;
  if (!uri) {
    if (options.dryRun) {
      uri = "https://ipfs.io/ipfs/dry-run-placeholder-metadata-uri-000000000000000000";
      console.log("Dry run: image upload skipped.");
    } else {
      console.log("Uploading image and metadata...");
      uri = await uploadMetadata(options, imageType);
      console.log(`Metadata     ${uri}`);
    }
  }

  const { instructions, tokens } = await buildInstructions({
    options,
    sdk,
    global,
    wallet,
    mint,
    uri,
  });
  if (tokens) console.log(`First buy gets about ${(Number(tokens) / 1e6).toLocaleString()} ${options.ticker}`);

  // Simulate first: catches program errors before any SOL is spent and
  // measures the compute units the real transaction needs.
  let { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const base = { wallet, mint, instructions, options };
  let probe = buildTransaction({ ...base, blockhash, units: 1_400_000 });
  // Launch + first buy fills the whole transaction. If it does not fit with a
  // priority fee, send it without one rather than splitting the buy off into
  // a second transaction that others could get in front of.
  const usePriorityFee = fits(probe);
  if (!usePriorityFee) {
    probe = buildTransaction({ ...base, blockhash, units: null });
    if (!fits(probe)) {
      fail("The transaction is over Solana's size limit. Shorten the name or ticker.");
    }
    console.log(
      "Note: launch + first buy is too large to also carry a priority fee, so it is sent\n" +
        "without one. It can land more slowly when the network is busy.",
    );
  }
  const simulation = await connection.simulateTransaction(probe, { commitment: "confirmed" });
  if (simulation.value.err) {
    console.error((simulation.value.logs ?? []).slice(-12).join("\n"));
    fail(`Simulation failed: ${JSON.stringify(simulation.value.err)}. Nothing was sent.`);
  }
  const units = usePriorityFee
    ? Math.min(1_400_000, Math.ceil((simulation.value.unitsConsumed ?? 400_000) * 1.2))
    : null;
  console.log(`Simulation passed (${simulation.value.unitsConsumed} compute units).`);

  if (options.dryRun) {
    console.log("Dry run complete. Nothing was sent.");
    return;
  }

  if (options.confirm) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question("Launch this coin on mainnet? Type yes to continue: ");
    prompt.close();
    if (answer.trim().toLowerCase() !== "yes") {
      console.log("Cancelled. Nothing was sent.");
      return;
    }
    ({ blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed"));
  }

  const transaction = buildTransaction({ ...base, blockhash, units });
  const signature = await connection.sendRawTransaction(transaction.serialize(), {
    skipPreflight: true, // already simulated above
    maxRetries: 5,
  });
  console.log(`Sent         ${signature}\nWaiting for confirmation...`);

  const confirmation = await connection.confirmTransaction(
    { signature, blockhash, lastValidBlockHeight },
    "confirmed",
  );
  if (confirmation.value.err) {
    fail(
      `Transaction failed on chain: ${JSON.stringify(confirmation.value.err)}\n` +
        `https://solscan.io/tx/${signature}`,
    );
  }

  console.log(`
Coin launched.
Mint address  ${mint.publicKey.toBase58()}
Coin page     https://pump.fun/coin/${mint.publicKey.toBase58()}
Transaction   https://solscan.io/tx/${signature}
`);
}

main().catch((error) => {
  console.error(`Error: ${error.message ?? error}`);
  process.exit(1);
});
