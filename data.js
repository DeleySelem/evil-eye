// =============================================================
// Browser geo, scan log parsing, sats, sensors, AP update, sat map
// =============================================================

function _latLonToTile(lat, lon, zoom){
  const z = Math.max(1, Math.min(19, zoom || 17));
  const clampedLat = clamp(lat, -85.05112878, 85.05112878);
  const latRad = clampedLat * D2R;
  const n = Math.pow(2, z);
  const xFloat = (lon + 180) / 360 * n;
  const yFloat = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n;
  return { x: Math.floor(xFloat), y: Math.floor(yFloat), z };
}

function _tileToLatLon(tx, ty, z){
  const n = Math.pow(2, z);
  const lon = tx / n * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * ty / n)));
  return { lat: latRad / D2R, lon };
}

function _buildSatEdgeGrid(img){
  try {
    const tmp = document.createElement('canvas');
    const S = 64;
    tmp.width = S; tmp.height = S;
    const tctx = tmp.getContext('2d');
    tctx.drawImage(img, 0, 0, S, S);
    const px = tctx.getImageData(0, 0, S, S).data;
    const lum = new Float32Array(S * S);
    for (let i = 0; i < S * S; i++){
      lum[i] = 0.299 * px[i*4] + 0.587 * px[i*4+1] + 0.114 * px[i*4+2];
    }
    const edge = new Float32Array(S * S);
    let maxE = 0;
    for (let y = 1; y < S - 1; y++){
      for (let x = 1; x < S - 1; x++){
        const gx = lum[y*S + x + 1] - lum[y*S + x - 1];
        const gy = lum[(y + 1)*S + x] - lum[(y - 1)*S + x];
        const g = Math.hypot(gx, gy);
        edge[y*S + x] = g;
        if (g > maxE) maxE = g;
      }
    }
    if (maxE > 0) for (let i = 0; i < edge.length; i++) edge[i] /= maxE;
    state._satEdgeGrid = { size: S, data: edge };
  } catch(_){
    state._satEdgeGrid = null;
  }
}

function satEdgeAt(wx, wy){
  const b = state.satImageBounds;
  const eg = state._satEdgeGrid;
  if (!b || !eg || !eg.data) return 0;
  const spanX = b.lx1 - b.lx0;
  const spanY = b.ly1 - b.ly0;
  if (Math.abs(spanX) < 1e-6 || Math.abs(spanY) < 1e-6) return 0;
  const u = (wx - b.lx0) / spanX;
  const v = 1 - (wy - b.ly0) / spanY;
  if (u < 0 || u > 1 || v < 0 || v > 1) return 0;
  const S = eg.size;
  const ix = Math.min(S - 1, Math.max(0, Math.floor(u * S)));
  const iy = Math.min(S - 1, Math.max(0, Math.floor(v * S)));
  return eg.data[iy * S + ix] || 0;
}

function shouldRefreshSatImage(lat, lon){
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (!state.satImage || !state.satImageBounds) return true;
  const now = Date.now();
  if (now - (state.satLastFetch || 0) < 15000) return false;
  if (now - (state.satLastFetch || 0) > 300000) return true;

  const b = state.satImageBounds;
  if (Number.isFinite(b.centerLat) && Number.isFinite(b.centerLon)){
    const dLat = (lat - b.centerLat) * 111320;
    const dLon = (lon - b.centerLon) * 111320 * Math.cos(b.centerLat * D2R);
    if (Math.hypot(dLon, dLat) > 150) return true;
  }

  const satHalfX = Math.abs(b.lx1 - b.lx0) * 0.5;
  const satHalfY = Math.abs(b.ly1 - b.ly0) * 0.5;
  const satHalf = Math.min(satHalfX, satHalfY);
  if (satHalf > 0 && state.mapHalf > satHalf * 0.75) return true;

  return false;
}

