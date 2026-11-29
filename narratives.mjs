#!/usr/bin/env node
// Narrative finder: reads what is trending on Solana right now and outside
// crypto, and groups it into themes. It only reads public data. It never
// touches your wallet and never launches anything.
//
//   node narratives.mjs
//
// Run `node narratives.mjs --help` for the options.

import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import process from "node:process";

const GECKO = "https://api.geckoterminal.com/api/v2/networks/solana";
const DEX = "https://api.dexscreener.com";
const TRENDS = "https://trends.google.com/trending/rss";
const DEX_LOOKUP_BATCH = 30; // addresses per /tokens/v1 call

const HELP = `Narrative finder

  --geo <code>     Country for Google Trends, e.g. US, GB, DE (default: US)
  --top <n>        Rows to show per section (default: 12)
  --min-volume <$> Ignore coins under this 24h volume in USD (default: 5000)
  --json           Print everything as JSON instead of tables
`;

// Words that say nothing about a theme.
const STOP_WORDS = new Set(
  `the and for with from this that are was will has have you your our its his her they them not but
  all new now out one get got just more most into over only than then when what who why how can
  via per off too any own about after before first last real true best next very been being here
  there their these those also every much many some such each both
  coin coins token tokens crypto solana sol pump pumpfun fun meme memes memecoin memecoins official
  community cto dev team project launch launched launching buy sell hold holders holder trade trading
  market cap chain onchain blockchain defi web3 nft usd usdc wsol wrapped price supply liquidity
  based degen moon lfg gem inu build built make made ticker contract website twitter telegram join welcome https http www com`
    .split(/\s+/)
    .filter(Boolean),
);

function decodeEntities(text) {
  return String(text ?? "")
    .replace(/<!\[CDATA\[(.*?)\]\]>/gs, "$1")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function words(text) {
  return decodeEntities(text)
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 3 && !STOP_WORDS.has(word) && !/^\d+$/.test(word));
}

