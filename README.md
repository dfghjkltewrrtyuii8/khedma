# Pump.fun coin launcher

A command-line script that creates a coin on Pump.fun from your own machine and
prints its mint address and coin page link. On Pump.fun, creating the coin is
the launch: it is tradable as soon as the transaction confirms.

## Setup

Needs Node.js 20 or newer.

```sh
npm install
cp .env.example .env
chmod 600 .env        # macOS / Linux
```

Put your wallet's secret key in `.env` as `PRIVATE_KEY` (base58, or a JSON byte
array). The wallet needs a little SOL: roughly 0.02 for the launch, plus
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

The script shows a summary, simulates the transaction, then asks you to type
`yes` before sending. `--yes` skips that prompt. `node launch.mjs --help` lists
every option.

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
- The public Solana RPC is rate limited. Set `RPC_URL` in `.env` to a private
  endpoint if transactions do not land.
- `@pump-fun/pump-sdk` is pinned to an exact version because Pump.fun changes
  its program's instruction format; update it deliberately.
