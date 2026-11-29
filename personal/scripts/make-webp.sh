#!/usr/bin/env bash
# Make a .webp twin for every feed JPEG. The server sends the .webp to browsers that
# accept it (every current one, including Instagram's in-app browser) and the JPEG to
# the rest. Re-run after adding or replacing a photo:  bun run webp
set -euo pipefail
cd "$(dirname "$0")/../public/img/feed"
for jpg in *.jpg; do
  webp="${jpg%.jpg}.webp"
  if [[ ! -f "$webp" || "$jpg" -nt "$webp" ]]; then
    convert "$jpg" -strip -quality 80 -define webp:method=6 "$webp"
    echo "$webp  $(stat -c%s "$jpg") → $(stat -c%s "$webp") bytes"
  fi
done
