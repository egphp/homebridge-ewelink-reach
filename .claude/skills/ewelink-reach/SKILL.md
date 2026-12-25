---
name: ewelink-reach
description: Architecture, Free Core + zero-tracking Ed25519 v3 Reach Pro licensing ($1.99/mo & $12/yr + 14d trial), Homebridge 2 Matter 1.3 + Energy, Scrypted companion, Apple Home zero-breakage rules, and npm/GitHub release runbook for homebridge-ewelink-reach. Load before modifying plugin code, egphp.com licensing/admin endpoints, or publishing updates.
---

# eWeLink Reach (`homebridge-ewelink-reach`) — Project Skill

## 1. Repository & Production Topology

- **Local Mac Checkout & Live Symlink**:
  - Workspace: `/Users/michaeltawfik/dev/homebridge-ewelink-local`
  - Global Homebridge link: `/usr/local/lib/node_modules/homebridge-ewelink-reach -> /Users/michaeltawfik/dev/homebridge-ewelink-local`
  - Live Child Bridge: `0E:ED:EF:1C:E1:8A` (port `48383`, 16 physical devices / 20 HomeKit accessories)
- **Git Remotes (Always Push Both + Tags)**:
  - `origin` (Private): `https://github.com/egphp/homebridge-ewelink-local.git`
  - `public` (Public for Homebridge Verified): `https://github.com/egphp/homebridge-ewelink-reach.git`
- **npm Packages**:
  - Homebridge / HOOBS: `homebridge-ewelink-reach` (`package.json` `"files"` allowlists only `lib/`, `homebridge-ui/`, `assets/`, `config.schema.json`, `README.md`, `LICENSE`)
  - Scrypted NVR Companion: `@ewelink-reach/scrypted` (`/Users/michaeltawfik/dev/scrypted-ewelink-reach` -> `https://github.com/egphp/scrypted-ewelink-reach`)
- **Server (`egphp.com` — `/home/egphp/public_html`)**:
  - Ed25519 keypair: `/home/egphp/secrets/ewelink-reach-ed25519.key` (`0600`, private, server-only) & `.pub`
  - License & store engine: `inc/account/thabit.php` (tables: `thabit_subs`, `thabit_trials`, `thabit_bridges`, `thabit_logs`, `thabit_support`)
  - Public JSON API: `account/api/ewelink-license.php` (`verify`, `start_trial`, `stop_renewal`, `support`, `pubkey`)
  - Pricing & Paymob Plans: `inc/pricing.php` (`ewelink-reach-pro` `$1.99/mo` = `110 EGP` **Plan `#13535`**; `ewelink-reach-pro-year` `$12/yr` = `630 EGP` **Plan `#13944`**), `inc/paymob-plans.json`
  - Paymob & Lifecycle Hooks: `inc/account/orders.php` (`ACCOUNT_LICENCE_FAMILIES` includes `'ewelink'`), `inc/account/handlers/provision.php`, `inc/account/paymob.php`, `account/hooks/paymob.php`, `account/order-view.php`, `account/service-view.php`
  - Admin Console Tab: `admin/_navigation.php`, `admin/account.php?tab=thabit`, `admin/thabit-tab.php`

---

## 2. Critical Engineering Invariants

