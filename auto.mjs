#!/usr/bin/env node
// Auto-launcher: runs constantly. Each cycle it reads the current narratives,
// has Claude write an original coin for one of them, generates a logo, and
// launches the coin through launch.mjs.
//
//   node auto.mjs --dry-run     # full cycle, but nothing is launched
//   node auto.mjs               # launches real coins until you stop it (Ctrl+C)
//
// Every real launch spends SOL from your wallet. Each cycle also spends API
// credit (Claude and the image service), including cycles that launch nothing.

import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import process from "node:process";

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import dotenv from "dotenv";
import { z } from "zod";

import { clip, collect } from "./narratives.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_DIR = join(HERE, "state");
const STATE_FILE = join(STATE_DIR, "launched.json");
const IMAGE_DIR = join(STATE_DIR, "images");
const CLAUDE_MODEL = "claude-opus-5-5";
const IMAGE_ENDPOINT = "https://api.openai.com/v1/images/generations";
const MAX_FAILURES_IN_A_ROW = 3;

const HELP = `Auto-launcher

  --interval <minutes>   Wait between cycles (default: 30)
  --max-per-day <n>      Stop launching after n coins in any 24 hours (default: no cap)
  --fees <creator|holders>  Passed to the launcher (default: creator)
  --geo <code>           Country for Google Trends (default: US)
  --once                 Run a single cycle and exit
  --dry-run              Do everything except send the launch transaction
  --env <path>           Env file to read (default: .env)

Env file, in addition to the launcher's PRIVATE_KEY and RPC_URL:
  ANTHROPIC_API_KEY   Writes each coin's name, ticker and description
  OPENAI_API_KEY      Generates each coin's logo
  IMAGE_MODEL         Image model to use (default: gpt-image-1)
`;

const CoinIdea = z.object({
  skip: z.boolean().describe("true when no candidate can be used within the rules"),
  reason: z.string().describe("one sentence: why this candidate, or why skipped"),
  candidate: z.string().describe("the id of the chosen candidate, or an empty string"),
  name: z.string().describe("coin name, at most 32 characters"),
  ticker: z.string().describe("2 to 10 uppercase letters or digits"),
  description: z.string().describe("one or two sentences, at most 240 characters"),
  image_prompt: z.string().describe("prompt for a square logo illustration"),
});

const SYSTEM_PROMPT = `You name memecoins for a Pump.fun launcher. You are given candidate themes: \
narratives that several trending Solana coins already share, and topics trending outside crypto \
that no trending coin uses yet. Pick the one candidate with the best chance of catching attention \
and write an original coin for it.

The coin must be its own thing, because a coin that passes itself off as something else misleads \
buyers and exposes the launcher to legal claims:
- Riff on the theme with a new angle; never reuse the name or ticker of a coin listed under \
"existing coins" or "already launched".
- No real person's name or likeness, living or dead, and no company, brand, product, game, film, \
sports team or copyrighted character in the name, ticker, description or image prompt. If a \
candidate is only usable that way, pick another one.
- No claim of being official or affiliated with anyone, and nothing about price, profit, returns \
or "getting in early".
- Nothing hateful, sexual, or about tragedies, deaths or disasters.

Write the name and description the way a person in on the joke would: short, specific and funny \
rather than hype. The image prompt describes a simple, bold, square mascot or emblem illustration \
with a plain background and no text or lettering in it.

If no candidate can be used within these rules, set skip to true.`;

function log(message) {
  console.log(`[${new Date().toISOString().slice(0, 19).replace("T", " ")}] ${message}`);
}