function fetchSatelliteImage(lat, lon){
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || state.satFetchPending) return;
  if (state.refLat === null || state.refLon === null){
    state.refLat = lat;
    state.refLon = lon;
  }
  state.satFetchPending = true;
  state.satLastFetch = Date.now();

  const zoom = CFG.satTileZoom || 17;
  const center = _latLonToTile(lat, lon, zoom);
  const tileSize = 256;
  const gridDim = 3;
  const outCanvas = document.createElement('canvas');
  outCanvas.width = tileSize * gridDim;
  outCanvas.height = tileSize * gridDim;
  const octx = outCanvas.getContext('2d');

  const nwCorner = _tileToLatLon(center.x - 1, center.y - 1, zoom);
  const seCorner = _tileToLatLon(center.x + 2, center.y + 2, zoom);
  const pNW = gpsToLocal(nwCorner.lat, nwCorner.lon);
  const pSE = gpsToLocal(seCorner.lat, seCorner.lon);

  let loadedCount = 0;

  const finalize = () => {
    if (loadedCount > 0){
      state.satImage = outCanvas;
      state.satImageBounds = {
        lx0: Math.min(pNW.x, pSE.x),
        lx1: Math.max(pNW.x, pSE.x),
        ly0: Math.min(pNW.y, pSE.y),
        ly1: Math.max(pNW.y, pSE.y),
        refLat: state.refLat,
        refLon: state.refLon,
        centerLat: lat,
        centerLon: lon,
        zoom
      };
      _buildSatEdgeGrid(outCanvas);
      if (state.flags.autoAdjust !== false && typeof updateMapSize === 'function'){
        updateMapSize();
      }
    }
    state.satFetchPending = false;
  };

  for (let dy = -1; dy <= 1; dy++){
    for (let dx = -1; dx <= 1; dx++){
      const tx = center.x + dx;
      const ty = center.y + dy;
      const tNW = _tileToLatLon(tx, ty, zoom);
      const tSE = _tileToLatLon(tx + 1, ty + 1, zoom);
      const lpNW = gpsToLocal(tNW.lat, tNW.lon);
      const lpSE = gpsToLocal(tSE.lat, tSE.lon);

      const img = new Image();
      img.crossOrigin = 'anonymous';
      let done = false;
      const onDone = (ok) => {
        if (done) return;
        done = true;
        if (ok){
          const mosaicSpanX = Math.max(1e-6, Math.abs(pSE.x - pNW.x));
          const mosaicSpanY = Math.max(1e-6, Math.abs(pNW.y - pSE.y));
          const u0 = (Math.min(lpNW.x, lpSE.x) - Math.min(pNW.x, pSE.x)) / mosaicSpanX;
          const u1 = (Math.max(lpNW.x, lpSE.x) - Math.min(pNW.x, pSE.x)) / mosaicSpanX;
          const vTop = 1 - (Math.max(lpNW.y, lpSE.y) - Math.min(pNW.y, pSE.y)) / mosaicSpanY;
          const vBot = 1 - (Math.min(lpNW.y, lpSE.y) - Math.min(pNW.y, pSE.y)) / mosaicSpanY;
          const dstX = u0 * outCanvas.width;
          const dstY = vTop * outCanvas.height;
          const dstW = Math.max(1, (u1 - u0) * outCanvas.width);
          const dstH = Math.max(1, (vBot - vTop) * outCanvas.height);
          octx.drawImage(img, dstX, dstY, dstW, dstH);
          loadedCount++;
        } else {
          const dxPx = (dx + 1) * tileSize;
          const dyPx = (dy + 1) * tileSize;
          octx.drawImage(img, dxPx, dyPx, tileSize, tileSize);
        }
        if (dx === 1 && dy === 1){
          setTimeout(finalize, 120);
        }
      };
      img.onload = () => onDone(true);
      img.onerror = () => onDone(false);
      setTimeout(() => onDone(false), 3000);
      img.src = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${zoom}/${ty}/${tx}`;
    }
  }
}

function computeAutoZStretch(){
  return clamp((CFG.hRange / Math.max(20, state.mapHalf)) * 2.4, CFG.zStretchMin, 0.25);
}

function applyAutoZIfNeeded(){
  if (!state.flags.autoZ || state.flags.autoAdjust === false) return;
  const targetZStretch = computeAutoZStretch();
  if (Math.abs(state.zStretch - targetZStretch) < 1e-4) return;
  state.zStretch = targetZStretch;
  const zs = document.getElementById('zStretch');
  const zv = document.getElementById('zStretchVal');
  if (zs) zs.value = Math.round(state.zStretch * 100);
  if (zv) zv.textContent = state.zStretch.toFixed(2) + 'x';
}

function autocalibrateSystem(){
  if (state.flags.autoAdjust === false) return;
  const apCount = Object.keys(state.apLastRssi || {}).length;
  const rayCount = (state.rays || []).length;

  if (apCount > 0){
    const avgObs = Object.values(state.apObs || {}).reduce((acc, a) => acc + (a?.length || 0), 0) / apCount;
    CFG.apMinObsForFit = avgObs >= 3 ? 3 : 2;
    CFG.apMinDiversityM = state.phoneTrack.length > 5 ? 3.5 : 2.0;
  }

  CFG.sirtIter = rayCount > 25 ? 8 : 12;
  applyAutoZIfNeeded();
}

function startBrowserGeo(){
  const p = new URLSearchParams(location.search);
  const uLat = parseFloat(p.get('lat'));
  const uLon = parseFloat(p.get('lon'));
  const uAlt = parseFloat(p.get('alt') || '0');
  const bgeoEl = document.getElementById('st-bgeo');
  if (Number.isFinite(uLat) && Number.isFinite(uLon)){
    state.browserGeo = { lat:uLat, lon:uLon, alt:uAlt, acc:30 };
    if (bgeoEl) bgeoEl.textContent = `${uLat.toFixed(4)}, ${uLon.toFixed(4)} (+/-30m, URL)`;
    fetchSatelliteImage(uLat, uLon);
    return;
  }
  if (!navigator.geolocation) return;
  if (location.protocol !== 'https:' &&
      location.hostname !== 'localhost' && location.hostname !== '127.0.0.1'){
    if (bgeoEl) bgeoEl.textContent = 'blocked (https required)';
    return;
  }
  navigator.geolocation.watchPosition(
    fix => {
      state.browserGeo = {
        lat: fix.coords.latitude,
        lon: fix.coords.longitude,
        alt: fix.coords.altitude || 0,
        acc: fix.coords.accuracy || 100
      };
      if (bgeoEl) {
        bgeoEl.textContent =
          `${state.browserGeo.lat.toFixed(4)}, ${state.browserGeo.lon.toFixed(4)} ` +
          `(+/-${state.browserGeo.acc.toFixed(0)}m)`;
      }
      if (shouldRefreshSatImage(state.browserGeo.lat, state.browserGeo.lon)){
        fetchSatelliteImage(state.browserGeo.lat, state.browserGeo.lon);
      }
    },
    err => { if (bgeoEl) bgeoEl.textContent = 'denied'; },
    { enableHighAccuracy:true, maximumAge:5000, timeout:15000 }
  );
}

function parseScanLog(text){
  const entries = []; let cur = {};
  for (const raw of text.split('\n')){
    const l = raw.trim();
    if (!l){
      if (cur.ssid !== undefined && cur.rssi !== undefined){ entries.push(cur); cur = {}; }
      continue;
    }
    if (l.startsWith('Type:')) cur.kind = l.substring(5).trim();
    else if (l.startsWith('Network:')) cur.ssid = l.substring(8).trim();
    else if (l.startsWith('Timestamp:')) cur.ts = l.substring(10).trim();
    else if (l.startsWith('Signal Strength:')){
      const m = l.match(/-?\d+/); if (m) cur.rssi = parseInt(m[0], 10);
    }
    else if (l.startsWith('BSSID:')) cur.bssid = l.substring(6).trim().toUpperCase();
    else if (l.startsWith('Frequency:')){
      const m = l.match(/\d+(\.\d+)?/); if (m) cur.freq = parseFloat(m[0]);
    }
  }
  if (cur.ssid !== undefined && cur.rssi !== undefined) entries.push(cur);
  return entries;
}

async function fetchLog(){
  for (const u of [
    `scan.log?t=${Date.now()}`,
    `http://${location.hostname}:8000/scan.log?t=${Date.now()}`
  ]){
    try {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 2500);
      const r = await fetch(u, { cache:'no-store', signal: ctrl.signal });
      clearTimeout(tid);
      if (!r.ok) continue;
      const t = await r.text();
      if (t.trim()) return t;
    } catch(_){}
  }
  return null;
}

