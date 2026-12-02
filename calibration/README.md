# QuietSpace Microphone Calibration Utility

Library Admins open **Settings → Microphone Calibration → Open Microphone Calibration** on the deployed site. **Raspberry Pi Mode** uses a registered Pi and a pairing token printed on it. **Laptop Mode — Testing Only** is available when the Express app runs outside production. It uses the browser microphone and keeps temporary results in memory. With `NODE_ENV=production`, the calibration page offers Pi Mode only and denies browser microphone access through its Permissions Policy. Only Pi Mode can approve, save, and export configurations. Approved Pi calibrations can update the shared monitoring thresholds through the separate **Apply to QuietSpace** action.

## Deploy the relay

After deployment is approved, place the reviewed revision in the existing Azure backend checkout using the normal Git deployment process. Keep the existing production environment and PM2 configuration. On Azure, from `/home/azureuser/QuietSpace-Production`, after the reviewed commit is available on the production branch:

```sh
cd /home/azureuser/QuietSpace-Production
git pull --ff-only origin quietspace-production
npm run migrate
pm2 restart quietspace
pm2 status quietspace
curl -fsS -o /dev/null https://quietspace.northcentralus.cloudapp.azure.com/
```

The additive migration creates `calibration_credentials`, keyed to existing `room_devices`. It preserves room device keys, room sessions, monitoring flags, and application records. The relay uses the existing HTTPS NGINX site and the existing single PM2 process. It uses short outbound HTTPS long polls. Keep the app on a single Node process while relay state is in memory. An app restart drops active calibration sessions.

## Provision one Pi

Find the intended registered device using the operator's existing authorized MySQL session on Azure. Use the **device ID** from this query, not the room ID or the public room number.

```sql
SELECT d.id AS device_id, d.name, r.room_name
FROM room_devices d JOIN rooms r ON r.id=d.room_id
WHERE d.enabled=TRUE ORDER BY r.room_name,d.id;
```

On Azure, from the application checkout:

```sh
node scripts/provision-calibration.js issue DEVICE_ID "$HOME/quietspace-calibration.credential"
```

Replace `DEVICE_ID`. The script writes the credential directly to a new mode-0600 file and stores its hash in MySQL. Transfer it privately to the Pi's calibration operator account at `~/.config/quietspace-calibration/credential` (mode 0600). If using your laptop as the transfer host, run the following there with the real Pi SSH target. Remove the temporary copies after verifying the transfer.

```sh
export PI_SSH='YOUR_PI_USER@YOUR_PI_HOST'
(
  set -eu
  umask 077
  private_dir=$(mktemp -d)
  trap 'rm -f "$private_dir/credential"; rmdir "$private_dir"' EXIT
  scp -i "$HOME/Downloads/quietspace-server_key.pem" \
    azureuser@157.55.163.23:quietspace-calibration.credential "$private_dir/credential"
  ssh "$PI_SSH" 'mkdir -p -m 700 ~/.config/quietspace-calibration'
  ssh "$PI_SSH" 'umask 077; set -C; cat > ~/.config/quietspace-calibration/credential' < "$private_dir/credential"
  ssh -i "$HOME/Downloads/quietspace-server_key.pem" azureuser@157.55.163.23 \
    'rm ~/quietspace-calibration.credential'
)
```

Use SSH only to install the files if needed. Admins use the Azure webpage during calibration and need no SSH tunnel. Revoke a credential on Azure with `node scripts/provision-calibration.js revoke DEVICE_ID`. To rotate, revoke it and provision a fresh one. A room device key or Chromium cookie cannot authenticate the calibration agent.

## Start calibration on the Pi

From the root of the reviewed checkout on your laptop, copy only the committed calibration files:

```sh
git archive HEAD calibration | ssh "$PI_SSH" 'mkdir -p ~/quietspace-calibration && tar -xf - -C ~/quietspace-calibration'
```

On Raspberry Pi OS with Python 3.9+ and the USB microphone connected, run from the directory containing `calibration/`:

```sh
cd ~/quietspace-calibration
sudo apt-get install python3-venv libportaudio2
python3 -m venv calibration/.venv
calibration/.venv/bin/pip install -r calibration/requirements-pi.txt
calibration/.venv/bin/python calibration/audio/raspberry-pi.py \
  --azure-origin https://quietspace.northcentralus.cloudapp.azure.com \
  --credential-file "$HOME/.config/quietspace-calibration/credential"
```

Run interactively. The service opens outbound HTTPS, confirms its assigned room/device with Azure, and displays the two-minute, one-use token on the controlling terminal. On Azure, sign in as a Library Admin, open the calibration page, refresh the device list if necessary, pick the corresponding room/device, and paste the current token. Click **Connect to Pi**, select the USB microphone, and record quiet, moderate, and loud samples. Use **Disconnect Pi** when finished.

The relay forwards numerical measurements and results. Audio buffers stay on the Pi. If the browser disappears, its data requests stop renewing the capture watchdog. Logout closes the paired session immediately on Azure. Agent disconnection, credential revocation, pairing expiry, and backend restart end the corresponding connection or session and require a new pairing. Approved configurations remain on the Pi. If Chromium already owns the USB input and PortAudio reports it busy, pause that room using the existing admin controls, calibrate, then restore monitoring.

The standalone Pi service also remains available for local diagnostics by running the launcher without relay options. It binds its HTTP API to loopback and uses its separate local access token.

## Measurement definition and comparison with existing code

The relay uses the existing calibration measurement scale and leaves the room display capture path and threshold defaults in place.

Browser calibration uses the same explicit arithmetic:

1. `getUserMedia`, AudioContext/analyser, 2,048 byte time-domain samples.
2. Each byte becomes `(byte - 128) / 128`.
3. `RMS = sqrt(sum(sample²) / N)`.
4. `instantaneous level = floor(RMS * 500 + 0.5)` (equivalent to JavaScript `Math.round` for these nonnegative readings).
5. Timestamp each level, retain observations at most 3,000ms old, and compute `floor(mean(levels) + 0.5)`.
6. Emit one processed observation approximately every 1,000ms, containing both the latest instantaneous level and smoothed level.

There is **no division by five, division by 100, decibel conversion or extra normalization**. The UI displays values such as 8, 15 and 22. The scale is relative QuietSpace noise level, not dB. The graph axis automatically fits observed levels and selected thresholds; its meter is a visualization of the mathematical 0–500 range, not an additional transformation of stored/displayed readings.

Pi calibration captures float32 mono blocks of 2,048 samples at the selected input's reported default rate. It explicitly quantizes each bounded float sample using `clip(floor(sample * 128 + 128), 0, 255)`, then applies the **same byte-based RMS ×500 and rounded sliding-mean definitions**. This makes the calibration scale explicitly comparable to the browser's byte path instead of silently using a different float-only RMS implementation. Audio buffers exist only while computing readings and are discarded; no raw recording is retained.

**Differences that remain:** browser polling follows animation frames; Python reads hardware blocks, so the number of observations contributing to a window differs. Browser capture requests `audio: true`, as production does, leaving hardware/browser gain, echo cancellation, noise suppression and resampling to the platform. Pi PortAudio capture does not reproduce those browser processing choices. Actual browser byte conversion may differ slightly from explicit Pi quantization. These modes therefore share a mathematical scale/definition but are **not guaranteed to produce identical measurements from the same sound**. Use the actual deployment USB microphone, device gain, placement and capture implementation for real calibration; repeat after hardware/gain changes.

Existing `sound.py` is a separate optional probe: it captures 0.5 seconds at 44,100Hz, calculates unquantized float `sqrt(mean(recording²)) * 500`, uses Python `round`, prints the value and has no sliding window or upload. Production browser thresholds default to 10/17, with a 14-second yellow hold and two-minute red countdown. Calibration does not import/change those timers or trigger incidents.

## Workflow and statistics

Record quiet baseline, moderate conversation and excessive noise as separate labeled 30–60 second tests. The app never starts capture on load. Stop may finish a test early; Retry replaces that condition's samples. Reset Test removes that condition; Reset All clears transient samples and suggestions while retaining previously approved Pi configuration history.