function parseCli() {
  const { values } = parseArgs({
    options: {
      interval: { type: "string", default: "30" },
      "max-per-day": { type: "string" },
      fees: { type: "string", default: "creator" },
      geo: { type: "string", default: "US" },
      once: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      env: { type: "string", default: ".env" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(HELP);
    process.exit(0);
  }
  const interval = Number(values.interval);
  if (!Number.isFinite(interval) || interval < 1) throw new Error("--interval must be 1 minute or more.");
  let maxPerDay = null;
  if (values["max-per-day"] !== undefined) {
    maxPerDay = Number(values["max-per-day"]);
    if (!Number.isInteger(maxPerDay) || maxPerDay < 1) throw new Error("--max-per-day must be 1 or more.");
  }
  if (!["creator", "holders"].includes(values.fees)) throw new Error("--fees must be creator or holders.");
  return {
    intervalMs: interval * 60_000,
    maxPerDay,
    fees: values.fees,
    geo: values.geo,
    once: values.once,
    dryRun: values["dry-run"],
    envPath: values.env,
  };
}

// Only the two API keys are taken from the env file here. The wallet key is
// read by launch.mjs alone.
async function loadKeys(envPath) {
  let raw;
  try {
    raw = await readFile(resolve(envPath), "utf8");
  } catch {
    throw new Error(`No env file at ${resolve(envPath)}. Copy .env.example to .env and fill it in.`);
  }
  const env = dotenv.parse(raw);
  const missing = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"].filter((key) => !env[key]?.trim());
  if (missing.length) throw new Error(`Missing from ${envPath}: ${missing.join(", ")}`);
  return {
    anthropicKey: env.ANTHROPIC_API_KEY.trim(),
    imageKey: env.OPENAI_API_KEY.trim(),
    imageModel: env.IMAGE_MODEL?.trim() || "gpt-image-1",
  };
}

async function loadState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw new Error(`Cannot read ${STATE_FILE}: ${error.message}`);
  }
}

async function saveState(state) {
  await mkdir(STATE_DIR, { recursive: true });
  await writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

// Turns the narrative data into the short list Claude chooses from, leaving
// out every theme this launcher has already used.
export function buildCandidates({ narratives, outside }, state) {
  const used = new Set(state.map((entry) => entry.candidate));
  const fromCoins = narratives.slice(0, 12).map((theme) => ({
    id: `coins:${theme.word}`,
    kind: "theme shared by trending coins",
    theme: theme.word,
    coins: theme.coins.slice(0, 4).map((coin) => `${coin.name} (${coin.symbol})`),
    stories: theme.coins
      .filter((coin) => coin.description)
      .slice(0, 2)
      .map((coin) => clip(coin.description, 160)),
  }));
  const fromTrends = outside
    .filter((trend) => trend.topic && trend.coins.length === 0)
    .slice(0, 10)
    .map((trend) => ({
      id: `trend:${trend.topic.toLowerCase()}`,
      kind: "trending outside crypto, no coin seen yet",
      theme: trend.topic,
      searches: trend.traffic,
      headline: trend.headline,
    }));
  return [...fromCoins, ...fromTrends].filter((candidate) => !used.has(candidate.id));
}

// Checks Claude's answer in code; returns a reason string when it must be rejected.
export function rejectIdea(idea, candidates, coins, state) {
  if (!candidates.some((candidate) => candidate.id === idea.candidate)) {
    return `unknown candidate "${idea.candidate}"`;
  }
  const name = idea.name.trim();
  const ticker = idea.ticker.trim();
  if (!name || Buffer.byteLength(name) > 32) return "name is empty or over 32 bytes";
  if (!/^[A-Z0-9]{2,10}$/.test(ticker)) return "ticker is not 2-10 uppercase letters or digits";
  if (!idea.description.trim()) return "description is empty";
  if (!idea.image_prompt.trim()) return "image prompt is empty";
  const taken = [...coins, ...state].find(
    (coin) =>
      (coin.name ?? "").trim().toLowerCase() === name.toLowerCase() ||
      (coin.symbol ?? coin.ticker ?? "").trim().toLowerCase() === ticker.toLowerCase(),
  );
  if (taken) return `name or ticker already used by ${taken.name}`;
  return null;
}

async function writeCoin(client, candidates, coins, state) {
  const response = await client.messages.parse({
    model: CLAUDE_MODEL,
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: JSON.stringify(
          {
            candidates,
            existing_coins: coins.slice(0, 80).map((coin) => `${coin.name} (${coin.symbol})`),
            already_launched: state.slice(-50).map((entry) => `${entry.name} (${entry.ticker})`),
          },
          null,
          1,
        ),
      },
    ],
    output_config: { format: zodOutputFormat(CoinIdea) },
  });
  if (response.stop_reason === "refusal") throw new Error("Claude declined this request.");
  if (!response.parsed_output) throw new Error(`Claude returned no usable answer (${response.stop_reason}).`);
  return response.parsed_output;
}

async function generateImage({ imageKey, imageModel }, prompt, filePath) {
  const response = await fetch(IMAGE_ENDPOINT, {
    method: "POST",
    headers: { authorization: `Bearer ${imageKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: imageModel, prompt, size: "1024x1024", n: 1 }),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Image service HTTP ${response.status}: ${clip(text, 300)}`);
  const image = JSON.parse(text).data?.[0];
  let bytes;
  if (image?.b64_json) {
    bytes = Buffer.from(image.b64_json, "base64");
  } else if (image?.url) {
    const download = await fetch(image.url, { signal: AbortSignal.timeout(60_000) });
    if (!download.ok) throw new Error(`Image download HTTP ${download.status}`);
    bytes = Buffer.from(await download.arrayBuffer());
  } else {
    throw new Error(`Image service returned no image: ${clip(text, 300)}`);
  }
  await mkdir(IMAGE_DIR, { recursive: true });
  await writeFile(filePath, bytes);
}

// Runs launch.mjs as its own process so the wallet key stays inside it.
export function runLauncher(args) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [join(HERE, "launch.mjs"), ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        output += chunk;
        process.stdout.write(chunk);
      });
    }
    child.on("close", (code) => {
      resolvePromise({
        ok: code === 0,
        mint: output.match(/^Mint address\s+(\S+)/m)?.[1] ?? null,
        lowBalance: /this launch needs about/.test(output),
      });
    });
  });
}

