#!/usr/bin/env python3
"""
GNSS + LEO satellite + sensor + cell-tower bridge for WiFi RF tomography.
"""
import json, math, os, re, socket, subprocess, threading, time, traceback
from http.server import HTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs
from urllib.request import urlopen, Request
from urllib.error import HTTPError

try:
    from sgp4.api import Satrec, jday
    SGP4 = True
except ImportError:
    SGP4 = False
    print("[WARN] sgp4 not installed — LEO empty. pip install sgp4")

GPS_ALM_URL  = "https://celestrak.org/GPS/almanac/Yuma/almanac.yuma.txt"
GPS_ALM_FILE = "current.alm"
TLE_FILE     = "starlink.txt"
TLE_SOURCES = [
    ("celestrak",   "https://celestrak.org/NORAD/elements/gp.php?GROUP=starlink&FORMAT=tle"),
    ("huggingface", "https://huggingface.co/datasets/juliensimon/starlink-tle-latest/resolve/main/starlink.tle"),
]
GPS_EPOCH   = 315964800
EARTH_R     = 6371000.0
OMEGA_EARTH = 7.2921150e-5
STARLINK_HZ = 11.325e9
GPS_ALM_MAX_AGE   = 86400
TLE_MAX_AGE       = 6 * 3600
C = 299792458.0
_CELESTRAK_UAS = [
    "wifitom/1.0 (termux gnss client; contact: you@example.com)",
    "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 wifitom/1.0",
]

def log(msg): print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)
def file_age(p):
    try: return time.time() - os.path.getmtime(p)
    except FileNotFoundError: return 1e9
def clamp(v, a, b): return max(a, min(b, v))

# ---------------- Sensors ----------------
_sensor = {"heading": 0.0, "pitch": 0.0, "roll": 0.0,
           "name": None, "ts": 0.0, "available": [], "ok": False}
_sensor_lock = threading.Lock()
SENSOR_CANDIDATES = [
    ("Device Orientataion", "euler"),
    ("Device Orientation", "euler"),
    ("Samsung Orientation Sensor", "euler"),
    ("Samsung GeoMagnetic Rotation Vector Sensor", "quat"),
    ("Rotation Vector Sensor", "quat"),
    ("MXG4300S Magnetometer", "mag"),
]

def _list_sensors():
    try:
        out = subprocess.check_output(["termux-sensor", "-l"], timeout=5, text=True, stderr=subprocess.DEVNULL)
        return json.loads(out).get("sensors", [])
    except Exception: return []

def _quat_to_euler(qx, qy, qz, qw):
    heading = math.degrees(math.atan2(2 * (qx * qy + qw * qz), qw * qw + qx * qx - qy * qy - qz * qz))
    sinp = 2 * (qw * qy - qz * qx)
    pitch = math.degrees(math.asin(clamp(sinp, -1.0, 1.0)))
    roll = math.degrees(math.atan2(2 * (qw * qx + qy * qz), 1 - 2 * (qx * qx + qy * qy)))
    return (heading + 360) % 360, pitch, roll

