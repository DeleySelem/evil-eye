// =====================================================================
// render.js — evil eye 3D view, overlays, per-AP sinogram, slice
// =====================================================================

function maxZSlabs() {
  return Math.max(1, CFG.nSlabs || CFG.nSlabsMax || 12);
}

function fusedPhonePos() {
  if (state._kfPhone && typeof state._kfPhone.pos === 'function') {
    return state._kfPhone.pos();
  }
  if (state.devicePos) return { x: state.devicePos.x, y: state.devicePos.y, sigma: 10 };
  const last = state.phoneTrack && state.phoneTrack[state.phoneTrack.length - 1];
  return last ? { x: last.x, y: last.y, sigma: 10 } : { x: 0, y: 0, sigma: 10 };
}

function rankThreats(targets) {
  if (!Array.isArray(targets) || !targets.length) return [];
  const phone = fusedPhonePos();
  return targets.filter(t => t && t.confirmed).map((t, idx) => {
    const dist = Math.hypot((t.x || 0) - phone.x, (t.y || 0) - phone.y);
    const speed = t.speed_kmh || 0;
    const score = clamp((speed / 25) * 0.45 + (1 / (1 + dist / 15)) * 0.35 + (t.sigScore || 0.4) * 0.20, 0, 1);
    return { ...t, rank: t.rank || (idx + 1), distToPhone: dist, score };
  }).sort((a, b) => b.score - a.score);
}

function evadeProximity(target, phone) {
  if (!target || !phone) return { action: 'HOLD POSITION', steps: ['HOLD'] };
  const dx = phone.x - target.x;
  const dy = phone.y - target.y;
  const awayDeg = ((Math.atan2(dx, dy) * 180 / Math.PI) + 360) % 360;
  const dir = `MOVE ${awayDeg.toFixed(0)} deg`;
  return { action: dir, steps: [dir] };
}

function pathObstruction(x1, y1, x2, y2) {
  let numWallCrossings = 0;
  let excessAttenuationDb = 0;
  for (const wl of state.walls || []) {
    if (segIntersect(x1, y1, x2, y2, wl.x1, wl.y1, wl.x2, wl.y2) !== null) {
      numWallCrossings++;
      excessAttenuationDb += (PHYS.wallDb[wl.type || 'default'] || PHYS.wallDb.default) * (wl.conf || 0.5);
    }
  }
  const fractionInBuildings = clamp((state.buildings || []).length > 0 ? Math.min(1, numWallCrossings * 0.25) : 0, 0, 1);
  return { fractionInBuildings, numWallCrossings, excessAttenuationDb };
}

class FallbackLogger {
  constructor(el) { this.el = el; this.lines = []; }
  log(msg, cls = '') {
    if (!this.el) return;
    this.lines.push({ msg, cls });
    if (this.lines.length > 18) this.lines.shift();
    this.el.innerHTML = this.lines
      .map(l => `<div class="dbg-line ${l.cls}">${l.msg}</div>`)
      .join('');
    this.el.scrollTop = this.el.scrollHeight;
  }
}

function positionUpperLogsBelowButtons() {
  const leftBtn = document.getElementById('btn-left');
  const rightBtn = document.getElementById('btn-right');
  const threatEl = document.getElementById('threatOverlay');
  const dbgEl = document.getElementById('dbgConsole');

  if (threatEl) {
    const btnBottom = leftBtn ? leftBtn.getBoundingClientRect().bottom : 0;
    const topPx = Math.max(52, Math.round(btnBottom + 10));
    threatEl.style.top = `${topPx}px`;
  }

  if (dbgEl) {
    const btnBottom = rightBtn ? rightBtn.getBoundingClientRect().bottom : 0;
    const topPx = Math.max(52, Math.round(btnBottom + 10));
    dbgEl.style.top = `${topPx}px`;
  }
}

function applyEvilEyeLabel() {
  const candidates = document.querySelectorAll('h1, h2, h3, h4, span, div, p, label');
  for (const el of candidates) {
    if (el.children.length === 0 && typeof el.textContent === 'string') {
      if (el.textContent.trim().toLowerCase() === 'reconstruction - phone centered') {
        el.textContent = 'evil eye';
        el.style.color = '#ff3040';
        el.style.fontWeight = '700';
      }
    }
  }
}

function setDebugConsoleVisible(open) {
  const con = document.getElementById('dbgConsole');
  if (!con) return;
  positionUpperLogsBelowButtons();
  con.classList.toggle('open', !!open);
  con.style.display = open ? 'flex' : 'none';
}

function emitTargetTacticalLogs() {
  if (!state.flags.debug || !window.DBG) return;
  const confirmed = state.confirmedTargets || [];
  if (!confirmed.length) return;
  const ranked = rankThreats(confirmed);
  const top = ranked[0];
  if (!top) return;
  const nowMs = performance.now();
  if (top._dbgLast && nowMs - top._dbgLast < 2200) return;
  top._dbgLast = nowMs;

  const tgtId = top.id ?? top.rank ?? 1;
  const velKmh = (top.speed_kmh || 0).toFixed(1);
  const distM = (top.distToPhone || 0).toFixed(1);
  const brg = Math.round(((top.bearing || 0) + 360) % 360);
  const sigPct = Math.round((top.sigScore || 0) * 100);
  window.DBG.log(
    `TGT-${tgtId} (${ranked.length} act) VEL ${velKmh}km/h - ${distM}m - BRG ${brg}d [${sigPct}%]`,
    top.score > 0.45 ? 'alert' : 'ok'
  );
  const adv = evadeProximity(top, fusedPhonePos());
  window.DBG.log(`> ${adv.action}`, 'warn');
}

function drawSatelliteTexture(ctx, img, proj) {
  const b = state.satImageBounds;
  if (!img || !b) return;
  const W = img.width, H = img.height;
  if (W < 1 || H < 1) return;

  const pNW = proj(b.lx0, b.ly1, 0);
  const pNE = proj(b.lx1, b.ly1, 0);
  const pSW = proj(b.lx0, b.ly0, 0);

  const a  = (pNE.sx - pNW.sx) / W, bb = (pNE.sy - pNW.sy) / W;
  const c  = (pSW.sx - pNW.sx) / H, d  = (pSW.sy - pNW.sy) / H;

  ctx.save();
  ctx.setTransform(a, bb, c, d, pNW.sx, pNW.sy);
  ctx.globalAlpha = state.flags.holo ? 0.55 : 0.78;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0);
  ctx.restore();

  if (state.flags.holo && Number.isFinite(state.mapHalf)) {
    const h = state.mapHalf;
    const m00 = proj(-h, -h, 0), m10 = proj(h, -h, 0);
    const m11 = proj(h, h, 0),   m01 = proj(-h, h, 0);
    ctx.save();
    ctx.strokeStyle = 'rgba(0,212,255,0.45)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(m00.sx, m00.sy); ctx.lineTo(m10.sx, m10.sy);
    ctx.lineTo(m11.sx, m11.sy); ctx.lineTo(m01.sx, m01.sy);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
  }

  const worldSpanX = Math.max(1e-6, Math.abs(b.lx1 - b.lx0));
  const worldSpanY = Math.max(1e-6, Math.abs(b.ly1 - b.ly0));
  const screenSpanX = Math.hypot(pNE.sx - pNW.sx, pNE.sy - pNW.sy);
  const screenSpanY = Math.hypot(pSW.sx - pNW.sx, pSW.sy - pNW.sy);
  state._lastSatPxPerM = 0.5 * ((screenSpanX / worldSpanX) + (screenSpanY / worldSpanY));

  if (state.flags.debug) {
    const pSE = proj(b.lx1, b.ly0, 0);
    ctx.strokeStyle = 'rgba(0,212,255,0.8)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pNW.sx, pNW.sy); ctx.lineTo(pNE.sx, pNE.sy);
    ctx.lineTo(pSE.sx, pSE.sy); ctx.lineTo(pSW.sx, pSW.sy);
    ctx.closePath(); ctx.stroke();
  }
}

