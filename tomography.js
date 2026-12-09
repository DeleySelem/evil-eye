// =============================================================
// Ray building, sinogram, FBP, SIRT, motion, structure, holo
// =============================================================            
function updateMapSize(){
  if (state.flags && state.flags.autoAdjust === false){
    const el = document.getElementById('st-mapHalf');
    if (el) el.textContent = state.mapHalf.toFixed(0) + 'm';
    const sg = document.getElementById('st-grid');
    if (sg) sg.textContent = `${state.N}x${state.N}x${CFG.nSlabs}`;
    return;
  }

  let maxAbs = 15;
  for (const p of (state.phoneTrack || [])){
    maxAbs = Math.max(maxAbs, Math.abs(p.x || 0), Math.abs(p.y || 0));
  }
  for (const k in state.apPos){
    const ap = state.apPos[k];
    if (ap && !ap.isAnchor){
      maxAbs = Math.max(maxAbs, Math.abs(ap.x || 0), Math.abs(ap.y || 0));
    }
  }
  for (const t of (state.confirmedTargets || [])){
    maxAbs = Math.max(maxAbs, Math.abs(t.x || 0), Math.abs(t.y || 0));
  }

  let maxR = 0;
  for (const k in state.apRange){
    if (k !== ANCHOR_KEY && Number.isFinite(state.apRange[k])){
      maxR = Math.max(maxR, Math.min(state.apRange[k], CFG.maxMapHalf * 0.45));
    }
  }

  let satHalf = 0;
  if (state.satImageBounds){
    const satSpan = Math.max(
      Math.abs(state.satImageBounds.lx1 - state.satImageBounds.lx0),
      Math.abs(state.satImageBounds.ly1 - state.satImageBounds.ly0)
    );
    if (satSpan > 20) satHalf = satSpan * 0.42;
  }

  const baseSpan = Math.max(maxAbs + maxR * 0.5, satHalf * 0.75, CFG.minMapHalf);
  const newHalf = clamp(
    baseSpan * (1 + (state.mapMarginPct || 30) / 100),
    CFG.minMapHalf,
    CFG.maxMapHalf
  );

  const delta = Math.abs(newHalf - state.mapHalf) / Math.max(1, state.mapHalf);
  if (delta > 0.08){
    state.mapHalf = state.mapHalf * 0.4 + newHalf * 0.6;
    const newN = clamp(Math.round(28 + (state.mapHalf / 120) * 28), 24, 96);
    if (newN !== state.N){
      state.N = newN;
      state.volCum = state.volBg = state.volSIRT = state.volFBP = state.volACCUM = null;
      state.wallProb = null;
      state.holoPrev = null;
      state.holoDelta = null;
    }
    state.holoField = null;
    state.holoFieldDirty = true;
    const el = document.getElementById('st-mapHalf');
    if (el) el.textContent = state.mapHalf.toFixed(0) + 'm';
    const sg = document.getElementById('st-grid');
    if (sg) sg.textContent = `${state.N}x${state.N}x${CFG.nSlabs}`;

    const refPos = state.devicePos || state.browserGeo;
    if (refPos && typeof shouldRefreshSatImage === 'function' && typeof fetchSatelliteImage === 'function'){
      const lat = state.devicePos ? state.lat : state.browserGeo.lat;
      const lon = state.devicePos ? state.lon : state.browserGeo.lon;
      if (Number.isFinite(lat) && Number.isFinite(lon) && shouldRefreshSatImage(lat, lon)){
        fetchSatelliteImage(lat, lon);
      }
    }
  }

  const clampM = state.mapHalf * CFG.apClampFraction;
  for (const k in state.apPos){
    if (state.apPos[k] && !state.apPos[k].isAnchor){
      state.apPos[k].x = clamp(state.apPos[k].x, -clampM, clampM);
      state.apPos[k].y = clamp(state.apPos[k].y, -clampM, clampM);
    }
  }
  for (const k in state.apPosProv){
    if (state.apPosProv[k]){
      state.apPosProv[k].x = clamp(state.apPosProv[k].x, -clampM, clampM);
      state.apPosProv[k].y = clamp(state.apPosProv[k].y, -clampM, clampM);
    }
  }
}

