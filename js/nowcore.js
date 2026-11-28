// ===================== Cálculo do nowcast (comum ao site e ao robô do GitHub) =====================
// Funções puras: recebem grades de dBZ ({ g, W, H, geo, time }) e devolvem números.
// O robô (scripts/nowcast) roda este mesmo arquivo a cada 5 min e publica o resultado;
// o site usa esse resultado e só calcula sozinho se ele estiver atrasado ou fora do ar.

const DIRS = ["norte", "nordeste", "leste", "sudeste", "sul", "sudoeste", "oeste", "noroeste"];
// direção para onde a chuva vai (oposta à de onde vem)
const toDir = from => DIRS[(DIRS.indexOf(from) + 4) % 8];
const dirName = bearing => DIRS[Math.round((((bearing % 360) + 360) % 360) / 45) % 8];
// intensidade do radar (dBZ) -> chuva em mm/h (fórmula de Marshall-Palmer: Z = 200·R^1,6). É estimativa.
const dbzToMmH = dbz => dbz < 15 ? 0 : Math.pow(Math.pow(10, dbz / 10) / 200, 1 / 1.6);
const TL_MIN = 180; // linha do tempo de cada cidade: 3 h a partir do horário da imagem

// Procura o deslocamento (em pixels) que melhor leva a imagem antiga até a nova.
// rect (opcional): só olha uma parte do mapa (movimento por região)
function estimateShift(A, B, W, H, rect) {
  const M = 45, ST = 4;
  const x0 = Math.max(M, rect ? rect.x0 : 0), x1 = Math.min(W - M, rect ? rect.x1 : W);
  const y0 = Math.max(M, rect ? rect.y0 : 0), y1 = Math.min(H - M, rect ? rect.y1 : H);
  if (x1 - x0 < 40 || y1 - y0 < 40) return null;
  let wet = 0;
  for (let y = y0; y < y1; y += 3) for (let x = x0; x < x1; x += 3) if (A[y * W + x] && B[y * W + x]) wet++;
  if (wet < (rect ? 40 : 60)) return null; // pouca chuva para estimar movimento
  const score = (sx, sy) => {
    let sum = 0, n = 0;
    for (let y = y0; y < y1; y += ST) for (let x = x0; x < x1; x += ST) {
      const a = A[y * W + x], b = B[(y + sy) * W + x + sx];
      if (a || b) { sum += Math.abs(a - b); n++; }
    }
    return n ? sum / n : 1e9;
  };
  let best = [0, 0, score(0, 0)];
  for (let sy = -40; sy <= 40; sy += 2) for (let sx = -40; sx <= 40; sx += 2) {
    const v = score(sx, sy); if (v < best[2]) best = [sx, sy, v];
  }
  const [bx, by] = best;
  for (let sy = by - 1; sy <= by + 1; sy++) for (let sx = bx - 1; sx <= bx + 1; sx++) {
    const v = score(sx, sy); if (v < best[2]) best = [sx, sy, v];
  }
  return { dx: best[0], dy: best[1] };
}

// Movimento (pixels por minuto): compara a imagem mais nova com as de 10, 20 e 30 min antes
function motionOf(past, rect) {
  const N = past[past.length - 1];
  let sdx = 0, sdy = 0, sdt = 0;
  [2, 3, 4].forEach(k => {
    const i = past.length - k; if (i < 0) return;
    const s = estimateShift(past[i].g, N.g, N.W, N.H, rect);
    if (s) { sdx += s.dx; sdy += s.dy; sdt += (N.time - past[i].time) / 60; }
  });
  return sdt > 0 ? { vx: sdx / sdt, vy: sdy / sdt } : null;
}

// valor de um ponto de uma grade: maior (max) ou média (mean) num raio de r pixels
function sampleGrid(G, x, y, r = 2, mode = "max") {
  let m = 0, s = 0, n = 0; x = Math.round(x); y = Math.round(y);
  for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) {
    const X = x + i, Y = y + j;
    if (X < 0 || Y < 0 || X >= G.W || Y >= G.H) continue;
    const v = G.g[Y * G.W + X]; m = Math.max(m, v); s += v; n++;
  }
  return mode === "max" ? m : (n ? s / n : 0);
}