function setConnStatus(text, color){
  state.connStatus = text;
  const stConn = document.getElementById('st-conn');
  if (stConn){ stConn.textContent = text; stConn.style.color = color || 'var(--txt)'; }
  const srvDot = document.getElementById('srv-dot');
  if (srvDot){
    srvDot.className =
      'dot ' + (text === 'ok' ? 'on' : (text === 'timeout' || text === 'no-fix') ? 'warn' : 'err');
  }
  const hSrv = document.getElementById('h-srv');
  if (hSrv) hSrv.textContent = text;
}

async function fetchSats(){
  let url = `${SERVER_URL}?t=${Date.now()}`;
  if (state.browserGeo){
    url += `&lat=${state.browserGeo.lat}&lon=${state.browserGeo.lon}` +
           `&alt=${state.browserGeo.alt}&acc=${state.browserGeo.acc}`;
  }

  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), CFG.satFetchTimeout);
  try {
    const r = await fetch(url, { cache:'no-store', signal: ctrl.signal });
    clearTimeout(tid);
    if (!r.ok){ setConnStatus('HTTP ' + r.status, 'var(--red)'); return; }
    const d = await r.json();
    if (d.error){ setConnStatus('err', 'var(--red)'); return; }

    state.gnss = d.sats || [];
    state.leo  = d.leo_sats || [];
    state.cellTowers = d.cell_towers || [];
    state.serverSrc = d.location_src || '--';
    state.serverUpdated = d.updated_at || 0;
    state.lat = d.lat; state.lon = d.lon; state.alt = d.alt; state.acc = d.acc;

    // Track satellite/cell signal perturbation for multi-modal fusion
    const meanSnr = state.gnss.length
      ? state.gnss.reduce((a, g) => a + (g.snr || 25), 0) / state.gnss.length
      : 0;
    const meanCellRssi = state.cellTowers.length
      ? state.cellTowers.reduce((a, c) => a + (c.rssi || -95), 0) / state.cellTowers.length
      : 0;
    const curSatSig = { snr: meanSnr, cell: meanCellRssi, leoCount: state.leo.length };
    if (state._prevSatSig){
      const dSnr = Math.abs(curSatSig.snr - state._prevSatSig.snr) / 10;
      const dCell = Math.abs(curSatSig.cell - state._prevSatSig.cell) / 12;
      state.satPerturb = clamp(state.satPerturb * 0.6 + (dSnr + dCell) * 0.4, 0, 1);
    }
    state._prevSatSig = curSatSig;

    if (typeof d.heading_deg === 'number' && Number.isFinite(d.heading_deg)){
      state.phoneHeading = d.heading_deg;
      state.sensorOK = !!d.sensor_ok;
      const hh = document.getElementById('h-heading');
      if (hh) hh.textContent = `${d.heading_deg.toFixed(0)} deg`;
      const ss = document.getElementById('st-sensor');
      if (ss) ss.textContent = d.sensor || (d.sensor_ok ? 'OK' : '--');
    }

    const hasFix = d.lat != null && d.lon != null;
    setConnStatus(hasFix ? 'ok' : 'no-fix', hasFix ? 'var(--grn)' : 'var(--amb)');
    state.lastOkFetch = Date.now();
    const errBanner = document.getElementById('errBanner');
    if (errBanner) errBanner.style.display = 'none';

    const hGnss = document.getElementById('h-gnss'); if (hGnss) hGnss.textContent = state.gnss.length;
    const hLeo  = document.getElementById('h-leo');  if (hLeo)  hLeo.textContent  = state.leo.length;
    const satCounts = document.getElementById('st-sat-counts');
    if (satCounts) satCounts.textContent = `${state.gnss.length} / ${state.leo.length}`;
    const stCells = document.getElementById('st-cells');
    if (stCells) stCells.textContent = state.cellTowers.length;
    const stSrc = document.getElementById('st-src'); if (stSrc) stSrc.textContent = state.serverSrc;

    const satList = document.getElementById('sat-data-list');
    if (satList){
      satList.innerHTML = '';
      for (const g of state.gnss.slice(0, 3)){
        satList.innerHTML +=
          `<div class="sat-item"><span>G${g.prn} (GNSS)</span>` +
          `<span>Az:${(g.azimuth||0).toFixed(0)} deg El:${(g.elevation||0).toFixed(0)} deg SNR:${(g.snr||0).toFixed(0)}</span></div>`;
      }
      for (const l of state.leo.slice(0, 3)){
        satList.innerHTML +=
          `<div class="sat-item"><span>LEO-${l.id ?? '?'} (Starlink)</span>` +
          `<span>Az:${(l.az||0).toFixed(0)} deg El:${(l.el||0).toFixed(0)} deg Dop:${((l.doppler_hz||0)/1000).toFixed(0)}kHz</span></div>`;
      }
    }

    if (hasFix){
      const p = gpsToLocal(d.lat, d.lon);
      state.devicePos = { x:p.x, y:p.y };
      if (d.acc == null || d.acc < 500){
        const last = state.phoneTrack[state.phoneTrack.length-1];
        if (!last || Math.hypot(p.x-last.x, p.y-last.y) > 0.4){
          state.phoneTrack.push({ x:p.x, y:p.y, t:Date.now() });
          if (state.phoneTrack.length > 500) state.phoneTrack.shift();
        }
      }
      const aLatLon = document.getElementById('st-anchor-latlon');
      if (aLatLon) aLatLon.textContent = `${d.lat.toFixed(5)}, ${d.lon.toFixed(5)}`;
      const aZ = document.getElementById('st-anchor-z');
      if (aZ) aZ.textContent = `${(d.alt || 1.5).toFixed(1)} m`;

      if (shouldRefreshSatImage(d.lat, d.lon)){
        fetchSatelliteImage(d.lat, d.lon);
      }
    }

    const gpsVal = document.getElementById('gps-val');
    if (gpsVal) gpsVal.textContent = hasFix ? d.lat.toFixed(3)+' deg '+d.lon.toFixed(3) : '--';
    const gpsDot = document.getElementById('gps-dot');
    if (gpsDot) gpsDot.className = hasFix ? 'dot on' : 'dot off';
  } catch(e){
    clearTimeout(tid);
    setConnStatus(e.name === 'AbortError' ? 'timeout' : 'err', 'var(--red)');
    if (state.browserGeo && shouldRefreshSatImage(state.browserGeo.lat, state.browserGeo.lon)){
      fetchSatelliteImage(state.browserGeo.lat, state.browserGeo.lon);
    }
    if (Date.now() - state.lastOkFetch > 8000){
      const errMsg = document.getElementById('errMsg');
      const errBanner = document.getElementById('errBanner');
      if (errMsg) errMsg.textContent = `Server unreachable at ${SERVER_URL}`;
      if (errBanner) errBanner.style.display = 'flex';
    }
  }
}

