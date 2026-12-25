<p align="center">
  <img src="assets/logo.png" alt="eWeLink Reach Logo" width="160" height="160" />
</p>

<h1 align="center">eWeLink Reach</h1>

<p align="center">
  <strong>Offline LAN, Native Homebridge 2 Matter 1.3 + Energy &amp; Cloud Fallback for eWeLink / Sonoff</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-ewelink-reach"><img src="https://img.shields.io/npm/v/homebridge-ewelink-reach?style=flat-square&color=22d3ee" alt="npm version" /></a>
  <a href="https://github.com/egphp/homebridge-ewelink-reach/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-f59e0b?style=flat-square" alt="License" /></a>
  <a href="https://homebridge.io"><img src="https://img.shields.io/badge/homebridge-HAP%20%2B%20Matter%201.3-491f59?style=flat-square" alt="Homebridge HAP + Matter" /></a>
  <a href="https://egphp.com/account/checkout.php?plan=ewelink-reach-pro-year"><img src="https://img.shields.io/badge/Free%20Core%20%2B%20Pro-%241.99%2Fmo%20%7C%20%2412%2Fyr-10b981?style=flat-square" alt="Free Core + Reach Pro" /></a>
</p>

---

## Why eWeLink Reach?

Standard eWeLink plugins stall when your internet drops, lack native Homebridge 2 Matter support, and lost real-time power metering over Cloud in 2026. **eWeLink Reach** is engineered from the ground up to keep your Apple Home and Matter ecosystems instant, private, and resilient under **every** network condition:

- **100% Free Core (Zero License Key Required)** — Full local AES-128-CBC LAN control (`port 8081`), automatic CoolKit Cloud fallback, Sonoff DIY Mode (`diyMode: true`, zero eWeLink account needed), HomeKit HAP, and native Homebridge 2 Matter 1.3 work out of the box for free with **zero external phone-home traffic**.
- **Native Homebridge 2.5+ Matter 1.3 + Energy Metering (`supports-matter`)** — First eWeLink plugin supporting Homebridge 2's native Matter bridge alongside HAP, exposing `ElectricalPowerMeasurement` (`mW`, `mV`, `mA`) and throttled `ElectricalEnergyMeasurement` (`cumulative mWh`) directly from local LAN telemetry (`POW`, `POWR2`, `POWR3`, `POW Elite`, `S31`, `S40`, `DUALR3`).
- **BL602, MINIR4 & SCM Local LAN Hardening** — Strict 13-digit monotonic sequence IDs (`BL602` firmware-safe), isolated per-channel `switchesPayload` writes (zero phantom sibling toggles), graceful TCP `FIN` health checks (zero socket exhaustion on `CK-BL602-4SW` / `UIID 138–165`), and `30s` multi-probe Wi-Fi roam tolerance.
- **100+ UIID Catalog + `eWeLink-Remote` (`R5` / `S-Mate`)** — Single & multi-gang switches, dimmers (`D1` / `MINI-D`), CCT & RGB+CCT lights (`B02` / `B05` / `L1` / `L2` / `L3`), `iFan03`/`iFan04` fans, `DUALR3` motor/curtain mode (`workMode=2`) & smart blinds, thermostats (`TH10`/`TH16`/`TH Origin`/`NSPanel`), Zigbee sensors (motion, temp/humidity, contact, leak, smoke), and local `R5` / `S-Mate` 6-channel scene controllers (`Single`/`Double`/`Long` press).
- **Per-Channel Accessory Simulations (`deviceOverrides`)** — Expose any switch or individual multi-gang relay channel as a **Lightbulb**, **Smart Outlet**, **Fan**, **Water/Irrigation Valve**, **Garage Door**, **Door Lock**, or calibrated **2-Channel Motorized Blind** (with stop-before-reverse winding protection).
- **Interactive Homebridge UI & Wi-Fi Signal Diagnostics** — Tabbed console (`Devices, Wi-Fi Signal & Quick Rules` + `48-Hour Activity History`) with live `RSSI (dBm)` quality badges, LAN latency/packet-loss stats, 1-click `Ping LAN`, live Pairing Mode Cloud pause/resume, 1-click visual role & timer assignment, and 100% secret-redacted `Download Diagnostics`.
- **Optional Reach Pro Automation Suite (`$1.99/mo` or `$12/yr` + 14-Day Free Trial)** — Unlocks real-time **Frigate AI Camera Motion Lighting** (`position_changes >= 1` movement filter + Apple TV AirPlay presence guard + 60s manual-off cooldown + 15s IR settle), **Thermal / Watt Overload Auto-Cut** (`"Water Heater@2800W"`), **Per-Channel Auto-Off Timers**, **Always-On Circuit Lock**, and **CSV Forensic Export**. Zero user tracking or analytics (`syncLicense` transmits strictly `{ licenseKey, bridgeId, version }`).
- **Drop-In Apple Home Migration** — Preserves `"platform": "eWeLink"` and deterministic accessory UUIDs so existing Apple Home rooms, scenes, and automations adopt seamlessly without re-pairing.