// média do dBZ dos pixels com chuva num raio (para saber se a chuva se fortalece ou enfraquece)
function rainMean(G, x, y, r) {
  let s = 0, n = 0; x = Math.round(x); y = Math.round(y);
  for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) {
    if (i * i + j * j > r * r) continue;
    const X = x + i, Y = y + j;
    if (X < 0 || Y < 0 || X >= G.W || Y >= G.H) continue;
    const v = G.g[Y * G.W + X]; if (v >= 15) { s += v; n++; }
  }
  return { mean: n ? s / n : 0, n };
}

// Regiões para o movimento por região: 3 x 3 quadros sobrepostos (~200 km de lado)
function regionsOf(N) {
  const out = [];
  for (const fy of [0.25, 0.5, 0.75]) for (const fx of [0.25, 0.5, 0.75]) {
    const cx = N.W * fx, cy = N.H * fy, h = N.W * 0.27;
    out.push({ cx, cy, rect: { x0: Math.round(cx - h), x1: Math.round(cx + h), y0: Math.round(cy - h), y1: Math.round(cy + h) } });
  }
  return out;
}

const motionInfo = (m, km) => {
  const speed = m ? Math.hypot(m.vx, m.vy) * km * 60 : 0;
  return { speed, from: m && speed >= 5 ? dirName(Math.atan2(-m.vx, m.vy) * 180 / Math.PI) : null };
};

// Cálculo completo. past: quadros (mais antigo -> mais recente, 1 a cada ~10 min).
// Tudo é relativo ao horário da imagem mais nova; finishCity() ajusta para "agora".
function computeNowcast(past, cities) {
  const N = past[past.length - 1], geo = N.geo, km = geo.pxKm;
  const glob = motionOf(past);
  const regions = regionsOf(N).map(r => ({ ...r, m: motionOf(past, r.rect) }));
  const mx = N.W / 2, my = N.H / 2, gi = motionInfo(glob, km);
  const degs = m => ({ dlon: (m ? m.vx : 0) * (geo.lon(mx + 1) - geo.lon(mx)), dlat: (m ? m.vy : 0) * (geo.lat(my + 1) - geo.lat(my)) });
  const out = {
    time: N.time,
    motion: { vx: glob ? glob.vx : 0, vy: glob ? glob.vy : 0, ...gi, ...degs(glob), shift: !!glob },
    regions: regions.filter(r => r.m).map(r => ({ lat: +geo.lat(r.cy).toFixed(3), lon: +geo.lon(r.cx).toFixed(3), ...motionInfo(r.m, km) })),
    cities: {},
  };
  const R50 = Math.round(50 / km), R = Math.round(120 / km);
  const i20 = Math.max(0, past.length - 3), dt20 = (N.time - past[i20].time) / 60;
  for (const c of cities) {
    const cx = geo.x(c.lon), cy = geo.y(c.lat);
    // movimento da região mais próxima com chuva suficiente; senão o geral
    let m = glob, bd = N.W * 0.3;
    for (const r of regions) { const d = Math.hypot(r.cx - cx, r.cy - cy); if (r.m && d < bd) { bd = d; m = r.m; } }
    const vx = m ? m.vx : 0, vy = m ? m.vy : 0, mi = motionInfo(m, km);
    const up = k => [cx - vx * k, cy - vy * k]; // onde está hoje a chuva que chega daqui k min
    const inside = (x, y) => x >= 3 && y >= 3 && x < N.W - 3 && y < N.H - 3;
    // linha do tempo minuto a minuto (a partir do horário da imagem)
    const v = [], vm = []; let eta45 = null;
    for (let t = 0; t < TL_MIN; t++) {
      const [x, y] = up(t);
      if (!inside(x, y)) { v.push(null); vm.push(null); continue; }
      v.push(sampleGrid(N, x, y, 2, "max"));
      vm.push(Math.round(sampleGrid(N, x, y, 1, "mean") * 10) / 10);
      if (eta45 == null && t < 120 && sampleGrid(N, x, y, 3, "max") >= 45) eta45 = t;
    }
    // fortalecendo ou enfraquecendo: a chuva que chega em ~15 min, agora x 20 min atrás
    let trend = null;
    if (mi.from) {
      const [px, py] = up(15);
      const now = rainMean(N, px, py, 8), before = rainMean(past[i20], px - vx * dt20, py - vy * dt20, 8);
      if (now.n >= 15 && before.n >= 15) {
        const dd = now.mean - before.mean;
        trend = dd >= 3 ? "up" : dd <= -3 ? "down" : "same";
      }
    }
    // chuva estimada nas últimas 2 h sobre a cidade
    let pastMm = 0;
    past.forEach((G, i) => {
      const dtm = i < past.length - 1 ? (past[i + 1].time - G.time) / 60 : 10;
      pastMm += dbzToMmH(sampleGrid(G, cx, cy, 1, "mean")) * dtm / 60;
    });
    const pastHours = Math.round((N.time - past[0].time) / 3600 + 1 / 6);
    // chuva mais próxima, célula forte (≥ 45 dBZ) até 50 km e chuva espalhada ou isolada
    let best = null, cell = null, wet = 0, tot = 0;
    for (let j = -R; j <= R; j++) for (let i = -R; i <= R; i++) {
      const X = Math.round(cx) + i, Y = Math.round(cy) + j;
      if (X < 0 || Y < 0 || X >= N.W || Y >= N.H) continue;
      const val = N.g[Y * N.W + X], dist = Math.hypot(i, j);
      if (dist <= R50) { tot++; if (val >= 15) wet++; }
      if (val < 15 || dist > R) continue;
      if (!best || dist < best.dist) best = { dist, i, j };
      if (val >= 45 && dist <= R50) {
        if (!cell || dist < cell.dist) cell = { dist, i, j, max: Math.max(val, cell ? cell.max : 0) };
        else cell.max = Math.max(cell.max, val);
      }
    }
    out.cities[c.id] = {
      v, vm, trend, pastMm: Math.round(pastMm * 10) / 10, pastHours,
      cell: cell && { km: Math.round(cell.dist * km * 10) / 10, max: cell.max, dir: dirName(Math.atan2(cell.i, -cell.j) * 180 / Math.PI), eta45 },
      spread: tot ? Math.round(wet / tot * 1000) / 1000 : 0,
      nearKm: best ? Math.round(best.dist * km * 10) / 10 : null,
      nearDir: best ? dirName(Math.atan2(best.i, -best.j) * 180 / Math.PI) : null,
      speed: Math.round(mi.speed), from: mi.from,
    };
  }
  return out;
}

