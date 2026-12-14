# Changelog — eWeLink Reach (`homebridge-ewelink-reach`)

All notable public releases and features of **eWeLink Reach** are documented in this file.

## [1.0.9] — 2026-12-14

### Fixed
- **Persistent Frigate motion auto-off deadlines**: Active Frigate motion auto-off deadlines now persist atomically in `ewelink-reach/motion-deadlines.json`, re-arm on boot for lights already `ON`, and arm when a rule's target turns `ON` from Apple Home, a physical wall switch, or eWeLink Cloud.
- **Detected-object & active-only Frigate triggers**: Motion lighting now subscribes to `<camera>/<label>/active` (moving detected objects such as `person`, configured via `objects`) instead of raw pixel `<camera>/motion` or total counts, and ignores `stationary: true`, `active: false`, `false_positive: true`, and ended reviews so static objects never hold the auto-off timer open.
- **Apple TV AirPlay presence probe**: `probeAirPlayStatusFlags()` now uses `plutil -extract statusFlags raw` instead of `-convert json` (which failed on tvOS `/info` binary plists containing `<data>` entries), and `pollTvGuards()` avoids re-arming a deadline cleared while a TV check is in flight.

## [1.0.8] — 2026-12-10

### Fixed
- **Crash-safe storage**: `registry.json` and `license.json` are written atomically (temp file + rename); a corrupt registry is moved aside and devices reload from the Homebridge accessory cache instead of blocking startup.
- **No phantom gangs**: newly added multi-gang devices take their channel count from a per-`uiid` table instead of the Cloud `switches` array (which reports 4 entries on 1- and 3-gang units). Existing Apple Home accessories are never changed.
- **No false OFF in HomeKit**: an unreachable device shows *No Response* without first reporting OFF, and is marked offline only after two consecutive failed commands, so "turns off" automations no longer fire on a single dropped request.
- **Stale Cloud state**: Cloud parameters are ignored for devices the Cloud reports offline, preserving LAN-reported state and Auto-Off countdowns.
- **Licence resilience**: the offline grant is purged only on the licence server's explicit JSON revoke; a bare HTTP 401/403 (proxy, firewall, captive portal) purges only if repeated at least 30 minutes apart. The bridge ID is persisted, and a forward clock jump can no longer lock out a valid licence.
- **Cloud connection**: dead WebSocket sessions are detected by a liveness watchdog, concurrent logins are de-duplicated (no more eWeLink app kicks on Pause/Resume), and the link is reported up only after the socket opens. Runtime status moved to `cloud-status.json` so UI Pause/Resume can no longer be overwritten.
- **LAN**: an mDNS bind error no longer crashes Homebridge, and merged multi-channel commands are bounded by the LAN timeout and abort correctly.
- **Auto-Off**: no retry loop while a device is unreachable (runs again when it returns), boot-time deadlines wait for LAN/Cloud start-up, and pending state is saved on shutdown.
- **Frigate motion lighting**: motion state resets when the Frigate socket closes, a new motion during the Apple TV presence check no longer turns lights off, and a first event arriving with the WebSocket handshake is no longer dropped.
- **Settings UI**: `allowEmptyCloudPrune` and `frigateInternalKey` are now in the settings form, with a new *Frigate Motion Lighting* section.

## [1.0.7] — 2026-12-09

### Added
- **Live Cloud Pairing Mode & Auto-Reconnect Control (`cloudAutoReconnect` & `homebridge-ui/`)**: Pause eWeLink Cloud or disable automatic Cloud reconnect directly from the Homebridge Custom UI (zero restart required, persisted via `ewelink-reach/cloud-control.json`) or via `cloudAutoReconnect` in `config.json` so you can open the eWeLink mobile app and pair new devices without getting kicked out, while local LAN control stays 100% active. Includes one-click **Pause Cloud (Pairing Mode)**, **Auto-Reconnect: ON/OFF**, **Sync Devices**, and **Resume Cloud & Sync Now**.
- **Automatic eWeLink Lightbulb Type Detection (`tags.deviceIconType === 3`)**: Newly paired eWeLink switches configured as a Light inside the eWeLink app automatically register in HomeKit & Homebridge as `Service.Lightbulb` (`Categories.LIGHTBULB`), while preserving existing cached Apple Home accessories untouched.

