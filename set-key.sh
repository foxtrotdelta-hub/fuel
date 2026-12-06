#!/bin/sh
# Store one key at Cloudflare, taken straight from your clipboard.
# Pasting into a hidden password prompt can silently go wrong; this avoids that.
#
#   ./set-key.sh INTERVALS_API_KEY
#   ./set-key.sh ANTHROPIC_API_KEY
#
# It prints how many characters it got, so you can see the whole key arrived
# (the key itself is never shown or saved in this folder).
set -e
cd "$(dirname "$0")"
name="$1"
[ -n "$name" ] || { echo "Usage: ./set-key.sh INTERVALS_API_KEY | ANTHROPIC_API_KEY | APP_TOKEN"; exit 1; }

printf "Copy the %s to your clipboard, then press Enter here... " "$name"
read -r _
# pbpaste = what's on the Mac clipboard; tr removes spaces and line breaks around it.
value=$(pbpaste | tr -d '[:space:]')
[ -n "$value" ] || { echo "The clipboard is empty. Copy the key first."; exit 1; }
echo "Got a key of ${#value} characters."
printf "%s" "$value" | npx wrangler secret put "$name"