---

## Supported Devices (100+ UIIDs)

- **Single & SCM Switches / Energy Plugs:** Sonoff Basic, RF, S20, S26, S31, S40, S60, POW, POWR2, POWR3, POW Elite (`POWR316D`/`POWR320D`), Mini, MiniR2, MiniR4 (`BL602`), Micro (`UIID 1, 5, 6, 14, 24, 27, 32, 77, 78, 81, 107, 112, 138, 160, 182, 190, 191, 209, 226, 264, 276`)
- **Multi-Gang Relays (2/3/4-Gang):** Sonoff Dual, DualR3, DualR3 Lite, 4CH, 4CH Pro, TX, M5 Matter/SwitchMan, `MINI-1GSP` (`UIID 2–4, 7–9, 29–31, 41, 82–84, 113–114, 126, 139–141, 161–165, 210–212, 262`)
- **Dimmers, CCT & RGB+CCT Lights:** D1, MINI-D, B1, B02-BL, B05-BL, L1, L2, L3, Zigbee Dimmer/Bulbs (`UIID 22, 33, 36, 44, 52, 57, 59, 103, 104, 135–137, 173, 1257, 1258, 3258, 7008, 7009`)
- **Ceiling Fans, Motors, Curtains & Thermostats:** `iFan03`/`iFan04` (`UIID 34`), `DUALR3` Motor Mode (`workMode: 2`), KingArt/ZB Curtain (`UIID 11, 67, 91, 216, 258, 1514, 7006, 7015`), `TH10`/`TH16`/`TH Origin`/`TH Elite`/`NSPanel`/`ZB TRV` (`UIID 15, 127, 133, 181, 195, 7017`)
- **Zigbee Sensors & Wireless Remotes:** Motion (`SNZB-03`/`03P`/`06P` `UIID 2026, 7002, 7016`), Temp & Humidity (`SNZB-02`/`02D`/`02P` `UIID 18, 1770, 7014, 7033`), Contact (`SNZB-04`/`DW2` `UIID 102, 154, 3026, 7003`), Water Leak (`SNZB-05P` `UIID 4026, 7019`), Smoke (`UIID 5026, 7027`), Wireless Button (`SNZB-01`/`01P` `UIID 1000, 7000`), and local `eWeLink-Remote` `R5` / `S-Mate` sub-buttons via `MINIR4` / `M5`
- **Sonoff DIY Mode (`diyMode: true`):** Local mDNS (`_ewelink._tcp.local`, `type=diy_plug` / `diy_light`) zero-cloud auto-discovery and port-8081 control

---

## Installation

Install via **Homebridge UI** or **HOOBS** (search `homebridge-ewelink-reach`) or CLI:

```bash
npm install -g homebridge-ewelink-reach
```

---

## Configuration

Configure visually in the **Homebridge Config UI** (no manual JSON required), or add to `config.json`:

```json
{
  "platform": "eWeLink",
  "name": "eWeLink",
  "username": "you@example.com",
  "password": "your-ewelink-password",
  "countryCode": "+20",
  "homes": ["My Home"],
  "diyMode": true,
  "enableMatter": true,
  "deviceOverrides": {
    "Garden Relay": "valve",
    "Patio Relay": { "role": "blind", "travelSeconds": 22 }
  },
  "licenseKey": "",
  "autoOffDevices": ["Balcony", "Water Heater@20m"],
  "autoOffMinutes": 60,
  "alwaysOnDevices": ["Bathroom", "Kitchen"],
  "overloadCutDevices": ["Water Heater@2800W@10s"],
  "syncDeletedDevices": true,
  "autoDiscoverIps": true,
  "lanTimeoutMs": 1500
}
```

### Key Configuration Options

