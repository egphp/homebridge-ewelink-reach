# CLAUDE.md — eWeLink Reach (`homebridge-ewelink-reach`)

## Overview
- **Display Name**: `eWeLink Reach — Offline LAN & Cloud for Sonoff / eWeLink`
- **npm Package**: `homebridge-ewelink-reach` (`v1.1.0`, companion Scrypted package `@ewelink-reach/scrypted` `v1.1.0`)
- **Homebridge Platform Alias**: `eWeLink` (MUST NEVER CHANGE — preserves existing Apple Home pairings, rooms, scenes, and automations)
- **Homebridge Verified Request**: `https://github.com/homebridge/plugins/issues/1432` (`awaiting-final-review`)
- **Public GitHub Repo**: `https://github.com/egphp/homebridge-ewelink-reach` (Scrypted: `https://github.com/egphp/scrypted-ewelink-reach`)
- **Private Mirror Repo**: `https://github.com/egphp/homebridge-ewelink-local`
- **Tiering & Paymob Plans**: **Free Core** (100% free LAN + Cloud + DIY + HAP + Matter 1.3 switching with zero phone-home when `licenseKey` is empty) + **Reach Pro** (`$1.99/mo` = `110 EGP` Plan `#13535`, `$12/yr` = `630 EGP` Plan `#13944`, plus 14-day hardware-bound trial `REACH-TRIAL-...`) at `https://egphp.com/account/checkout.php?plan=ewelink-reach-pro` & `?plan=ewelink-reach-pro-year`
- **Admin Console**: `https://egphp.com/admin/account.php?tab=thabit`

## Non-Negotiable Architecture & Safety Invariants

1. **Zero Apple Home Breakage**:
   - `PLATFORM_NAME` MUST remain `'eWeLink'` and accessory UUID seeds (`${deviceId}SWX` / `${deviceId}SW${index}`) MUST remain byte-for-byte identical so existing cached accessories adopt seamlessly without re-pairing.
   - Non-switch cloud hubs (`uiid` `66` / `168`, e.g. `ZBBridge-P`, `kindOf(uiid) === 'hub'`) are never auto-registered as fake switches, while newly paired real switches/sensors register cleanly with their primary HAP service (`Service.Lightbulb` + `Categories.LIGHTBULB` when `tags.deviceIconType === 3`, otherwise `Service.Switch` / `Service.MotionSensor`) and `SerialNumber` attached BEFORE `registerPlatformAccessories` (never mutating existing cached Apple Home accessories).
   - Always back up Homebridge storage (`config.json`, `accessories/`, `persist/`) before live bridge migrations.

