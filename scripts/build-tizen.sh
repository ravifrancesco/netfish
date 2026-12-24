#!/bin/bash
# Packages the Samsung TV app (apps/tizen) into release/Netfish-<version>-samsung.wgt.
# Signed with Tizen's public developer certificates when they're on this computer (NETFISH_TIZEN_KEYS,
# ~/.config/netfish/tizen), which is enough for a 2020 TV. TVs from 2023 only install apps signed for that
# very TV: it's signed again on the way in (TizenBrew or Tizen Studio, see docs/install/samsung-tv.md).
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=$(node -p "require('./package.json').version")
WORK="${XDG_CACHE_HOME:-$HOME/Library/Caches}/netfish-build/tizen"
rm -rf "$WORK"
mkdir -p "$WORK" release
sed "s/__VERSION__/$VERSION/" apps/tizen/config.xml > "$WORK/config.xml"
sed "s/__VERSION__/$VERSION/" apps/tizen/index.html > "$WORK/index.html"
sed "s/__VERSION__/$VERSION/" apps/tizen/app.js > "$WORK/app.js"
cp apps/tizen/style.css "$WORK/style.css"
# The launcher icon, from the shared artwork.
sips -z 512 512 apps/common/icon.png --out "$WORK/icon.png" >/dev/null 2>&1 || cp apps/common/icon.png "$WORK/icon.png"
KEYS="${NETFISH_TIZEN_KEYS:-$HOME/.config/netfish/tizen}"
SIGNED=unsigned
if [ -f "$KEYS/author.key" ]; then
  node scripts/sign-tizen.mjs "$WORK" "$KEYS"
  SIGNED=signed
fi
rm -f "release/Netfish-$VERSION-samsung.wgt"
(cd "$WORK" && zip -q -X -r "$OLDPWD/release/Netfish-$VERSION-samsung.wgt" .)
echo "Built release/Netfish-$VERSION-samsung.wgt ($SIGNED)"