async function fetchSensors(){
  try {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 2000);
    const r = await fetch(`${SERVER_URL}/sensors?t=${Date.now()}`,
                          { cache:'no-store', signal: ctrl.signal });
    clearTimeout(tid);
    if (!r.ok) return;
    const d = await r.json();
    state.sensors = { accel:null, gyro:null, mag:null, lastUpdate:Date.now() };
    for (const name in d){
      const s = d[name];
      if (!s || !s.values) continue;
      const v = s.values;
      if (name.toLowerCase().includes('accel'))
        state.sensors.accel = { x:v[0], y:v[1], z:v[2] };
      else if (name.toLowerCase().includes('gyro'))
        state.sensors.gyro = { x:v[0], y:v[1], z:v[2] };
      else if (name.toLowerCase().includes('magnet'))
        state.sensors.mag = { x:v[0], y:v[1], z:v[2] };
    }
  } catch(_){}
}

function gridSearch2D(obs, kind, prevPos){
  const clean = obs.filter(o => o.rssi > -95 && o.rssi < -20);
  if (clean.length === 0) return null;

  let maxDiversity = 0;
  for (let i = 0; i < clean.length; i++){
    for (let j = i+1; j < clean.length; j++){
      const d = Math.hypot(clean[i].x - clean[j].x, clean[i].y - clean[j].y);
      if (d > maxDiversity) maxDiversity = d;
    }
  }
  if (maxDiversity < CFG.apMinDiversityM){
    if (prevPos){
      return {
        x: prevPos.x, y: prevPos.y,
        rms: 15, nObs: clean.length, conf: 0.15,
        diversity: maxDiversity, underdetermined: true
      };
    }
    return null;
  }

  const half = state.mapHalf;
  const clampM = half * CFG.apClampFraction;
  const plRef = kind === 'BLE' ? CFG.plRef_ble : CFG.plRef_wifi;
  const plExp = kind === 'BLE' ? CFG.plExp_ble : CFG.plExp_wifi;

  let maxD = 0;
  for (const o of clean){
    const d = Math.pow(10, (plRef - o.rssi) / (10*plExp));
    maxD = Math.max(maxD, Math.min(d, half * 1.2));
  }
  maxD = Math.min(maxD || half, half * 1.2);

  function err(x, y){
    if (Math.abs(x) > clampM || Math.abs(y) > clampM) return Infinity;
    let e = 0;
    for (const o of clean){
      const d = Math.max(0.5, Math.hypot(x-o.x, y-o.y));
      const pred = plRef - 10*plExp*Math.log10(d);
      e += (o.rssi - pred) ** 2;
    }
    if (prevPos) e += CFG.apPriorWeight * Math.hypot(x - prevPos.x, y - prevPos.y);
    return e;
  }

  let bx = 0, by = 0, be = Infinity;
  const coarse = Math.max(2, maxD / 15);
  for (let x = -maxD; x <= maxD; x += coarse)
    for (let y = -maxD; y <= maxD; y += coarse){
      const e = err(x, y); if (e < be){ be = e; bx = x; by = y; }
    }
  let step = coarse / 3;
  for (let k = 0; k < 6; k++){
    const cx = bx, cy = by;
    for (let x = cx-step*2; x <= cx+step*2; x += step)
      for (let y = cy-step*2; y <= cy+step*2; y += step){
        const e = err(x, y); if (e < be){ be = e; bx = x; by = y; }
      }
    step /= 3;
  }

  const rms = Math.sqrt(be / clean.length);
  return {
    x: clamp(bx, -clampM, clampM),
    y: clamp(by, -clampM, clampM),
    rms, nObs: clean.length,
    conf: clamp(1 - rms/20, 0.05, 1.0),
    diversity: maxDiversity
  };
}

