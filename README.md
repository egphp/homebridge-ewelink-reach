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
- **Pinned Static IPs + Self-Healing Auto-Discovery** — Remembers every switch's fixed local IP so commands fire instantly with zero discovery lag. If a router reboot or DHCP lease changes a switch's IP, mDNS + background port-8081 probing automatically finds and updates the new IP.
- **Sub-3-Second HomeKit Reliability & True Offline Sensing** — Strict 2.5s command budget and accurate HAP `SERVICE_COMMUNICATION_FAILURE` (`-70402`) reachability detection: switches stay online whenever reachable on **either** local LAN or Cloud, while physically unplugged switches immediately show `"No Response"` instead of stale `ON` states.
- **48-Hour Internal & External Activity History UI** — Built-in Homebridge UI console (`48h` rolling retention) showing every toggle with exact origin: **Internal** (Apple Home controller IP, HomeKit pairing role, Always-On guard) vs **External** (physical wall switch, eWeLink mobile app, local LAN mDNS, motion, and online/offline events).
- **Drop-In Apple Home Migration** — Keeps the `eWeLink` platform alias and deterministic accessory UUIDs, so existing Apple Home rooms, scenes, and automations transfer automatically without re-pairing a single switch.
- **Multi-Channel Coalescing** — Merges rapid multi-gang switch commands (`40ms` window) into a single encrypted LAN packet so ESP switches never drop concurrent toggles.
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

Configure directly in the **Homebridge Config UI**, or add to your `config.json`:

```json
{
  "platform": "eWeLink",
  "name": "eWeLink",
  "licenseKey": "REACH-PRO-XXXX-XXXX-XXXX-XXXX",
  "username": "you@example.com",
  "password": "your-ewelink-password",
  "countryCode": "+20",
  "httpHost": "eu-apia.coolkit.cc",
  "autoDiscoverIps": true,
  "lanTimeoutMs": 2000,
  "ipMap": {
    "1002318be8": "192.168.0.71"
  }
}
```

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
