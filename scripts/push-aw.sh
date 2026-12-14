#!/bin/sh
# Mirror ActivityWatch data from the Syncthing host to the host running the
# sleep-monitor container. Two sources:
#   * the whole ActivityWatch share (desktop aw-sync export, historical phone copy)
#   * the phone's own Syncthing folder, which lives in the syncthing container
#     volume and is only readable as root
# The container reads the mirror through a read-only bind mount.
set -eu

SYNC_HOST="${SYNC_HOST:-mys-nuernberg-1-daz}"
APP_HOST="${APP_HOST:-mys-nuernberg-2}"
APP_DIR="${APP_DIR:-/home/mysun/aw-mirror}"
STAGE="${STAGE:-$HOME/.cache/sleep-monitor/aw}"

STORAGE_SRC="/var/storage/services/backup/syncthing/ActivityWatch/"
PHONE_SRC="/var/lib/containers/volumes/b66da4180dbd2f68ebc408a002d3cc906674010f108593e8099309ca2fa34bbc/_data/ActivityWatch/pofo_f8_ultra/"

mkdir -p "$STAGE/storage" "$STAGE/phone"

rsync -az --delete-after --exclude '.stfolder' --exclude '.stversions' \
  "$SYNC_HOST:$STORAGE_SRC" "$STAGE/storage/"

rsync -az --delete-after --exclude '.stfolder' --exclude '.stversions' \
  --rsync-path="sudo rsync" "$SYNC_HOST:$PHONE_SRC" "$STAGE/phone/"

rsync -az --delete-after \
  "$STAGE/" "$APP_HOST:$APP_DIR/"