function buildRays(){
  state.rays = []; state.raysMeas = [];
  const realAPs = Object.keys(state.apPos).filter(k => !state.apPos[k].isAnchor)
    .concat(Object.keys(state.apPosProv));
  const posOf  = k => state.apPos[k] || state.apPosProv[k];
  const confOf = k => k === ANCHOR_KEY ? 1.0 : (posOf(k)?.conf || 0.3);
  const zOf    = k => rayZOf(k);
  const phone  = (typeof fusedPhonePos === 'function')
    ? fusedPhonePos()
    : (state.phoneTrack[state.phoneTrack.length - 1] || state.devicePos || { x:0, y:0 });

  for (let i = 0; i < realAPs.length; i++){
    for (let j = i+1; j < realAPs.length; j++){
      const a = posOf(realAPs[i]), b = posOf(realAPs[j]);
      if (!a || !b) continue;
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const expected = CFG.plRef_wifi - 10*CFG.plExp_wifi*Math.log10(Math.max(1, d));
      const ra = state.apLastRssi[realAPs[i]] ?? -70;
      const rb = state.apLastRssi[realAPs[j]] ?? -70;
      const excess = Math.max(0.02, (expected - (ra+rb)/2) / 40);
      const w = Math.min(confOf(realAPs[i]), confOf(realAPs[j]));
      state.rays.push({
        x1:a.x, y1:a.y, z1:zOf(realAPs[i]),
        x2:b.x, y2:b.y, z2:zOf(realAPs[j])
      });
      state.raysMeas.push(excess * w);
    }
  }
  for (const k of realAPs){
    const pos = posOf(k);
    const rssiCur = state.apLastRssi[k] ?? state.anchorRSSI[k];
    if (!pos || rssiCur === undefined) continue;
    const d = Math.hypot(pos.x - phone.x, pos.y - phone.y);
    const kind = state.apKind[k] || 'WiFi';
    const plRef = kind === 'BLE' ? CFG.plRef_ble : CFG.plRef_wifi;
    const plExp = kind === 'BLE' ? CFG.plExp_ble : CFG.plExp_wifi;
    const expected = plRef - 10*plExp*Math.log10(Math.max(1, d));
    const dopArr = state.apDoppler[k] || [];
    const dopVar = dopArr.length >= 2 ? Math.abs(dopArr[dopArr.length - 1] - dopArr[dopArr.length - 2]) / 25 : 0;
    const excess = Math.max(0.03, (expected - rssiCur) / 40 + dopVar);
    state.rays.push({
      x1:phone.x, y1:phone.y, z1:ANCHOR_Z,
      x2:pos.x, y2:pos.y, z2:zOf(k)
    });
    state.raysMeas.push(excess * confOf(k));
  }

  const hr = document.getElementById('h-rays');  if (hr) hr.textContent = state.rays.length;
  const sr = document.getElementById('st-rays'); if (sr) sr.textContent = state.rays.length;
}

function buildSinogram(){
  const nT = CFG.nTheta, nR = CFG.nRho;
  const rhoMax = state.mapHalf * Math.SQRT2;
  const sino = new Float32Array(nT*nR);
  const w = new Float32Array(nT*nR);
  const sT = 2.5, sR = 2.0;
  const spT = Math.ceil(sT*2.5), spR = Math.ceil(sR*2.5);

  for (let r = 0; r < state.rays.length; r++){
    const ray = state.rays[r];
    const dx = ray.x2 - ray.x1, dy = ray.y2 - ray.y1;
    const len = Math.hypot(dx, dy); if (len < 1e-6) continue;
    let theta = Math.atan2(dx, -dy);
    let rho = (dx*ray.y1 - dy*ray.x1) / len;
    if (theta < 0){ theta += Math.PI; rho = -rho; }
    if (theta >= Math.PI){ theta -= Math.PI; rho = -rho; }
    const val = state.raysMeas[r] || 0;
    const tB = theta / Math.PI * nT;
    const rB = (rho + rhoMax) / (2*rhoMax) * nR;
    const tC = Math.round(tB), rC = Math.round(rB);
    for (let dt = -spT; dt <= spT; dt++){
      let ti = tC + dt;
      if (ti < 0) ti += nT;
      if (ti >= nT) ti -= nT;
      for (let dr = -spR; dr <= spR; dr++){
        const ri = rC + dr; if (ri < 0 || ri >= nR) continue;
        const ww = Math.exp(-(dt*dt)/(2*sT*sT) - (dr*dr)/(2*sR*sR));
        const idx = ti*nR + ri;
        sino[idx] += val * ww;
        w[idx] += ww;
      }
    }
  }
  for (let i = 0; i < sino.length; i++) if (w[i] > 1e-10) sino[i] /= w[i];
  state.sinogram = sino;

  if (!state.sinoAccum) state.sinoAccum = new Float32Array(nT*nR);
  const alpha = 1 / Math.max(10, state.maxHistory);
  for (let i = 0; i < sino.length; i++)
    state.sinoAccum[i] = state.sinoAccum[i] * (1-alpha) + sino[i] * alpha;
}