### Fixed
- **New Device HomeKit Registration on Existing Bridges**: Scoped non-switch hub exclusion strictly to cloud hubs (`uiid` `66` / `168`, e.g. `ZBBridge-P`) in `lib/kinds.js` instead of blocking newly added switches on bridges with cached accessories, and attached the primary HAP service + `SerialNumber` prior to `registerPlatformAccessories`.

## [1.0.6] — 2026-12-09

### Added
- **Smart Auto-Off Timers (`autoOffDevices` & `autoOffMinutes`)**: Configure any switch or individual multi-gang channel (e.g., balconies, terraces, hallways, water heaters, exhaust fans) to turn `OFF` automatically after `autoOffMinutes` (default `60` minutes = 1 hour) or a per-switch custom timer (`"Switch Name@20m"`). Triggers reliably whether turned `ON` from a physical wall switch, Apple Home / Siri, or the eWeLink mobile app, leaves sibling channels on multi-gang relays (`DUALR3`, `4CH`, `M5`) untouched, and persists remaining countdown deadlines across Homebridge restarts.
- **Automatic eWeLink Deleted-Device Sync (`syncDeletedDevices`)**: Authoritative Cloud syncs on startup and every 15 minutes automatically unregister HomeKit cached accessories and clean local registry entries whenever a user deletes a device from their eWeLink account, while guarding against empty Cloud responses during upstream outages.
- **Homebridge Custom UI Enhancements**: Added live `Auto-Off` countdown badges (`Auto-Off in Xm`), `Always-On` lock indicators on device chips, and an **Auto-Off & Guards** activity filter in the 48-hour activity console, plus an expanded **Smart Automation, Auto-Off Timers, Always-On & Account Sync** section in the Homebridge Settings UI.

## [1.0.5] — 2026-12-09

### Fixed
- **Multi-Gang / SCM LAN Channel Isolation**: `switchesPayload()` now emits strictly the explicitly commanded `outlet`(s) rather than padding untouched channels from cached memory, and keeps `LanControl` outlet snapshots coherent across wall-switch, Cloud sync, and Cloud-fallback updates.
- **BL602 / LwIP TCP Port-8081 Stability**: Eliminated 60-second raw TCP `connect + RST` polling on healthy Cloud-online and mDNS-active switches (preventing embedded `BL602` HTTP socket starvation and periodic watchdog reboots) and switched reachability probes to graceful `socket.end()` (`FIN`).
- **LAN Timeout Abort & Late Cloud Ack Sync**: Aborts timed-out LAN HTTP requests immediately via `AbortSignal`, clears internal echo suppression on failed writes, reconciles HomeKit `Characteristic.On` after transient `-70402` timeouts, syncs late CoolKit Cloud WebSocket acks, and refreshes authoritative device state upon reconnect.

## [1.0.4] — 2026-12-08

### Changed
- **Homebridge Verified Schema & Engine Compliance**: Standardized top-level `schema.required` in `config.schema.json` and moved `homebridge` strictly to `engines`.

## [1.0.3] — 2026-12-08

### Added
- **48-Hour Internal & External Activity History Console**: Custom Homebridge UI (`customUi: true`) and `npm run history` CLI distinguishing internal Apple Home controller toggles (IP, pairing ID, admin/hub role, custom `clientNames`) from external physical wall switches, eWeLink mobile app toggles, motion sensors, and connectivity transitions.
- **Real-Time Offline Sensing (`-70402` No Response)**: Marks switches unplugged on both LAN and Cloud as `"No Response"` in Apple Home while keeping local LAN switches responsive during internet outages.

## [1.0.2] — 2026-12-07

### Added & Fixed
- **Always-On Critical Switch Guard (`alwaysOnDevices`)**: Keeps designated switches permanently `ON` and auto-restores power if switched `OFF` externally.
- **13-Digit Monotonic Sequence IDs & Live `rinfo.address` mDNS Self-Healing**: Fixed `BL602` / `MINIR4` HTTP 500 sequence handling and automatic DHCP IP capture from multicast-dns packets.

## [1.0.0] — 2026-12-07

### Added
- Initial public release of **eWeLink Reach** (`homebridge-ewelink-reach`) with 100% offline AES-128-CBC local LAN control, non-blocking CoolKit Cloud fallback, drop-in `eWeLink` Apple Home accessory adoption, HAP Unicode name self-healing, and offline-verified Ed25519 licensing.
