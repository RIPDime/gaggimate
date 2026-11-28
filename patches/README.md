# Fork patches

Applied on top of upstream `v1.9.0` by `.github/workflows/build-display-fw.yml`
(display firmware only; the controller stays on stock v1.9.0).

- `display-wifi-ap-retry.patch` — boot WiFi wait 10 s -> 20 s; if it still times
  out, run AP+STA and retry the saved network every 30 s (only while idle and with
  nobody on the setup AP); once connected, drop the AP and continue as normal.
