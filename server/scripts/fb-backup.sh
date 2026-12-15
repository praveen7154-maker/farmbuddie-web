#!/bin/sh
# Weekly backup of everything needed to rebuild the Farm Buddie server on a
# new machine: both databases, every Firestore record, the server settings,
# and the server's own configuration (compose file, Firebase key, MQTT and web
# certificates, web server settings). Then it checks the backup: each
# database is restored into a temporary copy and compared table by table with
# the live one, and the Firestore file's record count is checked.
# Keeps the newest 13 backups (about 3 months); the oldest goes first.
#
# It also leaves a copy of the newest backup in /root/backups/panel for the
# admin panel's "Back up server data" button, which saves it to the admin's
# computer. The bridge sees that folder read-only at /backups, through
# /root/docker-compose.override.yml:
#   services:
#     bridge:
#       volumes:
#         - /root/backups/panel:/backups:ro
#
# Installed on the VPS as /root/backups/fb-backup.sh, run by cron:
#   30 21 * * 6 /root/backups/fb-backup.sh >> /root/backups/backup.log 2>&1
# To update it from the repo:
#   cp /root/farmbuddie-web/server/scripts/fb-backup.sh /root/backups/fb-backup.sh && chmod 700 /root/backups/fb-backup.sh
set -e
D=/root/backups
T=$(date +%Y-%m-%d)
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
PG="docker exec -i root-postgres-1"
# the bridge container ("bridge" on the VPS: compose sets container_name)
BRIDGE=$(docker ps --format '{{.Names}}' | grep -E '^(bridge|root-bridge-1)$' | head -1)
BRIDGE=${BRIDGE:-bridge}

# 1. databases
$PG pg_dump -U postgres -Fc farmbuddie_bridge > "$W/farmbuddie_bridge-$T.dump"
$PG pg_dump -U postgres -Fc thingsboard_mqtt_broker > "$W/tbmq-$T.dump"
$PG pg_dumpall -U postgres --roles-only > "$W/roles-$T.sql"   # the database login users (e.g. bridge), not inside the dumps

# 1b. Firestore (farmers, farms, controllers, distributors, team ...), through the bridge
FS_PART=""
FS_STATUS="firestore: NOT SAVED"
if docker exec "$BRIDGE" node scripts/exportFirestore.js > "$W/firestore-$T.ndjson.gz" 2> "$W/firestore.err"; then
  want=$(sed -n 's/^DOCUMENTS //p' "$W/firestore.err")
  got=$(gzip -dc "$W/firestore-$T.ndjson.gz" | grep -c . || true)
  if [ -n "$want" ] && [ "$want" = "$got" ] && [ "$got" -gt 0 ]; then
    FS_PART="firestore-$T.ndjson.gz"
    FS_STATUS="firestore: $got documents ($(sed -n 's/^Firestore: //p' "$W/firestore.err"))"
  else
    FS_STATUS="firestore: CHECK FAILED - $got documents in the file, export said ${want:-nothing}"
  fi
else
  FS_STATUS="firestore: EXPORT FAILED - $(tail -1 "$W/firestore.err")"
fi

# 2. server settings and configuration
cp /root/farmbuddie-web/server/.env "$W/server-env-$T.txt"
crontab -l > "$W/crontab.txt" 2>/dev/null || true
tar -czf "$W/config-$T.tar.gz" --ignore-failed-read -C / \
  root/docker-compose.yml root/docker-compose.override.yml root/secrets root/tbmq-install-and-run.sh root/backups/fb-backup.sh \
  etc/tbmq-certs etc/letsencrypt etc/nginx etc/sysctl.d/99-swappiness.conf etc/fstab \
  -C "$W" crontab.txt 2>/dev/null || [ $? -eq 1 ]   # 1 = a file changed while read: still fine

# 3. check: restore each database into a temporary copy, compare with live
COUNTS="SELECT table_name, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1"
check() { # $1 = live database, $2 = dump file
  tmp="verify_$1"
  $PG dropdb -U postgres --if-exists "$tmp" 2>/dev/null
  $PG createdb -U postgres "$tmp"
  if ! $PG pg_restore -U postgres -d "$tmp" --no-owner < "$2" 2> "$W/restore-$1.err"; then
    $PG dropdb -U postgres --if-exists "$tmp" 2>/dev/null; echo "CHECK FAILED: $1 did not restore:"; tail -3 "$W/restore-$1.err"; return 1
  fi
  $PG psql -U postgres -d "$1" -AtF' ' -c "$COUNTS" > "$W/live-$1.txt"
  $PG psql -U postgres -d "$tmp" -AtF' ' -c "$COUNTS" > "$W/copy-$1.txt"
  $PG dropdb -U postgres --if-exists "$tmp" 2>/dev/null
  # a table missing from the copy, or empty in the copy but not live = a bad backup
  bad=$(awk 'NR==FNR { copy[$1] = $2; next } !($1 in copy) || (copy[$1] == 0 && $2 > 0) { print $1 }' "$W/copy-$1.txt" "$W/live-$1.txt")
  if [ -n "$bad" ]; then echo "CHECK FAILED: $1 - missing or empty in the backup: $bad"; return 1; fi
  echo "$1: $(wc -l < "$W/live-$1.txt") tables restored, $(awk '{ s += $2 } END { print s }' "$W/copy-$1.txt") rows"
}
STATUS="backup ok + checked"
check farmbuddie_bridge "$W/farmbuddie_bridge-$T.dump" || STATUS="BACKUP MADE BUT CHECK FAILED - see above"
check thingsboard_mqtt_broker "$W/tbmq-$T.dump" || STATUS="BACKUP MADE BUT CHECK FAILED - see above"
echo "$FS_STATUS"
[ -n "$FS_PART" ] || STATUS="BACKUP MADE BUT CHECK FAILED - $FS_STATUS"

# 4. one file, kept 13 weeks
tar -czf "$D/farmbuddie-backup-$T.tar.gz" -C "$W" "farmbuddie_bridge-$T.dump" "tbmq-$T.dump" "roles-$T.sql" $FS_PART "server-env-$T.txt" "config-$T.tar.gz"
chmod 600 "$D"/*.tar.gz
ls -1t "$D"/farmbuddie-backup-*.tar.gz | tail -n +14 | xargs -r rm -f
LINE="$(date '+%Y-%m-%d %H:%M') $STATUS: $D/farmbuddie-backup-$T.tar.gz"

# 5. the newest one for the admin panel's button (readable only by the bridge's user)
P=$D/panel
mkdir -p "$P"
rm -f "$P"/farmbuddie-backup-*.tar.gz
cp "$D/farmbuddie-backup-$T.tar.gz" "$P/"
echo "$LINE ($FS_STATUS)" > "$P/status.txt"
U=$(docker exec "$BRIDGE" id -u 2>/dev/null || true)
G=$(docker exec "$BRIDGE" id -g 2>/dev/null || true)
[ -n "$U" ] && chown -R "$U:$G" "$P"
chmod 700 "$P"; chmod 600 "$P"/*
echo "$LINE"