function drawCompass(ctx, cx, cy, R, az, heading) {
  ctx.strokeStyle = 'rgba(68,255,136,0.5)';
  ctx.lineWidth = 1.2;
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.stroke();
  for (let a = 0; a < 360; a += 45) {
    const r1 = R * (a % 90 === 0 ? 0.75 : 0.85);
    const aa = (a * D2R) - az;
    const x1 = cx + Math.sin(aa) * r1, y1 = cy - Math.cos(aa) * r1;
    const x2 = cx + Math.sin(aa) * R, y2 = cy - Math.cos(aa) * R;
    ctx.strokeStyle = 'rgba(0,212,255,0.35)';
    ctx.lineWidth = 0.8;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  }
  const nx = cx + Math.sin(-az) * R * 0.85;
  const ny = cy - Math.cos(-az) * R * 0.85;
  ctx.strokeStyle = 'rgba(255,48,64,0.9)';
  ctx.fillStyle = 'rgba(255,48,64,0.9)';
  ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(nx, ny); ctx.stroke();
  ctx.beginPath(); ctx.arc(nx, ny, 2.5, 0, TAU); ctx.fill();
  const nLx = cx + Math.sin(-az) * (R + 7);
  const nLy = cy - Math.cos(-az) * (R + 7);
  ctx.fillStyle = 'rgba(255,48,64,1)';
  ctx.font = 'bold 10px monospace';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('N', nLx, nLy);
  const px = cx + Math.sin(heading * D2R - az) * R * 0.6;
  const py = cy - Math.cos(heading * D2R - az) * R * 0.6;
  ctx.fillStyle = 'rgba(0,212,255,1)';
  ctx.beginPath(); ctx.arc(px, py, 2, 0, TAU); ctx.fill();
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
}

function drawGreenBracket(ctx, sx, sy, r, isPrimary = false) {
  const c = Math.max(4, r * 0.38);
  ctx.save();
  ctx.strokeStyle = isPrimary ? 'rgba(168,255,204,1)' : 'rgba(68,255,136,0.95)';
  ctx.lineWidth = isPrimary ? 2.4 : 1.8;
  ctx.lineCap = 'square';
  ctx.shadowColor = 'rgba(68,255,136,0.75)';
  ctx.shadowBlur = isPrimary ? 8 : 4;
  const corners = [
    [sx - r, sy - r, +1, +1], [sx + r, sy - r, -1, +1],
    [sx - r, sy + r, +1, -1], [sx + r, sy + r, -1, -1]
  ];
  for (const [x, y, dx, dy] of corners) {
    ctx.beginPath();
    ctx.moveTo(x + dx * c, y); ctx.lineTo(x, y); ctx.lineTo(x, y + dy * c);
    ctx.stroke();
  }
  ctx.fillStyle = 'rgba(68,255,136,0.95)';
  ctx.beginPath(); ctx.arc(sx, sy, 2.4, 0, TAU); ctx.fill();
  ctx.restore();
}

function updatePhoneKalman() {
  if (!state._kfPhone) {
    if (state.devicePos) {
      state._kfPhone = new KFPhone(state.devicePos.x, state.devicePos.y, 10, 2);
      state._kfPhone.tLast = performance.now() / 1000;
    }
    return;
  }
  const now = performance.now() / 1000;
  const dt = now - state._kfPhone.tLast;
  if (dt < 0.05) return;
  state._kfPhone.predict(dt);
  state._kfPhone.tLast = now;
  if (state.devicePos) {
    const sigma = (state.acc && state.acc < 500) ? Math.max(2, state.acc) : 15;
    state._kfPhone.update(state.devicePos.x, state.devicePos.y, sigma);
  }
}

function updatePhysicsHUD() {
  const hv = document.getElementById('h-vox');
  if (hv) {
    const vs = voxelSize();
    hv.textContent = `${vs.x.toFixed(1)}x${vs.z.toFixed(1)}m`;
  }
  const hp = document.getElementById('h-ple');
  if (hp && state._apPLE) {
    const vals = Object.values(state._apPLE)
      .map(p => p.plExp)
      .filter(v => Number.isFinite(v));
    if (vals.length) {
      vals.sort((a, b) => a - b);
      hp.textContent = vals[Math.floor(vals.length / 2)].toFixed(2);
    }
  }
  const ht = document.getElementById('h-targets');
  if (ht) ht.textContent = (state.confirmedTargets || []).length;
}