function fbpReconstruct(){
  if (!state.sinoAccum) return null;
  const nT = CFG.nTheta, nR = CFG.nRho, N = state.N;
  const half = state.mapHalf, rhoMax = half * Math.SQRT2;
  const recon = new Float32Array(N*N);
  const filtered = [];
  for (let t = 0; t < nT; t++){
    const row = new Float64Array(nR);
    for (let r = 0; r < nR; r++) row[r] = state.sinoAccum[t*nR + r];
    filtered.push(applyRamLak(row));
  }
  for (let t2 = 0; t2 < nT; t2++){
    const theta = t2/nT * Math.PI;
    const cosT = Math.cos(theta), sinT = Math.sin(theta);
    const fRow = filtered[t2];
    for (let iy = 0; iy < N; iy++){
      const wy = (iy+0.5)/N * 2*half - half;
      for (let ix = 0; ix < N; ix++){
        const wx = (ix+0.5)/N * 2*half - half;
        const rho = wx*cosT + wy*sinT;
        const rBin = (rho+rhoMax)/(2*rhoMax)*(nR-1);
        const ri = Math.floor(rBin), frac = rBin - ri;
        if (ri >= 0 && ri < nR-1)
          recon[iy*N+ix] += fRow[ri]*(1-frac) + fRow[ri+1]*frac;
      }
    }
  }
  const scale = Math.PI/(2*nT);
  for (let i = 0; i < recon.length; i++)
    recon[i] = Math.max(0, recon[i] * scale);
  return recon;
}

function traceRay3D(x1, y1, z1, x2, y2, z2, N, nS, half, hRange){
  const gx1 = (x1 + half)/(2*half)*N;
  const gy1 = (y1 + half)/(2*half)*N;
  const gz1 = (z1/hRange)*nS;
  const gx2 = (x2 + half)/(2*half)*N;
  const gy2 = (y2 + half)/(2*half)*N;
  const gz2 = (z2/hRange)*nS;
  const dx = gx2-gx1, dy = gy2-gy1, dz = gz2-gz1;
  const steps = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) * 2.5;
  if (steps < 1) return [];
  const sx = dx/steps, sy = dy/steps, sz = dz/steps;
  const stepLen = Math.sqrt(
    (sx*(2*half/N))**2 + (sy*(2*half/N))**2 + (sz*(hRange/nS))**2
  );
  const visited = {};
  let px = gx1, py = gy1, pz = gz1;
  for (let s = 0; s <= steps; s++){
    const ix = Math.floor(px), iy = Math.floor(py), iz = Math.floor(pz);
    if (ix >= 0 && ix < N && iy >= 0 && iy < N && iz >= 0 && iz < nS){
      const idx = iz*N*N + iy*N + ix;
      visited[idx] = (visited[idx] || 0) + stepLen;
    }
    px += sx; py += sy; pz += sz;
  }
  return Object.keys(visited).map(k => ({ idx: +k, w: visited[k] }));
}

function sirt3D(){
  if (state.rays.length === 0) return null;
  const N = state.N, nS = CFG.nSlabs, half = state.mapHalf;
  const total = N*N*nS;
  const x = new Float32Array(total);
  const A = [], b = [];
  for (let r = 0; r < state.rays.length; r++){
    const ray = state.rays[r];
    if (ray.z1 == null || ray.z2 == null) continue;
    const cells = traceRay3D(
      ray.x1, ray.y1, ray.z1, ray.x2, ray.y2, ray.z2,
      N, nS, half, CFG.hRange
    );
    if (cells.length){ A.push(cells); b.push(state.raysMeas[r] || 0); }
  }
  if (A.length === 0) return null;

  const rowSum = new Float32Array(A.length);
  const colSum = new Float32Array(total);
  for (let r = 0; r < A.length; r++){
    let rs = 0;
    for (const c of A[r]){ rs += c.w; colSum[c.idx] += c.w; }
    rowSum[r] = rs;
  }
  for (let it = 0; it < CFG.sirtIter; it++){
    const Ax = new Float32Array(A.length);
    const res = new Float32Array(A.length);
    const corr = new Float32Array(total);
    for (let r = 0; r < A.length; r++){
      let s = 0;
      for (const c of A[r]) s += c.w * x[c.idx];
      Ax[r] = s;
    }
    for (let r = 0; r < A.length; r++)
      res[r] = rowSum[r] > 1e-10 ? (b[r] - Ax[r]) / rowSum[r] : 0;
    for (let r = 0; r < A.length; r++)
      for (const c of A[r]) corr[c.idx] += c.w * res[r];
    for (let i = 0; i < total; i++){
      if (colSum[i] > 1e-10) x[i] += 0.6 * corr[i] / colSum[i];
      if (x[i] < 0) x[i] = 0;
    }
  }
  return x;
}

