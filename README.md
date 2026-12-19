<p align="center">
  <img src="assets/logo.png" alt="eWeLink Reach Logo" width="160" height="160" />
</p>

<h1 align="center">eWeLink Reach</h1>

<p align="center">
  <strong>Zero-Outage Homebridge Plugin for eWeLink &amp; Sonoff — Instant Offline LAN Control + Automatic Cloud Fallback</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-ewelink-reach"><img src="https://img.shields.io/npm/v/homebridge-ewelink-reach?style=flat-square&color=22d3ee" alt="npm version" /></a>
  <a href="https://github.com/egphp/homebridge-ewelink-reach/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-f59e0b?style=flat-square" alt="License" /></a>
  <a href="https://homebridge.io"><img src="https://img.shields.io/badge/homebridge-verified--ready-491f59?style=flat-square" alt="Homebridge" /></a>
  <a href="https://egphp.com/account/checkout.php?plan=ewelink-reach-pro"><img src="https://img.shields.io/badge/subscription-%244%2Fmonth-10b981?style=flat-square" alt="Subscription $4/mo" /></a>
</p>

---

## Why eWeLink Reach?

Standard eWeLink Homebridge plugins stop working or fail to boot when your internet connection drops. **eWeLink Reach** is engineered from the ground up to keep your Apple Home switches fast, responsive, and reliable under **every** network condition:

- **100% Offline Local LAN Control** — Boots directly from its local device registry and communicates with your Sonoff / eWeLink switches over encrypted AES-128-CBC LAN (`port 8081`) with **zero internet dependency**.
- **Automatic Cloud Fallback** — When your internet is online, eWeLink Reach connects to CoolKit Cloud in the background without ever blocking startup. If a switch misses on LAN (e.g., on another VLAN or away from home), commands fall back seamlessly to Cloud.
- **Smart Auto-Off Timers (Per-Switch & Per-Channel)** — Configure any switch or individual multi-gang channel (balconies, terraces, hallways, water heaters, exhaust fans) to turn **OFF automatically** after a default duration (`60` minutes by default) or a custom per-switch timer (`"Water Heater@20m"`, `"Balcony@60m"`), regardless of whether it was turned `ON` from a **physical wall switch**, **Apple Home / Siri**, or the **eWeLink app** — with countdown persistence across Homebridge restarts.
- **Always-On Critical Switch Lock** — Lock critical circuits (`alwaysOnDevices`, e.g., smart-bulb feeds, router/fridge outlets, or sensor-backed lights) permanently `ON`, snapping HomeKit back to `ON` and auto-restoring power if turned `OFF` externally.
- **Automatic eWeLink Deleted-Device Sync** — Delete an old switch or sensor from the eWeLink mobile app and eWeLink Reach automatically unregisters its HomeKit accessory and cleans your local registry (`syncDeletedDevices: true`), with built-in protection against empty Cloud outage responses.
- **Pinned Static IPs + Self-Healing Auto-Discovery** — Remembers every switch's fixed local IP so commands fire instantly with zero discovery lag. If a router reboot or DHCP lease changes a switch's IP, mDNS + gentle background probing automatically finds and updates the new IP without stressing embedded `BL602` / `ESP` HTTP stacks.
- **Sub-3-Second HomeKit Reliability & True Offline Sensing** — Strict `2.5s` command budget, `AbortSignal` socket cancellation on LAN timeouts, late Cloud WS ack reconciliation, and accurate HAP `SERVICE_COMMUNICATION_FAILURE` (`-70402`) reachability detection: switches stay online whenever reachable on **either** local LAN or Cloud, while physically unplugged switches immediately show `"No Response"` instead of stale `ON` states.
- **48-Hour Internal & External Activity History UI** — Built-in Homebridge UI console (`48h` rolling retention + `npm run history` CLI) showing every toggle with exact origin: **Internal** (Apple Home controller IP, HomeKit pairing role, Auto-Off timer, Always-On guard) vs **External** (physical wall switch, eWeLink mobile app, local LAN mDNS, motion, account sync, and online/offline events), plus live Auto-Off countdown badges.
- **Drop-In Apple Home Migration** — Keeps the `eWeLink` platform alias and deterministic accessory UUIDs, so existing Apple Home rooms, scenes, and automations transfer automatically without re-pairing a single switch.
- **Multi-Channel Isolation & Coalescing** — Emits strictly the commanded channel(s) and merges rapid multi-gang commands (`40ms` window) into a single encrypted LAN packet so untouched sibling channels are never disturbed.
- **Offline-Verified Ed25519 Licensing** — Cryptographically signed offline grants verify locally with zero phone-home requirement during internet outages.

---

## Supported Devices

- **Single-channel switches & plugs** (Sonoff Basic, S20, S26, S31, Mini, MiniR2, MiniR4, UIID `1`, `6`, `14`, etc.)
- **SCM single-channel switches** (UIID `77`, `78`, `81`, `107`, `112`, `138`, `160`, `191`, `209`, `264`)
- **Multi-channel switches (2/3/4-gang)** (Sonoff Dual, 4CH, TX T0/T1/T2/T3, M5, UIID `2–4`, `7–9`, `29–31`, `41`, `82–84`, `113–114`, `126`, `139–141`, `161–165`, `210–212`)
- **Motion sensors** (UIID `7002`, `2026`, `7016`)

---

## Installation

Install via the **Homebridge UI** (search for `homebridge-ewelink-reach`) or via CLI:

```bash
npm install -g homebridge-ewelink-reach
```