def sensor_thread():
    global _sensor
    while True:
        listing = _list_sensors()
        with _sensor_lock: _sensor["available"] = listing
        if not listing:
            log("sensor: termux-sensor not available")
            time.sleep(30); continue
        chosen, kind = None, None
        for n, k in SENSOR_CANDIDATES:
            if n in listing: chosen, kind = n, k; break
        if chosen is None:
            log("sensor: no suitable heading sensor"); time.sleep(30); continue
        log(f"sensor: using '{chosen}' ({kind})")
        fails = 0
        while True:
            try:
                out = subprocess.check_output(["termux-sensor", "-s", chosen, "-n", "1"], timeout=3, text=True, stderr=subprocess.DEVNULL)
                data = json.loads(out)
                if chosen not in data:
                    fails += 1
                    if fails > 15: break
                    time.sleep(0.5); continue
                vals = data[chosen].get("values", [])
                if not vals: time.sleep(0.3); continue
                fails = 0
                with _sensor_lock:
                    _sensor["name"] = chosen
                    _sensor["ts"] = time.time()
                    _sensor["ok"] = True
                    if kind == "quat" and len(vals) >= 4:
                        h, p, r = _quat_to_euler(float(vals[0]), float(vals[1]), float(vals[2]), float(vals[3]))
                        _sensor["heading"], _sensor["pitch"], _sensor["roll"] = h, p, r
                    elif kind == "euler" and len(vals) >= 3:
                        _sensor["heading"] = (float(vals[0]) + 360) % 360
                        _sensor["pitch"] = float(vals[1])
                        _sensor["roll"] = float(vals[2])
                    elif kind == "mag" and len(vals) >= 3:
                        mx, my = float(vals[0]), float(vals[1])
                        h = math.degrees(math.atan2(-my, mx))
                        _sensor["heading"] = (h + 360) % 360
            except subprocess.TimeoutExpired: pass
            except Exception as e:
                log(f"sensor: {e}"); break
            time.sleep(0.25)

def get_sensor():
    with _sensor_lock:
        return {
            "heading_deg": _sensor["heading"],
            "pitch_deg": _sensor["pitch"],
            "roll_deg": _sensor["roll"],
            "sensor": _sensor["name"],
            "sensor_ok": _sensor["ok"],
            "sensor_ts": int(_sensor["ts"] * 1000),
            "sensors_available": list(_sensor["available"]),
        }

# ---------------- Cell towers ----------------
_cells = {"data": [], "ts": 0.0, "available": None}
_cells_lock = threading.Lock()

def _try_cellinfo():
    try:
        out = subprocess.check_output(["termux-telephony-cellinfo"], timeout=5, text=True, stderr=subprocess.DEVNULL)
        return json.loads(out)
    except Exception:
        return None

def cell_thread():
    global _cells
    while True:
        raw = _try_cellinfo()
        if raw is None:
            with _cells_lock: _cells["available"] = False
            time.sleep(60); continue
        try:
            registered = raw.get("registered", []) if isinstance(raw, dict) else []
            neighbors = raw.get("neighboring", []) if isinstance(raw, dict) else []
            towers = []
            for c in registered + neighbors:
                if not isinstance(c, dict): continue
                towers.append({
                    "type": c.get("type"),
                    "mcc": c.get("mcc"), "mnc": c.get("mnc"),
                    "lac": c.get("lac"), "cid": c.get("cid"),
                    "pci": c.get("pci"), "tac": c.get("tac"),
                    "arfcn": c.get("arfcn"),
                    "rssi": c.get("rssi"),
                    "registered": c in registered
                })
            with _cells_lock:
                _cells["data"] = towers
                _cells["ts"] = time.time()
                _cells["available"] = True
        except Exception as e:
            log(f"cell: {e}")
        time.sleep(20)

def get_cells():
    with _cells_lock:
        return list(_cells["data"])

# ---------------- Network helpers ----------------
def _is_valid_tle(text):
    if not text or len(text) < 200: return False
    lines = text.splitlines()
    n1 = sum(1 for l in lines if l.lstrip().startswith("1 "))
    n2 = sum(1 for l in lines if l.lstrip().startswith("2 "))
    return n1 >= 10 and n2 >= 10

def _looks_like_html(text):
    h = text[:400].lower()
    return ("<html" in h or "<!doctype html" in h or "forbidden" in h)

def _fetch(url, retries=2):
    for a in range(retries):
        ua = _CELESTRAK_UAS[a % len(_CELESTRAK_UAS)]
        try:
            req = Request(url, headers={"User-Agent": ua, "Accept": "*/*"})
            with urlopen(req, timeout=60) as r: return r.read()
        except HTTPError as e:
            if e.code == 429: time.sleep(60)
            else: time.sleep(2 + a*3)
        except Exception: time.sleep(2 + a*3)
    return None