// One cycle. Returns "launched", "skipped", "failed" or "stop".
export async function cycle({ options, keys, client, state, deps = {} }) {
  const write = deps.writeCoin ?? writeCoin;
  const draw = deps.generateImage ?? generateImage;

  const data = await collect({ geo: options.geo });
  for (const warning of data.warnings) log(`Source warning: ${warning}`);
  const candidates = buildCandidates(data, state);
  if (!candidates.length) {
    log("No unused themes right now.");
    return "skipped";
  }
  log(`${candidates.length} unused themes. Asking Claude for a coin...`);

  const idea = await write(client, candidates, data.coins, state);
  if (idea.skip) {
    log(`Claude skipped this cycle: ${idea.reason}`);
    return "skipped";
  }
  const problem = rejectIdea(idea, candidates, data.coins, state);
  if (problem) {
    log(`Rejected Claude's coin (${problem}).`);
    return "skipped";
  }
  const name = idea.name.trim();
  const ticker = idea.ticker.trim();
  const description = clip(idea.description, 240);
  log(`Coin: ${name} (${ticker}) for ${idea.candidate}. ${idea.reason}`);

  const imagePath = join(IMAGE_DIR, `${Date.now()}-${ticker}.png`);
  await draw(keys, idea.image_prompt, imagePath);
  log(`Logo saved to ${imagePath}`);

  const result = await runLauncher([
    "--name", name,
    "--ticker", ticker,
    "--description", description,
    "--image", imagePath,
    "--fees", options.fees,
    "--env", options.envPath,
    ...(options.dryRun ? ["--dry-run"] : []),
  ]);
  if (result.lowBalance) {
    log("The wallet is too low to launch. Stopping.");
    return "stop";
  }
  if (!result.ok) return "failed";

  if (options.dryRun) {
    log("Dry run: nothing was launched and the theme was not marked as used.");
    return "launched";
  }
  state.push({
    time: new Date().toISOString(),
    candidate: idea.candidate,
    name,
    ticker,
    mint: result.mint,
    image: imagePath,
  });
  await saveState(state);
  return "launched";
}

function launchedInLastDay(state) {
  const cutoff = Date.now() - 24 * 3_600_000;
  return state.filter((entry) => Date.parse(entry.time) > cutoff).length;
}

async function main() {
  const options = parseCli();
  const keys = await loadKeys(options.envPath);
  const client = new Anthropic({ apiKey: keys.anthropicKey });
  const state = await loadState();

  let stopping = false;
  let wake = () => {};
  process.on("SIGINT", () => {
    if (stopping) process.exit(130);
    stopping = true;
    log("Stopping after the current step. Press Ctrl+C again to quit now.");
    wake();
  });

  log(
    `Auto-launcher started: every ${options.intervalMs / 60_000} min, ` +
      `${options.maxPerDay ? `at most ${options.maxPerDay} a day` : "no daily cap"}, ` +
      `${options.dryRun ? "DRY RUN" : "LIVE: real coins, real SOL"}. ${state.length} launched so far.`,
  );

  let failures = 0;
  while (!stopping) {
    if (options.maxPerDay && launchedInLastDay(state) >= options.maxPerDay) {
      log(`Daily cap of ${options.maxPerDay} reached. Waiting.`);
    } else {
      let outcome;
      try {
        outcome = await cycle({ options, keys, client, state });
      } catch (error) {
        log(`Cycle failed: ${error.message ?? error}`);
        outcome = "failed";
      }
      if (outcome === "stop") break;
      failures = outcome === "failed" ? failures + 1 : 0;
      if (failures >= MAX_FAILURES_IN_A_ROW) {
        log(`${failures} cycles failed in a row. Stopping so API credit is not wasted.`);
        process.exitCode = 1;
        break;
      }
    }
    if (options.once || stopping) break;
    await new Promise((done) => {
      const timer = setTimeout(done, options.intervalMs);
      wake = () => {
        clearTimeout(timer);
        done();
      };
    });
  }
  log("Stopped.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Error: ${error.message ?? error}`);
    process.exit(1);
  });
}
