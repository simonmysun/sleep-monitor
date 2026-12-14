#!/bin/sh
set -eu

REMOTE="${REMOTE:-mys-nuernberg-1-daz}"
SRC="${SRC:-/var/storage/services/backup/syncthing/ActivityWatch/}"
DEST="${DEST:-$HOME/aw-mirror/ActivityWatch}"
# The phone's aw-sync folder is shared as its own Syncthing folder and lives in the
# syncthing container volume (path contains the historical "pofo" typo), not under
# the storage share. Pull it separately and exclusively (no --delete), so both
# copies stay available.
PHONE_SRC="${PHONE_SRC:-/var/lib/containers/volumes/b66da4180dbd2f68ebc408a002d3cc906674010f108593e8099309ca2fa34bbc/_data/ActivityWatch/pofo_f8_ultra/}"
PHONE_DEST="${PHONE_DEST:-$HOME/aw-mirror/phone-live}"

mkdir -p "$DEST"
rsync -az --delete-after --exclude '.stfolder' "$REMOTE:$SRC" "$DEST/"

mkdir -p "$PHONE_DEST"
rsync -az --exclude '.stfolder' --rsync-path="sudo rsync" "$REMOTE:$PHONE_SRC" "$PHONE_DEST/"

echo "synced $REMOTE:$SRC -> $DEST"
echo "synced $REMOTE:$PHONE_SRC -> $PHONE_DEST"
