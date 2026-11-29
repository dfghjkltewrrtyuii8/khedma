# Pump.fun coin launcher

Three command-line scripts: `narratives.mjs` finds what is trending,
`auto.mjs` launches coins for those narratives on a loop, and
`launch.mjs` creates a coin on Pump.fun from your own machine and prints its
mint address and coin page link. On Pump.fun, creating the coin is
the launch: it is tradable as soon as the transaction confirms.

## Setup

Needs Node.js 20 or newer.

```sh
npm install
cp .env.example .env
chmod 600 .env        # macOS / Linux
```

Put your wallet's secret key in `.env` as `PRIVATE_KEY` (base58, or a JSON byte
array). The wallet needs a little SOL: about 0.01 for the launch, plus
whatever you spend on a first buy.

The key is read from `.env`, used to sign locally, and never printed, saved
elsewhere or sent anywhere. `.env` is git-ignored.

## Use

```sh
# Check everything first: builds and simulates, uploads and sends nothing
node launch.mjs --name "My Coin" --ticker MYC \
  --description "What it is" --image ./logo.png --dry-run

# Launch
node launch.mjs --name "My Coin" --ticker MYC \
  --description "What it is" --image ./logo.png

# Launch and buy 0.5 SOL of it in the same transaction
node launch.mjs --name "My Coin" --ticker MYC \
  --description "What it is" --image ./logo.png --buy 0.5
```

The script shows a summary, simulates the transaction, and sends it if the
simulation passes. There is no prompt: running it without `--dry-run` spends
real SOL. Add `--confirm` if you want it to ask first. `node launch.mjs --help` lists
every option.

## Finding narratives

`narratives.mjs` shows what is trending so you can decide what to launch. It
only reads public data: it does not use your wallet and never launches anything.

```sh
node narratives.mjs                 # tables
node narratives.mjs --geo GB --top 20
node narratives.mjs --json          # for feeding into something else
```

It prints four sections:

- **Narratives**: words shared by two or more trending Solana coins, ranked by
  how many coins are on the theme and how much volume they carry.
- **Hot coins**: the busiest coins by 24h volume, with price change and age.
- **Stories**: what the hot coins say they are about, in their own words.
- **Outside crypto**: today's Google Trends topics, and whether a trending coin
  already uses each one.

Sources, all free and keyless: GeckoTerminal (trending Solana pools), DEX
Screener (boosted tokens and new token profiles) and the Google Trends daily
RSS feed. GeckoTerminal rate-limits keyless use; when it does, the script
warns and carries on with the other sources.

Themes are found by matching words, so expect some noise, and "none seen"
only means no coin in these lists matches a topic. X (Twitter) is not a source:
its API is paid.

## Auto-launcher

`auto.mjs` runs constantly. Every cycle it reads the narratives, has Claude
write an original coin for one unused theme, generates a logo, and launches it
with `launch.mjs`. It keeps going until you press Ctrl+C.

Add two keys to `.env` first: `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`.

```sh
node auto.mjs --dry-run --once   # one full cycle, nothing launched
node auto.mjs --dry-run          # loop without launching
node auto.mjs                    # live: real coins, real SOL
node auto.mjs --interval 10 --max-per-day 20
```

- **Pace:** one coin per cycle, a cycle every 30 minutes by default
  (`--interval`). There is no daily cap unless you set `--max-per-day`.
- **No repeats:** each theme is used once. Launches are recorded in
  `state/launched.json`, and logos are kept in `state/images/`.
- **Cost:** each launch spends about 0.006 SOL. Each cycle also spends API
  credit for one Claude call and one image, including cycles where the launch
  fails.
- **Stops by itself** when the wallet is too low to launch, or after three
  failed cycles in a row.
- **What it will not write:** Claude is told to make each coin original: no
  copying an existing coin's name or ticker, no real people, no brands or
  copyrighted characters, no claims of being official, no talk of profit. The
  script also rejects any name or ticker that matches a trending coin. Many
  trending themes are brands or people, so some cycles are skipped.

The wallet key is still read only by `launch.mjs`; `auto.mjs` never loads it.

## Fee options

| `--fees`            | Creator fee goes to                         |
| ------------------- | ------------------------------------------- |
| `creator` (default) | Your wallet                                 |
| `holders`           | The coin's holders. Permanent once launched |

Trader Cashback is closed to new launches. Pump.fun's program rejects it with
error 6082 `CashbackDeprecated`, so the script refuses `--fees cashback`.
Holder rewards is the option that replaced it.

## Notes

- The image and metadata go to Pump.fun's uploader (`pump.fun/api/ipfs`). If
  that upload fails, host the metadata JSON yourself and pass `--uri <url>`.
- `--buy` fills the transaction to Solana's size limit, so a launch with a first
  buy is sent without a priority fee. It can land more slowly on a busy network.
- The public Solana RPC is rate limited. Set `RPC_URL` in `.env` to a private
  endpoint if transactions do not land.
- `@pump-fun/pump-sdk` is pinned to an exact version because Pump.fun changes
  its program's instruction format; update it deliberately.