### A. Apple Home Pairing & HAP Reliability
1. **Identity Stability**: Never change `PLATFORM_NAME = 'eWeLink'` or UUID seeds (`${deviceId}SWX` for single/motion, `${deviceId}SW0..N` for multi-gang).
2. **Sub-3s `onSet` Budget, Offline `-70402` Sensing & Sticky `-70402` Prevention**: All `On` write handlers run under `SET_BUDGET_MS = 2500` (capping LAN attempt to `1200ms` when Cloud is up so Cloud fallback gets `>= 1300ms`) and wrap failures into `HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)` (`-70402`). `isDeviceReachable()` keeps switches online whenever reachable on **either** local LAN (`lanOnline === true`) or CoolKit Cloud (`cloudOnline === true`), and immediately marks genuinely unplugged/offline devices (`online === false` on both LAN & Cloud) as `-70402` ("No Response") in `onGet` and `updateValue` instead of showing stale `ON`. `setChar` clears non-zero `characteristic.statusCode` on recovery even when `value` matches. On macOS with VPN/`utun` tunnels, `~/.homebridge/config.json` sets `"bind": ["en1", "0.0.0.0"]` to suppress unreachable IPv6 `AAAA` mDNS advertisements.
3. **48-Hour Rolling Activity History (`lib/history.js` & `homebridge-ui/`)**: Stores rolling 48h events in `ewelink-reach/history.json`, attributing internal Apple Home toggles (`HAPConnection.remoteAddress`, `pairingId`, `admin` vs `member_or_hub`), Always-On restores, and external toggles (`wall_switch` `userAgent=device`, `ewelink_app` `userAgent=app`, `lan_external`), suppressing self-echoes (`INTERNAL_ECHO_WINDOW_MS = 4000`) and enriching LAN+Cloud external pairs in-place.
3. **HAP Name Sanitization, Always-On Guard, Channel Auto-Off & Deleted-Device Sync**: Every device/channel name from cache, registry, or CoolKit Cloud passes through `sanitizeHapName()` (`lib/registry.js`) and `configureAccessory()` self-healing. Switches listed in `alwaysOnDevices` (e.g. `["Bathroom", "kitchen"]`) stay locked `ON` and auto-restore to `ON` if turned `off` externally or by a scene. Switches/channels listed in `autoOffDevices` (e.g. `["Trace living", "Trace bedroom"]`, `autoOffMinutes = 60`) automatically turn `OFF` after 1 hour regardless of turn-on source without touching sibling channels. Authoritative Cloud syncs (`mergeCloud(list, { authoritative: true })` + 15m `cloud.fetchDevices()`) automatically unregister & prune devices deleted from the eWeLink account.
4. **Pinned IPs + Self-Healing LAN (`rinfo.address`) & Zero Phantom Turn-On / Zero BL602 TCP Starvation**: `LanControl` captures `rinfo.address` and `SRV -> A` targets in `consume(packet, rinfo)`, emits **strictly only the commanded `outlet`(s)** in `switchesPayload()` (never padding untouched multi-gang channels from cached state), aborts timed-out LAN sockets immediately via `AbortSignal`, keeps `lan.remember(device)` coherent across every `apply`/`mergeCloud`/`recordLocalState`, reconciles late Cloud WS acks & reconnect states (`cloud.fetchDevices()` without kicking WS), and NEVER hammers healthy Cloud-online switches on TCP port `8081` (using graceful `socket.end()` FIN only when Cloud is down & mDNS is silent).
5. **13-Digit Monotonic Sequence Invariant**: Both `LanControl` and `CloudLink` MUST emit strictly **13-digit** monotonic `nextSequence()` strings (`now > lastSeq ? now : lastSeq + 1`). Never append extra digits (`>13` digits causes `HTTP 500: Failed to exec handler` on `MINIR4` / BL602 switches and `504` timeouts on CoolKit WS).
6. **Live Cloud Pairing Mode, Auto-Reconnect & eWeLink Lightbulb Sync (`v1.0.7`)**: `CloudLink` supports `autoReconnect` (config `cloudAutoReconnect`), `pause()`, and `resume()` controlled live without restart via `ewelink-reach/cloud-control.json` (`lib/cloud-control.js`, polled every 2s by `Platform.pollCloudControl()`, written by `homebridge-ui/server.js` which MUST read `request.body ?? request.payload`). Non-switch hubs (`uiid` `66`/`168`, `kindOf(uiid) === 'hub'`) are excluded while newly paired switches/sensors attach their primary HAP service (`Service.Lightbulb` + `Categories.LIGHTBULB` when CoolKit `tags.deviceIconType === 3`, else `Service.Switch`) and `SerialNumber` BEFORE `registerPlatformAccessories`, never mutating already-cached Apple Home accessories.