def download_tle(dest):
    if os.path.exists(dest) and os.path.getsize(dest) > 1000 and file_age(dest) < TLE_MAX_AGE:
        try:
            with open(dest, "r", errors="ignore") as f: txt = f.read()
            if _is_valid_tle(txt):
                n = sum(1 for l in txt.splitlines() if l.lstrip().startswith("2 "))
                log(f"TLE cached: {n} sats")
                return ("cached", n)
        except Exception: pass
    for name, url in TLE_SOURCES:
        log(f"TLE: {name}")
        data = _fetch(url)
        if data is None or len(data) < 200: continue
        text = data.decode("utf-8", errors="ignore")
        if _looks_like_html(text) or not _is_valid_tle(text): continue
        try:
            with open(dest, "wb") as f: f.write(data)
            n = sum(1 for l in text.splitlines() if l.lstrip().startswith("2 "))
            log(f"TLE OK from {name}: {n}")
            return (name, n)
        except Exception: continue
    if not os.path.exists(dest): open(dest, "w").close()
    return (None, 0)

def download_almanac():
    if os.path.exists(GPS_ALM_FILE) and file_age(GPS_ALM_FILE) < GPS_ALM_MAX_AGE: return
    for a in range(3):
        ua = _CELESTRAK_UAS[a % len(_CELESTRAK_UAS)]
        try:
            req = Request(GPS_ALM_URL, headers={"User-Agent": ua})
            with urlopen(req, timeout=60) as r: data = r.read()
            if len(data) < 100: raise ValueError()
            with open(GPS_ALM_FILE, "wb") as f: f.write(data)
            log(f"Saved {GPS_ALM_FILE} ({len(data)} B)")
            return
        except Exception as e:
            log(f"almanac {a+1}: {e}")
            time.sleep(4 * (a+1))

def parse_yuma(text):
    if not text: return []
    pat = re.compile(
        r"\*+ Week (\d+) almanac for PRN-(\d+) \*+.*?"
        r"Health:\s*(\d+).*?Eccentricity:\s*([\dEe.+\-]+).*?"
        r"Time of Applicability\(s\):\s*([\d.]+).*?"
        r"Orbital Inclination\(rad\):\s*([\dEe.+\-]+).*?"
        r"Rate of Right Ascen\(r/s\):\s*([\dEe.+\-]+).*?"
        r"SQRT\(A\).*?:\s*([\d.]+).*?"
        r"Right Ascen at Week\(rad\):\s*([\dEe.+\-]+).*?"
        r"Argument of Perigee\(rad\):\s*([\dEe.+\-]+).*?"
        r"Mean Anom\(rad\):\s*([\dEe.+\-]+).*?"
        r"Af0\(s\):\s*([\dEe.+\-]+).*?"
        r"Af1\(s/s\):\s*([\dEe.+\-]+)", re.DOTALL)
    out = []
    for m in pat.finditer(text):
        if int(m.group(3)) != 0: continue
        try:
            sqrt_a = float(m.group(8)); a = sqrt_a * sqrt_a
            out.append({"prn": int(m.group(2)), "ecc": float(m.group(4)), "inc": float(m.group(6)),
                        "ra_rate": float(m.group(7)), "a": a,
                        "raan": float(m.group(9)), "aop": float(m.group(10)),
                        "M0": float(m.group(11)),
                        "af0": float(m.group(12)), "af1": float(m.group(13)),
                        "ref": int(m.group(1)) * 604800.0 + float(m.group(5))})
        except Exception: pass
    log(f"Parsed {len(out)} GPS sats")
    return out