async function getJson(url) {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// Runs one source; a failure becomes a warning instead of ending the run.
async function source(label, warnings, task, fallback) {
  try {
    return await task();
  } catch (error) {
    warnings.push(`${label}: ${error.message}`);
    return fallback;
  }
}

async function fetchGeckoTrending(warnings) {
  const coins = [];
  for (const page of [1, 2]) {
    const body = await source(`GeckoTerminal trending page ${page}`, warnings, () =>
      getJson(`${GECKO}/trending_pools?include=base_token&page=${page}`),
    );
    if (!body) break; // usually the keyless rate limit; keep what we have
    const tokens = new Map((body.included ?? []).map((token) => [token.id, token.attributes]));
    for (const pool of body.data ?? []) {
      const token = tokens.get(pool.relationships?.base_token?.data?.id);
      if (!token?.address) continue;
      const stats = pool.attributes;
      coins.push({
        address: token.address,
        name: decodeEntities(token.name),
        symbol: decodeEntities(token.symbol),
        description: "",
        volume24h: Number(stats.volume_usd?.h24) || 0,
        change24h: Number(stats.price_change_percentage?.h24) || 0,
        buyers24h: stats.transactions?.h24?.buyers ?? 0,
        marketCap: Number(stats.market_cap_usd ?? stats.fdv_usd) || 0,
        createdAt: stats.pool_created_at ? Date.parse(stats.pool_created_at) : null,
        dex: pool.relationships?.dex?.data?.id ?? "",
        sources: ["trending"],
      });
    }
  }
  return coins;
}

async function fetchDexScreener(warnings) {
  const lists = await Promise.all(
    [
      ["boosted", "/token-boosts/top/v1"],
      ["boosted", "/token-boosts/latest/v1"],
      ["new profile", "/token-profiles/latest/v1"],
    ].map(async ([tag, path]) => {
      const rows = await source(`DEX Screener ${path}`, warnings, () => getJson(DEX + path), []);
      return rows.filter((row) => row.chainId === "solana").map((row) => ({ ...row, tag }));
    }),
  );

  const listed = new Map();
  for (const row of lists.flat()) {
    const entry = listed.get(row.tokenAddress) ?? { description: "", tags: new Set() };
    entry.description ||= row.description ?? "";
    entry.tags.add(row.tag);
    listed.set(row.tokenAddress, entry);
  }

  // The lists above carry no names or volume; look those up in batches.
  const addresses = [...listed.keys()];
  const coins = [];
  for (let i = 0; i < addresses.length; i += DEX_LOOKUP_BATCH) {
    const batch = addresses.slice(i, i + DEX_LOOKUP_BATCH);
    const pairs = await source("DEX Screener token lookup", warnings, () =>
      getJson(`${DEX}/tokens/v1/solana/${batch.join(",")}`), []);
    // A token can have several pairs; keep the busiest one.
    const best = new Map();
    for (const pair of pairs) {
      const address = pair.baseToken?.address;
      if (!listed.has(address)) continue;
      const current = best.get(address);
      if (!current || (pair.volume?.h24 ?? 0) > (current.volume?.h24 ?? 0)) best.set(address, pair);
    }
    for (const [address, pair] of best) {
      const txns = pair.txns?.h24 ?? {};
      coins.push({
        address,
        name: pair.baseToken.name,
        symbol: pair.baseToken.symbol,
        description: listed.get(address).description,
        volume24h: pair.volume?.h24 ?? 0,
        change24h: pair.priceChange?.h24 ?? 0,
        buyers24h: txns.buys ?? 0, // DEX Screener reports buy count, not unique buyers
        marketCap: pair.marketCap ?? pair.fdv ?? 0,
        createdAt: pair.pairCreatedAt ?? null,
        dex: pair.dexId ?? "",
        sources: [...listed.get(address).tags],
      });
    }
  }
  return coins;
}

function tag(xml, name) {
  const match = xml.match(new RegExp(`<${name}>(.*?)</${name}>`, "s"));
  return match ? decodeEntities(match[1]).trim() : "";
}

async function fetchGoogleTrends(geo, warnings) {
  return source("Google Trends", warnings, async () => {
    const response = await fetch(`${TRENDS}?geo=${encodeURIComponent(geo)}`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const xml = await response.text();
    return [...xml.matchAll(/<item>(.*?)<\/item>/gs)].map(([, item]) => ({
      topic: tag(item, "title"),
      traffic: tag(item, "ht:approx_traffic"),
      headline: tag(item, "ht:news_item_title"),
    }));
  }, []);
}

function mergeCoins(lists) {
  const merged = new Map();
  for (const coin of lists.flat()) {
    const existing = merged.get(coin.address);
    if (!existing) {
      merged.set(coin.address, { ...coin });
      continue;
    }
    existing.sources = [...new Set([...existing.sources, ...coin.sources])];
    existing.description ||= coin.description;
    if (coin.volume24h > existing.volume24h) {
      Object.assign(existing, {
        volume24h: coin.volume24h,
        change24h: coin.change24h,
        marketCap: coin.marketCap || existing.marketCap,
      });
    }
    existing.buyers24h = Math.max(existing.buyers24h, coin.buyers24h);
    existing.createdAt ??= coin.createdAt;
  }
  return [...merged.values()];
}

// A narrative is a word shared by two or more different coins. A word in the
// name or ticker counts fully; one that only appears in a description counts
// for less, since descriptions are long and noisy.
function findNarratives(coins) {
  const themes = new Map();
  for (const coin of coins) {
    const inName = new Set(words(`${coin.name} ${coin.symbol}`));
    const inDescription = new Set(words(coin.description).filter((word) => !inName.has(word)));
    for (const [set, weight] of [[inName, 1], [inDescription, 0.4]]) {
      for (const word of set) {
        const theme = themes.get(word) ?? { word, coins: [], weight: 0, volume24h: 0 };
        theme.coins.push(coin);
        theme.weight += weight;
        theme.volume24h += coin.volume24h * weight;
        themes.set(word, theme);
      }
    }
  }
  const ranked = [...themes.values()]
    .filter((theme) => theme.coins.length >= 2 && theme.weight >= 1.4)
    .map((theme) => ({
      ...theme,
      coins: theme.coins.sort((a, b) => b.volume24h - a.volume24h),
      // Many coins on one theme matters more than one large coin.
      score: theme.weight * Math.log10(10 + theme.volume24h),
    }))
    .sort((a, b) => b.score - a.score);

  // Two words backed by exactly the same coins are one theme ("fortnite",
  // "fortnite2"); fold the weaker word into the stronger one.
  const byCoinSet = new Map();
  for (const theme of ranked) {
    const key = theme.coins.map((coin) => coin.address).sort().join();
    const kept = byCoinSet.get(key);
    if (kept) kept.word += ` / ${theme.word}`;
    else byCoinSet.set(key, theme);
  }
  return [...byCoinSet.values()];
}

// For each outside trend, look for coins already riding it.
function matchTrends(trends, coins) {
  return trends.map((trend) => {
    const topicWords = words(trend.topic);
    const matches = topicWords.length
      ? coins.filter((coin) => {
          const coinWords = new Set(words(`${coin.name} ${coin.symbol} ${coin.description}`));
          return topicWords.every((word) => coinWords.has(word));
        })
      : [];
    return { ...trend, coins: matches.sort((a, b) => b.volume24h - a.volume24h) };
  });
}

function usd(value) {
  if (!value) return "-";
  if (value >= 1e9) return `$${(value / 1e9).toFixed(1)}B`;
  if (value >= 1e6) return `$${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `$${(value / 1e3).toFixed(0)}K`;
  return `$${value.toFixed(0)}`;
}

function age(createdAt) {
  if (!createdAt) return "-";
  const hours = (Date.now() - createdAt) / 3_600_000;
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

function table(headers, rows) {
  const widths = headers.map((header, i) =>
    Math.max(header.length, ...rows.map((row) => String(row[i]).length)),
  );
  const line = (cells) => cells.map((cell, i) => String(cell).padEnd(widths[i])).join("  ").trimEnd();
  return [line(headers), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join("\n");
}

export function clip(text, length) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
}

// Reads every source and returns the coins, shared themes and outside trends.
export async function collect({ geo = "US", minVolume = 5000 } = {}) {
  const warnings = [];
  const [gecko, dex, trends] = await Promise.all([
    fetchGeckoTrending(warnings),
    fetchDexScreener(warnings),
    fetchGoogleTrends(geo, warnings),
  ]);
  const coins = mergeCoins([gecko, dex])
    .filter((coin) => coin.volume24h >= minVolume)
    .sort((a, b) => b.volume24h - a.volume24h);
  return {
    warnings,
    coins,
    trends,
    narratives: findNarratives(coins),
    outside: matchTrends(trends, coins),
  };
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        geo: { type: "string", default: "US" },
        top: { type: "string", default: "12" },
        "min-volume": { type: "string", default: "5000" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    console.error(`Error: ${error.message}\n\n${HELP}`);
    process.exit(1);
  }
  if (values.help) {
    console.log(HELP);
    return;
  }
  const top = Number(values.top);
  const minVolume = Number(values["min-volume"]);
  if (!Number.isInteger(top) || top < 1) throw new Error("--top must be a whole number, 1 or more.");
  if (!Number.isFinite(minVolume) || minVolume < 0) throw new Error("--min-volume must be 0 or more.");

  const { warnings, coins, narratives, outside, trends } = await collect({
    geo: values.geo,
    minVolume,
  });

  if (values.json) {
    const slim = (coin) => ({ ...coin, description: clip(coin.description, 300) });
    console.log(JSON.stringify({
      fetchedAt: new Date().toISOString(),
      warnings,
      narratives: narratives.map((n) => ({
        word: n.word, score: Number(n.score.toFixed(2)), coins: n.coins.map((c) => c.address),
      })),
      outsideTrends: outside.map((t) => ({ ...t, coins: t.coins.map((c) => c.address) })),
      coins: coins.map(slim),
    }, null, 2));
    return;
  }

  for (const warning of warnings) console.error(`Warning: ${warning}`);
  if (!coins.length && !trends.length) throw new Error("No source returned data.");

  console.log(`\nNARRATIVES: themes shared by two or more trending Solana coins (${coins.length} coins read)\n`);
  console.log(narratives.length
    ? table(
        ["Theme", "Coins", "24h vol", "Examples"],
        narratives.slice(0, top).map((n) => [
          n.word,
          n.coins.length,
          usd(n.coins.reduce((sum, coin) => sum + coin.volume24h, 0)),
          clip(n.coins.slice(0, 4).map((coin) => `${coin.symbol} (${usd(coin.volume24h)})`).join(", "), 70),
        ]),
      )
    : "No shared themes right now.");

  console.log(`\nHOT COINS: by 24h volume\n`);
  console.log(table(
    ["Ticker", "Name", "24h vol", "24h %", "Mcap", "Age", "Seen in"],
    coins.slice(0, top).map((coin) => [
      clip(coin.symbol, 12),
      clip(coin.name, 26),
      usd(coin.volume24h),
      `${coin.change24h >= 0 ? "+" : ""}${coin.change24h.toFixed(0)}%`,
      usd(coin.marketCap),
      age(coin.createdAt),
      coin.sources.join(", "),
    ]),
  ));

  const withStory = coins.filter((coin) => coin.description).slice(0, Math.min(top, 6));
  if (withStory.length) {
    console.log(`\nSTORIES: what the hot coins say they are about\n`);
    for (const coin of withStory) console.log(`${coin.symbol}: ${clip(coin.description, 180)}`);
  }

  console.log(`\nOUTSIDE CRYPTO: Google Trends, ${values.geo.toUpperCase()}\n`);
  console.log(outside.length
    ? table(
        ["Topic", "Searches", "Coin already trending?", "Headline"],
        outside.slice(0, top).map((trend) => [
          clip(trend.topic, 24),
          trend.traffic || "-",
          trend.coins.length ? clip(trend.coins.slice(0, 2).map((c) => c.symbol).join(", "), 22) : "none seen",
          clip(trend.headline, 60),
        ]),
      )
    : "No trend data.");
  console.log(
    `\n"None seen" means no coin in the lists above matches. It does not mean no such coin exists.\n`,
  );
}

// Run the tables only when this file is the script being run, not when
// auto.mjs imports it.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Error: ${error.message ?? error}`);
    process.exit(1);
  });
}