| Option | Tier | Default | Description |
| :--- | :--- | :--- | :--- |
| `username` / `password` | Free | `""` | Optional eWeLink Cloud credentials for initial LAN-key sync & remote fallback. Omit for pure local registry or Sonoff DIY Mode. |
| `homes` | Free | `[]` | Optional eWeLink Home/Family names or IDs to sync (empty syncs all homes). |
| `diyMode` | Free | `true` | Auto-discovers and controls local Sonoff DIY Mode jumpers over port `8081` without Cloud login. |
| `enableMatter` | Free | `true` | Publishes devices natively to Homebridge v2.5+ Matter bridges (`supports-matter`) when Matter is enabled on the bridge. |
| `deviceOverrides` | Free | `{}` | Map device/channel names or IDs to `"light"`, `"outlet"`, `"fan"`, `"valve"`, `"garage"`, `"lock"`, or `{ "role": "blind", "travelSeconds": 20 }`. |
| `licenseKey` | Pro | `""` | Optional `REACH-PRO-...` or 14-day free `REACH-TRIAL-...` key (activate in 1 click inside the Homebridge Custom UI). |
| `frigateMotionRules` | Pro | `[]` | Real-time Frigate NVR object-movement lighting rules (`camera`, `devices`, `objects`, `timeoutMinutes`, `manualOffCooldownSeconds`, `tvGuard`). |
| `overloadCutDevices` | Pro | `[]` | Thermal/Watt safety auto-cut rules (e.g. `"Water Heater@2800W@10s"`). |
| `autoOffDevices` | Pro | `[]` | Per-switch or per-channel countdown rules (`"Balcony"`, `"Water Heater@20m"`). |
| `alwaysOnDevices` | Pro | `[]` | Critical circuits locked permanently `ON` with automatic external-OFF restoration. |

---

## What's New in `v1.1.0`

- **Free Core + 14-Day Instant Reach Pro Trial:** Local LAN + Cloud + DIY + HAP + Matter switching is now **100% free without a license key**, with zero external requests when `licenseKey` is empty. Optional Reach Pro is now `$1.99/month` or `$12/year` with a 1-click 14-day hardware-bound trial in the UI.
- **Zero-Tracking Privacy Guarantee:** Stripped all diagnostic/account metadata from license checks — `syncLicense` sends strictly `{ action, licenseKey, bridgeId, version }`.
- **Native Homebridge 2.5+ Matter 1.3 + Energy (`supports-matter`):** Full Matter bridge support with `ElectricalPowerMeasurement` (`mW`/`mV`/`mA`) and throttled `ElectricalEnergyMeasurement` (`mWh`).
- **100+ UIID Catalog, DIY Mode, `R5`/`S-Mate` Remotes & Accessory Simulations:** Added dimmers, CCT/RGB bulbs, `iFan03`/`04`, `DUALR3` motors & calibrated 2-channel blinds, thermostats, Zigbee sensors, `R5`/`S-Mate` scene buttons, and Watt overload safety cut-off.
- **Tabbed Devices, Wi-Fi `RSSI` & Quick Rules UI:** Inspect live `dBm` signal quality, LAN latency/packet loss, live Watt draw, 1-click `Ping LAN`, visual device-role / timer editors, and secret-redacted `Download Diagnostics`.
- **Node 22 / 24 / 26 LTS Support:** Tested across Node `^22.12.0 || ^24.0.0 || ^26.0.0` and Homebridge `1.8.x` & `2.5.x`.

---

## Privacy & Optional Reach Pro (`$1.99/mo` or `$12/yr`)

- **Free Forever Core:** Local LAN, Cloud fallback, DIY Mode, HomeKit HAP, Matter 1.3, and device simulations never require a subscription or account on `egphp.com`.
- **Zero Telemetry:** No analytics, device names, IPs, eWeLink emails, or switching history are ever uploaded anywhere.
- **Optional Reach Pro:** Start a **14-day free trial** directly in the Homebridge UI (no card required), or subscribe for [$1.99/month](https://egphp.com/account/checkout.php?plan=ewelink-reach-pro) or [$12/year (-50%)](https://egphp.com/account/checkout.php?plan=ewelink-reach-pro-year). Offline Ed25519 grants keep working during internet outages, and cancelling auto-renewal keeps Pro active through your paid period without ever touching your Apple Home accessories.

---

## Support & Companion Integrations

- **Scrypted NVR Companion Plugin:** [`@ewelink-reach/scrypted`](https://github.com/egphp/scrypted-ewelink-reach)
- **Manage Reach Pro Keys:** [egphp.com/account](https://egphp.com/account/services.php)
- **Bug Reports & Feature Requests:** [GitHub Issues](https://github.com/egphp/homebridge-ewelink-reach/issues)

---

## License

MIT © [EGPHP](https://egphp.com)
