// =============================================================
// Configuration + shared state (autocalibrated)
// =============================================================
const CFG = {
  nSlabs: 12, nSlabsMax: 30, nTheta: 180, nRho: 96,
  mapHalfDefault: 60, hRange: 3.0, phoneZ: 1.5,
  plRef_wifi: -40.0, plExp_wifi: 2.8, plRef_ble: -59.0, plExp_ble: 2.0,
  sirtIter: 12, decay: 0.85, bgDecay: 0.985, motionThresh: 0.04,
  minMapHalf: 25, maxMapHalf: 500, reconEveryMs: 2000,
  logEveryMs: 1500, satEveryMs: 2500, satFetchTimeout: 3500,
  zProfileBins: 60, zMin: 0.3, zConfThreshold: 0.15, obsMinForZ: 3,
  wifiFreq: 2.4e9, lightSpeed: 299792458.0,
  noiseFloor: 0.02,
  minVelKmh: 0.5,
  zStretchMin: 0.02,
  zStretchMax: 1.50,

  // ── analysis tuning ──────────────────────────────────────
  holoStride: 1,
  wallProbDecay: 0.94,
  dynamicZoneDecay: 0.985,
  dynamicSuppress: 0.20,
  roadGradZ: 0.30,
  buildingGradXY: 1.5,
  symmetryXYTol: 3.0,
  symmetryAngleTol: 0.35,
  satTileZoom: 17,

  // ── AP stability tuning ─────────────────────────────────
  apMinDiversityM: 2.5,
  apMinObsForFit: 2,
  apClampFraction: 0.90,
  apMaxRmsM: 12.0,
  apPriorWeight: 2.0,
  mapGrowHysteresis: 0.20,

  // ── Multi-modal target confirmation & fusion weights ─────
  targetMinHits: 3,
  targetMinScore: 0.42,
  targetMaxAgeSec: 8.0,
  targetMinDispM: 0.65,
  fusionWeights: {
    tomo: 0.30,
    holo: 0.25,
    doppler: 0.22,
    satCell: 0.13,
    structure: 0.10
  }
};

const ANCHOR_KEY = '__CENTER__';
const ANCHOR_X = 0, ANCHOR_Y = 0, ANCHOR_Z = CFG.phoneZ;
const SERVER_URL = `http://${location.hostname}:8765`;

const state = {
  apObs:{}, apRange:{}, apKind:{}, apBand:{}, apDisplay:{}, apLastRssi:{},
  apPos:{}, apPosProv:{}, apZProfile:{}, apZEst:{}, apZConf:{}, apZSamples:{},
  apHistory:{}, learnedNoiseFloor:{},
  apDoppler:{}, anchorRSSI:{}, phoneTrack:[], firstScanTime:0,
  devicePos:null, browserGeo:null, phoneHeading:0, sensorOK:false,
  gnss:[], leo:[], cellTowers:[], serverSrc:'--', serverUpdated:0,
  lat:null, lon:null, alt:null, acc:null, connStatus:'idle', lastOkFetch:0,

  volCum:null, volBg:null, volSIRT:null, volFBP:null, volACCUM:null, sinoAccum:null,
  sinogram:null, rays:[], raysMeas:[], motionBlobs:[], dopplerTargets:[],
  targets:[], confirmedTargets:[], confirmedTracks:{}, targetCumMap:null, walls:[],

  wallProb:null,
  dynamicZones:[], currentZones:[],
  roads:[], buildings:[], symmetryMatches:[],
  holoField:null, holoPrev:null, holoDelta:null, holoFieldDirty:true,
  satPerturb:0, _prevSatSig:null,

  apPinned:{},
  _satSampleData:null, _satSampleImg:null, _satEdgeGrid:null,

  mapHalf:CFG.mapHalfDefault, N:36,
  view:{ rx:-38, rz:0, zoom:1.0 }, curSlab:6,
  flags:{
    voxels:true,
    sats:true, grid:true, map:true,
    auto:false, autoZ:true, autoRotate:true, leoPrior:true,
    holo:true, multiDoppler:true, trails:true, debug:false,
    rays:false, walls:true, trajectories:true,
    wallProbView:false, buildingsView:true, roadsView:true, symmetryView:false
  },
  opSIRT:0.55, opFBP:0.35, opACCUM:0.10,
  slabAlpha:0.8, holoAlpha:0.65, wallProbAlpha:0.8,
  roadAlpha:0.45, buildingAlpha:0.9,
  maxHistory:500, zStretch:0.12,
  trackSens:1.0, mapMarginPct:30,
  refLat:null, refLon:null, lastLog:0, lastSat:0, lastRecon:0,
  iteration:0, calPct:0, calState:'Idle',

  satImage:null, satImageBounds:null, satFetchPending:false, satLastFetch:0,
  sensors:{ accel:null, gyro:null, mag:null, lastUpdate:0 }
};

const D2R = Math.PI/180, TAU = 2*Math.PI;
function clamp(v,a,b){ return Math.max(a, Math.min(b, v)); }