function calcHoloField(force){
  if (!force && !state.holoFieldDirty) return;
  const N = state.N, nS = CFG.nSlabs, half = state.mapHalf;
  const n = N*N*nS;

  if (!state.holoField || state.holoField.length !== n)
    state.holoField = new Float32Array(n);
  if (!state.holoPrev || state.holoPrev.length !== n)
    state.holoPrev = new Float32Array(n);
  if (!state.holoDelta || state.holoDelta.length !== n)
    state.holoDelta = new Float32Array(n);

  state.holoPrev.set(state.holoField);
  state.holoField.fill(0);

  const phone = (typeof fusedPhonePos === 'function')
    ? fusedPhonePos()
    : (state.phoneTrack[state.phoneTrack.length - 1] || state.devicePos || { x:0, y:0 });

  // Build emitters from localized APs, provisional APs, and range-ring virtual emitters
  const emitters = [];
  const allKeys = Object.keys(state.apLastRssi || {});
  for (let idx = 0; idx < allKeys.length && emitters.length < 16; idx++){
    const key = allKeys[idx];
    const rssi = state.apLastRssi[key];
    const kind = state.apKind[key] || 'WiFi';
    const band = state.apBand[key] || '2.4G';
    const freqHz = band === '5G' ? 5.2e9 : (kind === 'BLE' ? 2.402e9 : 2.437e9);
    const apZ = rayZOf(key);
    const dopArr = state.apDoppler[key] || [];
    const nf = (state.learnedNoiseFloor && state.learnedNoiseFloor[key]) || 1.2;
    const lastDiff = dopArr.length ? Math.abs(dopArr[dopArr.length - 1]) : 0;
    const dopBoost = 1 + clamp(Math.max(0, lastDiff - nf) / 8, 0, 1.5);
    const signalWeight = clamp((rssi + 100) / 65, 0.15, 1.0) * dopBoost;

    const pos = state.apPos[key] || state.apPosProv[key];
    if (pos){
      emitters.push({
        x: pos.x, y: pos.y, z: apZ,
        amp: (pos.conf || 0.45) * signalWeight,
        freqHz,
        phaseShift: (lastDiff * 0.25)
      });
    } else {
      // Unlocalized AP: project onto its range shell around phone using deterministic hash azimuth
      let h = 2166136261;
      for (let c = 0; c < key.length; c++){
        h ^= key.charCodeAt(c);
        h = Math.imul(h, 16777619);
      }
      const az = ((h >>> 0) % 360) * D2R;
      const r = Math.min(state.apRange[key] || rssiToRange(rssi, kind), half * 0.85);
      emitters.push({
        x: phone.x + Math.sin(az) * r,
        y: phone.y + Math.cos(az) * r,
        z: apZ,
        amp: 0.35 * signalWeight,
        freqHz,
        phaseShift: (lastDiff * 0.25)
      });
    }
  }

  // Add phone reference transceiver + LEO/GNSS overhead wave terms
  emitters.push({
    x: phone.x, y: phone.y, z: CFG.phoneZ,
    amp: 0.55,
    freqHz: CFG.wifiFreq,
    phaseShift: 0
  });

  if (state.flags.leoPrior && state.leo && state.leo.length){
    for (const l of state.leo.slice(0, 4)){
      const azRad = (l.az || 0) * D2R;
      const elRad = Math.max(5, l.el || 30) * D2R;
      const rProj = half * 0.85 * Math.cos(elRad);
      emitters.push({
        x: phone.x + Math.sin(azRad) * rProj,
        y: phone.y + Math.cos(azRad) * rProj,
        z: CFG.hRange * 0.95,
        amp: 0.22 * Math.sin(elRad),
        freqHz: 2.4e9,
        phaseShift: ((l.doppler_hz || 0) / 50000)
      });
    }
  }

  if (emitters.length === 0){
    state.holoFieldDirty = false;
    return;
  }

  const reBuf = new Float32Array(n);
  const imBuf = new Float32Array(n);
  const stride = Math.max(1, CFG.holoStride);
  const N2 = N * N;

  for (const em of emitters){
    const k = TAU * em.freqHz / CFG.lightSpeed;
    for (let s = 0; s < nS; s += stride){
      const wz = (s+0.5)/nS * CFG.hRange;
      const dz = wz - em.z;
      const zAtten = Math.exp(-0.18 * dz * dz);
      for (let iy = 0; iy < N; iy += stride){
        const wy = (iy+0.5)/N * 2*half - half;
        for (let ix = 0; ix < N; ix += stride){
          const wx = (ix+0.5)/N * 2*half - half;
          const dist = Math.hypot(wx - em.x, wy - em.y, dz);
          const idx = s*N2 + iy*N + ix;
          const wp = (state.wallProb && state.wallProb[idx]) || 0;
          const edge = (typeof satEdgeAt === 'function') ? satEdgeAt(wx, wy) : 0;
          const scatterAtten = (1 + 0.35 * wp + 0.25 * edge) / (1 + dist * 0.12);
          const phase = k * dist + em.phaseShift;
          const amp = em.amp * zAtten * scatterAtten;
          reBuf[idx] += amp * Math.cos(phase);
          imBuf[idx] += amp * Math.sin(phase);
        }
      }
    }
  }

  let maxMag = 0;
  for (let i = 0; i < n; i++){
    const mag = Math.sqrt(reBuf[i]*reBuf[i] + imBuf[i]*imBuf[i]);
    state.holoField[i] = mag;
    if (mag > maxMag) maxMag = mag;
  }
  if (maxMag > 0){
    for (let i = 0; i < n; i++){
      state.holoField[i] /= maxMag;
      state.holoDelta[i] = Math.abs(state.holoField[i] - state.holoPrev[i]);
    }
  }

  state.holoFieldDirty = false;
}