Only full three-second windows contribute to recommendations. A processing gap over 500ms or non-increasing time resets the calibration window and warm-up, excluding incomplete windows after interruption. This conservative calibration-only guard is not a production change. A hardware disconnect/input overflow marks the recording interrupted; interrupted recordings cannot train the recommendation. The Pi watchdog stops capture after eight seconds without controller requests. Browser leaving sends a best-effort reset and releases its own microphone; watchdog shutdown remains the fallback if the connection disappears.

The graph shows the last 30 seconds of emitted instantaneous/smoothed readings, breaks across missing observations, and overlays editable yellow/red boundaries. Live classification uses current thresholds (`value < yellow`: green; otherwise `value < red`: yellow; otherwise red). It is explicitly independent of incident timers. Live-test recordings are excluded from calibration by default; stop releases the input. There is no optional timer simulation or pause button: pausing/restarting should create a new window/test, not imply continuous capture.

Each session displays ready-reading mean, minimum, maximum, median, interpolated 5th/95th percentiles, population standard deviation, count and actual elapsed duration. Full statistics are expandable below the table. Session edit controls can change labels, split at an elapsed second, or exclude/include an observation segment. Splits preserve real observations and their original readiness flags; a later segment's first smoothed reading may include acoustic context from immediately before its split boundary. Splitting does not fabricate samples or restart a physical recording.

## Threshold recommendation and manual review

At least 10 valid full-window smoothed readings per condition are required (normally record 30–60 seconds). All included **completed** sessions are grouped by their quiet/moderate/loud label. No sample is generated to fill gaps or missing categories.

The pure JavaScript algorithm exhaustively evaluates integer `0 <= yellow < red <= 500` pairs. Score is **balanced accuracy**: the arithmetic mean of the three per-condition correct-classification fractions. Each category has one-third weight regardless of its reading count. Ties favor thresholds closest to the midpoint of adjacent category medians, then lower yellow/red values. The UI reports per-category correct, incorrect and total counts plus accuracy for the current manual thresholds.

Warnings flag overlapping quiet/moderate and moderate/loud central distributions (95th percentile of the lower category meets/exceeds the 5th of the next), non-increasing category medians and balanced accuracy below 80%. Repeat ambiguous recordings rather than treating the result as guaranteed. These are **training-set measurements**, not independent validation or an acoustic standard. Confirm with representative additional tests and real-world conditions.

Numeric inputs and sliders are synchronized. Invalid, fractional, negative or reversed thresholds are rejected. Changing thresholds updates accuracy, target classification and graph boundaries, and invalidates any current approval. Restore Suggested restores the generated pair. **Test Adjusted Thresholds** opens a separate excluded live test; it does not activate QuietSpace state timers.

## Save, export and restore

Only the actual Pi service can persist results. It has no API accepting uploaded measurement arrays. Approval uses its own captured numerical sessions, rechecks the current recording revision, strict threshold ordering and sufficient included data, computes balanced scores again, and requires acknowledgement for ambiguous data. Click **Approve & Save Thresholds** and confirm the exact values. This explicit confirmation also acknowledges the displayed overlap/accuracy limitations.

Approved JSON files are atomically saved under `calibration/config/` by default, with private directory/file permissions, unique version IDs, no raw audio, no credentials and no database writes. They contain:

- `schemaVersion: 1`, `measurementScale: "quietspace-rms-x500"`
- approved integer `yellowThreshold`, `redThreshold`
- `smoothingWindowSeconds: 3`, `evaluationIntervalSeconds: 1`
- `source: "raspberry-pi-calibration"`
- UTC `calibratedAt`, microphone identities, implementation/configuration versions
- `scope: "shared-all-three-pis"`, measured classification summary and optional `restoredFrom`.

**Export Approved JSON** retrieves the approved server version and downloads it. It cannot export temporary Laptop results or an unsaved manual preview. Previous approved versions remain available; **Restore Selected Version** asks for confirmation and saves a new approved copy linked to the earlier version. It never deletes history. Measurement edits/capture invalidate the current export approval; historical approved files remain separately accessible to authorized Pi operators.

