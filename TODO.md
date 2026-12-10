# TODO

## Board replacement - deploy (2026-12-10, with master unit 1.0.4)

New: the bridge keeps each farm's settings copy (`backup` topic ->
`controllers/{id}.settingsBackup`, src/settingsBackup.js), the admin
panel's "Replace Master Unit" (POST /provision/replace, admin only) and the
`restore` field in the bootstrap reply. Deploy:

- VPS: `docker compose up -d --build bridge provision-api`
- Hosting (the button): `firebase deploy --only hosting`

The same Replace from the VPS shell (collapsed under the button - only if
the web admin can't be used; button OR script, never both): the panel shows
`docker exec provision-api node scripts/resetDeviceBinding.js <farm>` (check)
and the same with `--apply` (replace), farm ID filled in, with Copy buttons.
Both the button and the script go through src/replaceMasterUnit.js, so they
do the same (the script used to clear the binding only, leaving a blank board).

No database migration. Copies start arriving once farms run 1.0.4 (one
after every boot, then on each change). Both the hub's key and the at-rest
seal come from DEVICE_PROVISIONING_SECRET (the same secret is in the
firmware) - changing it makes the kept copies unreadable.

## VPS: rotate container logs (not urgent - do at night)

`/etc/docker/daemon.json` doesn't exist, so the console log of every
container (bridge, TBMQ, Kafka...) is never trimmed. Found 2026-12-04: the
largest was 76 MB after 6 weeks - small, but it grows for ever. With the
setting below each container keeps at most 150 MB (3 files x 50 MB).

What restarts: Docker itself, so every container stops and starts - about
1-2 minutes with no server. Data is safe (database, Kafka, TBMQ and OTA
files are Docker volumes). Hubs reconnect by themselves; motors, valves,
protection and SMS keep working on the hub meanwhile. Pick a time with no
program running if possible.

Steps (as root, on the VPS):

1. Check nothing is set yet (should print "No such file"):
   ```bash
   cat /etc/docker/daemon.json
   ```
   If the file exists, stop - merge the two `log-opts` lines into it by hand
   instead of overwriting it.

2. Write the setting:
   ```bash
   cat > /etc/docker/daemon.json <<'EOF'
   { "log-driver": "json-file", "log-opts": { "max-size": "50m", "max-file": "3" } }
   EOF
   ```

3. Restart Docker, then recreate the containers (the limit applies only to
   containers created after the change):
   ```bash
   systemctl restart docker
   cd /root && docker compose up -d --force-recreate
   ```

4. Check (all "Up", and the new limit is in place):
   ```bash
   docker compose ps --format "table {{.Service}}\t{{.Status}}"
   docker inspect bridge --format '{{.HostConfig.LogConfig}}'
   ```
   The second line should show `map[max-file:3 max-size:50m]`.

5. A few minutes later, check hubs are back:
   ```bash
   docker compose logs --since 10m bridge | grep -ciE "health|status"
   ```
   (a number above 0 = farms reporting again)

If Docker doesn't start after step 3 (bad JSON in the file):
```bash
rm /etc/docker/daemon.json && systemctl restart docker && cd /root && docker compose up -d
```