function buildSpatialSignalPrior(){
  // Synthesizes a 3D signal-density prior across all XY Z-slabs from AP range rings,
  // satellite/cell perturbations, and satellite/building edge priors so XY Z-slabs
  // always contain physically grounded RF structure even before full AP triangulation.
  const N = state.N, nS = CFG.nSlabs, half = state.mapHalf;
  const total = N * N * nS;
  const prior = new Float32Array(total);
  const N2 = N * N;

  const phone = (typeof fusedPhonePos === 'function')
    ? fusedPhonePos()
    : (state.phoneTrack[state.phoneTrack.length - 1] || state.devicePos || { x:0, y:0 });

  const apKeys = Object.keys(state.apLastRssi || {});
  const satBoost = 1 + clamp(state.satPerturb || 0, 0, 1) * 0.4;

  for (let s = 0; s < nS; s++){
    const wz = (s + 0.5) / nS * CFG.hRange;
    const off = s * N2;
    for (let iy = 0; iy < N; iy++){
      const wy = (iy + 0.5) / N * 2 * half - half;
      for (let ix = 0; ix < N; ix++){
        const wx = (ix + 0.5) / N * 2 * half - half;
        const idx = off + iy * N + ix;
        let acc = 0;

        for (const k of apKeys){
          const rssi = state.apLastRssi[k];
          const kind = state.apKind[k] || 'WiFi';
          const apZ = rayZOf(k);
          const zSigma = kind === 'BLE' ? 0.75 : 0.95;
          const zW = Math.exp(-((wz - apZ) ** 2) / (2 * zSigma * zSigma));
          const sigStrength = clamp((rssi + 100) / 60, 0.1, 1.0);
          const pos = state.apPos[k] || state.apPosProv[k];

          if (pos){
            const d = Math.hypot(wx - pos.x, wy - pos.y);
            const sigmaXY = Math.max(2.5, (pos.rms || 4.0) * 0.8);
            const spatialW = Math.exp(-(d * d) / (2 * sigmaXY * sigmaXY));
            acc += sigStrength * zW * spatialW * (pos.conf || 0.4);
          } else {
            const rEst = Math.min(state.apRange[k] || rssiToRange(rssi, kind), half * 0.9);
            const dPhone = Math.hypot(wx - phone.x, wy - phone.y);
            const ringSigma = Math.max(3.0, rEst * 0.25);
            const ringW = Math.exp(-((dPhone - rEst) ** 2) / (2 * ringSigma * ringSigma));
            acc += sigStrength * zW * ringW * 0.35;
          }
        }

        const edge = (typeof satEdgeAt === 'function') ? satEdgeAt(wx, wy) : 0;
        const wp = (state.wallProb && state.wallProb[idx]) || 0;
        const structTerm = (edge * 0.22 + wp * 0.35) * Math.exp(-((wz - 1.5) ** 2) / 2.2);

        prior[idx] = (acc * satBoost) + structTerm;
      }
    }
  }

  let maxP = 0;
  for (let i = 0; i < total; i++) if (prior[i] > maxP) maxP = prior[i];
  if (maxP > 1e-6){
    for (let i = 0; i < total; i++) prior[i] /= maxP;
  }
  return prior;
}