Saving, exporting, and restoring never update QuietSpace settings automatically. From a paired Pi session in the Azure interface, click **Apply to QuietSpace** and confirm the exact yellow and red values. Express reloads the approved version from the paired Pi and updates only the shared threshold pair. Both Settings and calibration use whole-number thresholds with `0 <= yellow < red <= 500`. All monitored rooms receive the shared pair on subsequent device configuration checks.

## Tests

From the repository root:

```sh
node --test calibration/tests/*.test.js
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s calibration/tests -p 'test_*.py'
RUN_CALIBRATION_BROWSER=1 npm run test:integration
```

For real Chrome UI checks (Google Chrome installed at the existing project's default macOS path, or set `CHROME_PATH`), start the standalone service above or a static calibration server, then:

```sh
node calibration/tests/browser.js http://127.0.0.1:8765
```

Tests use synthetic labeled numerical data exclusively in test fixtures and temporary configuration directories. They verify RMS/scaling, warm-up/gaps, statistics, balanced scoring and overlap, invalid/manual thresholds, capture cleanup and errors, authenticated HTTP controls, Laptop write rejection, server approval/export/version restore, mode clearing, frontend workflow and responsive screenshots at 1440/768/390px. Browser test artifacts are ignored in `calibration/tests/artifacts/`.

**Physical Pi/USB capture has not been validated here.** Check input selection, unplug/overflow handling, host audio dependencies, sustained timestamps, USB microphone gain, reconnect behavior, representative sessions, actual saved/exported results and SSH access on the real Pi. Do not use synthetic fixture configurations for deployment.

## Files and existing application protection

Everything for this feature is inside `calibration/`: HTML/CSS/controller, pure analysis module, browser adapter, Pi Python launcher/service, dependency list, ignored configuration directory, tests and this README. No existing QuietSpace file, database schema, authentication flow, navigation, device kill switch, thresholds, timer, dashboard or backend API was intentionally changed. The Azure route serves the interface and relay. The microphone service runs on the Pi.

Validation completed locally: **9 calibration math/audio checks, 4 Python/service checks, the Chrome workflow/responsive suite, and all 20 existing QuietSpace unit checks passed.** Chrome measurement fixtures are explicitly synthetic; microphone cleanup/failure tests use controlled adapter stubs. These results do not certify physical Pi audio behavior. Screenshots are in the ignored calibration test-artifacts directory. No production records, settings or configurations were created.

Created-file manifest (all paths relative to this directory):

- `index.html`, `calibration.css`, `calibration.js`, `analysis.js`
- `audio/laptop.js`, `audio/pi_service.py`, `audio/raspberry-pi.py`
- `requirements-pi.txt`, `.gitignore`, `config/.gitkeep`, `README.md`
- `tests/analysis.test.js`, `tests/laptop.test.js`, `tests/test_service.py`, `tests/browser.js`

### Remember a calibration Pi

On the Azure calibration page, sign in as a Library Admin, select the Pi and
enter its fresh pairing token. Check **Remember This Device for my Admin
account** before connecting. On later visits, select it under **Remembered
devices** and choose **Reconnect to remembered Pi**. If it is offline, start
its calibration service and retry. This uses the existing Pi agent protocol.

Choose **Forget remembered Pi** to remove your account’s grant and end your
calibration session on that Pi. Other Admins manage their own grants. Revoking
the Pi’s calibration credential removes all grants for that credential. A
different credential or room assignment requires a new manual pairing.
Remembering a Pi stores only a server-side grant bound to your account, the Pi’s
calibration credential hash and its room. It does not save tokens in the browser
or turn on microphone capture when you reconnect.

Deploy the additive table in `scripts/migrate-calibration-trust.js` before
using these controls. It is included in `npm run migrate`; where the application
account cannot run DDL, use an authorized database administrator to apply only
this migration to an already migrated deployment. No Pi update is needed.