function updateAPs(entries){
  const now = Date.now();
  const phone = state.phoneTrack[state.phoneTrack.length-1] ||
                state.devicePos || { x:0, y:0 };
  if (state.firstScanTime === 0) state.firstScanTime = now;
  ensureAnchor();

  for (const e of entries){
    if (e.ssid === undefined || e.rssi === undefined) continue;
    const kind = e.kind || 'WiFi';
    const key = (e.bssid && e.bssid.length >= 8)
                ? e.bssid : (e.ssid + '|' + kind);

    if (state.apLastRssi[key] !== undefined){
      const diff = e.rssi - state.apLastRssi[key];
      if (!state.apDoppler[key]) state.apDoppler[key] = [];
      state.apDoppler[key].push(diff);
      if (state.apDoppler[key].length > 12) state.apDoppler[key].shift();
    }

    state.apKind[key] = kind;
    state.apBand[key] = kind === 'BLE' ? 'BLE' : ((e.freq && e.freq > 4000) ? '5G' : '2.4G');
    state.apDisplay[key] = e.ssid || key;
    state.apLastRssi[key] = e.rssi;

    if (!state.apHistory[key]) state.apHistory[key] = [];
    state.apHistory[key].push({ rssi: e.rssi, t: now });
    if (state.apHistory[key].length > state.maxHistory) state.apHistory[key].shift();

    if (state.apHistory[key].length >= 4){
      let sumAbsDiff = 0;
      for (let i = 1; i < state.apHistory[key].length; i++){
        sumAbsDiff += Math.abs(state.apHistory[key][i].rssi - state.apHistory[key][i-1].rssi);
      }
      state.learnedNoiseFloor[key] = sumAbsDiff / (state.apHistory[key].length - 1);
    }

    if (!state.apObs[key]) state.apObs[key] = [];
    const obs = state.apObs[key], last = obs[obs.length-1];
    const moved = !last || Math.hypot(phone.x-last.x, phone.y-last.y) > 1.5;
    const timedOut = !last || now-last.t > 15000;
    if (moved || (timedOut && obs.length < 30)){
      obs.push({ x:phone.x, y:phone.y, rssi:e.rssi, kind, t:now });
      if (obs.length > state.maxHistory) obs.shift();
    }
    if (state.anchorRSSI[key] === undefined && obs.length > 0)
      state.anchorRSSI[key] = obs[0].rssi;

    const newR = rssiToRange(e.rssi, kind);
    state.apRange[key] = state.apRange[key] != null
      ? 0.85 * state.apRange[key] + 0.15 * newR
      : newR;
  }

  for (const key in state.apObs){
    if (state.apPinned[key]){
      state.apPos[key] = {
        x: state.apPinned[key].x,
        y: state.apPinned[key].y,
        rms: 0, conf: 1.0,
        nObs: state.apObs[key].length,
        pinned: true
      };
      delete state.apPosProv[key];
      continue;
    }
    const obs = state.apObs[key];
    if (obs.length === 0){
      delete state.apPos[key]; delete state.apPosProv[key];
      state.holoFieldDirty = true;
      continue;
    }
    const prevPos = state.apPos[key] || state.apPosProv[key];
    const sol = gridSearch2D(obs, obs[0].kind || 'WiFi', prevPos);
    if (!sol) continue;

    const goodDiversity = (sol.diversity || 0) >= CFG.apMinDiversityM;
    const goodRms       = sol.rms < CFG.apMaxRmsM;
    const enoughObs     = obs.length >= CFG.apMinObsForFit;
    const prevConf      = (prevPos && prevPos.conf) || 0;

    if (goodDiversity && goodRms && enoughObs){
      state.apPos[key] = sol; delete state.apPosProv[key];
    } else if (prevConf > 0.4 && prevPos){
      state.apPos[key] = prevPos;
    } else {
      state.apPosProv[key] = sol; delete state.apPos[key];
    }

    const newPos = state.apPos[key] || state.apPosProv[key];
    if (prevPos && newPos){
      if (Math.hypot(prevPos.x-newPos.x, prevPos.y-newPos.y) > 0.3)
        state.holoFieldDirty = true;
    } else if (prevPos || newPos){
      state.holoFieldDirty = true;
    }
  }

  for (const key in state.apObs) estimateAPAltitude(key);

  const hAps = document.getElementById('h-aps');
  if (hAps) hAps.textContent = Object.keys(state.apLastRssi).length;
  const wifiDot = document.getElementById('wifi-dot');
  if (wifiDot) wifiDot.className = Object.keys(state.apLastRssi).length > 0 ? 'dot on' : 'dot warn';

  updateCalibration();
  updateAnchorStats();
  if (typeof renderAPDrawer === 'function') renderAPDrawer();
}

