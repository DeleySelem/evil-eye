// =====================================================================
// physics.js — physical RF propagation + geometric models
// =====================================================================

const PHYS = {
  c: 299792458.0,
  k_B: 1.380649e-23,
  T0: 290,
  wallDb: { drywall: 3, brick: 6, concrete: 15, window: 2, default: 5 },
  wallFreqScale: { '2.4G': 1.0, '5G': 1.5, '6G': 1.8, 'BLE': 1.0 },
  sigmaRssi: 4.5
};

function fspl(freqHz, d) {
  d = Math.max(1e-3, d);
  return 20 * Math.log10(4 * Math.PI * d * freqHz / PHYS.c);
}

function rssiToDist(rssi, plRef, plExp, sigmaDb = PHYS.sigmaRssi) {
  if (rssi <= -110) return { d: 100, sigma: 50 };
  const safeExp = Math.max(1.0, plExp || 2.5);
  const d = Math.pow(10, (plRef - rssi) / (10 * safeExp));
  const sigma = d * Math.LN10 / (10 * safeExp) * sigmaDb;
  return { d: clamp(d, 0.3, 200), sigma: clamp(sigma, 0.2, 80) };
}

function segIntersect(x1, y1, x2, y2, x3, y3, x4, y4) {
  const d = (x2-x1)*(y4-y3) - (y2-y1)*(x4-x3);
  if (Math.abs(d) < 1e-9) return null;
  const t = ((x3-x1)*(y4-y3) - (y3-y1)*(x4-x3)) / d;
  const u = ((x3-x1)*(y2-y1) - (y3-y1)*(x2-x1)) / d;
  return (t >= 0 && t <= 1 && u >= 0 && u <= 1) ? t : null;
}

function wallCrossing(x1, y1, x2, y2, walls, band = '2.4G') {
  let count = 0, attDb = 0;
  const scale = PHYS.wallFreqScale[band] || 1.0;
  for (const wl of walls || []) {
    const t = segIntersect(x1, y1, x2, y2, wl.x1, wl.y1, wl.x2, wl.y2);
    if (t === null || t < 0.02 || t > 0.98) continue;
    count++;
    const base = PHYS.wallDb[wl.type || 'default'] || PHYS.wallDb.default;
    attDb += base * scale * (wl.conf || 0.5);
  }
  return { count, attDb };
}

function fresnelRadius(freqHz, d1, d2) {
  const s = d1 + d2;
  return s < 1e-6 ? 0 : Math.sqrt(PHYS.c * d1 * d2 / (freqHz * s));
}

function predictRSSI(d, plRef, plExp, wallAttDb = 0) {
  return plRef - 10 * plExp * Math.log10(Math.max(0.3, d)) - wallAttDb;
}

function estimatePLE(samples) {
  if (!samples || samples.length < 4) return null;
  let sw=0, sx=0, sy=0, sxx=0, sxy=0;
  for (const s of samples) {
    if (!s || s.d <= 0.3 || s.d > 100) continue;
    const w = s.w || 1;
    const x = Math.log10(s.d);
    const y = s.rssi;
    sw += w; sx += w*x; sy += w*y;
    sxx += w*x*x; sxy += w*x*y;
  }
  const den = sw*sxx - sx*sx;
  if (Math.abs(den) < 1e-9) return null;
  const slope = (sw*sxy - sx*sy) / den;
  if (slope >= 0) return null;
  const plRef = (sy - slope*sx) / sw;
  const n = -slope / 10;
  if (n < 1.5 || n > 6.0) return null;
  let sse = 0, used = 0;
  for (const s of samples) {
    if (!s || s.d <= 0.3 || s.d > 100) continue;
    const pred = plRef + slope * Math.log10(s.d);
    sse += (s.rssi - pred) ** 2; used++;
  }
  if (!used) return null;
  return { plExp: n, plRef, rms: Math.sqrt(sse / used), n: used };
}

function zPrior(band) {
  if (band === 'BLE') return { mean: 1.0, sigma: 0.8 };
  if (band === '5G')  return { mean: 2.7, sigma: 0.7 };
  return { mean: 2.5, sigma: 0.9 };
}

function leoSlantRange(elDeg, altKm, hTargetM = 1.5) {
  const R   = 6371000 + hTargetM;
  const rS  = 6371000 + altKm * 1000;
  const el  = elDeg * Math.PI / 180;
  const cosEl = Math.cos(el);
  return -R * Math.sin(el) + Math.sqrt(Math.max(0, rS*rS - R*R*cosEl*cosEl));
}

function voxelSize() {
  const safeN = Math.max(1, state.N || 32);
  const safeS = Math.max(1, CFG.nSlabs || 30);
  return {
    x: 2 * state.mapHalf / safeN,
    y: 2 * state.mapHalf / safeN,
    z: CFG.hRange / safeS,
    volume: (2*state.mapHalf/safeN)**2 * (CFG.hRange/safeS)
  };
}