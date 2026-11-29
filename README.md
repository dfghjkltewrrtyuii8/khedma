# Pump.fun coin launcher

Two command-line scripts: `narratives.mjs` finds what is trending, and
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