def gps_pos(s, t):
    GM = 3.986005e14
    n0 = math.sqrt(GM / s["a"]**3)
    dt = t - s["ref"]
    M = s["M0"] + n0 * dt
    E = M
    for _ in range(8): E = M + s["ecc"] * math.sin(E)
    nu = math.atan2(math.sqrt(max(0.0, 1 - s["ecc"]**2)) * math.sin(E), math.cos(E) - s["ecc"])
    phi = nu + s["aop"]
    r = s["a"] * (1 - s["ecc"] * math.cos(E))
    xo, yo = r * math.cos(phi), r * math.sin(phi)
    O = s["raan"] + s["ra_rate"]*dt - OMEGA_EARTH*t
    i = s["inc"]
    return (xo*math.cos(O) - yo*math.cos(i)*math.sin(O),
            xo*math.sin(O) + yo*math.cos(i)*math.cos(O),
            yo*math.sin(i))

def llh2ecef(lat, lon, alt):
    a = 6378137.0; f = 1/298.257223563; e2 = 2*f - f*f
    la, lo = math.radians(lat), math.radians(lon)
    N = a / math.sqrt(1 - e2*math.sin(la)**2)
    return ((N+alt)*math.cos(la)*math.cos(lo),
            (N+alt)*math.cos(la)*math.sin(lo),
            (N*(1-e2)+alt)*math.sin(la))

def ecef2azel(lat, lon, alt, sat):
    ox, oy, oz = llh2ecef(lat, lon, alt)
    dx, dy, dz = sat[0]-ox, sat[1]-oy, sat[2]-oz
    la, lo = math.radians(lat), math.radians(lon)
    sl, cl = math.sin(la), math.cos(la)
    so, co = math.sin(lo), math.cos(lo)
    east  = -so*dx + co*dy
    north = -sl*co*dx - sl*so*dy + cl*dz
    up    =  cl*co*dx + cl*so*dy + sl*dz
    rng = math.sqrt(east*east + north*north + up*up) or 1e-9
    return (math.degrees(math.atan2(east, north)) % 360,
            math.degrees(math.asin(clamp(up/rng, -1.0, 1.0))), rng)

def obs_vel(lat, lon, alt):
    x, y, _ = llh2ecef(lat, lon, alt)
    return (-OMEGA_EARTH*y, OMEGA_EARTH*x, 0.0)

def parse_tle_text(text):
    lines = [l.rstrip() for l in text.splitlines() if l.strip()]
    sats = []; i = 0
    while i < len(lines):
        if (lines[i].lstrip().startswith("1 ") and i+1 < len(lines) and lines[i+1].lstrip().startswith("2 ")):
            try: sats.append(Satrec.twoline2rv(lines[i], lines[i+1]))
            except Exception: pass
            i += 2
        elif (i+2 < len(lines) and lines[i+1].lstrip().startswith("1 ") and lines[i+2].lstrip().startswith("2 ")):
            try: sats.append(Satrec.twoline2rv(lines[i+1], lines[i+2]))
            except Exception: pass
            i += 3
        else: i += 1
    return sats

def load_leo():
    if not SGP4: return []
    try:
        with open(TLE_FILE, "r", errors="ignore") as f: text = f.read()
    except FileNotFoundError: return []
    sats = parse_tle_text(text)
    log(f"Parsed {len(sats)} LEO records")
    return sats

def leo_visible(lat, lon, alt, sats):
    if not SGP4 or not sats: return []
    t = time.gmtime()
    jd, fr = jday(t.tm_year, t.tm_mon, t.tm_mday, t.tm_hour, t.tm_min, t.tm_sec)
    obs = llh2ecef(lat, lon, alt)
    obsv = obs_vel(lat, lon, alt)
    out = []
    for idx, rec in enumerate(sats):
        try:
            err, r, v = rec.sgp4(jd, fr)
            if err != 0: continue
            rm = [r[0]*1000, r[1]*1000, r[2]*1000]
            vm = [v[0]*1000, v[1]*1000, v[2]*1000]
            az, el, rng = ecef2azel(lat, lon, alt, rm)
            if el <= 0: continue
            los = [rm[i]-obs[i] for i in range(3)]
            ln = math.hypot(*los) or 1e-9
            lu = [los[i]/ln for i in range(3)]
            rel = [vm[i]-obsv[i] for i in range(3)]
            v_los = sum(rel[i]*lu[i] for i in range(3))
            out.append({
                "id": getattr(rec, "satnum", idx),
                "az": az, "el": el, "dist_m": rng,
                "alt_km": math.sqrt(r[0]**2+r[1]**2+r[2]**2) - EARTH_R/1000.0,
                "doppler_hz": -(v_los/C) * STARLINK_HZ
            })
        except Exception: pass
    return out