---

## Configuration

Configure directly in the **Homebridge Config UI** (with interactive settings + live 48-hour activity console), or add to your `config.json`:

```json
{
  "platform": "eWeLink",
  "name": "eWeLink",
  "licenseKey": "REACH-PRO-XXXX-XXXX-XXXX-XXXX",
  "username": "you@example.com",
  "password": "your-ewelink-password",
  "countryCode": "+20",
  "httpHost": "eu-apia.coolkit.cc",
  "autoOffDevices": [
    "Balcony",
    "Terrace Bedroom",
    "Water Heater@20m"
  ],
  "autoOffMinutes": 60,
  "alwaysOnDevices": [
    "Bathroom",
    "Kitchen"
  ],
  "syncDeletedDevices": true,
  "clientNames": {
    "192.168.0.152": "Owner iPhone",
    "4DEFF3BA": "Living Room Apple TV"
  },
  "autoDiscoverIps": true,
  "lanTimeoutMs": 1500,
  "ipMap": {
    "1002318be8": "192.168.0.71"
  }
}
```

### Smart Automation & Account Sync Options

| Option | Default | Description |
| :--- | :--- | :--- |
| `autoOffDevices` | `[]` | Switch names, individual multi-gang channel names (e.g. `"Trace bedroom"` on a `DUALR3` without affecting channel 2), or device IDs that automatically turn **OFF** after `autoOffMinutes`. Append `@<minutes>m` (e.g. `"Water Heater@20m"`) for a custom per-switch timer. Works whether turned `ON` from a physical wall switch, Apple Home, or the eWeLink app, and persists remaining countdown across Homebridge restarts. |
| `autoOffMinutes` | `60` | Default countdown in minutes (`1–1440`) for switches listed in `autoOffDevices` (`60` = 1 hour). |
| `alwaysOnDevices` | `[]` | Switch names or eWeLink device IDs locked permanently `ON`. Blocks accidental `OFF` commands from Apple Home scenes and auto-restores `ON` if turned off externally. |
| `syncDeletedDevices` | `true` | Automatically unregisters cached HomeKit accessories and removes local registry entries when you delete a device from your eWeLink account (checked on startup and every 15 minutes while online). |
| `clientNames` | `{}` | Friendly labels for the 48-hour activity log, keyed by local Apple Home controller IP or HomeKit Pairing ID prefix. |
| `autoDiscoverIps` | `true` | Automatically discovers and heals missing or DHCP-changed switch IPs via mDNS and targeted port-8081 checks. |
| `lanTimeoutMs` | `1500` | Maximum local LAN wait (`500–2400 ms`) before seamlessly falling back to CoolKit Cloud under HomeKit's 3-second threshold. |

### Recent Highlights (`v1.0.9`)

- **New — Frigate Motion Lighting & Apple TV Presence Guard (`v1.0.8`–`v1.0.9`):** Real-time WebSocket integration with Frigate NVR turning lights on only for a tracked object that has actually moved (Frigate `events` with `position_changes >= 1`; the `<camera>/<label>/active` count only holds presence, and stationary false positives are ignored), persistent auto-off deadlines across Homebridge restarts, and native Apple TV AirPlay presence detection.
- **New — Live Cloud Pairing Mode & Lightbulb Auto-Detection (`v1.0.7`):** Pause eWeLink Cloud or toggle `cloudAutoReconnect` live from the Homebridge Custom UI without restarting so you can pair new switches in the eWeLink app while local LAN stays active, plus automatic `Service.Lightbulb` detection (`tags.deviceIconType === 3`).
- **Hardened — Atomic Storage, Cloud Watchdog & Offline Resilience (`v1.0.8`):** Crash-safe atomic writes for registry and licence files, per-`uiid` channel counts (no phantom gangs), 2-failure offline hysteresis (no false OFF automations), and Cloud WebSocket liveness watchdog.
- **Smart Auto-Off Timers & Deleted-Device Sync (`v1.0.6`):** Per-switch and per-channel auto-off countdowns (`autoOffDevices`) from any toggle source plus automatic HomeKit cleanup when devices are deleted from eWeLink (`syncDeletedDevices`).

### Migrating from `homebridge-ewelink` Without Breaking Apple Home

1. Back up your Homebridge storage directory (`~/.homebridge`).
2. Install `homebridge-ewelink-reach` and remove the old `homebridge-ewelink` package.
3. Keep `"platform": "eWeLink"` in `config.json` and add your `"licenseKey"`.
4. Restart Homebridge — Homebridge automatically migrates all cached accessories by platform alias while preserving every Apple Home room, icon, scene, and automation.

---

## Subscription & Licensing ($4 / month)

- **Price:** `$4 / month` via Paymob ([Subscribe here](https://egphp.com/account/checkout.php?plan=ewelink-reach-pro)).
- **Fair Cancellation Policy:** Cancelling auto-renewal or a failed renewal **never** cuts off a month you already paid for. Control continues through the end of your paid period, and your switches are **never** removed from Apple Home.
- **Offline Resilience:** Once synced, your license is stored locally in Homebridge storage as an **Ed25519-signed offline grant** so LAN switching works indefinitely during internet outages.

---

## Support & Issues

- Manage subscription & license keys: [egphp.com/account](https://egphp.com/account/services.php)
- Bug reports & feature requests: [GitHub Issues](https://github.com/egphp/homebridge-ewelink-reach/issues)

---

## License

MIT © [EGPHP](https://egphp.com)