2. **Offline-First LAN + Non-Blocking Cloud Fallback**:
   - `boot()` loads devices immediately from local registry (`api.user.storagePath()/ewelink-reach/registry.json`, falling back to legacy `ewelink-local/registry.json` or `cachedAccessories`) and starts mDNS + LAN control BEFORE initiating CoolKit Cloud login.
   - `cloud.start()` is never awaited as a gate for publishing accessories.
   - Every `On` characteristic write handler MUST settle under `2500 ms` (`< 3000 ms` HAP-NodeJS slow threshold, splitting `<= 1200 ms` for LAN when Cloud is up so Cloud fallback always gets `>= 1300 ms`) and reject ONLY with `new api.hap.HapStatusError(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)` (`-70402`), never a plain `Error`. Timed-out LAN `http.request` calls MUST be genuinely aborted via `AbortSignal` (preventing delayed ghost execution), failed commands MUST clear `pendingInternal` echo suppression + reconcile HAP `Characteristic.On` + sync late CoolKit Cloud acks, and `switchesPayload()` MUST emit **only** the explicitly commanded `outlet`(s) (never padding untouched channels from cached `outlets`, while keeping `LanControl.remember(device)` synchronized on every `apply` / `mergeCloud` / `recordLocalState`).
   - `checkLanHealth()` MUST NEVER actively TCP-poll port `8081` on healthy Cloud-online or recently mDNS-seen switches (60s raw TCP `connect + RST` exhausts BL602 / `CK-BL602-4SW` LwIP HTTP sockets and triggers ~30-minute switch watchdog reboots), and `portOpen()` MUST close probe sockets gracefully with `socket.end()` (`FIN`) rather than bare `RST`.
   - `LanControl` and `CloudLink` MUST use **strictly 13-digit** monotonic millisecond `nextSequence()` strings (`String(this.lastSeq)`): BL602 / `MINIR4` (`uiid=138`) embedded HTTP handlers crash with `HTTP 500` on `>13`-digit sequences.
   - `LanControl.consume(packet, rinfo)` MUST read `rinfo.address` and `SRV -> A` record targets (`multicast-dns` never sets `packet.address`) so local switch IPs are captured and self-healed live from mDNS.
   - `setChar()` MUST call `characteristic.updateValue(value)` whenever `characteristic.statusCode` is non-zero (even if `characteristic.value === value`), and `bindSwitch()` / `bindMotion()` MUST register `onGet` that throws `HapStatusError(SERVICE_COMMUNICATION_FAILURE)` (`-70402`) when `!isDeviceReachable(device)` (offline on BOTH LAN and Cloud, e.g. unplugged `Bedroom desk`) while returning boolean state when reachable on either LAN or Cloud.
   - A device is marked offline (No Response) only after 2 consecutive failed commands (counter reset by any success); offline pushes only the `-70402` status and never writes a fake `false` value. `mergeCloud` never applies `params` of a device whose cloud entry is `online: false`.
   - A cloud `online: false` for a switch that was online is confirmed by `verifyCloudOffline()` (4 LAN probes over ~30s, 2500 ms timeout after the first) before No Response; commands are still really sent meanwhile and any sign of life cancels it. Never go back to one 650 ms probe: 18 of 30 No Response episodes on 2026-12-22..24 were Wi-Fi re-associations under 30s.
   - Cloud runtime status goes to `ewelink-reach/cloud-status.json` (`writeCloudStatus`); the plugin never rewrites `cloud-control.json` for status, so UI commands cannot be swallowed.
   - `ActivityHistory` (`lib/history.js` → `ewelink-reach/history.json`) records a rolling **48-hour** activity log distinguishing **Internal** Apple Home commands (`HAPConnection.remoteAddress` + `pairingId` + `admin`/`member_or_hub` role + Always-On guard) from **External** state changes (`Physical Wall Switch` `userAgent=device`, `eWeLink App` `userAgent=app`, local `LAN mDNS`, motion, and online/offline transitions), exposed via `homebridge-ui/` (`customUi: true`) and `npm run history`.
   - `alwaysOnDevices` (e.g. `["Bathroom", "kitchen"]`) keeps critical switches permanently `ON`, snapping HomeKit back to `ON` on `onSet(false)` and auto-restoring `ON` if an external/power event reports `off`.
   - `autoOffDevices` (e.g. `["Trace living", "Trace bedroom"]`, default `autoOffMinutes = 60`) arms a channel-precise auto-off countdown (persisted across restarts in `autoOffDeadlines`) whenever the switch/channel turns `ON` from Apple Home, physical wall switch, or eWeLink Cloud, without affecting sibling channels on multi-gang relays.
   - Authoritative full-account Cloud syncs (`mergeCloud(list, { authoritative: true })` + periodic 15m `cloud.fetchDevices()`) automatically unregister and prune devices deleted from the user's eWeLink account (`syncDeletedDevices !== false`) while guarding against empty Cloud responses.
   - **Live Cloud Pairing Mode & Auto-Reconnect Control (`lib/cloud-control.js`, `cloudAutoReconnect`)**: `CloudLink` supports `autoReconnect`, `pause()`, and `resume()`; `homebridge-ui/server.js` (reading `request.body ?? request.payload` per `homebridge-config-ui-x` IPC) writes `ewelink-reach/cloud-control.json` which `Platform.pollCloudControl()` applies every 2s without restarting Homebridge, keeping LAN active while preventing CoolKit session kicks during eWeLink mobile app device pairing.
   - On macOS hosts with VPN/`utun` interfaces, `bridge.bind` MUST be `["en1", "0.0.0.0"]` so Homebridge never advertises unreachable `utun`/`anpi` IPv6 `AAAA` records to Apple Home.