function rssiToRange(rssi, kind){
  const plRef = kind === 'BLE' ? CFG.plRef_ble : CFG.plRef_wifi;
  const plExp = kind === 'BLE' ? CFG.plExp_ble : CFG.plExp_wifi;
  if (rssi <= -99) return state.mapHalf * 1.4;
  const d = Math.pow(10, (plRef - rssi) / (10 * plExp));
  return clamp(d, 0.4, state.mapHalf * 1.5);
}

function rayZOf(key){
  if (key === ANCHOR_KEY) return ANCHOR_Z;
  const z = state.apZEst[key], c = state.apZConf[key] || 0;
  if (z != null && c >= CFG.zConfThreshold) return z;
  return (state.apKind[key] === 'BLE') ? 1.0 : 2.5;
}

function gpsToLocal(lat, lon){
  if (state.refLat === null){ state.refLat = lat; state.refLon = lon; }
  const dy = (lat - state.refLat) * 111320;
  const dx = (lon - state.refLon) * 111320 * Math.cos(state.refLat * D2R);
  return { x: dx, y: dy };
}

function inferno(t){
  t = clamp(t, 0, 1);
  if (t < 0.2){ const s = t/0.2; return [72*s, 12*s, 30 + 100*s]; }
  if (t < 0.45){ const s = (t-0.2)/0.25; return [72 + 140*s, 12 + 30*s, 130 - 20*s]; }
  if (t < 0.7){ const s = (t-0.45)/0.25; return [212 + 43*s, 42 + 108*s, 110 - 85*s]; }
  if (t < 0.9){ const s = (t-0.7)/0.2; return [255, 150 + 80*s, 25 + 55*s]; }
  const s = (t-0.9)/0.1; return [255, 230 + 25*s, 80 + 175*s];
}

function viridis(t){
  t = clamp(t, 0, 1);
  if (t < 0.25){ const s = t/0.25; return [68 - 20*s, 1 + 60*s, 84 + 60*s]; }
  if (t < 0.5){ const s = (t-0.25)/0.25; return [48 - 15*s, 61 + 60*s, 144 - 20*s]; }
  if (t < 0.75){ const s = (t-0.5)/0.25; return [33 + 90*s, 121 + 50*s, 124 - 50*s]; }
  const s = (t-0.75)/0.25; return [123 + 130*s, 171 + 50*s, 74 - 55*s];
}

function ensureAnchor(){
  state.apKind[ANCHOR_KEY] = 'Anchor';
  state.apDisplay[ANCHOR_KEY] = '';
  state.apPos[ANCHOR_KEY] = { x:ANCHOR_X, y:ANCHOR_Y, rms:0, conf:1.0, nObs:999, isAnchor:true };
  state.apZEst[ANCHOR_KEY] = ANCHOR_Z;
  state.apZConf[ANCHOR_KEY] = 1.0;
  state.apRange[ANCHOR_KEY] = 0.4;
}

function project3D(x, y, z, cx, cy, sc, ax, az, half, curHRange){
  const safeH = curHRange || 1.0;
  const pz = ((z - safeH/2) / safeH) * half * 1.2 * state.zStretch;
  const xr = x*Math.cos(az) - y*Math.sin(az);
  const yr = x*Math.sin(az) + y*Math.cos(az);
  const yr2 = pz*Math.sin(ax) + yr*Math.cos(ax);
  const zr2 = pz*Math.cos(ax) - yr*Math.sin(ax);
  return { sx: cx + xr*sc, sy: cy - yr2*sc, sz: zr2 };
}

function fft(re, im, inv){
  var n = re.length;
  for (var i = 1, j = 0; i < n; i++){
    var b = n >> 1;
    for (; j & b; b >>= 1) j ^= b;
    j ^= b;
    if (i < j){
      var tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }
  for (var len = 2; len <= n; len <<= 1){
    var half = len>>1, ang = (inv?1:-1)*TAU/len;
    var wR = Math.cos(ang), wI = Math.sin(ang);
    for (var ii = 0; ii < n; ii += len){
      var cR = 1, cI = 0;
      for (var jj = 0; jj < half; jj++){
        var a2 = ii+jj, b2 = ii+jj+half;
        var tR = cR*re[b2] - cI*im[b2], tI = cR*im[b2] + cI*re[b2];
        re[b2] = re[a2] - tR; im[b2] = im[a2] - tI;
        re[a2] += tR;         im[a2] += tI;
        var nR = cR*wR - cI*wI; cI = cR*wI + cI*wR; cR = nR;
      }
    }
  }
  if (inv) for (var k = 0; k < n; k++){ re[k] /= n; im[k] /= n; }
}
function nextPow2(v){ var p = 1; while (p < v) p <<= 1; return p; }

function applyRamLak(row){
  var n = nextPow2(row.length);
  var re = new Float64Array(n), im = new Float64Array(n);
  for (var i = 0; i < row.length; i++) re[i] = row[i];
  fft(re, im, false);
  for (var k = 0; k < n; k++){
    var freq = k <= n/2 ? k : n-k;
    var scale = freq/(n/2);
    var w = 0.54 + 0.46*Math.cos(Math.PI*freq/(n/2));
    var h = scale * w;
    re[k] *= h; im[k] *= h;
  }
  fft(re, im, true);
  var out = new Float64Array(row.length);
  for (var j = 0; j < row.length; j++) out[j] = re[j];
  return out;
}