function detectMotion(){
  state.currentZones = [];
  if (!state.volCum || !state.volBg){ state.motionBlobs = []; return; }
  const N = state.N, nS = CFG.nSlabs, half = state.mapHalf;
  const n = N*N*nS;
  const diff = new Float32Array(n);

  // Combine volumetric residual, holographic temporal delta, and satellite/cell perturbation
  const satGain = 1 + clamp(state.satPerturb || 0, 0, 1) * 0.5;
  for (let i = 0; i < n; i++){
    const tomoRes = Math.max(0, state.volCum[i] - state.volBg[i]);
    const holoRes = (state.holoDelta && state.holoDelta[i]) ? state.holoDelta[i] * 0.65 : 0;
    const combined = (tomoRes * 0.65 + holoRes * 0.35) * satGain;
    diff[i] = combined > CFG.motionThresh ? combined : 0;
  }

  const visited = new Uint8Array(n), blobs = [];
  for (let s = 0; s < nS; s++){
    const off = s*N*N;
    for (let iy = 0; iy < N; iy++) for (let ix = 0; ix < N; ix++){
      const idx = off + iy*N + ix;
      if (visited[idx] || diff[idx] <= 0) continue;
      const stack = [idx], cells = [];
      visited[idx] = 1;
      while (stack.length){
        const c = stack.pop(); cells.push(c);
        const cx = c % N, cy = Math.floor((c % (N*N))/N);
        for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]){
          const nx = cx+dx, ny = cy+dy;
          if (nx < 0 || nx >= N || ny < 0 || ny >= N) continue;
          const ni = off + ny*N + nx;
          if (!visited[ni] && diff[ni] > 0){ visited[ni] = 1; stack.push(ni); }
        }
      }
      if (cells.length < 3) continue;
      let sx = 0, sy = 0, sw = 0;
      for (const c of cells){
        const wCell = diff[c];
        sx += (c % N) * wCell;
        sy += Math.floor((c % (N*N))/N) * wCell;
        sw += wCell;
      }
      if (sw <= 1e-6) continue;
      const wx = ((sx/sw)+0.5)/N * 2*half - half;
      const wy = ((sy/sw)+0.5)/N * 2*half - half;
      const wz = (s+0.5)/nS * CFG.hRange;
      blobs.push({ x:wx, y:wy, z:wz, size:cells.length, strength:sw });
    }
  }
  state.motionBlobs = blobs;

  for (const z of state.dynamicZones) z.strength *= CFG.dynamicZoneDecay;
  for (const b of blobs){
    const nz = {
      x:b.x, y:b.y, z:b.z,
      radius: Math.max(2, Math.sqrt(b.size) * 0.4),
      strength: b.strength,
      born: Date.now()
    };
    let merged = false;
    for (const ez of state.dynamicZones){
      if (Math.hypot(ez.x-nz.x, ez.y-nz.y, ez.z-nz.z) < ez.radius + nz.radius){
        ez.x = (ez.x + nz.x)/2;
        ez.y = (ez.y + nz.y)/2;
        ez.z = (ez.z + nz.z)/2;
        ez.radius = Math.max(ez.radius, nz.radius);
        ez.strength = Math.max(ez.strength, nz.strength);
        ez.born = Date.now();
        merged = true; break;
      }
    }
    if (!merged) state.dynamicZones.push(nz);
  }
  state.dynamicZones = state.dynamicZones.filter(z => z.strength > 0.05);

  state.currentZones = blobs.map(b => ({
    x:b.x, y:b.y, z:b.z,
    radius: Math.max(2, Math.sqrt(b.size) * 0.4)
  }));

  for (let i = 0; i < n; i++)
    state.volBg[i] = state.volBg[i]*CFG.bgDecay + state.volCum[i]*(1-CFG.bgDecay);
}