### B. Free Core + Zero-Tracking Ed25519 v3 Anti-Bypass & Paymob Policy (`v1.1.0+`)
1. **Free Core + Pro Tiering & Zero Tracking**:
   - Manual LAN/Cloud/DIY/HAP/Matter switching and 100+ UIID / simulation control are **100% Free Core** (`authorizeCoreCommand`, zero traffic to `egphp.com` when `licenseKey` is empty).
   - Pro automations (`PRO_AUTOMATION_SOURCES`: `frigate_motion`, `auto_off`, `always_on`, `overload_cut`, plus UI CSV export) require a verified Ed25519 v3 Reach Pro or 14-day hardware-bound Trial grant (`REACH-TRIAL-...`).
   - `syncLicense()` sends **strictly** `{ action: 'verify', licenseKey, bridgeId, version }` — NEVER re-introduce `username`, `bridgeName`, `deviceCount`, `pinnedIps`, or `events` (triggers Homebridge Verified manual review holds).
2. **Zero `config.json` Override Surface**: Never read `publicKeyPem`, `licensePath`, `licenseApiUrl`, or `fetchImpl` from `this.config`. Tests pass overrides strictly via `new Platform(log, config, api, _runtime)`.
2. **Strict v3 Grant Contract**:
   - Requires `v === 3`, concrete `bridgeId` (`HB-<24-hex>`, never `'*'`), `keyHash === keyHashOf(config.licenseKey)`, bounded `offlineUntil`, and valid 64-byte Ed25519 signature.
   - Server enforces **Bridge Seat Limits** (`2` bridges for paid monthly `REACH-PRO`, `3` for admin `REACH-LIFE`, unlimited for `REACH-OWN`) and blocks cross-customer `bridgeId` hijacking.
   - Server never signs a grant when `active === false`; server JSON `revoked: true` (or `ok: true` + `active: false`) purges cached `license.json` immediately; a bare 401/403 (no such JSON: proxy, Cloudflare, captive portal) purges only after two answers at least 30 minutes apart; network/DNS/5xx keep the valid offline lease untouched.
   - Anti-clock-rollback compares `now` against `issuedAt`, persisted `highWaterMs`, and `registry.json` `mtimeMs`.
   - `authorizeCommand()` mints a 5s HMAC capability token verified inside `LanControl.sendSwitch`/`sendAll` and `CloudLink.updateDevice`.
3. **Cancel-at-Period-End Invariant**: Cancellation or failed renewal sets `cancel_at_period_end = 1` and keeps `active = true` until `paid_until` expires; expired licenses return `-70402` on toggle without unregistering accessories.

---

## 3. Verification & Release Runbook

1. **Scan for Secrets**:
   ```bash
   grep -rnE "REACH-OWN|REACH-PRO|REACH-LIFE|BEGIN PRIVATE" lib/ test/ config.schema.json package.json README.md CLAUDE.md AGENTS.md .claude/ .agents/
   ```
2. **Run Full Test Suite (122+ tests)**:
   ```bash
   npm test
   ```
3. **Verify Live on Mac Homebridge (Run-Twice Idempotency)**:
   - Confirm `Loaded 19 cached accessories` (or current count), `eWeLink Reach license verified (... Ed25519 v3 offline grant cached)`, `0` `HAP-NodeJS WARNING` lines in `~/.homebridge/homebridge.log`, and live bridge heartbeat in `egphp.com/admin/account.php?tab=thabit&view=status`.