3. **HAP-NodeJS Name Self-Healing**:
   - Always sanitize device and channel names through `sanitizeHapName()` (`lib/registry.js`) matching HAP-NodeJS's exact Unicode validation regex (`/^[\p{L}\p{N}](?:[\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]*[\p{L}\p{N}])?$/u`).
   - `configureAccessory()` heals cached accessories with trailing whitespace or unsupported characters via `accessory.updateDisplayName()` (falling back to property assignment on Homebridge 1.8) and calls `api.updatePlatformAccessories(...)` without altering `UUID`, `aid`, or `iid`.
   - `configureMatterAccessory()` & `MatterBridgeAdapter` (`lib/matter-bridge.js`) provide native Homebridge 2.5+ Matter 1.3 bridging (`supports-matter`) with `ElectricalPowerMeasurement` (`mW`/`mV`/`mA`) and 30s-throttled `ElectricalEnergyMeasurement` (`mWh`).

4. **Free Core + Zero-Tracking Ed25519 v3 Reach Pro Licensing**:
   - Manual / Apple Home / Matter / DIY / extended-device switching uses **Free Core** (`authorizeCoreCommand`, zero external traffic when `licenseKey` is empty). Pro automations (`frigate_motion`, `auto_off`, `always_on`, `overload_cut`, CSV export) require an active signed v3 Reach Pro or 14-day Trial grant (`mintCommandCapability(..., { requirePro: true })`).
   - `syncLicense()` is strictly **zero-tracking** (`{ action: 'verify', licenseKey, bridgeId, version }` — never transmit `username`, `bridgeName`, `deviceCount`, `pinnedIps`, or `events`).
   - Only the frozen Ed25519 **public key** (`DEFAULT_PUBLIC_KEY_PEM`) ships in `lib/license.js`; the Ed25519 private key lives exclusively on `egphp.com` (`/home/egphp/secrets/ewelink-reach-ed25519.key`, `0600`).
   - `Platform` MUST NEVER read `publicKeyPem`, `licensePath`, `licenseApiUrl`, or `fetchImpl` from user `config.json` (programmatic tests inject via the 4th `_runtime` constructor parameter only).
   - Every v3 signed grant binds concrete hardware `bridgeId` (`HB-<24-hex>` — wildcard `*` is forbidden), `keyHash`, `paidUntil`, and bounded `offlineUntil` lease (`14d` monthly / `30d` lifetime, auto-refreshed every 6h online).
   - `authorizeCommand()` mints a short-lived per-process HMAC capability token verified independently inside `LanControl` and `CloudLink`.
   - Server JSON `revoked: true` (or `ok: true` + `active: false`) purges cached `license.json` immediately; a bare 401/403 (no such JSON: proxy, Cloudflare, captive portal) purges only after two answers at least 30 minutes apart (a closer one is ignored); network/DNS/5xx preserve the offline lease (owner decision 2026-12-10: never lose a paired login on one error).
   - `license.json` and `bridge-id.json` are written atomically (tmp file + rename, mode `0600`). The `bridgeId` is frozen in `ewelink-reach/bridge-id.json` on first run (the value the existing grant is bound to), so a hostname change never orphans a grant. After a successful online check the persisted `highWaterMs` is reset to the server time / grant `issuedAt` (never `max(old, now)`), and a command refused for a missing grant triggers a rate-limited (5 min) license refresh.
   - **Fair Cancellation Policy**: Cancelling auto-renewal or a failed renewal sets `cancelAtPeriodEnd = true` and keeps control active until `paidUntil` expires; accessories are never deleted from Apple Home.

5. **Homebridge Verified Compliance**:
   - No `preinstall`, `install`, or `postinstall` scripts in `package.json`.
   - All disk writes stay inside `api.user.storagePath()`.
   - Fail-fast cleanly without throwing if `config` is missing.
   - Every `npm publish` version MUST have a matching tag & GitHub Release on `egphp/homebridge-ewelink-reach`.

## Project Skill
- Read `.claude/skills/ewelink-reach/SKILL.md` (mirrored at `.agents/skills/ewelink-reach/SKILL.md`) before modifying plugin logic, server licensing/Paymob endpoints, or releasing a new version.