function analyzeStructure(){
  if (!state.volCum) return;
  const N = state.N, nS = CFG.nSlabs, half = state.mapHalf;
  const n = N*N*nS;

  if (!state.wallProb || state.wallProb.length !== n)
    state.wallProb = new Float32Array(n);

  let maxV = 0;
  for (let i = 0; i < n; i++) if (state.volCum[i] > maxV) maxV = state.volCum[i];
  if (maxV < 0.02) return;

  const roads = [], buildings = [], wallSegments = [];
  const thresh = 0.12 * maxV;
  const voxW = (2 * half) / N;

  for (let s = 1; s < nS-1; s++){
    const off = s*N*N;
    for (let iy = 1; iy < N-1; iy++){
      for (let ix = 1; ix < N-1; ix++){
        const v = state.volCum[off + iy*N + ix];
        if (v < thresh) continue;

        const gxH = state.volCum[off + iy*N + ix+1] - state.volCum[off + iy*N + ix-1];
        const gyH = state.volCum[off + (iy+1)*N + ix] - state.volCum[off + (iy-1)*N + ix];
        const gXY = Math.hypot(gxH, gyH) / maxV;
        const gZ  = Math.abs(
          state.volCum[off + N*N + iy*N + ix] -
          state.volCum[off - N*N + iy*N + ix]
        ) / maxV;

        const wx = (ix+0.5)/N * 2*half - half;
        const wy = (iy+0.5)/N * 2*half - half;
        const wz = (s+0.5)/nS * CFG.hRange;

        const satEdge = (typeof satEdgeAt === 'function') ? satEdgeAt(wx, wy) : 0;
        const edgeWeight = state.satImage ? (0.5 + satEdge) : 1.0;

        const wallScore = clamp((gXY / (gZ + 0.05) / 3) * edgeWeight, 0, 1);
        const idx = off + iy*N + ix;
        state.wallProb[idx] = state.wallProb[idx] * CFG.wallProbDecay +
                              wallScore * (1 - CFG.wallProbDecay);

        if (state.wallProb[idx] > 0.45 && s === Math.floor(nS * 0.5) && wallSegments.length < 48){
          const tangent = Math.atan2(gyH, gxH) + Math.PI / 2;
          const segHalf = voxW * 0.7;
          wallSegments.push({
            x1: wx - Math.cos(tangent) * segHalf,
            y1: wy - Math.sin(tangent) * segHalf,
            x2: wx + Math.cos(tangent) * segHalf,
            y2: wy + Math.sin(tangent) * segHalf,
            conf: state.wallProb[idx],
            type: state.wallProb[idx] > 0.72 ? 'concrete' : 'drywall'
          });
        }

        if (gZ < CFG.roadGradZ && gXY < 0.3 && ((ix + iy) & 1) === 0)
          roads.push({ x:wx, y:wy, z:wz, conf:v/maxV });

        if (gXY > CFG.buildingGradXY && gZ < gXY * 0.6){
          const angle = Math.atan2(gyH, gxH);
          const conf = (v/maxV) * (0.5 + satEdge * 0.5);
          buildings.push({ x:wx, y:wy, z:wz, angle, conf, strength:gXY });
        }
      }
    }
  }

  state.roads = roads;
  state.buildings = buildings;
  if (wallSegments.length > 0) state.walls = wallSegments;

  const sym = [];
  const maxPairs = 2000;
  let checked = 0;
  outer:
  for (let i = 0; i < buildings.length; i++){
    for (let j = i+1; j < buildings.length; j++){
      const bi = buildings[i], bj = buildings[j];
      const mirrorDist = Math.hypot(bi.x + bj.x, bi.y + bj.y);
      if (mirrorDist > CFG.symmetryXYTol) continue;
      if (Math.abs(bi.z - bj.z) > 0.5) continue;
      let da = bi.angle + bj.angle;
      da = Math.atan2(Math.sin(da), Math.cos(da));
      if (Math.abs(da) > CFG.symmetryAngleTol) continue;
      sym.push({
        x1:bi.x, y1:bi.y, z1:bi.z,
        x2:bj.x, y2:bj.y, z2:bj.z,
        strength: bi.conf * bj.conf
      });
      if (++checked > maxPairs) break outer;
      if (sym.length >= 32) break outer;
    }
  }
  state.symmetryMatches = sym;
}

function allocVolume(){
  const n = state.N * state.N * CFG.nSlabs;
  if (!state.volCum || state.volCum.length !== n){
    state.volCum   = new Float32Array(n);
    state.volBg    = new Float32Array(n);
    state.volSIRT  = new Float32Array(n);
    state.volFBP   = new Float32Array(n);
    state.volACCUM = new Float32Array(n);
    state.wallProb = new Float32Array(n);
    state.holoField = null;
    state.holoPrev  = null;
    state.holoDelta = null;
    state.holoFieldDirty = true;
  }
  const sg = document.getElementById('st-grid');
  if (sg) sg.textContent = `${state.N}x${state.N}x${CFG.nSlabs}`;
}