4. **Release to GitHub & npm (Keep Both Strictly In Sync)**:
   - Bump version in `package.json`, `package-lock.json`, `lib/platform.js` (`PLUGIN_VERSION`), `CLAUDE.md`, `CHANGELOG.md`, and `README.md` highlights.
   - Check `npm whoami` BEFORE pushing `public`: npm restricts bypass-2FA tokens (`E401` after expiry); if expired, run `npm login --auth-type=web` (owner approves WebAuthn/Touch ID in Google Chrome) and approve publish 2FA too. Never leave `egphp/homebridge-ewelink-reach` `package.json` ahead of npm `latest` (breaks Homebridge Verified's version-match check).
   - Commit and push `main` + annotated tag `vX.Y.Z` to both `origin` and `public`.
   - Create GitHub Release `vX.Y.Z` on `egphp/homebridge-ewelink-reach` (required by Homebridge Verified).
   - Run `npm publish --access public`. Because npm processes new tarballs asynchronously (~2–4 min) and Cloudflare caches early `404` probes for `300s`, wait until BOTH `npm view homebridge-ewelink-reach dist-tags.latest === X.Y.Z` AND `npm pack homebridge-ewelink-reach@X.Y.Z` / bare tarball `HTTP/2 200` succeed before commenting `/check` on `homebridge/plugins#1432`.
   - **Homebridge Verified `#1432` notes**: `@homebridge-plugins/homebridge-ewelink` is already verified & actively maintained by `bwp91` (the main reviewer); `Disk Writes: /workspace/test-area/19, 20` is a known Homebridge checker false positive from `StorageService` file descriptors.

## 4. Frigate Motion Lighting — "Light Won't Stay Off" Runbook (2026-12-11)

Symptom: a light controlled by `frigateMotionRules` turns off on schedule and then turns back on by itself, or never seems to turn off.

1. **Read the evidence first; don't touch plugin code yet.**
   - `~/.homebridge/ewelink-reach/history.json`: look for `source: "frigate_motion"` ON entries 10–25 s after a `Frigate Motion Auto-Off`.
   - `~/.homebridge/homebridge.log`: `grep -a Frigate`.
   - Frigate events: `GET http://127.0.0.1:5040/api/events?cameras=<cam>` with header `x-frigate-internal-key` (key from `readFrigateInternalKey()`).
   - The real frame at the ON second: `GET /api/<cam>/recordings/<unix_ts>/snapshot.jpg`. Open it and look.
2. **Known cause: static objects detected as `person`.**
   - When the light turns off, the camera switches to IR. The tiny `yolov9-t-320` model then sees the kitchen water jugs (tenda_cam2, ~1% of the frame, score 0.70–0.75) as a person.
   - In the reception (tenda_cam4), the picture on the cabinet and people on the TV show up the same way, at 1–3% of the frame.
   - Frigate confirms the track (median score ≥ `threshold` 0.7) and publishes `<cam>/person` = 1. The plugin (before 2026-12-20) turned the light ON; since 2026-12-20 it turns on only from an `events` update with `position_changes >= 1` (see item 5), so an object that never moves no longer lights the room.
   - The track then turns false-positive and the **event is deleted**. That is why `/api/events` and the DB show nothing at that time.
3. **Fix in Frigate, not in the plugin (no guard/cooldown hacks).**
   - Use a per-camera `objects.filters.person.min_area` in `~/frigate/config/config.yaml` (repo `egphp/frigate`). Current values: tenda_cam2 `0.02`, tenda_cam4 `0.035`.
   - Choose the value from data: list the bbox areas of the last ~300 events per camera. Set the value above the false hits and below the smallest real person (2.7% kitchen, 4.5% reception).
   - Don't raise `threshold` to 0.8: partly hidden real people score 0.74–0.78.
   - Use an object mask only as a last resort: it hides a real person standing on that spot.
   - Apply with `docker restart frigate`. Verify that `/api/config` shows `min_area` in pixels (4608 / 8064 at 640×360) and that the plugin log shows `Frigate real-time motion WebSocket connected`.
4. **A light that stays on because people are really there is not a bug.**
   - The timer restarts on every **active (moving)** real person (`timeoutMinutes`: reception 60, owner 2026-12-14).
   - The kitchen is NOT on motion (owner 2026-12-12: «المطبخ دايما منور بلاش مع الحركة»): its `tenda_cam2` rule was removed and `kitchen` is in `alwaysOnDevices`. Do not add it back.
   - Check: the last real active event + timeout should equal the off time.
5. **Stationary objects must NEVER hold the timer open (2026-12-14).**
   - `FrigateMotionController` turns lights on / resets the timer ONLY from `events` (`new`/`update`) for a watched camera + wanted label where `after.false_positive !== true`, `after.stationary !== true`, `after.active !== false` AND `Number(after.position_changes) >= 1` (the tracked object has actually moved since it appeared). The `<camera>/<label>/active` count only updates `objectCounts`/`motionActive` (holds presence while the timer is running); it never turns lights on. `reviews` never turn lights on. Total `<camera>/<label>` counts are ignored.
   - Why (2026-12-20, reception `tenda_cam4` chair+backpack as `person` 0.86): when Frigate re-creates a static object's track (IR night flicker) the new track starts at `motionless_count` 0 and is reported active for ~10 s (`detect.stationary.threshold` 50 frames) before stationary, so `<cam>/person/active` went to 1 and lit the room with nobody there. `position_changes` stays 0 for an object that never moves; a real person reaches >= 1 within the first frames.
   - Do **not** set a short `detect.stationary.max_frames` on `person` in Frigate to "expire" a static chair: `NorfairTracker` deregistering a stationary chair causes it to be re-detected as a brand-new `active: true` `person` loop on any shadow/light change. Keeping it quietly absorbed as `stationary: true` by Frigate's `StationaryMotionClassifier` while the plugin ignores stationary updates breaks the loop completely.
   - `probeAirPlayStatusFlags()` uses `plutil -extract statusFlags raw -o - -` (not `-convert json`, which fails on tvOS `/info` binary plists containing `<data>` keys).
6. **Manual-Off Cooldown, Post-Auto-Off IR Settling & Live UI Countdown (2026-12-15).**
   - Turning a target light OFF shocks `tenda_cam4` with darkness + an IR cut-filter flash (plus ~5s RTSP stream lag + 5s `max_disappeared`), causing YOLO to re-detect the large foreground fuzzy dining chair (~55% of frame, where a real seated person is ~50%) as an `active: true` `person` 2–8s after turn-off.
   - `FrigateMotionController` enforces a **60s Manual-Off Cooldown** (`manualOffCooldownSeconds`, default `60`, triggered on Apple Home, wall switch, or eWeLink app OFF and cancelled immediately on manual ON; reverted if an internal OFF fails with all targets still ON) and a **15s Post-Auto-Off IR Settle** (`autoOffSettleSeconds`, default `15`, plus `entry.expiring` guard preventing spurious mid-expire `reconcile` re-arm and a 60s retry if any target switch fails to turn off).
   - `motion-deadlines.json` persists `{ deadlines, meta }` (`loadMotionState`), exposed live in `homebridge-ui` (`Motion Off in MMm SSs` / `Manual-Off Pause Xs`, ticking every 1s) alongside rate-limited (60s) timer-reset lines in `homebridge.log`.
7. **Lights stop following the camera: detection dead while the video looks fine (2026-12-24).**
   - Check `docker exec frigate curl -s http://127.0.0.1:5000/api/stats`: `process_fps` near 0, `skipped_fps` near 5 and `detection_fps` 0 on every camera means the detector is dead, not the plugin.
   - Cause: Docker froze ~25 s, Frigate's watchdog killed the detector, and it died holding the shared queue lock, so the replacement never got a frame (`detection_start` stays 0, so the watchdog sees nothing wrong). Upstream 0.18.4 still has it.
   - Fix: `~/frigate/Dockerfile` bakes `patches/*.patch` into `egphp/frigate:0.18.2-patched` (`detection-queue-lock`, `zmq-detector-resilience`, `go2rtc-probe-timeout`). Never `docker cp` patches: the 2026-12-10 recreate lost them. The camera gateway re-injects its nginx config by itself within 60 s of a recreate.
   - Weak Wi-Fi on 2026-12-24: `Master top` (.161) 36% and `نافورة` (.71) 41% packet loss, all other switches 0%. That is signal, not code.
7. **"Docker freeze" is really the whole Mac being overloaded (2026-12-24).**
   - `docker info` timeouts in `~/Library/Logs/docker-desktop-keepalive.log` line up with a 1-minute load near 200 (14 cores) from parallel builds/tests; in ~85% of those since 20 Dec the full-time cameras (tenda_cam3/4) have no recording gap, so most are a slow check, not a stopped VM. The 17:31 and 17:47 stalls on 24 Dec were memory: during a Contacts sync `contactsd` peaked at ~25 GB (`proc_pid_rusage` lifetime max) with ~560 MB of contact photos.
   - LaunchAgents without `ProcessType` run at priority 20, below normal apps (31+), so they starve first. `com.frigate.apple-silicon-detector`, `com.egphp.docker-desktop-keepalive` and the system daemon `com.homebridge.server` now have `ProcessType = Interactive` (backup `~/.claude/backups/launchagents-20261224/`). Measured under a 28-thread burst: p95 151 ms before, 6.7 ms with Interactive. Keep it when a plist is rewritten.
   - Evidence sources: iStat Menus `history.db` (load, memory, swap), Frigate `recordings` gaps, launchd `JETSAM_REASON` lines (the unified log only keeps about a day).