function estimateAPAltitude(key){
  const obs = state.apObs[key];
  const pos = state.apPos[key] || state.apPosProv[key];
  if (!pos || !obs || obs.length < CFG.obsMinForZ){
    state.apZProfile[key] = null; state.apZEst[key] = null;
    state.apZConf[key] = 0; return;
  }
  const kind = state.apKind[key] || 'WiFi';
  const plRef = kind === 'BLE' ? CFG.plRef_ble : CFG.plRef_wifi;
  const plExp = kind === 'BLE' ? CFG.plExp_ble : CFG.plExp_wifi;
  const nZ = CFG.zProfileBins;
  const zMin = CFG.zMin;
  const zMax = CFG.hRange - 0.1;
  const profile = new Float32Array(nZ);
  let minRMS = Infinity, bestZi = 0;

  for (let zi = 0; zi < nZ; zi++){
    const z_ap = zMin + (zMax - zMin) * zi / (nZ - 1);
    let sse = 0, count = 0;
    for (const o of obs){
      const d_meas = Math.pow(10, (plRef - o.rssi) / (10 * plExp));
      if (d_meas > state.mapHalf * 1.8 || d_meas < 0.3) continue;
      const diff = Math.sqrt(
        (pos.x - o.x)**2 + (pos.y - o.y)**2 + (z_ap - CFG.phoneZ)**2
      ) - d_meas;
      sse += diff * diff; count++;
    }
    if (count < 2){ profile[zi] = 100; continue; }
    profile[zi] = Math.sqrt(sse / count);
    if (profile[zi] < minRMS){ minRMS = profile[zi]; bestZi = zi; }
  }

  if (minRMS > 8){
    state.apZProfile[key] = profile;
    state.apZEst[key] = null;
    state.apZConf[key] = 0;
    return;
  }

  const zEst = zMin + (zMax - zMin) * bestZi / (nZ - 1);
  let valleyWidth = 0;
  const thresh = minRMS * 1.5;
  for (let zi = 0; zi < nZ; zi++) if (profile[zi] <= thresh) valleyWidth++;
  const conf = clamp(1 - (valleyWidth/nZ) * 2, 0.05, 1.0);
  state.apZProfile[key] = profile;
  state.apZEst[key] = zEst;
  state.apZConf[key] = clamp(conf + Math.min(1, obs.length/10)*0.2, 0.05, 1.0);
}

function updateCalibration(){
  const wifiCount = Object.values(state.apKind).filter(k => k === 'WiFi').length;
  const bleCount  = Object.values(state.apKind).filter(k => k === 'BLE').length;
  const ranged    = Object.keys(state.apRange).filter(k => k !== ANCHOR_KEY).length;
  const with2plus = Object.keys(state.apObs).filter(k => state.apObs[k].length >= 2).length;
  const trilat    = Object.keys(state.apPos).filter(k => !state.apPos[k].isAnchor).length;
  const zConf     = Object.keys(state.apZConf)
    .filter(k => k !== ANCHOR_KEY && state.apZConf[k] >= CFG.zConfThreshold).length;

  let pct = 0;
  pct += Math.min(wifiCount, 10)/10 * 15;
  pct += Math.min(bleCount, 10)/10 * 10;
  pct += Math.min(ranged, 5)/5 * 15;
  pct += Math.min(with2plus, 5)/5 * 15;
  pct += Math.min(trilat, 3)/3 * 20;
  pct += Math.min(zConf, 3)/3 * 15;
  pct += Math.min(Math.max(0, Date.now() - state.firstScanTime)/60000, 1) * 10;
  pct = Math.min(100, pct);
  state.calPct = pct;
  const hc = document.getElementById('h-conf');
  if (hc) hc.textContent = pct.toFixed(0) + '%';
}

function updateAnchorStats(){
  const zEl = document.getElementById('st-anchor-z');
  if (zEl) zEl.textContent = `${(state.alt || ANCHOR_Z).toFixed(2)} m`;
}