# ---------------- Location ----------------
_loc = {"loc": None, "ts": 0.0, "lock": threading.Lock()}

def _parse_json(raw):
    if not raw: return None
    for line in raw.splitlines():
        line = line.strip()
        if line.startswith("{"):
            try: return json.loads(line)
            except json.JSONDecodeError: continue
    return None

def _try_termux(provider, request, timeout):
    try:
        p = subprocess.Popen(["termux-location", "-p", provider, "-r", request],
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    except Exception: return None
    try: out, err = p.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try: p.kill(); p.communicate(timeout=2)
        except Exception: pass
        return None
    d = _parse_json(out)
    if d and d.get("latitude") is not None: return d
    return None

def _gpsd_available():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(0.5)
        try: s.connect(("127.0.0.1", 2947)); return True
        except (socket.error, OSError): return False
        finally:
            try: s.close()
            except Exception: pass
    except Exception: return False

def location_thread():
    first = True
    while True:
        d = None
        if _gpsd_available():
            try:
                import gps
                gd = gps.gps(mode=gps.WATCH_ENABLE)
                for _ in range(5):
                    if gd.next() and gd.fix.latitude:
                        d = {"lat": gd.fix.latitude, "lon": gd.fix.longitude,
                             "alt": gd.fix.altitude or 0.0,
                             "acc": gd.fix.epx or 5.0, "src": "gpsd"}
                        break
                    time.sleep(0.3)
            except Exception: pass
        if d is None:
            raw = _try_termux("gps", "once", 60)
            if raw:
                d = {"lat": raw["latitude"], "lon": raw["longitude"],
                     "alt": raw.get("altitude", 0.0),
                     "acc": raw.get("accuracy", 5.0), "src": "gps"}
        if d is None:
            raw = _try_termux("network", "once", 20)
            if raw:
                d = {"lat": raw["latitude"], "lon": raw["longitude"],
                     "alt": raw.get("altitude", 0.0),
                     "acc": raw.get("accuracy", 1000.0), "src": "network"}
        if d is not None:
            with _loc["lock"]: _loc["loc"] = d; _loc["ts"] = time.time()
            if first:
                log(f"Location {d['src']}: ({d['lat']:.5f}, {d['lon']:.5f}) acc={d['acc']:.0f}m")
            first = False
        time.sleep(3 if d else 8)

def get_loc():
    with _loc["lock"]:
        loc = _loc["loc"]
    return dict(loc) if loc else None

# ---------------- State ----------------
STATE = {
    "sats": [], "leo_sats": [], "cell_towers": [],
    "lat": None, "lon": None, "alt": None, "acc": None,
    "updated_at": 0, "location_src": "no-fix",
    "leo_source": "none", "leo_total": 0, "leo_visible": 0,
    "gps_total": 0, "loc_age_s": 0,
}
_tle_last = 0.0; _tle_back = 60.0
_gps_sats = []
_leo_sats = []

def compute_for_location(lat, lon, alt, src, acc):
    gpstime = time.time() - GPS_EPOCH
    sats = []
    for s in _gps_sats:
        try:
            e = gps_pos(s, gpstime)
            az, el, _ = ecef2azel(lat, lon, alt, e)
            if el <= 0: continue
            sats.append({
                "prn": s["prn"], "azimuth": az, "elevation": el,
                "snr": max(15.0, min(55.0, 20.0 + 0.55*el)),
                "alt_km": (s["a"]-EARTH_R)/1000.0,
                "used": el > 10, "constellation": "GPS",
            })
        except Exception: pass
    leo_v = leo_visible(lat, lon, alt, _leo_sats)
    return {
        "sats": sats, "leo_sats": leo_v, "cell_towers": get_cells(),
        "lat": lat, "lon": lon, "alt": alt, "acc": acc,
        "updated_at": int(time.time()*1000),
        "location_src": src,
        "leo_source": STATE["leo_source"],
        "leo_total": len(_leo_sats),
        "leo_visible": len(leo_v),
        "gps_total": len(_gps_sats),
        "loc_age_s": 0,
    }

def collector():
    global _tle_last, _tle_back, _gps_sats, _leo_sats, STATE
    download_almanac()
    try:
        with open(GPS_ALM_FILE, "r", errors="ignore") as f:
            _gps_sats = parse_yuma(f.read())
    except Exception: _gps_sats = []
    src, _ = download_tle(TLE_FILE)
    STATE["leo_source"] = src or "none"
    _leo_sats = load_leo()
    STATE["leo_total"] = len(_leo_sats)
    STATE["gps_total"] = len(_gps_sats)
    log(f"Initial: {len(_gps_sats)} GPS, {len(_leo_sats)} LEO")

    while True:
        try:
            if file_age(GPS_ALM_FILE) > GPS_ALM_MAX_AGE or not _gps_sats:
                download_almanac()
                try:
                    with open(GPS_ALM_FILE, "r", errors="ignore") as f:
                        _gps_sats = parse_yuma(f.read())
                except Exception: pass
            now = time.time()
            if (now - _tle_last) > _tle_back:
                _tle_last = now
                if file_age(TLE_FILE) > TLE_MAX_AGE or not _leo_sats:
                    src, _ = download_tle(TLE_FILE)
                    STATE["leo_source"] = src or "none"
                    _leo_sats = load_leo()
                    STATE["leo_total"] = len(_leo_sats)
                    _tle_back = 60.0 if src else min(_tle_back*2, 3600.0)
            loc = get_loc()
            if loc is None:
                STATE.update({"sats": [], "leo_sats": [], "cell_towers": get_cells(),
                              "lat": None, "lon": None, "alt": None, "acc": None,
                              "updated_at": int(time.time()*1000),
                              "location_src": "no-fix", "leo_visible": 0,
                              "gps_total": len(_gps_sats), "leo_total": len(_leo_sats)})
            else:
                STATE.update(compute_for_location(loc["lat"], loc["lon"], loc["alt"], loc["src"], loc["acc"]))
        except Exception as e:
            log(f"collector: {e}"); traceback.print_exc()
        time.sleep(2)

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        parsed = urlparse(self.path)
        q = parse_qs(parsed.query)
        lat_o = q.get("lat", [None])[0]
        lon_o = q.get("lon", [None])[0]
        alt_o = q.get("alt", [None])[0]
        if lat_o and lon_o:
            try:
                lat = float(lat_o); lon = float(lon_o)
                alt = float(alt_o) if alt_o else 0.0
                payload = compute_for_location(lat, lon, alt, "browser", 100) if get_loc() is None else dict(STATE)
            except Exception as e:
                payload = {"error": str(e), **STATE}
        else:
            payload = dict(STATE)
        payload.update(get_sensor())
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())
    def log_message(self, *a): pass

if __name__ == "__main__":
    print("=" * 56)
    print("  WiFi RF tomography — satellite + sensor + cell server")
    print("=" * 56)
    print(f"  SGP4: {SGP4}")
    print(f"  Serving on http://0.0.0.0:8765")
    print()
    threading.Thread(target=sensor_thread, daemon=True).start()
    threading.Thread(target=cell_thread,   daemon=True).start()
    threading.Thread(target=location_thread, daemon=True).start()
    threading.Thread(target=collector, daemon=True).start()
    try: HTTPServer(("0.0.0.0", 8765), H).serve_forever()
    except KeyboardInterrupt: log("Stopped.")