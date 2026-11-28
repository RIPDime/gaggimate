# Fork patches

Applied on top of an upstream release tag by `.github/workflows/build-display-fw.yml`
(display firmware only), in file-name order. Files are named
`display-<NN>-<name>-<tag>.patch`; the build applies every patch for the chosen
base. **The base must match the controller's version** (display<->controller
protocol: v1.9.0 = 5, v1.10.0 = 16), or the display shows "Version mismatch".

- `10-ble-scale-task` — run the BLE scale plugin on its own FreeRTOS task instead
  of the main loop (blocking NimBLE connect/discovery no longer freezes status
  updates). The scale is a shared_ptr swapped under a mutex.
- `20-wifi-ap-retry` — boot WiFi wait 10 s -> 20 s; in AP fallback keep retrying
  the home network instead of staying on the AP until the next power cycle.
- `30-diag-log` — always-on diagnostic log (48 KB PSRAM ring) at
  `GET /api/diag/log`: WiFi/ws/controller-link/coex/scale events, main-loop gaps,
  slow plugins, 10 s heartbeat.
- `40-always-on-ap` — keep the "GaggiMate" AP (4.4.4.1) up next to the
  home-network station so the tablet at the machine connects directly. Home link
  retries stay on the known channel/BSSID so the AP never hops channels.
  (`WIFI_ALWAYS_ON_AP` in constants.h.)
- `50-early-ap` — remember the home channel/BSSID in NVS ("forkwifi") and on boot
  start the AP first on that channel, then join the home network pinned to it
  (no scan; full scan only if that fails). Boot-fallback retries also stay on the
  known channel (scan at most every 5 min). The tablet gets its AP back a few
  seconds after power-on.
- `display-wifi-ap-retry-v1.9.0.patch` — old v1.9.0 build, kept for reference.