// Resumo de uma cidade para "agora" (ageMin = minutos desde a imagem)
function finishCity(d, ageMin) {
  const { v, vm } = d;
  const at = t => (t + ageMin < v.length ? v[t + ageMin] : null);
  const blocks = [0, 0, 0, 0], w = [];
  let firstMin = null, firstDbz = 0, mm = 0;
  for (let t = 0; t < 125; t++) {
    w[t] = at(t);
    if (t >= 120) continue;
    const b = Math.floor(t / 30);
    if (w[t] == null) { blocks[b] = null; continue; } // chuva que chegaria ainda está fora da área do radar
    if (blocks[b] != null) blocks[b] = Math.max(blocks[b], w[t]);
    if (t < 60) mm += dbzToMmH(vm[t + ageMin]) / 60;
    if (w[t] >= 15 && firstMin == null) firstMin = t;
    if (firstMin != null && t < firstMin + 15) firstDbz = Math.max(firstDbz, w[t]);
  }
  // fim: primeiro momento após o início com 5 min seguidos sem chuva
  let endMin = null;
  if (firstMin != null) for (let t = firstMin + 1; t < 120; t++) {
    const s = w.slice(t, t + 5);
    if (s.every(x => x != null && x < 15)) { endMin = t; break; }
  }
  let cell = null;
  if (d.cell) {
    const e = d.cell.eta45 == null ? null : d.cell.eta45 - ageMin;
    cell = { km: d.cell.km, max: d.cell.max, dir: d.cell.dir, eta: e == null || e >= 90 ? null : Math.max(0, e) };
  }
  return { blocks, firstMin, firstDbz, endMin, mm, trend: d.trend, pastMm: d.pastMm, pastHours: d.pastHours, cell,
    spread: d.spread, nearKm: d.nearKm, nearDir: d.nearDir, from: d.from, speed: d.speed };
}

if (typeof module !== "undefined") module.exports = { computeNowcast, finishCity, sampleGrid, dbzToMmH, DIRS, dirName, toDir };