function recon(){
  allocVolume();
  const n = state.volCum.length;
  const apCount = Object.keys(state.apLastRssi || {}).length;

  // Always update holographic field first so interference + temporal delta are ready
  calcHoloField(true);
  const prior = buildSpatialSignalPrior();

  if (state.rays.length === 0){
    // Populate volume from spatial prior + holographic interference when <2 rays exist
    for (let i = 0; i < n; i++){
      const holoV = state.holoField ? state.holoField[i] : 0;
      const val = prior[i] * 0.65 + holoV * 0.35;
      state.volCum[i] = state.volCum[i] * 0.75 + val * 0.25;
    }
    detectMotion();
    analyzeStructure();
    if (state.flags.multiDoppler && typeof detectDopplerMotion === 'function') {
      detectDopplerMotion();
    }
    let fill = 0;
    for (let i = 0; i < n; i++) if (state.volCum[i] > 1e-4) fill++;
    const sf = document.getElementById('st-fill');
    if (sf) sf.textContent = fill;
    return;
  }

  const newSIRT = sirt3D();
  let maxS = 0;
  if (newSIRT){
    for (let i = 0; i < newSIRT.length; i++) if (newSIRT[i] > maxS) maxS = newSIRT[i];
    if (maxS > 0){
      for (let i = 0; i < newSIRT.length; i++) state.volSIRT[i] = newSIRT[i] / maxS;
    }
  }

  const newFBP = fbpReconstruct();
  let maxF = 0;
  if (newFBP){
    for (let i = 0; i < newFBP.length; i++) if (newFBP[i] > maxF) maxF = newFBP[i];
    if (maxF > 0) for (let i = 0; i < newFBP.length; i++) newFBP[i] /= maxF;
    const N2 = state.N * state.N;
    for (let s = 0; s < CFG.nSlabs; s++){
      const wz = (s + 0.5) / CFG.nSlabs * CFG.hRange;
      const zWeight = 0.45 + 0.55 * Math.exp(-((wz - CFG.phoneZ) ** 2) / 1.8);
      for (let i = 0; i < N2; i++){
        state.volFBP[s*N2 + i] = newFBP[i] * zWeight;
      }
    }
  }

  for (let i = 0; i < n; i++){
    const sirtVal = maxS > 0 ? state.volSIRT[i] : prior[i];
    state.volACCUM[i] = state.volACCUM[i]*0.90 + sirtVal*0.10;
  }

  const wSum = Math.max(0.01, (state.opSIRT || 0) + (state.opFBP || 0) + (state.opACCUM || 0));
  for (let i = 0; i < n; i++){
    let blended = 0;
    if (state.opSIRT  > 0) blended += (maxS > 0 ? state.volSIRT[i] : prior[i]) * state.opSIRT;
    if (state.opFBP   > 0) blended += (maxF > 0 ? state.volFBP[i]  : prior[i]) * state.opFBP;
    if (state.opACCUM > 0) blended += state.volACCUM[i] * state.opACCUM;
    blended /= wSum;

    // Fuse spatial AP/satellite/wall prior and holographic interference into every Z-slab
    const holoV = (state.flags.holo && state.holoField) ? state.holoField[i] : 0;
    const fused = blended * 0.55 + prior[i] * 0.25 + holoV * 0.20;

    if (state.flags.trails)
      state.volCum[i] = Math.max(state.volCum[i]*0.96, fused);
    else
      state.volCum[i] = state.volCum[i]*0.70 + fused*0.30;
  }

  detectMotion();
  analyzeStructure();
  if (state.flags.multiDoppler) detectDopplerMotion();

  if (state.iteration > 2 && state.dynamicZones.length > 0){
    const N = state.N, nS = CFG.nSlabs, half = state.mapHalf;
    for (const z of state.dynamicZones){
      const nX = Math.floor((z.x + half)/(2*half) * N);
      const nY = Math.floor((z.y + half)/(2*half) * N);
      const nZ = Math.floor((z.z / CFG.hRange) * nS);
      const rad = Math.ceil(z.radius / (2*half/N));
      for (let dz = -2; dz <= 2; dz++)
        for (let dy = -rad; dy <= rad; dy++)
          for (let dx = -rad; dx <= rad; dx++){
            const ix = nX+dx, iy = nY+dy, iz = nZ+dz;
            if (ix >= 0 && ix < N && iy >= 0 && iy < N && iz >= 0 && iz < nS)
              state.volCum[iz*N*N + iy*N + ix] *= CFG.dynamicSuppress;
          }
    }
  }

  let fill = 0;
  for (let i = 0; i < n; i++)
    if (state.volCum[i] > 1e-4) fill++;
  const sf = document.getElementById('st-fill');
  if (sf) sf.textContent = fill;
  if (apCount > 0 && fill === 0){
    for (let i = 0; i < n; i++) state.volCum[i] = prior[i];
  }
}