// Evaluates multi-modal physical signature support at (wx, wy, wz)
function evaluateSignatureAt(wx, wy, wz, dopplerScore = 0){
  const N = state.N, nS = CFG.nSlabs, half = state.mapHalf;
  const ix = clamp(Math.floor((wx + half) / (2 * half) * N), 0, N - 1);
  const iy = clamp(Math.floor((wy + half) / (2 * half) * N), 0, N - 1);
  const iz = clamp(Math.floor((wz / CFG.hRange) * nS), 0, nS - 1);
  const idx = iz * N * N + iy * N + ix;

  let tomoSig = 0;
  if (state.volCum && state.volBg && idx < state.volCum.length){
    const res = Math.max(0, state.volCum[idx] - state.volBg[idx]);
    tomoSig = clamp(res / 0.18, 0, 1);
  }

  let holoSig = 0;
  if (state.holoDelta && idx < state.holoDelta.length){
    holoSig = clamp(state.holoDelta[idx] / 0.22, 0, 1);
  } else if (state.holoField && idx < state.holoField.length){
    holoSig = clamp(state.holoField[idx] * 0.4, 0, 1);
  }

  const satCellSig = clamp(state.satPerturb || 0, 0, 1);

  const edge = (typeof satEdgeAt === 'function') ? satEdgeAt(wx, wy) : 0;
  const wp = (state.wallProb && idx < state.wallProb.length) ? state.wallProb[idx] : 0;
  const structSig = clamp(edge * 0.5 + wp * 0.5, 0, 1);

  const w = CFG.fusionWeights;
  const combined =
    w.tomo * tomoSig +
    w.holo * holoSig +
    w.doppler * clamp(dopplerScore, 0, 1) +
    w.satCell * satCellSig +
    w.structure * structSig;

  // Require at least two independent physical modalities to agree
  let activeModalities = 0;
  if (tomoSig > 0.15) activeModalities++;
  if (holoSig > 0.15) activeModalities++;
  if (dopplerScore > 0.22) activeModalities++;
  if (satCellSig > 0.18) activeModalities++;
  if (structSig > 0.20) activeModalities++;

  return {
    combined: clamp(combined, 0, 1),
    activeModalities,
    tomoSig,
    holoSig,
    dopplerSig: clamp(dopplerScore, 0, 1),
    satCellSig,
    structSig
  };
}

function updateTargetTracks(rawCandidates){
  const now = Date.now();
  if (!state._trackMap) state._trackMap = {};
  if (!state._nextTrackId) state._nextTrackId = 1;

  const phone = (typeof fusedPhonePos === 'function')
    ? fusedPhonePos()
    : (state.phoneTrack[state.phoneTrack.length - 1] || state.devicePos || { x:0, y:0 });

  const candidates = (rawCandidates || []).filter(c =>
    Number.isFinite(c.x) && Number.isFinite(c.y) && (c.sigScore || 0) >= 0.20
  );

  for (const cand of candidates){
    let bestId = null, bestDist = 10.0;
    for (const id in state._trackMap){
      const tr = state._trackMap[id];
      const dtSec = Math.max(0.1, (now - tr.lastTs) / 1000);
      const predX = tr.x + tr.vx * dtSec;
      const predY = tr.y + tr.vy * dtSec;
      const d = Math.hypot(cand.x - predX, cand.y - predY);
      if (d < bestDist){ bestDist = d; bestId = id; }
    }

    if (bestId !== null){
      const tr = state._trackMap[bestId];
      const dtSec = Math.max(0.25, (now - tr.lastTs) / 1000);
      const dx = cand.x - tr.x;
      const dy = cand.y - tr.y;
      const instVx = clamp(dx / dtSec, -35, 35);
      const instVy = clamp(dy / dtSec, -35, 35);
      tr.vx = tr.vx * 0.55 + instVx * 0.45;
      tr.vy = tr.vy * 0.55 + instVy * 0.45;
      tr.x = tr.x * 0.40 + cand.x * 0.60;
      tr.y = tr.y * 0.40 + cand.y * 0.60;
      tr.z = cand.z ?? tr.z ?? CFG.phoneZ;
      tr.size = Math.max(tr.size * 0.6, cand.size || 4);
      tr.strength = Math.max(tr.strength * 0.65, cand.strength || 0.8);
      tr.sigScore = tr.sigScore * 0.5 + (cand.sigScore || 0.3) * 0.5;
      tr.modalities = Math.max(tr.modalities || 1, cand.modalities || 1);
      tr.lastTs = now;
      tr.hits = (tr.hits || 1) + 1;
      tr.history.push({ x: tr.x, y: tr.y, z: tr.z, t: now });
      if (tr.history.length > 40) tr.history.shift();
    } else {
      const id = state._nextTrackId++;
      state._trackMap[id] = {
        id,
        originX: cand.x,
        originY: cand.y,
        x: cand.x,
        y: cand.y,
        z: cand.z ?? CFG.phoneZ,
        vx: 0,
        vy: 0,
        size: cand.size || 5,
        strength: cand.strength || 0.8,
        sigScore: cand.sigScore || 0.3,
        modalities: cand.modalities || 1,
        bornTs: now,
        lastTs: now,
        hits: 1,
        history: [{ x: cand.x, y: cand.y, z: cand.z ?? CFG.phoneZ, t: now }]
      };
    }
  }

  const allTracks = [];
  const confirmed = [];
  const confirmedTracks = {};
  const minKmh = CFG.minVelKmh || 0.5;
  const maxAgeSec = CFG.targetMaxAgeSec || 8.0;

  for (const id in state._trackMap){
    const tr = state._trackMap[id];
    const ageSec = (now - tr.lastTs) / 1000;
    if (ageSec > maxAgeSec){
      delete state._trackMap[id];
      continue;
    }

    const decay = Math.exp(-ageSec / 5);
    const speedMps = Math.hypot(tr.vx, tr.vy) * decay;
    const speedKmh = speedMps * 3.6;
    const totalDisp = Math.hypot(tr.x - tr.originX, tr.y - tr.originY);
    const bearingDeg = ((Math.atan2(tr.vx, tr.vy) * 180 / Math.PI) + 360) % 360;
    const distToPhone = Math.hypot(tr.x - phone.x, tr.y - phone.y);

    // Reject jittering stationary APs: require real net displacement + velocity + multi-hit persistence
    const isMoving = speedKmh >= minKmh && totalDisp >= (CFG.targetMinDispM || 0.65);
    const isPersistent = (tr.hits || 1) >= (CFG.targetMinHits || 3);
    const hasMultiSig = (tr.modalities || 1) >= 2 && (tr.sigScore || 0) >= (CFG.targetMinScore || 0.42);

    const score = clamp(
      (tr.sigScore || 0) * 0.45 +
      clamp(speedKmh / 18, 0, 1) * 0.30 +
      (1 / (1 + distToPhone / 20)) * 0.25,
      0, 1
    );

    const trackObj = {
      id: tr.id,
      x: tr.x,
      y: tr.y,
      z: tr.z,
      vx: tr.vx * decay,
      vy: tr.vy * decay,
      speed: speedMps,
      speed_kmh: speedKmh,
      bearing: bearingDeg,
      distToPhone,
      totalDisp,
      size: tr.size,
      strength: tr.strength,
      sigScore: tr.sigScore,
      modalities: tr.modalities,
      hits: tr.hits,
      confirmed: isMoving && isPersistent && hasMultiSig && score >= (CFG.targetMinScore || 0.42),
      score
    };

    allTracks.push(trackObj);
    if (trackObj.confirmed){
      confirmed.push(trackObj);
      if (tr.history.length >= 2){
        confirmedTracks[id] = tr.history.slice();
      }
    }
  }

  confirmed.sort((a, b) => b.score - a.score);
  confirmed.forEach((t, idx) => { t.rank = idx + 1; });

  state.targets = confirmed;
  state.confirmedTargets = confirmed;
  state.confirmedTracks = confirmedTracks;

  const ht = document.getElementById('h-targets');
  if (ht) ht.textContent = confirmed.length;
}

