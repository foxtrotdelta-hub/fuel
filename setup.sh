#!/bin/sh
# One-time setup: puts Fuel online on your free Cloudflare account.
# Safe to run again (e.g. to change a key, or to publish a new version).
#
# What it does:
#   1. logs you in to Cloudflare (opens your browser the first time)
#   2. creates the database and its tables (migrations/)
#   3. uploads the app (`wrangler deploy`)
#   4. asks for your intervals.icu key and a passcode, which are stored as encrypted "secrets"
#
# `set -e` = stop at the first command that fails, instead of carrying on.
set -e
cd "$(dirname "$0")"
[ -d node_modules ] || npm install

printf "\n%s\n" "1/4  Cloudflare login (a browser window opens the first time)"
# `wrangler whoami` succeeds even when logged out, so look at what it prints instead.
if npx wrangler whoami 2>&1 | grep -q "not authenticated"; then npx wrangler login; fi

printf "\n%s\n" "2/4  Database"
# If wrangler.jsonc still has the placeholder id, create the database (or find it
# if it already exists) and write its real id into wrangler.jsonc.
if grep -q 00000000-0000-0000-0000-000000000000 wrangler.jsonc; then
  npx wrangler d1 create fuel >/dev/null 2>&1 || true
  list=$(npx wrangler d1 list --json) || { echo "Could not list databases (are you logged in to Cloudflare?)"; exit 1; }
  id=$(printf "%s" "$list" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const db=JSON.parse(s).find(d=>d.name==="fuel");process.stdout.write(db?db.uuid:"")})')
  [ -n "$id" ] || { echo "Could not create the database."; exit 1; }
  sed -i '' "s/00000000-0000-0000-0000-000000000000/$id/" wrangler.jsonc
fi
# CI=1 skips wrangler's "are you sure?" question: the tables are new, nothing can break.
CI=1 npx wrangler d1 migrations apply fuel --remote

printf "\n%s\n" "3/4  Publishing the app"
npx wrangler deploy

# Ask for one secret, unless it's already set (FORCE_KEYS=1 asks again anyway).
ask() { # name, explanation
  if [ "$FORCE_KEYS" = "1" ] || ! npx wrangler secret list 2>/dev/null | grep -q "\"$1\""; then
    printf "\n%s\n" "→ $2"
    if [ "$1" = "APP_TOKEN" ]; then npx wrangler secret put "$1"; else ./set-key.sh "$1"; fi
  fi
}
printf "\n%s\n" "4/4  Keys (typed here, stored encrypted at Cloudflare, never in this folder)"
ask APP_TOKEN "Choose a passcode for the app. Your phone asks for it once."
ask INTERVALS_API_KEY "intervals.icu → Settings → Developer Settings → API key."

printf "\n%s\n" "Done. Open the workers.dev address printed in step 3 on your phone, then Share → Add to Home Screen."
echo "Meals are estimated by Cloudflare's free AI. For Claude instead (a bit more accurate, ~1 cent/meal):"
echo "  copy an Anthropic API key, then run  ./set-key.sh ANTHROPIC_API_KEY"
echo "To change a key later:  ./set-key.sh INTERVALS_API_KEY  (or APP_TOKEN)"
