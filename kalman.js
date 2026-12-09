// =====================================================================
// kalman.js — tracking filters
// =====================================================================

function _mv(A, v) {
  const r = new Array(A.length).fill(0);
  for (let i = 0; i < A.length; i++)
    for (let j = 0; j < v.length; j++) r[i] += A[i][j] * v[j];
  return r;
}
function _mm(A, B) {
  const n = A.length, m = B[0].length, k = B.length;
  const R = Array.from({length:n}, () => new Array(m).fill(0));
  for (let i = 0; i < n; i++)
    for (let j = 0; j < m; j++)
      for (let p = 0; p < k; p++) R[i][j] += A[i][p] * B[p][j];
  return R;
}
function _tr(A) { return A[0].map((_, j) => A.map(r => r[j])); }
function _add(A, B) { return A.map((r, i) => r.map((v, j) => v + B[i][j])); }
function _sub(A, B) { return A.map((r, i) => r.map((v, j) => v - B[i][j])); }
function _I(n) { return Array.from({length:n}, (_, i) => Array.from({length:n}, (_, j) => i===j?1:0)); }
function _inv2(M) {
  const a=M[0][0], b=M[0][1], c=M[1][0], d=M[1][1];
  const det = a*d - b*c;
  if (Math.abs(det) < 1e-12) return _I(2);
  const id = 1/det;
  return [[ d*id, -b*id ], [ -c*id, a*id ]];
}

class KFPhone {
  constructor(x0 = 0, y0 = 0, sigPos = 5, sigVel = 1) {
    this.x = [x0, y0, 0, 0];
    this.P = [
      [sigPos*sigPos, 0, 0, 0],
      [0, sigPos*sigPos, 0, 0],
      [0, 0, sigVel*sigVel, 0],
      [0, 0, 0, sigVel*sigVel]
    ];
    this.qAcc = 0.6;
    this.tLast = performance.now() / 1000;
  }
  predict(dt, qAcc = this.qAcc) {
    dt = clamp(dt, 0.01, 5);
    const F = [[1,0,dt,0],[0,1,0,dt],[0,0,1,0],[0,0,0,1]];
    this.x = _mv(F, this.x);
    const q = qAcc*qAcc, dt2 = dt*dt, dt3 = dt2*dt, dt4 = dt3*dt;
    const Q = [
      [q*dt4/4, 0, q*dt3/2, 0],
      [0, q*dt4/4, 0, q*dt3/2],
      [q*dt3/2, 0, q*dt2, 0],
      [0, q*dt3/2, 0, q*dt2]
    ];
    this.P = _add(_mm(_mm(F, this.P), _tr(F)), Q);
    return this;
  }
  update(zx, zy, sigmaM) {
    const H = [[1,0,0,0],[0,1,0,0]];
    const R = [[sigmaM*sigmaM, 0], [0, sigmaM*sigmaM]];
    const y = [zx - this.x[0], zy - this.x[1]];
    const S = _add(_mm(_mm(H, this.P), _tr(H)), R);
    const K = _mm(_mm(this.P, _tr(H)), _inv2(S));
    this.x = this.x.map((v, i) => v + _mv(K, y)[i]);
    const IKH = _sub(_I(4), _mm(K, H));
    this.P = _add(_mm(_mm(IKH, this.P), _tr(IKH)), _mm(_mm(K, R), _tr(K)));
    return this;
  }
  pos() { return { x: this.x[0], y: this.x[1], sigma: Math.sqrt(Math.max(0, this.P[0][0])) }; }
}

class KFAP {
  constructor(x0 = 0, y0 = 0, sig = 30) {
    this.x = [x0, y0];
    this.P = [[sig*sig, 0], [0, sig*sig]];
  }
  update(zx, zy, sigmaMeas) {
    const R = [[sigmaMeas*sigmaMeas, 0], [0, sigmaMeas*sigmaMeas]];
    const S = _add(this.P, R);
    const K = _mm(this.P, _inv2(S));
    const y = [zx - this.x[0], zy - this.x[1]];
    const Ky = _mv(K, y);
    this.x = [this.x[0] + Ky[0], this.x[1] + Ky[1]];
    const IKH = _sub(_I(2), K);
    this.P = _mm(IKH, this.P);
    return this;
  }
  pos() { return { x: this.x[0], y: this.x[1], sigma: Math.sqrt(Math.max(0, this.P[0][0])) }; }
}