function detectDopplerMotion(){
  state.dopplerTargets = [];
  const activeChanges = [];
  const candidates = [];

  for (const key in state.apDoppler){
    const arr = state.apDoppler[key];
    if (arr.length < 4) continue;
    const recent = arr.slice(-4);
    const nf = Math.max(1.0, (state.learnedNoiseFloor && state.learnedNoiseFloor[key]) || 1.2);
    const threshold = Math.max(2.8, nf * 2.2);

    // Require monotonic or sustained RSSI trend rather than alternating +1/-1 noise
    let netDelta = 0, absSum = 0;
    for (const v of recent){
      netDelta += v;
      absSum += Math.abs(v);
    }
    const directionalRatio = absSum > 1e-6 ? Math.abs(netDelta) / absSum : 0;
    const avgStep = absSum / recent.length;

    if (avgStep > threshold && directionalRatio >= 0.55){
      const pos = state.apPos[key] || state.apPosProv[key];
      if (!pos) continue;
      const wz = rayZOf(key);
      const dopScore = clamp((avgStep - threshold) / 8 + directionalRatio * 0.35, 0, 1);
      const sig = evaluateSignatureAt(pos.x, pos.y, wz, dopScore);
      if (sig.activeModalities >= 2 && sig.combined >= 0.25){
        activeChanges.push({ x: pos.x, y: pos.y, intensity: avgStep });
        candidates.push({
          x: pos.x,
          y: pos.y,
          z: wz,
          size: Math.max(4, avgStep * 1.8),
          strength: sig.combined,
          sigScore: sig.combined,
          modalities: sig.activeModalities
        });
      }
    }
  }

  // Fuse 3D tomographic + holographic motion blobs
  for (const b of (state.motionBlobs || [])){
    const wz = b.z || CFG.phoneZ;
    const blobDop = clamp(b.strength / 1.5, 0, 1);
    const sig = evaluateSignatureAt(b.x, b.y, wz, blobDop);
    if (sig.activeModalities >= 2 && sig.combined >= 0.25){
      candidates.push({
        x: b.x,
        y: b.y,
        z: wz,
        size: b.size || 5,
        strength: sig.combined,
        sigScore: sig.combined,
        modalities: sig.activeModalities
      });
    }
  }

  if (activeChanges.length >= 1){
    let cx = 0, cy = 0, totalInt = 0;
    for (const c of activeChanges){
      cx += c.x * c.intensity;
      cy += c.y * c.intensity;
      totalInt += c.intensity;
    }
    cx /= totalInt; cy /= totalInt;
    state.dopplerTargets.push({
      x:cx, y:cy, z:CFG.phoneZ,
      size: activeChanges.length * 8,
      strength: totalInt / 10
    });
  }

  updateTargetTracks(candidates);

  // Classify only confirmed moving targets into Human / Vehicle / Flying
  let human = 0, vehicle = 0, fly = 0;
  for (const t of state.confirmedTargets){
    const spd = t.speed_kmh || 0;
    const alt = t.z || CFG.phoneZ;
    if (alt > 2.35 && spd > 8) fly++;
    else if (spd >= 15) vehicle++;
    else human++;
  }

  const eh = document.getElementById('st-human');   if (eh) eh.textContent = human;
  const ev = document.getElementById('st-vehicle'); if (ev) ev.textContent = vehicle;
  const ef = document.getElementById('st-flying');  if (ef) ef.textContent = fly;
  const hh = document.getElementById('h-human');   if (hh) hh.textContent = human;
  const hv = document.getElementById('h-vehicle'); if (hv) hv.textContent = vehicle;
  const hf = document.getElementById('h-fly');     if (hf) hf.textContent = fly;
}

window.toggleAPPin = function(key){
  if (state.apPinned[key]){
    delete state.apPinned[key];
  } else {
    const pos = state.apPos[key] || state.apPosProv[key];
    if (pos) state.apPinned[key] = { x: pos.x, y: pos.y };
  }
  if (typeof renderAPDrawer === 'function') renderAPDrawer();
};