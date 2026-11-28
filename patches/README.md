# Fork patches

Applied on top of an upstream release tag by `.github/workflows/build-display-fw.yml`
(display firmware only). Files are named `<name>-<tag>.patch`; the build applies
every patch for the chosen base. **The base must match the controller's version**
(display<->controller protocol: v1.9.0 = 5, v1.10.0 = 16), or the display shows
"Version mismatch".

- `display-wifi-ap-retry-*.patch` — boot WiFi wait 10 s -> 20 s; if it still times
  out, keep the AP+STA fallback retrying the saved network every 30 s (only while
  idle, with nobody on the setup AP and no wizard scan running); once connected,
  drop the AP and continue as normal.
- `display-ble-scale-task-*.patch` — run the BLE scale plugin on its own FreeRTOS
  task instead of the main loop. Connecting to / losing a scale does blocking
  NimBLE work (connect, GATT discovery, up to tens of seconds) that used to freeze
  the main loop, so the app got no status updates. The scale pointer is now a
  shared_ptr swapped under a mutex so other tasks read a stable snapshot.
- `display-zz-diag-log-*.patch` — always-on diagnostic log (48 KB ring in PSRAM)
  readable at `GET /api/diag/log`: WiFi disconnect reasons / IP, web socket
  clients, controller link, coex changes, scale connect/disconnect timings,
  main-loop gaps and any plugin/comms step taking >= 150 ms, plus a 10 s
  heartbeat (RSSI, heap, loop max). Applied last (zz) since it touches files the
  other patches change.