function render3D() {
  const cv = document.getElementById('c3d');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  const w = cv.width, h = cv.height;
  ctx.fillStyle = '#040a06';
  ctx.fillRect(0, 0, w, h);
  const N = state.N, nS = Math.max(1, Math.min(CFG.nSlabs, maxZSlabs())), half = state.mapHalf;
  const cx = w / 2, cy = h / 2;
  const sc = (Math.min(w, h) / (2 * half)) * state.view.zoom * 0.9;
  state._lastSc = sc;

  if (state.flags.autoRotate && state.sensorOK) {
    state.view.rz = state.phoneHeading || 0;
    const srz = document.getElementById('sRZ');
    const vrz = document.getElementById('vRZ');
    if (srz) srz.value = Math.round(state.view.rz);
    if (vrz) vrz.textContent = Math.round(state.view.rz);
  }
  const ax = state.view.rx * D2R, az = state.view.rz * D2R;
  const phone = fusedPhonePos();
  const ox = phone.x, oy = phone.y;
  const proj = (x, y, z) => project3D(x - ox, y - oy, z, cx, cy, sc, ax, az, half, CFG.hRange);

  if (typeof applyAutoZIfNeeded === 'function') applyAutoZIfNeeded();

  if (state.flags.map && state.satImage) drawSatelliteTexture(ctx, state.satImage, proj);

  if (state.flags.grid) {
    ctx.strokeStyle = 'rgba(68,255,136,0.12)';
    ctx.lineWidth = 0.5;
    const step = Math.max(5, (2 * half) / 10);
    const gx0 = -half, gx1 = half;
    const gy0 = -half, gy1 = half;
    for (let x = gx0; x <= gx1 + 1e-6; x += step) {
      const a = proj(x, gy0, 0), b = proj(x, gy1, 0);
      ctx.beginPath(); ctx.moveTo(a.sx, a.sy); ctx.lineTo(b.sx, b.sy); ctx.stroke();
    }
    for (let y = gy0; y <= gy1 + 1e-6; y += step) {
      const a = proj(gx0, y, 0), b = proj(gx1, y, 0);
      ctx.beginPath(); ctx.moveTo(a.sx, a.sy); ctx.lineTo(b.sx, b.sy); ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(68,255,136,0.28)';
    ctx.lineWidth = 0.9;
    const c00 = proj(-half, -half, 0), c10 = proj(half, -half, 0);
    const c11 = proj(half, half, 0),   c01 = proj(-half, half, 0);
    ctx.beginPath();
    ctx.moveTo(c00.sx, c00.sy); ctx.lineTo(c10.sx, c10.sy);
    ctx.lineTo(c11.sx, c11.sy); ctx.lineTo(c01.sx, c01.sy);
    ctx.closePath(); ctx.stroke();
  }

  const dotR = Math.max(0.5, sc * 2 * half / N * 0.14);

  if (state.volCum) {
    let maxV = 0;
    for (let i = 0; i < state.volCum.length; i++) if (state.volCum[i] > maxV) maxV = state.volCum[i];
    const thresh = Math.max(0.005, maxV * CFG.noiseFloor);
    const N2 = N * N;
    const step = N > 64 ? 2 : 1;
    ctx.globalCompositeOperation = 'lighter';
    for (let s = 0; s < nS; s++) {
      const wz = (s + 0.5) / nS * CFG.hRange;
      const off = s * N2;
      for (let iy = 0; iy < N; iy += step) {
        const wy = (iy + 0.5) / N * 2 * half - half;
        for (let ix = 0; ix < N; ix += step) {
          const v = state.volCum[off + iy * N + ix];
          if (v < thresh) continue;
          const wx = (ix + 0.5) / N * 2 * half - half;
          const p = proj(wx, wy, wz);
          const c = viridis(v / maxV);
          const a = 0.15 + (v / maxV) * 0.55 * state.slabAlpha;
          ctx.fillStyle = `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a.toFixed(2)})`;
          ctx.fillRect(p.sx - dotR, p.sy - dotR, dotR * 2, dotR * 2);
        }
      }
    }

    if (state.targetCumMap && state.targetCumMap.length === state.volCum.length) {
      const cumDot = dotR * 1.6;
      for (let s = 0; s < nS; s++) {
        const wz = (s + 0.5) / nS * CFG.hRange;
        const off = s * N2;
        for (let iy = 0; iy < N; iy += step) {
          const wy = (iy + 0.5) / N * 2 * half - half;
          for (let ix = 0; ix < N; ix += step) {
            const cum = state.targetCumMap[off + iy * N + ix];
            if (cum < 0.12) continue;
            const wx = (ix + 0.5) / N * 2 * half - half;
            const p = proj(wx, wy, wz);
            const a = cum * 0.35;
            ctx.fillStyle = `rgba(68,255,136,${a.toFixed(2)})`;
            ctx.fillRect(p.sx - cumDot, p.sy - cumDot, cumDot * 2, cumDot * 2);
          }
        }
      }
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  if (state.flags.holo && state.holoField) {
    const N2 = N * N;
    const pulseT = performance.now() / 400;
    ctx.globalCompositeOperation = 'lighter';
    for (let s = 0; s < nS; s++) {
      const wz = (s + 0.5) / nS * CFG.hRange;
      const off = s * N2;
      for (let iy = 0; iy < N; iy++) {
        const wy = (iy + 0.5) / N * 2 * half - half;
        for (let ix = 0; ix < N; ix++) {
          const hv = state.holoField[off + iy * N + ix];
          if (hv < 0.05) continue;
          const wx = (ix + 0.5) / N * 2 * half - half;
          const p = proj(wx, wy, wz);
          const pulse = 0.75 + 0.35 * Math.sin(pulseT + wx * 0.3 + wy * 0.3);
          const a = clamp(hv * state.holoAlpha * pulse, 0, 1);
          const r = Math.floor(100 + 155 * hv);
          const g = Math.floor(180 * (1 - Math.abs(hv - 0.5) * 2));
          const b = Math.floor(100 + 155 * (1 - hv));
          ctx.fillStyle = `rgba(${r},${g},${b},${a.toFixed(2)})`;
          const rDot = dotR * 1.8;
          ctx.fillRect(p.sx - rDot, p.sy - rDot, rDot * 2, rDot * 2);
        }
      }
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  if (state.flags.walls && state.walls && state.walls.length) {
    for (const wl of state.walls) {
      const p1 = proj(wl.x1, wl.y1, 1.5);
      const p2 = proj(wl.x2, wl.y2, 1.5);
      ctx.strokeStyle = `rgba(68,255,136,${(0.3 + (wl.conf || 0.5) * 0.5).toFixed(2)})`;
      ctx.lineWidth = 1.5 + (wl.conf || 0.5);
      ctx.beginPath(); ctx.moveTo(p1.sx, p1.sy); ctx.lineTo(p2.sx, p2.sy); ctx.stroke();
    }
  }

  if (state.flags.trajectories && state.confirmedTracks) {
    for (const id in state.confirmedTracks) {
      const tr = state.confirmedTracks[id];
      if (!Array.isArray(tr) || tr.length < 2) continue;
      ctx.strokeStyle = 'rgba(68,255,136,0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < tr.length; i++) {
        const p = proj(tr[i].x, tr[i].y, tr[i].z || CFG.phoneZ);
        if (i === 0) ctx.moveTo(p.sx, p.sy); else ctx.lineTo(p.sx, p.sy);
      }
      ctx.stroke();
    }
  }

  // Only draw green brackets on confirmed multi-signature moving targets
  if (state.flags.multiDoppler && state.confirmedTargets && state.confirmedTargets.length) {
    const ranked = rankThreats(state.confirmedTargets);
    for (let idx = 0; idx < ranked.length; idx++) {
      const t = ranked[idx];
      const isPrimary = idx === 0;
      const p = proj(t.x, t.y, t.z || CFG.phoneZ);
      const baseR = 11 + Math.min(18, Math.sqrt(t.size || 4) * 2);
      const pulse = 1 + 0.08 * Math.sin(performance.now() / 180);
      const r = baseR * pulse;
      drawGreenBracket(ctx, p.sx, p.sy, r, isPrimary);

      const speedKmh = t.speed_kmh || 0;
      const vlen = clamp(10 + speedKmh * 1.4, 10, 32);
      const brgRad = (t.bearing || 0) * D2R;
      const bx = Math.sin(brgRad) * vlen;
      const by = -Math.cos(brgRad) * vlen;
      ctx.strokeStyle = 'rgba(68,255,136,0.92)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(p.sx, p.sy);
      ctx.lineTo(p.sx + bx, p.sy + by);
      ctx.stroke();
      ctx.fillStyle = 'rgba(168,255,204,0.95)';
      ctx.beginPath();
      ctx.arc(p.sx + bx, p.sy + by, 2.2, 0, TAU);
      ctx.fill();

      ctx.font = 'bold 10px monospace';
      ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
      const labelY = p.sy + r + 12;
      const label = `#${t.rank || (idx + 1)}  ${speedKmh.toFixed(1)} km/h`;
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.strokeText(label, p.sx, labelY);
      ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(68,255,136,1)';
      ctx.strokeText(label, p.sx, labelY);
      ctx.fillStyle = '#a8ffcc';
      ctx.fillText(label, p.sx, labelY);

      ctx.font = '9px monospace';
      const sub = `${(t.distToPhone || 0).toFixed(1)} m (${Math.round((t.sigScore || 0) * 100)}%)`;
      ctx.lineWidth = 2.5; ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.strokeText(sub, p.sx, labelY + 10);
      ctx.fillStyle = 'rgba(68,255,136,0.9)';
      ctx.fillText(sub, p.sx, labelY + 10);
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }
  }

  if (state.flags.sats) {
    const r_vis = half * 0.75;
    const zScaleRatio = clamp(state.zStretch / 0.12, 0.35, 3.0);
    const maxDomeHeight = half * 0.9 * zScaleRatio;
    const originPhone = proj(phone.x, phone.y, CFG.phoneZ);
    for (const g of state.gnss) {
      const azRad = (g.azimuth || 0) * D2R, elRad = (g.elevation || 0) * D2R;
      if ((g.elevation || 0) <= 0) continue;
      const e = Math.sin(azRad) * Math.cos(elRad) * r_vis;
      const n = Math.cos(azRad) * Math.cos(elRad) * r_vis;
      const u = Math.sin(elRad) * maxDomeHeight;
      const b = proj(phone.x + e, phone.y + n, CFG.phoneZ + u);
      const snrN = clamp(((g.snr || 30) - 15) / 40, 0, 1);
      const elN = clamp((g.elevation || 0) / 90, 0, 1);
      const alpha = 0.15 + snrN * 0.3 + elN * 0.15;
      ctx.strokeStyle = `rgba(68,255,136,${alpha.toFixed(2)})`;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(originPhone.sx, originPhone.sy); ctx.lineTo(b.sx, b.sy); ctx.stroke();
      ctx.fillStyle = `rgba(150,255,180,${(alpha * 0.9).toFixed(2)})`;
      ctx.beginPath(); ctx.arc(b.sx, b.sy, 1.8, 0, TAU); ctx.fill();
    }
    for (const l of state.leo) {
      const azRad = (l.az || 0) * D2R, elRad = (l.el || 0) * D2R;
      if ((l.el || 0) <= 0) continue;
      const e = Math.sin(azRad) * Math.cos(elRad) * r_vis;
      const n = Math.cos(azRad) * Math.cos(elRad) * r_vis;
      const u = Math.sin(elRad) * maxDomeHeight;
      const b = proj(phone.x + e, phone.y + n, CFG.phoneZ + u);
      const tt = clamp(((l.doppler_hz || 0) + 200000) / 400000, 0, 1);
      const alpha = 0.15 + Math.abs(tt - 0.5) * 0.5;
      ctx.strokeStyle = `rgba(0,212,255,${alpha.toFixed(2)})`;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(originPhone.sx, originPhone.sy); ctx.lineTo(b.sx, b.sy); ctx.stroke();
      ctx.fillStyle = `rgba(120,220,255,${(alpha * 0.9).toFixed(2)})`;
      ctx.beginPath(); ctx.arc(b.sx, b.sy, 1.8, 0, TAU); ctx.fill();
    }
  }

  for (const k in state.apLastRssi) {
    const pos = state.apPos[k] || state.apPosProv[k];
    const isProv = !state.apPos[k] && !!state.apPosProv[k];
    if (!pos) continue;
    const ah = rayZOf(k);
    const pTop = proj(pos.x, pos.y, ah);
    const pBot = proj(pos.x, pos.y, 0);
    const bandColor = state.apBand[k] === '5G' ? 'rgba(0,212,255,' : 'rgba(68,255,136,';
    ctx.strokeStyle = isProv ? 'rgba(255,184,0,0.5)' : (bandColor + '0.6)');
    ctx.lineWidth = 1.8;
    ctx.beginPath(); ctx.moveTo(pBot.sx, pBot.sy); ctx.lineTo(pTop.sx, pTop.sy); ctx.stroke();
    const sz = 2.5 + (pos.conf || 0.3) * 3;
    ctx.fillStyle = isProv ? 'rgba(255,184,0,0.7)' : (bandColor + '0.85)');
    ctx.beginPath(); ctx.arc(pTop.sx, pTop.sy, sz, 0, TAU); ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.5)';
    ctx.lineWidth = 0.8;
    ctx.beginPath(); ctx.arc(pTop.sx, pTop.sy, sz + 1.2, 0, TAU); ctx.stroke();
    ctx.fillStyle = 'rgba(168,255,204,0.85)';
    ctx.font = '9px monospace';
    const label = (state.apDisplay[k] || k).substring(0, 10);
    ctx.fillText(label, pTop.sx + sz + 2, pTop.sy + 3);
  }

  {
    const p = proj(phone.x, phone.y, CFG.phoneZ);
    const pBot = proj(phone.x, phone.y, 0);
    ctx.strokeStyle = 'rgba(0,212,255,0.6)';
    ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(pBot.sx, pBot.sy); ctx.lineTo(p.sx, p.sy); ctx.stroke();
    ctx.fillStyle = '#00d4ff';
    ctx.beginPath(); ctx.arc(p.sx, p.sy, 5.5, 0, TAU); ctx.fill();
    ctx.strokeStyle = '#a8ffcc';
    ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.arc(p.sx, p.sy, 8, 0, TAU); ctx.stroke();
    if (state.sensorOK) {
      const hx = Math.sin((state.phoneHeading || 0) * D2R);
      const hy = Math.cos((state.phoneHeading || 0) * D2R);
      ctx.strokeStyle = 'rgba(255,48,64,0.9)';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(p.sx, p.sy);
      ctx.lineTo(p.sx + hx * 18, p.sy - hy * 18);
      ctx.stroke();
    }
  }

  drawCompass(ctx, 46, 46, 24, az, state.phoneHeading || 0);
}

function renderScaleBar() {
  const cv = document.getElementById('cScale');
  if (!cv) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = 380, H = 56;
  if (cv.width !== W * dpr || cv.height !== H * dpr) {
    cv.width = W * dpr; cv.height = H * dpr;
    cv.style.width = W + 'px'; cv.style.height = H + 'px';
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const sc = state._lastSc || 0;
  if (!sc) return;

  const tiltFactor = Math.max(0.15, Math.abs(Math.cos((state.view?.rx || 0) * D2R)));
  const gridPxPerM = sc * Math.sqrt(0.5 * (1 + tiltFactor * tiltFactor));
  const satPxPerM  = state._lastSatPxPerM || 0;

  const maxBarPx = W - 120;
  const candidatesM = [1000, 500, 250, 100, 50, 25, 10];
  const refPxPerM = Math.max(gridPxPerM, satPxPerM, 1e-6);
  let distM = candidatesM[candidatesM.length - 1];
  for (const d of candidatesM) {
    if (d * refPxPerM <= maxBarPx) { distM = d; break; }
  }
  const distLabel = distM >= 1000 ? `${(distM / 1000).toFixed(distM % 1000 === 0 ? 0 : 1)}km` : `${distM}m`;
  const x0 = 12;

  const drawBar = (y, pxPerM, prefix, hasData) => {
    const pxLen = hasData ? clamp(pxPerM * distM, 4, maxBarPx) : 0;
    ctx.strokeStyle = 'rgba(68,255,136,0.95)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(x0, y);             ctx.lineTo(x0 + pxLen, y);
    ctx.moveTo(x0, y - 4);         ctx.lineTo(x0, y + 4);
    ctx.moveTo(x0 + pxLen, y - 4); ctx.lineTo(x0 + pxLen, y + 4);
    ctx.stroke();
    ctx.font = '9px "Share Tech Mono",monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(168,255,204,0.95)';
    ctx.fillText(`${prefix} ${distLabel}`, x0 + pxLen + 8, y);
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(68,255,136,0.75)';
    ctx.fillText(hasData ? `${pxLen.toFixed(0)}px` : '--', W - 6, y);
  };

  drawBar(18, satPxPerM,  'SAT',  satPxPerM > 0);
  drawBar(40, gridPxPerM, 'GRID', gridPxPerM > 0);
}

function renderSinogram() {
  const cv = document.getElementById('cSino');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  const w = cv.width, h = cv.height;
  ctx.fillStyle = '#040a06';
  ctx.fillRect(0, 0, w, h);
  if (!state.sinogram) return;
  const nT = CFG.nTheta, nR = CFG.nRho;
  let maxV = 0;
  for (let i = 0; i < state.sinogram.length; i++) if (state.sinogram[i] > maxV) maxV = state.sinogram[i];
  if (maxV === 0) return;
  const img = ctx.createImageData(w, h);
  const d = img.data;
  for (let py = 0; py < h; py++) {
    const rB = (1 - py / h) * nR;
    const ri = Math.floor(rB);
    if (ri < 0 || ri >= nR) continue;
    for (let px = 0; px < w; px++) {
      const tB = px / w * nT;
      const ti = Math.floor(tB);
      if (ti < 0 || ti >= nT) continue;
      const c = viridis(state.sinogram[ti * nR + ri] / maxV);
      const idx = (py * w + px) * 4;
      d[idx] = c[0]; d[idx + 1] = c[1]; d[idx + 2] = c[2]; d[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

function renderSlice() {
  const cv = document.getElementById('cSlice');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  const w = cv.width, h = cv.height, N = state.N;
  ctx.fillStyle = '#040a06';
  ctx.fillRect(0, 0, w, h);

  const slabCount = maxZSlabs();
  const half = state.mapHalf;
  const scale = Math.min(w, h) / (2 * half);
  const phone = fusedPhonePos();
  const ox = phone.x, oy = phone.y;
  const toSX = wx => w / 2 + (wx - ox) * scale;
  const toSY = wy => h / 2 - (wy - oy) * scale;

  const slab = clamp(state.curSlab, 0, slabCount - 1);
  const off = slab * N * N;

  const hasVol = !!(state.volCum && state.volCum.length >= N * N * slabCount);
  const hasHolo = !!(state.holoField && state.holoField.length >= N * N * slabCount);

  let maxV = 0, maxH = 0;
  if (hasVol) {
    for (let i = 0; i < N * N; i++) if (state.volCum[off + i] > maxV) maxV = state.volCum[off + i];
  }
  if (hasHolo) {
    for (let i = 0; i < N * N; i++) if (state.holoField[off + i] > maxH) maxH = state.holoField[off + i];
  }

  if (maxV <= 1e-6 && maxH <= 1e-6) {
    const apCount = Object.keys(state.apLastRssi || {}).length;
    ctx.fillStyle = '#3a5a3a';
    ctx.font = '12px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(apCount > 0 ? 'Synthesizing Z-slab field...' : 'Awaiting RF/AP signals...', w / 2, h / 2 - 6);
    ctx.font = '10px monospace';
    ctx.fillText(
      apCount > 0 ? `(APs seen: ${apCount})` : '(start logger.py to ingest scan.log)',
      w / 2, h / 2 + 12
    );
    ctx.textAlign = 'left';
    return;
  }

  const img = ctx.createImageData(w, h);
  const d = img.data;
  for (let py = 0; py < h; py++) {
    const wy = oy + (h / 2 - py) / scale;
    const gy = Math.floor(((wy + half) / (2 * half)) * N);
    if (gy < 0 || gy >= N) continue;
    for (let px = 0; px < w; px++) {
      const wx = ox + (px - w / 2) / scale;
      const gx = Math.floor(((wx + half) / (2 * half)) * N);
      if (gx < 0 || gx >= N) continue;
      const vNorm = maxV > 1e-6 ? (state.volCum[off + gy * N + gx] / maxV) : 0;
      const hNorm = maxH > 1e-6 ? (state.holoField[off + gy * N + gx] / maxH) : 0;
      const fusedNorm = maxV > 1e-6 ? (vNorm * 0.72 + hNorm * 0.28) : hNorm;
      const c = viridis(clamp(fusedNorm, 0, 1));
      const idx = (py * w + px) * 4;
      d[idx] = c[0]; d[idx + 1] = c[1]; d[idx + 2] = c[2]; d[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  if (state.flags.walls && state.walls) {
    for (const wl of state.walls) {
      ctx.strokeStyle = `rgba(68,255,136,${(0.3 + (wl.conf || 0.5) * 0.5).toFixed(2)})`;
      ctx.lineWidth = 1 + (wl.conf || 0.5) * 1.5;
      ctx.beginPath();
      ctx.moveTo(toSX(wl.x1), toSY(wl.y1));
      ctx.lineTo(toSX(wl.x2), toSY(wl.y2));
      ctx.stroke();
    }
  }

  for (const k in state.apPos) {
    const pos = state.apPos[k];
    if (!pos || pos.isAnchor) continue;
    ctx.fillStyle = state.apBand[k] === '5G' ? 'rgba(0,212,255,0.9)' : 'rgba(68,255,136,0.9)';
    ctx.beginPath(); ctx.arc(toSX(pos.x), toSY(pos.y), 2.5, 0, TAU); ctx.fill();
  }

  for (const t of (state.confirmedTargets || [])) {
    ctx.strokeStyle = '#a8ffcc';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(toSX(t.x) - 5, toSY(t.y) - 5, 10, 10);
  }

  ctx.fillStyle = 'rgba(0,212,255,0.9)';
  ctx.beginPath(); ctx.arc(toSX(phone.x), toSY(phone.y), 3.5, 0, TAU); ctx.fill();
  ctx.fillStyle = 'rgba(168,255,204,0.85)';
  ctx.font = '10px monospace';
  ctx.fillText(
    `Z = ${((slab + 0.5) / slabCount * CFG.hRange).toFixed(2)} m [${slab + 1}/${slabCount}]`,
    6, 14
  );
}

function drawAPSino(cv, history, key) {
  const ctx = cv.getContext('2d');
  const w = cv.width, h = cv.height;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  if (!history || history.length < 2) {
    ctx.fillStyle = '#3a5a3a';
    ctx.font = '10px monospace';
    ctx.fillText('Collecting data...', 10, h / 2);
    return;
  }
  let minV = Infinity, maxV = -Infinity;
  for (const s of history) { if (s.rssi < minV) minV = s.rssi; if (s.rssi > maxV) maxV = s.rssi; }
  const rawRange = Math.max(1, maxV - minV);
  minV -= rawRange * 0.1; maxV += rawRange * 0.1;
  const span = maxV - minV;

  const learned = (state.learnedNoiseFloor && state.learnedNoiseFloor[key]) || (span * 0.05);
  const nfFraction = clamp(learned / span, CFG.noiseFloor, 0.5);
  const threshold = minV + span * nfFraction;
  const nfY = h - ((threshold - minV) / span) * h;
  ctx.strokeStyle = 'rgba(68,255,136,0.5)';
  ctx.setLineDash([3, 3]);
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, nfY); ctx.lineTo(w, nfY); ctx.stroke();
  ctx.setLineDash([]);

  const stepX = w / (history.length - 1);
  const points = history.map((s, i) => ({
    x: i * stepX,
    y: h - ((s.rssi - minV) / span) * h,
    rssi: s.rssi
  }));

  ctx.beginPath();
  ctx.moveTo(points[0].x, h);
  for (const p of points) ctx.lineTo(p.x, p.y);
  ctx.lineTo(points[points.length - 1].x, h);
  ctx.closePath();
  ctx.fillStyle = 'rgba(68,255,136,0.08)';
  ctx.fill();

  for (let i = 1; i < points.length; i++) {
    const p0 = points[i - 1], p1 = points[i];
    const delta = Math.abs(p1.rssi - p0.rssi);
    const sig = clamp(delta / 15, 0, 1);
    let color;
    if (sig > 0.66) color = 'rgba(255,48,64,0.95)';
    else if (sig > 0.33) color = 'rgba(255,184,0,0.9)';
    else color = 'rgba(68,255,136,0.85)';
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2 + sig * 2;
    ctx.beginPath(); ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.stroke();
  }

  const last = points[points.length - 1];
  ctx.fillStyle = 'rgba(0,212,255,1)';
  ctx.beginPath(); ctx.arc(last.x - 1, last.y, 2.2, 0, TAU); ctx.fill();

  ctx.fillStyle = 'rgba(90,106,122,0.85)';
  ctx.font = '8px monospace';
  ctx.fillText(`${maxV.toFixed(0)}`, 3, 10);
  ctx.fillText(`${minV.toFixed(0)}`, 3, h - 3);
  ctx.fillStyle = 'rgba(68,255,136,0.8)';
  ctx.fillText(`NF ${(nfFraction * 100).toFixed(1)}%`, w - 56, nfY - 3);
}

function renderAPDrawer() {
  const container = document.getElementById('ap-sino-container');
  if (!container || !state.apHistory) return;
  const activeAPs = Object.keys(state.apHistory).filter(k => (state.apHistory[k]?.length || 0) > 1).slice(0, 12);
  const currentIds = Array.from(container.children).map(c => c.dataset.apKey || '');
  const newIds = activeAPs.map(k => k.replace(/[^a-zA-Z0-9]/g, '_'));
  const same = currentIds.length === newIds.length && currentIds.every((id, i) => id === newIds[i]);
  if (!same) {
    container.innerHTML = '';
    for (const k of activeAPs) {
      const div = document.createElement('div');
      div.className = 'ap-sino-item';
      const safeId = k.replace(/[^a-zA-Z0-9]/g, '_');
      div.dataset.apKey = safeId;
      const label = (state.apDisplay[k] || k).substring(0, 22);
      const band = state.apBand[k] || '?';
      div.innerHTML =
        `<div class="ap-sino-header">` +
          `<span>[${band}] ${label}</span>` +
          `<span class="ap-z" id="apz-${safeId}">--</span>` +
        `</div>` +
        `<canvas class="ap-sino-canvas" id="sino-${safeId}" width="340" height="80"></canvas>`;
      container.appendChild(div);
    }
    if (activeAPs.length === 0) {
      container.innerHTML = '<div style="color:var(--dim);font-size:0.8rem;">' +
        'No APs yet. Start logger.py and wait for scan.log.</div>';
    }
  }
  for (const k of activeAPs) {
    const safeId = k.replace(/[^a-zA-Z0-9]/g, '_');
    const cv = document.getElementById(`sino-${safeId}`);
    if (!cv) continue;
    drawAPSino(cv, state.apHistory[k], k);
    const zEl = document.getElementById(`apz-${safeId}`);
    if (zEl) {
      const hist = state.apHistory[k];
      const latest = hist[hist.length - 1]?.rssi;
      let min = -100, max = -40;
      for (const s of hist) { if (s.rssi < min) min = s.rssi; if (s.rssi > max) max = s.rssi; }
      zEl.textContent = `${latest} dBm [${min}-${max}]`;
    }
  }
}

function updateThreatOverlay() {
  const el = document.getElementById('threatOverlay');
  if (!el) return;

  const confirmed = state.confirmedTargets || [];
  let html;
  if (confirmed.length === 0) {
    const rayCount = (state.rays || []).length;
    const apCount = Object.keys(state.apLastRssi || {}).length;
    const pendingCount = Object.keys(state._trackMap || {}).length;
    html = '<div class="to-title">TACTICAL</div>' +
           `<div class="to-line">SCANNING… (APs:${apCount} Rays:${rayCount})</div>` +
           (pendingCount > 0 ? `<div class="to-line">VERIFYING SIGNATURES: ${pendingCount}</div>` : '');
  } else {
    const ranked = rankThreats(confirmed);
    const top = ranked[0];
    if (!top) {
      html = '<div class="to-title">TACTICAL</div>' +
             '<div class="to-line">SCANNING…</div>';
    } else {
      const phone = fusedPhonePos();
      const bearingTo = ((Math.atan2(top.x - phone.x, top.y - phone.y) * 180 / Math.PI) + 360) % 360;
      const dist = Math.hypot(top.x - phone.x, top.y - phone.y);
      const adv = evadeProximity(top, phone);
      const obs = pathObstruction(phone.x, phone.y, top.x, top.y);
      const obstLine =
        `<div class="to-line"><b>PATH</b> ` +
        `${(obs.fractionInBuildings * 100).toFixed(0)}% built - ` +
        `${obs.numWallCrossings} wall${obs.numWallCrossings === 1 ? '' : 's'} - ` +
        `~${obs.excessAttenuationDb.toFixed(0)} dB</div>`;
      html =
        `<div class="to-title">THREAT: TGT-${top.rank || '?'} (${ranked.length})</div>` +
        `<div class="to-line"><b>DIST</b> ${dist.toFixed(1)}m  <b>BRG</b> ${bearingTo.toFixed(0)} deg</div>` +
        `<div class="to-line"><b>VEL</b> ${(top.speed_kmh || 0).toFixed(1)} km/h  <b>SIG</b> ${Math.round((top.sigScore || 0) * 100)}%</div>` +
        obstLine +
        `<div class="to-line to-advice">&gt; ${adv.steps[0] || ''}</div>`;
    }
  }

  el.innerHTML = html;
  el.scrollTop = el.scrollHeight;
}

function resizeCanvases() {
  for (const id of ['c3d', 'cSino', 'cSlice']) {
    const cv = document.getElementById(id);
    if (!cv) continue;
    const rect = cv.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const nw = Math.max(1, Math.floor(rect.width * dpr));
    const nh = Math.max(1, Math.floor(rect.height * dpr));
    if (cv.width !== nw || cv.height !== nh) { cv.width = nw; cv.height = nh; }
  }
  positionUpperLogsBelowButtons();
}

function setupControls() {
  try {
    const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('input', fn); };
    bind('sRX', e => { state.view.rx = parseInt(e.target.value, 10); document.getElementById('vRX').textContent = e.target.value; });
    bind('sRZ', e => {
      state.flags.autoRotate = false;
      const arb = document.getElementById('bAutoRotate');
      if (arb) { arb.classList.remove('active'); arb.textContent = 'Map->Phone OFF'; }
      state.view.rz = parseInt(e.target.value, 10);
      document.getElementById('vRZ').textContent = e.target.value;
    });
    bind('sZm', e => { state.view.zoom = parseInt(e.target.value, 10) / 100; document.getElementById('vZm').textContent = state.view.zoom.toFixed(1); });
    bind('sSlab', e => {
      const slabMax = Math.max(0, maxZSlabs() - 1);
      e.target.max = slabMax;
      state.curSlab = clamp(parseInt(e.target.value, 10), 0, slabMax);
      document.getElementById('vSlab').textContent = state.curSlab;
      const hs = document.getElementById('h-slab');
      if (hs) hs.textContent = `${state.curSlab}/${CFG.nSlabs}`;
    });
    bind('sNF', e => {
      CFG.noiseFloor = parseInt(e.target.value, 10) / 100;
      document.getElementById('vNF').textContent = e.target.value + '%';
    });
    bind('sMinVel', e => {
      CFG.minVelKmh = Math.max(0.1, parseInt(e.target.value, 10) / 10);
      document.getElementById('vMinVel').textContent = CFG.minVelKmh.toFixed(1) + ' km/h';
    });
    bind('sSI', e => { CFG.sirtIter = parseInt(e.target.value, 10); document.getElementById('vSI').textContent = e.target.value; });
    bind('structAlpha', e => { state.slabAlpha = parseInt(e.target.value, 10) / 100; document.getElementById('alphaVal').textContent = e.target.value + '%'; });
    bind('holoAlpha', e => { state.holoAlpha = parseInt(e.target.value, 10) / 100; document.getElementById('holoAlphaVal').textContent = e.target.value + '%'; });
    bind('mapMargin', e => {
      state.mapMarginPct = parseInt(e.target.value, 10);
      document.getElementById('mapMarginVal').textContent = e.target.value + '%';
      if (state.flags.autoAdjust !== false && typeof updateMapSize === 'function') updateMapSize();
    });
    bind('maxHistSlider', e => { state.maxHistory = parseInt(e.target.value, 10); document.getElementById('maxHistVal').textContent = e.target.value; });
    bind('zStretch', e => {
      state.flags.autoZ = false;
      const azb = document.getElementById('bAutoZ');
      if (azb) azb.classList.remove('active');
      state.zStretch = clamp(parseInt(e.target.value, 10) / 100, CFG.zStretchMin, CFG.zStretchMax);
      document.getElementById('zStretchVal').textContent = state.zStretch.toFixed(2) + 'x';
    });
    bind('opSIRT', e => { state.opSIRT = parseInt(e.target.value, 10) / 100; document.getElementById('opSIRTVal').textContent = e.target.value + '%'; });
    bind('opFBP', e => { state.opFBP = parseInt(e.target.value, 10) / 100; document.getElementById('opFBPVal').textContent = e.target.value + '%'; });
    bind('opACCUM', e => { state.opACCUM = parseInt(e.target.value, 10) / 100; document.getElementById('opACCUMVal').textContent = e.target.value + '%'; });

    const cbAutoAdjust = document.getElementById('cbAutoAdjust');
    if (cbAutoAdjust) {
      if (state.flags.autoAdjust === undefined) state.flags.autoAdjust = true;
      cbAutoAdjust.checked = !!state.flags.autoAdjust;
      cbAutoAdjust.addEventListener('change', () => {
        state.flags.autoAdjust = !!cbAutoAdjust.checked;
        if (state.flags.autoAdjust) {
          state.flags.autoZ = true;
          const azb = document.getElementById('bAutoZ');
          if (azb) azb.classList.add('active');
          if (typeof autocalibrateSystem === 'function') autocalibrateSystem();
          if (typeof updateMapSize === 'function') updateMapSize();
          state.holoFieldDirty = true;
          if (window.DBG) window.DBG.log('AUTO ADJUST ENABLED', 'ok');
        } else if (window.DBG) {
          window.DBG.log('AUTO ADJUST OFF (MANUAL SCALE)', 'warn');
        }
      });
    }

    const toggler = (id, key, onText, offText) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.classList.toggle('active', !!state.flags[key]);
      if (onText && offText) el.textContent = state.flags[key] ? onText : offText;
      el.onclick = () => {
        state.flags[key] = !state.flags[key];
        el.classList.toggle('active', state.flags[key]);
        if (onText && offText) el.textContent = state.flags[key] ? onText : offText;
        if (key === 'holo' && state.flags.holo) state.holoFieldDirty = true;
        if (key === 'map' && state.flags.map){
          const g = state.browserGeo || (state.lat != null && state.lon != null ? { lat: state.lat, lon: state.lon } : null);
          if (g && typeof fetchSatelliteImage === 'function' && (!state.satImage || shouldRefreshSatImage(g.lat, g.lon))){
            fetchSatelliteImage(g.lat, g.lon);
          }
        }
      };
    };
    toggler('bAuto', 'auto', 'Stop Auto', 'Auto Rotate');
    toggler('bAutoZ', 'autoZ', 'Auto Z-Stretch', 'Manual Z');
    toggler('bAutoRotate', 'autoRotate', 'Map->Phone ON', 'Map->Phone OFF');
    toggler('bHolo', 'holo', 'Holographic Interference', 'Standard Voxels');
    toggler('bLeoPrior', 'leoPrior', 'LEO Prior ON', 'LEO Prior OFF');
    toggler('bWalls', 'walls', 'Show Walls', 'Hide Walls');
    toggler('bTrajectories', 'trajectories', 'Trajectories ON', 'Trajectories OFF');
    toggler('bRays', 'rays', 'Hide Rays', 'Show Rays');
    toggler('bSats', 'sats');
    toggler('bGrid', 'grid');
    toggler('bMap', 'map');
    toggler('bMultiDoppler', 'multiDoppler', 'Targets ON', 'Targets OFF');
    toggler('bTrails', 'trails', 'Trails 100%', 'Trails 0%');

    const dbgBtn = document.getElementById('bDebug');
    if (dbgBtn) {
      dbgBtn.textContent = '▌ Tactical Log';
      dbgBtn.onclick = () => {
        state.flags.debug = !state.flags.debug;
        dbgBtn.classList.toggle('active', state.flags.debug);
        setDebugConsoleVisible(state.flags.debug);
        if (state.flags.debug && window.DBG) {
          window.DBG.log('TACTICAL LOG ONLINE', 'ok');
          emitTargetTacticalLogs();
        }
      };
    }

    const reset = document.getElementById('bReset');
    if (reset) reset.onclick = () => {
      state.apObs = {}; state.apRange = {}; state.apPos = {}; state.apPosProv = {};
      state.apLastRssi = {}; state.apKind = {}; state.apDisplay = {}; state.apFreq = {}; state.apBand = {};
      state.apZProfile = {}; state.apZEst = {}; state.apZConf = {}; state.apZSamples = {};
      state.apHistory = {}; state.learnedNoiseFloor = {};
      state.apDoppler = {}; state.anchorRSSI = {}; state.devicePos = null;
      state.phoneTrack = []; state.volCum = null; state.volBg = null;
      state.volSIRT = null; state.volFBP = null; state.volACCUM = null; state.sinoAccum = null;
      state.rays = []; state.sinogram = null;
      state.targets = []; state.confirmedTargets = []; state._trackMap = {}; state._nextTrackId = 1;
      state.targetRegistry = null; state._seenSignals = null;
      state.targetCumMap = null; state.holoField = null; state.holoPrev = null; state.holoDelta = null; state.holoFieldDirty = true;
      state.walls = []; state.confirmedTracks = {};
      state._satEdgeGrid = null;
      state._lastSatPxPerM = 0;

      state.apPosHistory = {};
      state.apZEstSmooth  = {};
      state._dopplerFast  = {};
      state._dopplerSlow  = {};

      state._kfPhone = null;
      state._kfAP    = {};
      state._apPLE   = {};

      state.mapHalf = CFG.mapHalfDefault;
      state.N = 36;
      state.curSlab = Math.min(6, Math.max(0, maxZSlabs() - 1));
      state.view = { rx: -38, rz: 0, zoom: 1.0 };

      const ss = document.getElementById('sSlab');
      const sv = document.getElementById('vSlab');
      if (ss) { ss.max = Math.max(0, maxZSlabs() - 1); ss.value = state.curSlab; }
      if (sv) sv.textContent = state.curSlab;

      state.iteration = 0;
      const hi = document.getElementById('h-iter');
      if (hi) hi.textContent = '0';
      const ht = document.getElementById('h-targets');
      if (ht) ht.textContent = '0';
      const mh = document.getElementById('st-mapHalf');
      if (mh) mh.textContent = state.mapHalf.toFixed(0) + 'm';
      const g  = document.getElementById('st-grid');
      if (g)  g.textContent = `${state.N}x${state.N}x${CFG.nSlabs}`;

      renderAPDrawer();
      if (window.DBG) window.DBG.log('DATA RESET', 'warn');
    };

    const cv = document.getElementById('c3d');
    if (!cv) return;
    let drag = false, lx = 0, ly = 0, lastTouchDistance = 0;

    const endDrag = () => { drag = false; lastTouchDistance = 0; };
    const applyPointerDelta = (dx, dy) => {
      if (Math.abs(dx) > 0.01){
        state.flags.autoRotate = false;
        state.flags.auto = false;
        const arb = document.getElementById('bAutoRotate');
        if (arb){ arb.classList.remove('active'); arb.textContent = 'Map->Phone OFF'; }
        const ab = document.getElementById('bAuto');
        if (ab){ ab.classList.remove('active'); ab.textContent = 'Auto Rotate'; }
        state.view.rz += dx * 0.45;
        if (state.view.rz > 180) state.view.rz -= 360;
        if (state.view.rz < -180) state.view.rz += 360;
        const srz = document.getElementById('sRZ'), vrz = document.getElementById('vRZ');
        if (srz) srz.value = Math.round(state.view.rz);
        if (vrz) vrz.textContent = Math.round(state.view.rz);
      }
      if (Math.abs(dy) > 0.01){
        state.view.rx = clamp(state.view.rx + dy * 0.45, -90, 90);
        const srx = document.getElementById('sRX'), vrx = document.getElementById('vRX');
        if (srx) srx.value = Math.round(state.view.rx);
        if (vrx) vrx.textContent = Math.round(state.view.rx);
      }
    };

    cv.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      drag = true; lx = e.clientX; ly = e.clientY;
    });
    window.addEventListener('mousemove', e => {
      if (!drag) return;
      applyPointerDelta(e.clientX - lx, e.clientY - ly);
      lx = e.clientX; ly = e.clientY;
    });
    window.addEventListener('mouseup', endDrag);
    window.addEventListener('blur', endDrag);

    cv.addEventListener('touchstart', e => {
      if (e.touches.length === 1){
        drag = true; lastTouchDistance = 0;
        lx = e.touches[0].clientX; ly = e.touches[0].clientY;
        e.preventDefault();
      } else if (e.touches.length >= 2){
        drag = false;
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        lastTouchDistance = Math.hypot(dx, dy);
        e.preventDefault();
      }
    }, { passive: false });

    cv.addEventListener('touchmove', e => {
      if (e.touches.length === 1 && drag){
        const x = e.touches[0].clientX, y = e.touches[0].clientY;
        applyPointerDelta(x - lx, y - ly);
        lx = x; ly = y;
        e.preventDefault();
      } else if (e.touches.length >= 2){
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        if (lastTouchDistance > 0){
          const scale = dist / lastTouchDistance;
          state.view.zoom = clamp(state.view.zoom * scale, 0.25, 4.0);
          const szm = document.getElementById('sZm'), vzm = document.getElementById('vZm');
          if (szm) szm.value = Math.round(state.view.zoom * 100);
          if (vzm) vzm.textContent = state.view.zoom.toFixed(1);
        }
        lastTouchDistance = dist;
        e.preventDefault();
      }
    }, { passive: false });

    cv.addEventListener('touchend', e => {
      if (e.touches.length === 1){
        drag = true;
        lx = e.touches[0].clientX; ly = e.touches[0].clientY;
        lastTouchDistance = 0;
      } else if (e.touches.length === 0){
        endDrag();
      }
    });
    cv.addEventListener('touchcancel', endDrag);

    cv.addEventListener('wheel', e => {
      e.preventDefault();
      state.view.zoom = clamp(state.view.zoom - e.deltaY * 0.002, 0.25, 4.0);
      const szm = document.getElementById('sZm'), vzm = document.getElementById('vZm');
      if (szm) szm.value = Math.round(state.view.zoom * 100);
      if (vzm) vzm.textContent = state.view.zoom.toFixed(1);
    }, { passive: false });
  } catch (e) { console.error('Setup error:', e); }
}

async function loop() {
  requestAnimationFrame(loop);
  const now = Date.now();

  updatePhoneKalman();

  const clk = document.getElementById('dbgClock');
  if (clk) {
    const d = new Date();
    clk.textContent = String(d.getHours()).padStart(2, '0') + ':' +
                      String(d.getMinutes()).padStart(2, '0') + ':' +
                      String(d.getSeconds()).padStart(2, '0');
  }

  if (state.flags.auto) {
    state.view.rz += 0.25;
    if (state.view.rz > 180) state.view.rz -= 360;
    const srz = document.getElementById('sRZ'), vrz = document.getElementById('vRZ');
    if (srz) srz.value = Math.round(state.view.rz);
    if (vrz) vrz.textContent = Math.round(state.view.rz);
  }

  if (now - state.lastLog > CFG.logEveryMs) {
    state.lastLog = now;
    const text = await fetchLog();
    if (text){
      updateAPs(parseScanLog(text));
      if (state.flags.multiDoppler && typeof detectDopplerMotion === 'function'){
        detectDopplerMotion();
      }
    }
  }
  if (now - state.lastSat > CFG.satEveryMs) {
    state.lastSat = now;
    await fetchSats();
  }
  if (now - state.lastRecon > CFG.reconEveryMs) {
    state.lastRecon = now;
    if (state.flags.autoAdjust !== false && typeof autocalibrateSystem === 'function') {
      autocalibrateSystem();
    }
    if (typeof updateMapSize === 'function') updateMapSize();
    if (typeof buildRays === 'function') buildRays();
    if (typeof buildSinogram === 'function') buildSinogram();
    if (typeof recon === 'function') {
      recon();
      state.iteration++;
      const hi = document.getElementById('h-iter');
      if (hi) hi.textContent = state.iteration;
    }
    emitTargetTacticalLogs();
  }

  const hS = document.getElementById('h-slab');
  if (hS) hS.textContent = `${state.curSlab}/${CFG.nSlabs}`;

  updatePhysicsHUD();

  if (document.getElementById('drawer-left')?.classList.contains('open')) renderAPDrawer();

  updateThreatOverlay();
  resizeCanvases();
  render3D();
  renderScaleBar();
  renderSinogram();
  renderSlice();
}

async function boot() {
  try {
    applyEvilEyeLabel();
    positionUpperLogsBelowButtons();

    const dbgBody = document.getElementById('dbgBody');
    if (dbgBody) {
      window.DBG = (typeof TypewriterLog === 'function')
        ? new TypewriterLog(dbgBody)
        : new FallbackLogger(dbgBody);
      window.DBG.log('SYS INIT - CT-ENGINE v9 - PHYSICS', 'ok');
      window.DBG.log('SLABS - DOPPLER - WALLS - KALMAN - PLE');
    }
    setupControls();
    const zs = document.getElementById('zStretch');
    const zv = document.getElementById('zStretchVal');
    if (zs) { zs.max = Math.round(CFG.zStretchMax * 100); zs.value = Math.round(state.zStretch * 100); }
    if (zv) zv.textContent = state.zStretch.toFixed(2) + 'x';
    const ss = document.getElementById('sSlab');
    const sv = document.getElementById('vSlab');
    const slabMax = Math.max(0, maxZSlabs() - 1);
    state.curSlab = clamp(state.curSlab, 0, slabMax);
    if (ss) { ss.max = slabMax; ss.value = state.curSlab; }
    if (sv) sv.textContent = state.curSlab;
    updateAnchorStats();

    const lbar = document.getElementById('lbar'), lmsg = document.getElementById('lmsg');
    if (lbar) lbar.style.width = '20%';
    if (lmsg) lmsg.textContent = 'START BROWSER GEOLOCATION...';
    startBrowserGeo();
    if (lbar) lbar.style.width = '50%';
    if (lmsg) lmsg.textContent = 'FETCH SATELLITES + SENSORS...';
    await fetchSats();
    if (!state.satImage && typeof fetchSatelliteImage === 'function'){
      const p = new URLSearchParams(location.search);
      const qLat = parseFloat(p.get('lat')), qLon = parseFloat(p.get('lon'));
      if (Number.isFinite(qLat) && Number.isFinite(qLon)) fetchSatelliteImage(qLat, qLon);
    }
    if (state.flags.autoAdjust !== false && typeof autocalibrateSystem === 'function') {
      autocalibrateSystem();
    }
    if (lbar) lbar.style.width = '85%';
    if (lmsg) lmsg.textContent = 'START';
    setTimeout(() => {
      if (lbar) lbar.style.width = '100%';
      const ld = document.getElementById('ld');
      if (ld) ld.classList.add('out');
      loop();
    }, 400);
  } catch (e) { console.error('Boot error:', e); }
}

document.addEventListener('DOMContentLoaded', () => {
  applyEvilEyeLabel();
  positionUpperLogsBelowButtons();
  const btnL = document.getElementById('btn-left');
  const btnR = document.getElementById('btn-right');
  const dl = document.getElementById('drawer-left');
  const dr = document.getElementById('drawer-right');
  if (btnL && dl) btnL.addEventListener('click', () => {
    dl.classList.toggle('open');
    if (dl.classList.contains('open')) renderAPDrawer();
  });
  if (btnR && dr) btnR.addEventListener('click', () => dr.classList.toggle('open'));
});

boot();