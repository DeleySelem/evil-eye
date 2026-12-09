# Evil Eye — Wi-Fi / BLE RF Tomography & Sensor Bridge

**Evil Eye** is a browser-based 3D RF tomography, holographic interference, and multi-modal tracking visualizer paired with Python backend scripts for **Android Termux**. It ingests Wi-Fi and BLE scan logs, GNSS/LEO satellite ephemerides (via Yuma almanacs and SGP4 TLEs), cellular tower info, and device orientation/location sensors to reconstruct 3D signal fields, sinograms, XY Z-slices, and moving target tracks.

---

## Architecture & Project Files

| File | Role |
| :--- | :--- |
| `ee.html` | Main UI layout, 3D canvas (`#c3d`), sinogram (`#cSino`), XY Z-slice (`#cSlice`), tactical overlays, and control drawers. |
| `config.js` | Global configuration (`CFG`), shared `state`, coordinate/projection helpers, FFT, and Ram-Lak filter. |
| `kalman.js` | 2D/4D Kalman filters (`KFPhone`, `KFAP`) for phone and access-point tracking. |
| `physics.js` | Free-space path loss (FSPL), RSSI distance/error estimates, wall attenuation, Fresnel radius, PLE fitting, and LEO slant range. |
| `data.js` | Scan log parser (`scan.log`), satellite/sensor/cell polling (`:8765`), satellite map tiles, AP localization, and target fusion. |
| `tomography.js` | Ray tracing, sinogram generation, Filtered Back Projection (FBP), 3D SIRT reconstruction, holographic field, and motion/structure analysis. |
| `render.js` | Rendering loop, 3D/2D canvas drawing, scale bar, sinogram drawer, tactical log/threat overlay, and UI controls. |
| `satserver.py` | Python HTTP bridge on port `8765` serving GNSS (Yuma), LEO/Starlink (SGP4), cell tower info, location, and sensor heading. |
| `logger.py` | Python scanner loop calling Termux:API commands (`termux-wifi-scaninfo`, `termux-bluetooth-scaninfo`) and writing `scan.log`. |

---

## Android Termux Dependencies & Installation

### 1. Install the Termux & Termux:API Apps
1. Install **Termux** and **Termux:API** from a matching distribution source (such as F-Droid; avoid mixing Play Store and F-Droid builds).
2. Grant **Location**, **Nearby devices / Bluetooth**, **Sensors**, and **Phone/Telephony** permissions to **Termux:API** (and **Location** to **Termux** if needed) in Android Settings.
3. For Wi-Fi scanning on modern Android versions, ensure **Location Services (GPS)** is enabled on the device.

### 2. Update Termux & Install System Packages
Open **Termux** and run:

```bash
pkg update && pkg upgrade -y
pkg install -y python termux-api
```


​Note: termux-api provides the CLI binaries used by logger.py and satserver.py (termux-wifi-scaninfo, termux-bluetooth-scaninfo, termux-location, termux-sensor, and termux-telephony-cellinfo).
​3. Install Python Packages
​Install sgp4 so satserver.py can propagate LEO/Starlink TLE orbits:

```bash
pip install --upgrade pip
pip install sgp4
```

(Optional) If you run gpsd locally and want satserver.py to read from it, you can also install the Python gps bindings if available in your environment, though termux-location is used automatically as a fallback.
​4. Place Project Files in a Working Directory
​Copy all project files (ee.html, config.js, kalman.js, physics.js, data.js, tomography.js, render.js, satserver.py, logger.py) into the same directory in Termux, for example:

```bash
mkdir -p ~/evil-eye
cd ~/evil-eye
# Place all .html, .js, and .py files here
```

## Running the backend

​Run the three components from ~/evil-eye:

```bash
bash run
```

## Running the frontend in browser: 

```text
localhost:8000/ee.html
```

(If geolocation in the browser is restricted over plain http://, you can optionally pass coordinates in the query string, e.g. http://127.0.0.1:8000/ee.html?lat=52.0&lon=4.3.)
​Troubleshooting
​termux-wifi-scaninfo missing: pkg install termux-api: Ensure termux-api is installed in Termux and the Termux:API Android app is installed with location permissions granted.
​Empty Wi-Fi scans: Turn on Android Location/GPS and verify termux-wifi-scaninfo returns JSON from the command line.
​BLE disabled after repeated empty scans: logger.py automatically disables BLE polling after MAX_BLE_FAILS (3) empty scans; ensure Bluetooth is enabled and Nearby Devices permission is granted if you want BLE scanning.
​LEO satellites empty: Confirm pip install sgp4 succeeded and the device has network access to download TLEs (starlink.txt) and Yuma almanacs (current.alm).
​Server unreachable banner in UI: Confirm satserver.py is running on port 8765 and reachable from the browser's hostname.