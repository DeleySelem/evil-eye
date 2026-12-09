#!/usr/bin/env python3
"""
Wi-Fi + BLE scan logger for Termux (unrooted).
"""
import json, os, subprocess, time                                           from datetime import datetime

LOG = "scan.log"
INTERVAL = 1.0
TIMEOUT_WIFI = 20
TIMEOUT_BLE  = 15
MAX_BLE_FAILS = 3

def quality(rssi):
    return max(0.0, min(100.0, 2.0 * (rssi + 100)))

def scan_wifi():
    try:
        out = subprocess.check_output(
            ["termux-wifi-scaninfo"], stderr=subprocess.PIPE,
            text=True, timeout=TIMEOUT_WIFI)
    except FileNotFoundError:
        print("[warn] termux-wifi-scaninfo missing: pkg install termux-api")
        return []
    except subprocess.TimeoutExpired:
        return []
    except subprocess.CalledProcessError as e:
        print(f"[warn] wifi scan: {e.stderr.strip()[:100]}")
        return []
    if not out.strip(): return []
    try: return json.loads(out)
    except json.JSONDecodeError: return []

def scan_ble():
    try:
        out = subprocess.check_output(
            ["termux-bluetooth-scaninfo"], stderr=subprocess.PIPE,
            text=True, timeout=TIMEOUT_BLE)
    except FileNotFoundError:
        return None
    except subprocess.TimeoutExpired:
        return []
    except subprocess.CalledProcessError:
        return []
    if not out.strip(): return []
    try: data = json.loads(out)
    except json.JSONDecodeError: return []
    if isinstance(data, dict) and "devices" in data: return data["devices"]
    if isinstance(data, list): return data
    return []

def write_ap(f, ts, ap, kind):
    if not isinstance(ap, dict): return
    rssi = ap.get("rssi", -100)
    name = ap.get("ssid") or ap.get("name") or "<hidden>"
    bssid = (ap.get("bssid") or ap.get("mac") or "").upper()
    freq = ap.get("frequency", 0)
    f.write(f"Type: {kind}\n")
    f.write(f"Network: {name}\n")
    f.write(f"Timestamp: {ts}\n")
    f.write(f"Signal Strength: {rssi} dBm\n")
    f.write(f"Signal Quality: {quality(rssi):.1f}%\n")
    f.write(f"BSSID: {bssid}\n")
    f.write(f"Frequency: {freq} MHz\n\n")

def main():
    if os.path.exists(LOG):
        try:
            old = LOG + ".old"
            if os.path.exists(old): os.remove(old)
            os.replace(LOG, old)
            print(f"Rotated old {LOG} -> {old}")
        except Exception as e:
            print(f"[warn] rotate: {e}")
    with open(LOG, "w", encoding="utf-8") as f:
        f.write("")
    print(f"Fresh {LOG} created — logging to {LOG}")

    ble_available = True
    ble_fail = 0
    first = True

    while True:
        try:
            ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")
            aps = scan_wifi()
            bles = []
            if ble_available:
                result = scan_ble()
                if result is None:
                    ble_available = False
                    print("[warn] termux-bluetooth-scaninfo not installed — WiFi only")
                else:
                    bles = result
                    if not bles:
                        ble_fail += 1
                        if ble_fail >= MAX_BLE_FAILS:
                            ble_available = False
                            print("[warn] BLE returned empty too often — disabling BLE")
                    else:
                        ble_fail = 0

            if first:
                print(f"Scan: WiFi={len(aps)} BLE={len(bles)}")
                first = False

            if aps or bles:
                with open(LOG, "a", encoding="utf-8") as f:
                    for ap in aps: write_ap(f, ts, ap, "WiFi")
                    for ble in bles: write_ap(f, ts, ble, "BLE")
        except Exception as e:
            print(f"[err] {e}")
        time.sleep(INTERVAL)

if __name__ == "__main__":
    main()