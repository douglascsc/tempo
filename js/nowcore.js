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
// Escala da legenda do radar de POA (o RainViewer é convertido para ela em nowcast.js)
const RAIN_DBZ = 15;     // a partir daqui é chuva
const MOD_DBZ = 28;      // moderada (amarelo)
const CELL_DBZ = 44;     // intensa (vermelho): "célula forte"
const MIN_AREA_KM2 = 2.7; // chuva fraca só conta se cobrir pelo menos isso (menos é pontinho isolado/ruído)
const MAX_TREND = 0.25;  // tendência máxima aplicada: ±0,25 dBZ por minuto
// Métodos de previsão (o robô roda todos juntos, confere com o próprio radar e usa o que acerta mais):
// abertura do cone (0 = linha reta, raio fixo de 3 km) · chuva mínima em km² · com/sem tendência
const ABERTURAS = [0, 10, 15, 25], AREAS = [1.4, 2.7, 5.4], TENDS = [0, 1];
// + dois ajustes contra avisos falsos (sufixos; sem sufixo = sem o ajuste):
//   _s1 = limite pelo tamanho da chuva (pancada pequena só vale para pouco tempo à frente, ver leadMax)
//   _c1 = exige confirmação (a imagem de 5–10 min antes também previa chuva no mesmo horário, ±10 min)
// A ordem importa (o robô guarda as previsões pendentes como texto "0"/"1" nesta ordem):
// os métodos antigos vêm primeiro, os novos depois.
const BASES = ABERTURAS.flatMap(a => AREAS.flatMap(k => TENDS.map(t => `a${a}_k${Math.round(k * 10)}_t${t}`)));
const VARIANTES = [...BASES, ...["_s1", "_c1", "_s1_c1"].flatMap(suf => BASES.map(b => b + suf))];
// 11/12/2026 (igual ao Home Assistant): método FIXO, sem troca automática — linha reta, 5,4 km²,
// com tendência, limite pelo tamanho e confirmação. O aprendizado continua só como sugestão.
const METODO_PADRAO = "a0_k54_t1_s1_c1";
const METODO_ATIVO = METODO_PADRAO;
const VERSAO = "2026-12-11-rev2";
const RE_METODO = /^a(\d+)_k(\d+)_t([01])(_s1)?(_c1)?$/;
const parseMetodo = nome => {
  const m = RE_METODO.exec(nome || "") || RE_METODO.exec(METODO_PADRAO);
  return { ab: +m[1], area: +m[2] / 10, tend: +m[3], lim: !!m[4], conf: !!m[5] };
};
const descMetodo = nome => {
  const { ab, area, tend, lim, conf } = parseMetodo(nome);
  return `${ab ? `cone de ${ab}°` : "linha reta"}, chuva mínima ${String(area).replace(".", ",")} km², ${tend ? "com" : "sem"} tendência` +
    (lim ? ", limite pelo tamanho da chuva" : "") + (conf ? ", exige confirmação" : "");
};
// Até quantos minutos à frente uma chuva pode ser prevista, pelo tamanho dela (km² de chuva num raio de 10 km):
// pancada pequena costuma se desfazer antes de chegar longe
const LEAD_R_KM = 10;
// Dia instável (CAPE alto, pancadas que nascem e morrem no lugar): a previsão vale para menos tempo à frente
const CAPE_INST = 1000; // J/kg
const CHANCE_MIN = 40;  // % dos métodos que precisam prever chuva para confirmar o aviso
const leadMax = (areaKm2, inst = false) => inst ? (areaKm2 < 120 ? 30 : 60) : areaKm2 < 30 ? 30 : areaKm2 < 120 ? 60 : Infinity;
const CONF_TOL = 10;   // confirmação: a imagem anterior previa chuva até 10 min antes ou depois
const CONF_LIVRE = 10; // chuva a até 10 min (quase "agora") não precisa de confirmação

// ----- Células (11/12/2026, mesma regra do Home Assistant) -----
// Coerência espacial: pixel isolado não é chuva. Para a previsão, a chuva só conta se pertencer a uma
// região conectada (8 vizinhos) com área mínima; e só conta como moderada ou mais forte (>= 28 dBZ) se a
// região tiver um núcleo >= 28 dBZ com área mínima. Valores iniciais, a confirmar na conferência.
// A observação (chuva "agora" na cidade, mm das últimas 2 h, conferência) continua na imagem original.
const CEL_LIMIAR_DBZ = 15;     // dBZ que define a região conectada
const CEL_AREA_MIN_KM2 = 4.0;  // área mínima da região
const CEL_NUCLEO_DBZ = 28;     // início de "moderada"
const CEL_NUCLEO_MIN_KM2 = 1.0; // área mínima do núcleo >= 28 dBZ na mesma região

// Rotula regiões conectadas (8 vizinhos) com valor >= limiar: trechos por linha + union-find
function rotularRegioes(g, W, H, limiar) {
  const lab = new Int32Array(W * H), sx = [], ex = [], sy = [], ini = new Int32Array(H + 1);
  for (let y = 0; y < H; y++) {
    ini[y] = sx.length;
    const o = y * W;
    for (let x = 0; x < W;) {
      if (g[o + x] >= limiar) { const s = x; while (x < W && g[o + x] >= limiar) x++; sx.push(s); ex.push(x); sy.push(y); } else x++;
    }
  }
  ini[H] = sx.length;
  const nr = sx.length, pai = new Int32Array(nr);
  for (let i = 0; i < nr; i++) pai[i] = i;
  const raiz = a => { while (pai[a] !== a) { pai[a] = pai[pai[a]]; a = pai[a]; } return a; };
  for (let y = 1; y < H; y++) {
    let i = ini[y - 1], j = ini[y];
    const a1 = ini[y], b1 = ini[y + 1];
    while (i < a1 && j < b1) {
      if (sx[j] <= ex[i] && sx[i] <= ex[j]) { const ra = raiz(i), rb = raiz(j); if (ra !== rb) pai[Math.max(ra, rb)] = Math.min(ra, rb); }
      if (ex[i] < ex[j]) i++; else j++;
    }
  }
  const ids = new Map();
  let n = 0;
  for (let k = 0; k < nr; k++) {
    const r = raiz(k);
    let v = ids.get(r);
    if (v === undefined) { v = ++n; ids.set(r, v); }
    lab.fill(v, sy[k] * W + sx[k], sy[k] * W + ex[k]);
  }
  return { lab, n };
}

// Grade só com chuva espacialmente coerente (+ rótulo e dBZ máximo de cada célula mantida)
function filtrarCelulas(G) {
  if (!G || G.cel) return G;
  const { g, W, H } = G, px = G.geo.pxKm * G.geo.pxKm;
  const { lab, n } = rotularRegioes(g, W, H, CEL_LIMIAR_DBZ);
  const area = new Float64Array(n + 1), nuc = new Float64Array(n + 1);
  for (let i = 0; i < g.length; i++) { const l = lab[i]; if (l) { area[l]++; if (g[i] >= CEL_NUCLEO_DBZ) nuc[l]++; } }
  const out = new g.constructor(g), vmax = new Float32Array(n + 1);
  let nCel = 0;
  for (let l = 1; l <= n; l++) if (area[l] * px >= CEL_AREA_MIN_KM2) nCel++;
  for (let i = 0; i < g.length; i++) {
    const l = lab[i];
    if (!l) continue;
    if (area[l] * px < CEL_AREA_MIN_KM2) { out[i] = 0; lab[i] = 0; continue; }
    if (nuc[l] * px < CEL_NUCLEO_MIN_KM2 && out[i] >= CEL_NUCLEO_DBZ) out[i] = CEL_NUCLEO_DBZ - 1;
    if (out[i] > vmax[l]) vmax[l] = out[i];
  }
  return { ...G, g: out, cel: { lab, vmax, n: nCel } };
}

// Num disco de r pixels: maior dBZ (sobre o local) e maior dBZ das células inteiras que tocam o disco
function discoMax(G, x, y, r) {
  let m = 0, c = 0; x = Math.round(x); y = Math.round(y);
  for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) {
    if (i * i + j * j > r * r) continue;
    const X = x + i, Y = y + j;
    if (X < 0 || Y < 0 || X >= G.W || Y >= G.H) continue;
    const k = Y * G.W + X;
    if (G.g[k] > m) m = G.g[k];
    const l = G.cel ? G.cel.lab[k] : 0;
    if (l && G.cel.vmax[l] > c) c = G.cel.vmax[l];
  }
  return [m, c];
}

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
  // bateu no limite da busca: o deslocamento real pode ser maior, não dá para confiar
  if (Math.abs(best[0]) >= 40 || Math.abs(best[1]) >= 40) return null;
  return { dx: best[0], dy: best[1] };
}

// Movimento (pixels por minuto): compara a imagem mais nova com as de 10, 20 e 30 min antes.
// Confiança: com 2 ou mais comparações, elas precisam concordar (diferença de até ~20 km/h);
// se discordam, o movimento é descartado (melhor "indefinido" que uma direção errada).
function motionOf(past, rect) {
  const N = past[past.length - 1], km = N.geo.pxKm;
  const vs = [], usados = new Set();
  for (const alvo of [10, 15, 20, 30]) { // com imagens de 10 em 10 min (navegador) ficam 10, 20 e 30
    if (vs.length >= 3) break;
    const i = frameAt(past, alvo); if (i < 0 || usados.has(i)) continue;
    usados.add(i);
    const s = estimateShift(past[i].g, N.g, N.W, N.H, rect), dt = (N.time - past[i].time) / 60;
    if (s && dt > 0) vs.push({ dx: s.dx, dy: s.dy, dt });
  }
  if (!vs.length) return null;
  const sdt = vs.reduce((a, v) => a + v.dt, 0);
  const vx = vs.reduce((a, v) => a + v.dx, 0) / sdt, vy = vs.reduce((a, v) => a + v.dy, 0) / sdt;
  const spread = Math.max(...vs.map(v => Math.hypot(v.dx / v.dt - vx, v.dy / v.dt - vy))) * km * 60;
  if (vs.length >= 2 && spread > 20) return null;
  return { vx, vy, n: vs.length, conf: vs.length >= 2 ? Math.round((1 - spread / 20) * 100) / 100 : 0.3 };
}

// Índice da imagem com ~alvo minutos antes da mais nova (até 3 min de diferença), ou -1
function frameAt(past, alvo) {
  const T = past[past.length - 1].time;
  let bi = -1, bd = 3.01;
  past.forEach((f, i) => { const d = Math.abs((T - f.time) / 60 - alvo); if (i < past.length - 1 && d < bd) { bd = d; bi = i; } });
  return bi;
}

// Maior dBZ e nº de pixels com chuva num cone a montante da cidade, t minutos à frente.
// O cone cobre ±15° em volta da direção do movimento e o raio cresce com o tempo
// (2 km agora, ~8 km em 1 h), porque o erro da direção e da velocidade aumenta com a distância.
// Sem movimento conhecido: só o ponto, com raio fixo. null = fora da área do radar.
function coneAt(G, cx, cy, m, t, km, ab = 15) {
  const moving = m && (m.vx || m.vy);
  // abertura 0 = linha reta com raio fixo de 3 km (o método antigo)
  const r = Math.max(1, Math.round((!moving ? 2 : ab === 0 ? 3 : Math.min(10, 2 + 8 * t / 75)) / km));
  const angs = moving && t > 0 && ab > 0 ? [-ab, -ab / 2, 0, ab / 2, ab] : [0];
  let mx = 0, n = 0, inside = false;
  for (const a of angs) {
    const ca = Math.cos(a * Math.PI / 180), sa = Math.sin(a * Math.PI / 180);
    const ux = moving ? m.vx * ca - m.vy * sa : 0, uy = moving ? m.vx * sa + m.vy * ca : 0;
    const x = Math.round(cx - ux * t), y = Math.round(cy - uy * t);
    if (x < 3 || y < 3 || x >= G.W - 3 || y >= G.H - 3) continue;
    inside = true;
    let m1 = 0, n1 = 0;
    for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) {
      if (i * i + j * j > r * r) continue;
      const X = x + i, Y = y + j;
      if (X < 0 || Y < 0 || X >= G.W || Y >= G.H) continue;
      const v = G.g[Y * G.W + X];
      if (v > m1) m1 = v;
      if (v >= RAIN_DBZ) n1++;
    }
    if (m1 > mx) mx = m1;
    if (n1 > n) n = n1;
  }
  return inside ? [mx, n] : null;
}

// Chuva "de verdade" para o aviso: moderada ou mais, ou chuva fraca cobrindo a área mínima.
// ajuste = tendência (crescendo +, enfraquecendo -), em dBZ
const minPx = (km, area = MIN_AREA_KM2) => Math.max(2, Math.ceil(area / (km * km)));
function isRain(mx, n, km, ajuste = 0, area = MIN_AREA_KM2) {
  const v = mx > 0 ? mx + ajuste : mx;
  return v >= MOD_DBZ || (v >= RAIN_DBZ && n >= minPx(km, area));
}

// Primeiro minuto (a partir do horário da imagem G) em que o cone indica chuva para a cidade
function firstRain(G, cx, cy, m, km, taxa, tmax = 150, me = parseMetodo(METODO_PADRAO)) {
  for (let t = 1; t < tmax; t++) {
    const c = coneAt(G, cx, cy, m, t, km, me.ab);
    if (c && isRain(c[0], c[1], km, me.tend ? taxa * Math.min(t, 60) : 0, me.area)) return t;
  }
  return null;
}

// Previsão de cada método para "chuva na cidade em até 60 min" (texto de "0"/"1", na ordem de VARIANTES)
// lim[t] = a chuva que chega em t min passa no limite pelo tamanho · P/dtp = imagem anterior e minutos até a atual
function variantPreds(G, cx, cy, m, km, taxa, lim, P, dtp) {
  const cones = {}, conesP = {};
  for (const ab of ABERTURAS) {
    cones[ab] = []; for (let t = 1; t <= 60; t++) cones[ab].push(coneAt(G, cx, cy, m, t, km, ab));
    // imagem anterior olhando para o mesmo horário (t min depois da imagem atual), ±CONF_TOL
    conesP[ab] = []; if (P) for (let t = 1; t <= 60 + CONF_TOL; t++) conesP[ab].push(coneAt(P, cx, cy, m, t + dtp, km, ab));
  }
  return VARIANTES.map(nome => {
    const { ab, area, tend, lim: L, conf } = parseMetodo(nome);
    const rain = (c, t) => c && isRain(c[0], c[1], km, tend ? taxa * Math.min(t, 60) : 0, area);
    const rP = conf && P ? conesP[ab].map((c, k) => rain(c, k + 1 + dtp)) : null;
    const confOk = t => !rP || t <= CONF_LIVRE || rP.slice(Math.max(0, t - 1 - CONF_TOL), t + CONF_TOL).some(Boolean);
    return cones[ab].some((c, k) => rain(c, k + 1) && (!L || lim[k + 1]) && confOk(k + 1)) ? "1" : "0";
  }).join("");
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

// km² com chuva num raio de r pixels (tamanho da chuva em volta de um ponto)
function rainArea(G, x, y, r, km) {
  let n = 0; x = Math.round(x); y = Math.round(y);
  for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) {
    if (i * i + j * j > r * r) continue;
    const X = x + i, Y = y + j;
    if (X < 0 || Y < 0 || X >= G.W || Y >= G.H) continue;
    if (G.g[Y * G.W + X] >= RAIN_DBZ) n++;
  }
  return n * km * km;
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

// Vento previsto a ~3 km de altura (700 hPa, Open-Meteo) para o horário t (s): { kmh, dir } ou null.
// h = previsão hora a hora com wind_speed_700hPa e wind_direction_700hPa (horários locais "AAAA-MM-DDTHH:MM")
function ventoDe(h, t) {
  if (!h || !h.time || !h.wind_speed_700hPa) return null;
  let bi = -1, bd = Infinity;
  h.time.forEach((s, i) => { const d = Math.abs(Date.parse(s + ":00-03:00") / 1000 - t); if (d < bd) { bd = d; bi = i; } });
  if (bi < 0 || bd > 3 * 3600) return null;
  const kmh = h.wind_speed_700hPa[bi], dir = h.wind_direction_700hPa[bi];
  // CAPE (instabilidade): o maior entre a hora atual e as 2 seguintes
  const cape = h.cape ? Math.max(0, ...h.cape.slice(bi, bi + 3).filter(x => x != null)) : null;
  if (kmh == null || dir == null) return cape == null ? null : { cape };
  return { kmh, dir, cape };
}
// vento -> deslocamento em pixels/min (a chuva vai para onde o vento sopra; dir = de onde ele vem)
function ventoVel(v, km) {
  if (!v || v.kmh == null || v.kmh < 5) return null;
  const para = ((v.dir + 180) % 360) * Math.PI / 180, p = v.kmh / 60 / km;
  return { vx: Math.sin(para) * p, vy: -Math.cos(para) * p, n: 0, conf: 0 };
}

// Cálculo completo. past: quadros (mais antigo -> mais recente; de 5 ou de 10 em 10 min).
// Cada quadro pode trazer .mot: a mesma imagem numa grade mais grossa (~0,9 km), usada só para
// medir o movimento (mais rápido e igual ao do site); o resto usa a grade do quadro (no robô, ~0,3 km).
// opts: { metodo: nome do método em uso, variantes: true para calcular a previsão de todos os métodos,
//         vento: { idDaCidade: { kmh, dir } } vento previsto, usado só quando o radar não consegue medir }
// Tudo é relativo ao horário da imagem mais nova; finishCity() ajusta para "agora".
function computeNowcast(past, cities, opts = {}) {
  const N = past[past.length - 1], geo = N.geo, km = geo.pxKm;
  const me = parseMetodo(opts.metodo || METODO_PADRAO);
  // movimento na grade grossa; velocidades convertidas para pixels da grade fina (fator sc)
  const pm = past.map(F => (F.mot ? { ...F.mot, time: F.time } : F)), Nm = pm[pm.length - 1];
  const sc = Nm.geo.pxKm / km, kmM = Nm.geo.pxKm;
  const fina = v => (v ? { ...v, vx: v.vx * sc, vy: v.vy * sc } : null);
  const glob = fina(motionOf(pm));
  const regions = regionsOf(Nm).map(r => ({ ...r, m: fina(motionOf(pm, r.rect)) }));
  const mx = N.W / 2, my = N.H / 2, gi = motionInfo(glob, km);
  const degs = m => ({ dlon: (m ? m.vx : 0) * (geo.lon(mx + 1) - geo.lon(mx)), dlat: (m ? m.vy : 0) * (geo.lat(my + 1) - geo.lat(my)) });
  const out = {
    time: N.time, metodo: opts.metodo || METODO_PADRAO,
    motion: { vx: glob ? glob.vx : 0, vy: glob ? glob.vy : 0, ...gi, ...degs(glob), shift: !!glob },
    regions: regions.filter(r => r.m).map(r => ({ lat: +Nm.geo.lat(r.cy).toFixed(3), lon: +Nm.geo.lon(r.cx).toFixed(3), ...motionInfo(r.m, km) })),
    cities: {},
  };
  const R50 = Math.round(50 / km), R = Math.round(120 / km);
  const rMean = Math.max(2, Math.round(7.2 / km)), nMean = Math.ceil(12 / (km * km)); // ~7 km, ~12 km² de chuva
  const r45 = Math.max(1, Math.round(2.7 / km));
  const i20 = Math.max(0, frameAt(past, 20)), dt20 = (N.time - past[i20].time) / 60;
  const P = past.length >= 2 ? past[past.length - 2] : null; // imagem anterior (confirmação)
  // previsão só com chuva espacialmente coerente (células); NF = imagem mais nova filtrada
  const NF = filtrarCelulas(N), FF = F => filtrarCelulas(F), PF = FF(P);
  // imagens de ~15 e ~30 min atrás (chegada consistente); no navegador (1 imagem a cada 10 min), ~20 min
  const i15 = frameAt(past, 15) >= 0 ? frameAt(past, 15) : frameAt(past, 20), i30 = frameAt(past, 30);
  const P15 = i15 >= 0 ? past[i15] : null, P30 = i30 >= 0 ? past[i30] : null;
  const rLead = Math.max(2, Math.round(LEAD_R_KM / km));
  const passo = past.length >= 2 ? (N.time - P.time) / 60 : 10;
  for (const c of cities) {
    const cx = geo.x(c.lon), cy = geo.y(c.lat), cxm = Nm.geo.x(c.lon), cym = Nm.geo.y(c.lat);
    // movimento medido em volta da cidade (~70 km); se não der, o da região mais próxima; senão o geral
    const hw = Math.round(70 / kmM);
    let m = fina(motionOf(pm, { x0: Math.round(cxm - hw), x1: Math.round(cxm + hw), y0: Math.round(cym - hw), y1: Math.round(cym + hw) }));
    let fonte = m ? "local" : null;
    if (!m) {
      let bd = Nm.W * 0.3;
      for (const r of regions) { const d = Math.hypot(r.cx - cxm, r.cy - cym); if (r.m && d < bd) { bd = d; m = r.m; } }
      if (m) fonte = "região";
    }
    if (!m && glob) { m = glob; fonte = "geral"; }
    // pouca chuva para medir o movimento: usa o vento previsto a ~3 km de altura
    if (!m && opts.vento && opts.vento[c.id]) { m = ventoVel(opts.vento[c.id], km); if (m) fonte = "vento"; }
    const vx = m ? m.vx : 0, vy = m ? m.vy : 0, mi = motionInfo(m, km);
    const inst = !!(opts.vento && opts.vento[c.id] && opts.vento[c.id].cape >= CAPE_INST); // dia instável
    const up = k => [cx - vx * k, cy - vy * k]; // onde está hoje a chuva que chega daqui k min
    // fortalecendo ou enfraquecendo: a chuva que chega em ~15 min, agora x 20 min atrás
    let trend = null, taxa = 0;
    if (mi.from && dt20 > 0) {
      const [px, py] = up(15);
      const now = rainMean(NF, px, py, rMean), before = rainMean(FF(past[i20]), px - vx * dt20, py - vy * dt20, rMean);
      if (now.n >= nMean && before.n >= nMean) {
        const dd = now.mean - before.mean;
        trend = dd >= 3 ? "up" : dd <= -3 ? "down" : "same";
        taxa = Math.max(-MAX_TREND, Math.min(MAX_TREND, dd / dt20));
      }
    }
    // linha do tempo minuto a minuto (a partir do horário da imagem):
    // v = chuva mais forte no cone, vm = média no ponto (mm), ok = chuva que vale para o aviso
    // limite pelo tamanho: tamanho da chuva que chega em t min (medido a cada 5 min, onde ela está agora)
    const lim = [];
    const moving = m && (m.vx || m.vy);
    // (na borda de uma chuva grande o círculo pega só um pedaço dela: olha também 15 min "atrás", no meio dela)
    for (let t = 0; t < TL_MIN; t += 5) {
      const okT = !moving || t <= CONF_LIVRE ||
        t <= leadMax(Math.max(rainArea(NF, ...up(t), rLead, km), rainArea(NF, ...up(t + 15), rLead, km)), inst);
      for (let k = t; k < t + 5; k++) lim[k] = okT;
    }
    // confirmação: a imagem anterior também previa chuva para o mesmo horário (±10 min)?
    const dtp = P ? (N.time - P.time) / 60 : 0;
    const rainP = [];
    if (P && me.conf) for (let t = 0; t < TL_MIN + CONF_TOL; t++) {
      const c = coneAt(PF, cx, cy, m, t + dtp, km, me.ab);
      rainP.push(!!c && isRain(c[0], c[1], km, me.tend ? taxa * Math.min(t + dtp, 60) : 0, me.area));
    }
    const confOk = t => !P || !me.conf || t <= CONF_LIVRE || rainP.slice(Math.max(0, t - CONF_TOL), t + CONF_TOL + 1).some(Boolean);
    const v = [], vm = [], ok = []; let eta45 = null;
    for (let t = 0; t < TL_MIN; t++) {
      const cone = coneAt(NF, cx, cy, m, t, km, me.ab);
      if (!cone) { v.push(null); vm.push(null); ok.push(null); continue; }
      const [x, y] = up(t);
      v.push(cone[0]);
      vm.push(Math.round(sampleGrid(NF, x, y, 1, "mean") * 10) / 10);
      const rain = isRain(cone[0], cone[1], km, me.tend ? taxa * Math.min(t, 60) : 0, me.area);
      ok.push(rain && (!me.lim || lim[t]) && confOk(t) ? 1 : 0);
      if (eta45 == null && t < 120 && sampleGrid(NF, x, y, r45, "max") >= CELL_DBZ) eta45 = t;
    }
    // intensidade do que dispara o aviso (chuva válida em até 60 min, horário da imagem), separada em:
    // sobre o local (trajetória principal), célula inteira que chega e região de incerteza (cone todo)
    let dbzLocal = 0, dbzCel = 0, dbzInc = 0;
    for (let t = 1; t <= 60; t++) {
      if (!ok[t]) continue;
      const rk = !moving ? 2 : me.ab === 0 ? 3 : Math.min(10, 2 + 8 * t / 75);
      const [dl, dc] = discoMax(NF, ...up(t), Math.max(1, Math.round(rk / km)));
      dbzLocal = Math.max(dbzLocal, dl); dbzCel = Math.max(dbzCel, dc); dbzInc = Math.max(dbzInc, v[t] || 0);
    }
    // chegada consistente (03/12/2026): as imagens de ~15 e ~30 min atrás, andando com o mesmo
    // movimento, também levam a chuva até a cidade no mesmo horário (±10 min)? Chuva parada, andando
    // mais devagar que o previsto ou desviando fica "empurrando" a chegada para frente e não confirma.
    // (minutos contados a partir do horário da imagem mais nova)
    let prevFirst = null;
    if (P15 && m) {
      const dtp = (N.time - P15.time) / 60, f = firstRain(FF(P15), cx, cy, m, km, taxa, 150 + dtp, me);
      prevFirst = f == null ? null : Math.round(f - dtp);
    }
    let prevFirst2;
    if (P30 && m) {
      const dt2 = (N.time - P30.time) / 60, f = firstRain(FF(P30), cx, cy, m, km, taxa, 150 + dt2, me);
      prevFirst2 = f == null ? null : Math.round(f - dt2);
    }
    // chuva estimada nas últimas 2 h sobre a cidade
    let pastMm = 0;
    past.forEach((G, i) => {
      const dtm = i < past.length - 1 ? (past[i + 1].time - G.time) / 60 : passo;
      pastMm += dbzToMmH(sampleGrid(G, cx, cy, 1, "mean")) * dtm / 60;
    });
    const pastHours = Math.round((N.time - past[0].time) / 3600 + passo / 60);
    // chuva mais próxima, célula forte (≥ 44 dBZ) até 50 km e chuva espalhada ou isolada
    let best = null, cell = null, wet = 0, tot = 0;
    for (let j = -R; j <= R; j++) for (let i = -R; i <= R; i++) {
      const X = Math.round(cx) + i, Y = Math.round(cy) + j;
      if (X < 0 || Y < 0 || X >= N.W || Y >= N.H) continue;
      const val = NF.g[Y * NF.W + X], dist = Math.hypot(i, j);
      if (dist <= R50) { tot++; if (val >= RAIN_DBZ) wet++; }
      if (val < RAIN_DBZ || dist > R) continue;
      if (!best || dist < best.dist) best = { dist, i, j };
      if (val >= CELL_DBZ && dist <= R50) {
        if (!cell || dist < cell.dist) cell = { dist, i, j, max: Math.max(val, cell ? cell.max : 0) };
        else cell.max = Math.max(cell.max, val);
      }
    }
    out.cities[c.id] = {
      v, vm, ok, prevFirst, prevFirst2, mov: fonte, trend, pastMm: Math.round(pastMm * 10) / 10, pastHours,
      cell: cell && { km: Math.round(cell.dist * km * 10) / 10, max: cell.max, dir: dirName(Math.atan2(cell.i, -cell.j) * 180 / Math.PI), eta45 },
      spread: tot ? Math.round(wet / tot * 1000) / 1000 : 0,
      nearKm: best ? Math.round(best.dist * km * 10) / 10 : null,
      nearDir: best ? dirName(Math.atan2(best.i, -best.j) * 180 / Math.PI) : null,
      speed: Math.round(mi.speed), from: mi.from, inst,
      dbzLocal, dbzCel, dbzInc,
    };
    if (opts.variantes) {
      const pv = variantPreds(NF, cx, cy, m, km, taxa, lim, PF, dtp); // só para o robô (aprendizado)
      out.cities[c.id].pv = pv;
      // concordância: % das variações que preveem chuva em até 1 h. NÃO é probabilidade de chuva.
      out.cities[c.id].concord = Math.round(100 * pv.split("").filter(x => x === "1").length / pv.length);
    }
  }
  return out;
}

// Janela de horário da chegada: a incerteza cresce com a antecedência (±5 min + 20% do tempo até lá),
// em múltiplos de 5 min. null = sem chuva prevista ou já chovendo.
function janelaDe(first) {
  if (first == null || first === 0) return null;
  const w = 5 + 0.2 * first;
  return [Math.max(0, Math.floor((first - w) / 5) * 5), Math.ceil((first + w) / 5) * 5];
}

// Resumo de uma cidade para "agora" (ageMin = minutos desde a imagem)
// idadeCalc = idade da imagem quando a previsão foi calculada (robô: gerado - horário da imagem). Revisão 2
// (11/12/2026, igual ao HA): imagem com mais de IDADE_MAX_AVISO min no cálculo não confirma aviso novo.
function finishCity(d, ageMin, idadeCalc = ageMin) {
  const { v, vm } = d;
  const ok = d.ok || v.map(x => (x == null ? null : x >= RAIN_DBZ ? 1 : 0)); // resultado antigo do robô
  const at = (arr, t) => (t + ageMin < arr.length ? arr[t + ageMin] : null);
  const blocks = [0, 0, 0, 0], okBlocks = [0, 0, 0, 0], w = [];
  let firstMin = null, firstDbz = 0, mm = 0;
  for (let t = 0; t < 125; t++) {
    w[t] = at(v, t);
    if (t >= 120) continue;
    const b = Math.floor(t / 30);
    if (w[t] == null) { blocks[b] = null; okBlocks[b] = null; continue; } // chuva que chegaria ainda está fora da área do radar
    if (blocks[b] != null) blocks[b] = Math.max(blocks[b], w[t]);
    const o = at(ok, t);
    if (o && okBlocks[b] != null) okBlocks[b] = 1;
    if (t < 60) mm += dbzToMmH(at(vm, t)) / 60;
    if (o && firstMin == null) firstMin = t;
    if (firstMin != null && t < firstMin + 15) firstDbz = Math.max(firstDbz, w[t]);
  }
  // bloco sem chuva que vale para o aviso: pontinhos fracos = "sem chuva"; chuva moderada ou mais que
  // não passou no limite pelo tamanho ou na confirmação = "incerta"
  const unc = [0, 0, 0, 0];
  blocks.forEach((x, b) => {
    if (x == null || okBlocks[b]) return;
    if (x < MOD_DBZ) blocks[b] = 0; else unc[b] = 1;
  });
  // fim: primeiro momento após o início com 5 min seguidos sem chuva
  let endMin = null;
  if (firstMin != null) for (let t = firstMin + 1; t < 120; t++) {
    const s = w.slice(t, t + 5);
    if (s.every(x => x != null && x < RAIN_DBZ)) { endMin = t; break; }
  }
  // confirmado: já está chovendo, é chuva forte, ou a chegada é consistente: as imagens de ~15 e ~30 min
  // atrás levam a chuva até aqui no mesmo horário (±10 min) e ela não está enfraquecendo (03/12/2026)
  const perto = (p, tol) => p != null && Math.abs(p - ageMin - firstMin) <= tol;
  // + chance (03/12/2026): pelo menos 40% dos métodos também preveem chuva em até 1 h (quando o robô calculou)
  const enfraquecendo = d.trend === "down" && firstMin != null && firstMin > 15;
  const concord = d.concord ?? d.chance ?? null; // (chance = nome antigo, resultado de antes de 11/12/2026)
  const chanceOk = concord == null || firstMin == null || firstMin <= 10 || concord >= CHANCE_MIN;
  const apto = idadeCalc <= IDADE_MAX_AVISO;
  const confirmed = firstMin == null || firstMin === 0 || (apto && (firstDbz >= CELL_DBZ || !("prevFirst" in d) ||
    (perto(d.prevFirst, 10) && (d.prevFirst2 === undefined || perto(d.prevFirst2, 10)) && !enfraquecendo && chanceOk)));
  let cell = null;
  if (d.cell) {
    const e = d.cell.eta45 == null ? null : d.cell.eta45 - ageMin;
    cell = { km: d.cell.km, max: d.cell.max, dir: d.cell.dir, eta: e == null || e >= 90 ? null : Math.max(0, e) };
  }
  return { blocks, okBlocks, unc, firstMin, firstDbz, endMin, mm, confirmed, apto, trend: d.trend, pastMm: d.pastMm, pastHours: d.pastHours, cell,
    spread: d.spread, nearKm: d.nearKm, nearDir: d.nearDir, from: d.from, speed: d.speed, mov: d.mov,
    concord, inst: !!d.inst, janela: janelaDe(firstMin),
    // intensidades do que dispara o aviso (null = resultado antigo do robô, sem esses campos)
    intLocal: d.dbzLocal ?? null, intCel: d.dbzCel ?? null, intInc: d.dbzInc ?? null };
}


// ===================== Método híbrido (11/12/2026), em SOMBRA: só registra, não dispara avisos =====================
// hibrido-2 (revisão 2, 11/12/2026): mesma especificação do Home Assistant (radar_poa.py, hib_*).
// Intensidade sobre o local = percentil 90 dos pixels da célula a até 1 km (com área mínima dentro do raio);
// projeção separada das regiões de 15, 28 e 40 dBZ (o aviso usa a de 28); movimento pelo contorno (maior
// sobreposição), centroide só de reserva; Kalman em km/h; vida útil por vários fatores; confiança sem dupla
// contagem; aviso só com imagem de até 15 min; P_geo com 150/300/500 trajetórias; referência simples e regime.
// Valores iniciais, configuráveis, a confirmar na conferência.
const HIB_VERSAO = "hibrido-2";
const HIB_R_TOCA_KM = 1.5, HIB_R_LOCAL_KM = 1.0, HIB_AREA_LOCAL_KM2 = 0.5, HIB_LIMIARES = [15, 28, 40];
const HIB_VIDA = [[10, 20], [50, 40], [200, 60], [1e18, 90]];
const HIB_ENCOLHE = -0.30, HIB_VIDA_ENCOLHE = 15, HIB_CRESCE = 0.30, HIB_VIDA_CRESCE = 1.5;
const HIB_NUCLEO_VIDA_KM2 = 10, HIB_NUCLEO_VIDA_MIN = 40;
const HIB_CONF_N = 2, HIB_CONF_DE = 3, HIB_CONF_TOL = 10;
const HIB_FORTE_DBZ = 35, HIB_FORTE_KM2 = 10, HIB_FORTE_MIN = 15;
const HIB_NSIM = 150, HIB_NSIM_TESTE = [150, 300, 500];
const HIB_Q_KMH = 5.4, HIB_POS_KM = 0.5, HIB_P0_KMH = 14.4, HIB_P0_SEM_KMH = 36.0;
const HIB_BUSCA_PX = 6, HIB_SOBREP_MIN = 0.3;
const HIB_VMAX_KMH = 110;
const HIB_FAIXAS = [0.3, 0.6];
const HIB_AVISO_CHEGA = 30, HIB_AVISO_DBZ = 28, HIB_AVISO_CONF = 0.3;
const HIB_IDADE_MAX = 15, IDADE_MAX_AVISO = HIB_IDADE_MAX;
const HIB_PASSO = 5, HIB_HMAX = 90, HIB_MAX_CELS = 30, HIB_REGIME_KM = 50;
const hibArred = (x, n = 0) => { const p = 10 ** n; return Math.floor(x * p + 0.5) / p; };
const hibHalton = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };
const HIB_EPS = Array.from({ length: Math.max(...HIB_NSIM_TESTE) }, (_, k) => {
  const u1 = hibHalton(k + 1, 2), u2 = hibHalton(k + 1, 3), rr = Math.sqrt(-2 * Math.log(u1));
  return [rr * Math.cos(2 * Math.PI * u2), rr * Math.sin(2 * Math.PI * u2)];
});
const hibDisco = r => { const o = []; for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) if (i * i + j * j <= r * r) o.push([i, j]); return o; };
const hibP90 = v => { const s = [...v].sort((a, b) => a - b); return s[Math.floor((9 * s.length + 9) / 10) - 1]; };
const hibMenor = (a, b) => { for (let i = 0; i < a.length; i++) { if (a[i] < b[i]) return true; if (a[i] > b[i]) return false; } return false; };

// propriedades de cada célula (G filtrada, com G.cel.lab)
function hibCelulas(G, km) {
  const { W, g } = G, lab = G.cel.lab, acc = new Map();
  for (let k = 0; k < lab.length; k++) {
    const l = lab[k]; if (!l) continue;
    const x = k % W, y = (k - x) / W, z = g[k];
    let a = acc.get(l);
    if (!a) { a = { a: 0, sx: 0, sy: 0, sxx: 0, syy: 0, sxy: 0, n35: 0, z: 0 }; acc.set(l, a); }
    a.a++; a.sx += x; a.sy += y; a.sxx += x * x; a.syy += y * y; a.sxy += x * y;
    if (z >= HIB_FORTE_DBZ) a.n35++;
    if (z > a.z) a.z = z;
  }
  const out = new Map();
  for (const l of [...acc.keys()].sort((p, q) => p - q)) {
    const a = acc.get(l), cx = a.sx / a.a, cy = a.sy / a.a;
    const vxx = a.sxx / a.a - cx * cx, vyy = a.syy / a.a - cy * cy, vxy = a.sxy / a.a - cx * cy;
    const tr = vxx + vyy, det = vxx * vyy - vxy * vxy, d = Math.sqrt(Math.max(0, tr * tr / 4 - det));
    const l1 = Math.max(0, tr / 2 + d), l2 = Math.max(0, tr / 2 - d);
    const ang = ((Math.atan2(2 * vxy, vxx - vyy) * 180 / Math.PI / 2) % 180 + 180) % 180;
    out.set(l, { a: a.a, cx, cy, z: a.z, n35: a.n35, comp: 4 * Math.sqrt(l1) * km, larg: 4 * Math.sqrt(l2) * km, ang });
  }
  return out;
}

// célula anterior de maior sobreposição para cada célula atual (3 hipóteses de deslocamento)
function hibAssociar(G, GP, cel, velAnt, m, dt) {
  const { W, H } = G, lab = G.cel.lab, labp = GP.cel.lab, m0 = m ? [m.vx, m.vy] : [0, 0];
  const melhor = new Map();
  for (const hip of [0, 1, 2]) {
    const cont = new Map();
    for (let k = 0; k < labp.length; k++) {
      const p = labp[k]; if (!p) continue;
      const x = k % W, y = (k - x) / W;
      const v = hip === 0 ? (velAnt.get(p) || m0) : hip === 1 ? [0, 0] : m0;
      const X = Math.floor(x + v[0] * dt + 0.5), Y = Math.floor(y + v[1] * dt + 0.5);
      if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
      const l = lab[Y * W + X]; if (!l) continue;
      const key = l * 1000003 + p; cont.set(key, (cont.get(key) || 0) + 1);
    }
    for (const [key, c] of cont) if (c > (melhor.get(key) || 0)) melhor.set(key, c);
  }
  const porAtual = new Map();
  for (const [key, c] of melhor) { const l = Math.floor(key / 1000003), p = key % 1000003; if (!porAtual.has(l)) porAtual.set(l, []); porAtual.get(l).push([p, c]); }
  const res = new Map();
  for (const l of cel.keys()) {
    const lst = (porAtual.get(l) || []).sort((a, b) => a[0] - b[0]);
    let best = 0, bc = 0;
    for (const [p, c] of lst) if (c > bc) { best = p; bc = c; }
    res.set(l, [best, lst.filter(([, c]) => c >= 10).length >= 2]);
  }
  return res;
}

// deslocamento inteiro que mais sobrepõe a célula anterior (pixels px) à atual l, em ±HIB_BUSCA_PX do previsto
function hibDeslocContorno(G, l, px, d0x, d0y, dcx, dcy) {
  const { W, H } = G, lab = G.cel.lab, B = HIB_BUSCA_PX;
  let best = null;
  for (let dy = d0y - B; dy <= d0y + B; dy++) for (let dx = d0x - B; dx <= d0x + B; dx++) {
    let n = 0;
    for (let k = 0; k < px.length; k += 2) {
      const X = px[k] + dx, Y = px[k + 1] + dy;
      if (X >= 0 && Y >= 0 && X < W && Y < H && lab[Y * W + X] === l) n++;
    }
    const ex = dx - dcx, ey = dy - dcy, chave = [-n, ex * ex + ey * ey, dy, dx];
    if (!best || hibMenor(chave, best[0])) best = [chave, dx, dy, n];
  }
  return [best[1], best[2], best[3]];
}

// atualiza o rastreamento com a imagem nova; estado = { t, cels, prox_id } (guardado entre execuções)
function hibAtualizar(estado, G, GP, km, tImg, tAnt, m) {
  const cel = hibCelulas(G, km), dt = tAnt ? (tImg - tAnt) / 60 : 0;
  const ant = estado.t === tAnt && GP && dt > 0 && dt <= 15 ? estado.cels : null;
  const celp = ant ? hibCelulas(GP, km) : new Map();
  const mapa = new Map();
  if (ant) for (const [l, c] of celp) { const e = ant.find(e => Math.abs(e.cx - c.cx) < 0.01 && Math.abs(e.cy - c.cy) < 0.01); if (e) mapa.set(l, e); }
  const velAnt = new Map([...mapa].map(([l, e]) => [l, [e.vx, e.vy]]));
  const assoc = ant ? hibAssociar(G, GP, cel, velAnt, m, dt) : new Map();
  const pxAnt = new Map(); // pixels de cada célula anterior: [x0, y0, x1, y1, ...] em ordem de varredura
  if (ant) { const lp = GP.cel.lab, W = GP.W; for (let k = 0; k < lp.length; k++) { const p = lp[k]; if (!p) continue; const x = k % W; if (!pxAnt.has(p)) pxAnt.set(p, []); pxAnt.get(p).push(x, (k - x) / W); } }
  const filhos = new Map();
  for (const [l, [p]] of assoc) if (p) { if (!filhos.has(p)) filhos.set(p, []); filhos.get(p).push(l); }
  let prox = estado.prox_id || 1;
  const novas = [], m0 = m ? [m.vx, m.vy] : null, f = km * 60;
  const p0 = (HIB_P0_KMH / f) * (HIB_P0_KMH / f), p0s = (HIB_P0_SEM_KMH / f) * (HIB_P0_SEM_KMH / f);
  for (const l of [...cel.keys()].sort((p, q) => p - q)) {
    const c = cel.get(l), [p, fund] = assoc.get(l) || [0, false], e = p ? mapa.get(p) : null;
    if (!e) {
      const v = m0 || [0, 0];
      novas.push({ ...c, id: prox++, vx: v[0], vy: v[1], P: m0 ? p0 : p0s, idade: 1, ah: [[tImg, c.a]], mov: "novo", l });
      continue;
    }
    const irmaos = filhos.get(p) || [l];
    const maior = irmaos.reduce((b, q) => (cel.get(q).a > cel.get(b).a || (cel.get(q).a === cel.get(b).a && q < b) ? q : b), irmaos[0]);
    const dividiu = irmaos.length > 1;
    let vx = e.vx, vy = e.vy, P = e.P + (HIB_Q_KMH / f) * (HIB_Q_KMH / f) * dt / 5, fonte = "previsto";
    if (!dividiu && !fund) {
      const dcx = c.cx - e.cx, dcy = c.cy - e.cy, px = pxAnt.get(p) || [];
      const [dx, dy, nsob] = hibDeslocContorno(G, l, px, hibArred(vx * dt), hibArred(vy * dt), dcx, dcy);
      let zx, zy;
      if (nsob >= HIB_SOBREP_MIN * Math.min(px.length / 2, c.a)) { zx = dx / dt; zy = dy / dt; fonte = "contorno"; }
      else { zx = dcx / dt; zy = dcy / dt; fonte = "centroide"; }
      if (Math.sqrt(zx * zx + zy * zy) * f <= HIB_VMAX_KMH) {
        const s = HIB_POS_KM * Math.max(1, Math.sqrt(20 / Math.max(c.a * km * km, 1e-9))) / km / dt, R = 2 * s * s, K = P / (P + R);
        vx += K * (zx - vx); vy += K * (zy - vy); P = (1 - K) * P;
      } else fonte = "rejeitado";
    }
    const id = dividiu && l !== maior ? prox++ : e.id;
    const ah = (e.ah || []).filter(x => tImg - x[0] <= 20 * 60).concat([[tImg, c.a]]);
    novas.push({ ...c, id, vx, vy, P, idade: (e.idade || 1) + 1, ah, mov: fonte, l });
  }
  estado.cels = novas.map(({ l, ...x }) => x); estado.t = tImg; estado.prox_id = prox;
  return novas;
}

function hibVarArea(c) {
  const ah = c.ah || [], old = ah.filter(x => ah[ah.length - 1][0] - x[0] >= 600);
  if (!old.length) return null;
  const a0 = old[old.length - 1][1];
  return a0 ? (ah[ah.length - 1][1] - a0) / a0 : null;
}
function hibVida(c, km, inst) {
  const ak = c.a * km * km;
  let v = HIB_VIDA.find(([lim]) => ak < lim)[1];
  const va = hibVarArea(c);
  if (va != null && va >= HIB_CRESCE) v = Math.trunc(v * HIB_VIDA_CRESCE);
  if (c.n35 * km * km >= HIB_NUCLEO_VIDA_KM2) v = Math.max(v, HIB_NUCLEO_VIDA_MIN);
  if (va != null && va <= HIB_ENCOLHE) v = Math.min(v, HIB_VIDA_ENCOLHE);
  if (inst) v = Math.min(v, ak < 120 ? 30 : 60);
  return Math.min(v, HIB_HMAX);
}
const hibVazio = (motivo = "sem chuva") => ({ versao: HIB_VERSAO, status: motivo, chega_min_imagem: null, chega28_min_imagem: null,
  confirmado: false, confianca: 0, faixa: "baixa", p_geo: 0, int_local: 0, int_local_max: 0, int_celula: 0, cobertura_raio_pct: 0,
  faixas: null, celula: null, aviso: false, motivo });

// previsão do híbrido para um local (hx, hy em pixels da grade G). hitsAnt: [[tImg, chegada28Abs|null], ...]
function hibLocal(cels, G, km, hx, hy, inst, idadeImg, hitsAnt, tImg, ocr = true) {
  const { W, H, g } = G, lab = G.cel.lab;
  const offT = hibDisco(hibArred(HIB_R_TOCA_KM / km)), offL = hibDisco(hibArred(HIB_R_LOCAL_KM / km));
  const nmin = HIB_AREA_LOCAL_KM2 / (km * km);
  const toca = (l, x, y) => {
    const X0 = Math.floor(x + 0.5), Y0 = Math.floor(y + 0.5);
    for (const [i, j] of offT) { const X = X0 + i, Y = Y0 + j; if (X >= 0 && Y >= 0 && X < W && Y < H && lab[Y * W + X] === l) return true; }
    return false;
  };
  const conta = (l, thr, x, y) => {
    const X0 = Math.floor(x + 0.5), Y0 = Math.floor(y + 0.5);
    let n = 0;
    for (const [i, j] of offL) { const X = X0 + i, Y = Y0 + j; if (X >= 0 && Y >= 0 && X < W && Y < H && lab[Y * W + X] === l && g[Y * W + X] >= thr) n++; }
    return n;
  };
  const dd = c => { const ex = c.cx - hx, ey = c.cy - hy; return ex * ex + ey * ey; };
  const cand = [...cels].sort((a, b) => dd(a) - dd(b) || a.id - b.id).slice(0, HIB_MAX_CELS);
  let melhor = null;
  for (const c of cand) {
    const vida = hibVida(c, km, inst), ts = [];
    for (let t = HIB_PASSO; t <= vida; t += HIB_PASSO) ts.push(t);
    if (!ts.length) continue;
    let chega = null;
    for (const t of ts) if (toca(c.l, hx - c.vx * t, hy - c.vy * t)) { chega = t; break; }
    const s = Math.sqrt(Math.max(c.P, 0));
    let nh = 0;
    for (let k = 0; k < HIB_NSIM; k++) {
      const vx = c.vx + s * HIB_EPS[k][0], vy = c.vy + s * HIB_EPS[k][1];
      for (const t of ts) if (toca(c.l, hx - vx * t, hy - vy * t)) { nh++; break; }
    }
    const pgeo = nh / HIB_NSIM;
    const chave = [chega != null ? 0 : 1, chega != null ? chega : 0, -pgeo, c.id];
    if (!melhor || hibMenor(chave, melhor.chave)) melhor = { chave, c, chega, pgeo, vida, ts };
  }
  if (!melhor || (melhor.chega == null && melhor.pgeo === 0)) return [hibVazio(), null];
  const { c, chega, pgeo, vida, ts } = melhor, l = c.l, s = Math.sqrt(Math.max(c.P, 0));
  const faixas = {};
  let pg28n = [];
  for (const thr of HIB_LIMIARES) {
    let chT = null, nok = 0;
    for (const t of ts) if (conta(l, thr, hx - c.vx * t, hy - c.vy * t) >= nmin) { nok++; if (chT == null) chT = t; }
    let dmin = null;
    const reg = [];
    for (let k = 0; k < lab.length; k++) if (lab[k] === l && g[k] >= thr) { const x = k % W; reg.push(x, (k - x) / W); }
    if (reg.length) {
      for (const t of [0, ...ts]) {
        const x = hx - c.vx * t, y = hy - c.vy * t;
        for (let k = 0; k < reg.length; k += 2) { const ex = reg[k] - x, ey = reg[k + 1] - y, d2 = ex * ex + ey * ey; if (dmin == null || d2 < dmin) dmin = d2; }
      }
      dmin = Math.sqrt(dmin) * km;
    }
    const nsim = thr === HIB_AVISO_DBZ ? Math.max(...HIB_NSIM_TESTE) : HIB_NSIM, hit = [];
    for (let k = 0; k < nsim; k++) {
      const vx = c.vx + s * HIB_EPS[k][0], vy = c.vy + s * HIB_EPS[k][1];
      let h = false;
      for (const t of ts) if (conta(l, thr, hx - vx * t, hy - vy * t) >= nmin) { h = true; break; }
      hit.push(h);
    }
    const frac = n => hit.slice(0, n).filter(Boolean).length / n;
    if (thr === HIB_AVISO_DBZ) pg28n = HIB_NSIM_TESTE.map(n => hibArred(frac(n), 3));
    faixas[String(thr)] = { chega_min_imagem: chT, duracao_min: nok * HIB_PASSO, dist_min_km: dmin == null ? null : hibArred(dmin, 1), p_geo: hibArred(frac(HIB_NSIM), 2) };
  }
  const chega28 = faixas[String(HIB_AVISO_DBZ)].chega_min_imagem, pgeo28 = faixas[String(HIB_AVISO_DBZ)].p_geo;
  let intLocal = 0, intMax = 0, cob = 0;
  for (const t of ts) {
    const X0 = Math.floor(hx - c.vx * t + 0.5), Y0 = Math.floor(hy - c.vy * t + 0.5), v = [];
    for (const [i, j] of offL) { const X = X0 + i, Y = Y0 + j; if (X >= 0 && Y >= 0 && X < W && Y < H && lab[Y * W + X] === l) v.push(g[Y * W + X]); }
    cob = Math.max(cob, hibArred(100 * v.length / offL.length));
    if (v.length >= nmin) { intLocal = Math.max(intLocal, hibP90(v)); intMax = Math.max(intMax, Math.max(...v)); }
  }
  let conf = false;
  if (chega28 != null) {
    let n = 1;
    for (const [, ab] of (hitsAnt || []).slice(-(HIB_CONF_DE - 1))) if (ab != null && Math.abs(ab - (tImg + chega28 * 60)) <= HIB_CONF_TOL * 60) n++;
    conf = n >= HIB_CONF_N || (c.z >= HIB_FORTE_DBZ && c.n35 * km * km >= HIB_FORTE_KM2 && chega28 <= HIB_FORTE_MIN);
  }
  const va = hibVarArea(c);
  const sobrev = 1 - 0.5 * Math.min(1, (chega28 != null ? chega28 : vida) / vida);
  const C = pgeo28 * sobrev * (c.idade <= 1 ? 0.5 : c.idade === 2 ? 0.8 : 1) * (idadeImg <= 10 ? 1 : idadeImg <= HIB_IDADE_MAX ? 0.8 : 0.5);
  const faixa = C < HIB_FAIXAS[0] ? "baixa" : C < HIB_FAIXAS[1] ? "média" : "alta";
  const apta = idadeImg <= HIB_IDADE_MAX && !!ocr;
  const motivo = chega28 == null ? "sem chuva moderada chegando" : !apta ? "imagem velha ou sem horário" : !conf ? "aguardando confirmação"
    : chega28 - idadeImg > HIB_AVISO_CHEGA ? "chega em mais de 30 min" : intLocal < HIB_AVISO_DBZ ? "fraca sobre o local"
    : C < HIB_AVISO_CONF ? "confiança baixa" : "avisaria";
  const out = {
    versao: HIB_VERSAO, status: chega != null ? "chega" : "atenção", chega_min_imagem: chega, chega28_min_imagem: chega28,
    confirmado: conf, confianca: hibArred(C, 2), faixa, p_geo: hibArred(pgeo, 2), p_geo28_n: pg28n,
    int_local: hibArred(intLocal), int_local_max: hibArred(intMax), int_celula: hibArred(c.z), cobertura_raio_pct: cob, faixas,
    celula: { id: c.id, area_km2: hibArred(c.a * km * km, 1), nucleo35_km2: hibArred(c.n35 * km * km, 1), comp_km: hibArred(c.comp, 1),
      larg_km: hibArred(c.larg, 1), orient_graus: hibArred(c.ang), vel_kmh: hibArred(Math.sqrt(c.vx * c.vx + c.vy * c.vy) * km * 60),
      sigma_kmh: hibArred(Math.sqrt(Math.max(c.P, 0)) * km * 60), mov: c.mov, idade_imagens: c.idade,
      var_area_15min: va == null ? null : hibArred(va, 2), vida_min: vida },
    aviso: motivo === "avisaria", motivo,
  };
  return [out, chega28 == null ? null : tImg + chega28 * 60];
}

// referência simples: o campo filtrado inteiro andando com o movimento geral, sem mudar
function hibReferencia(G, km, hx, hy, m, idadeImg, antOk, ocr = true) {
  if (!m) return [{ status: "sem movimento", chega28_min_imagem: null, aviso: false }, false];
  const { W, H, g } = G, lab = G.cel.lab, off = hibDisco(hibArred(HIB_R_LOCAL_KM / km)), nmin = HIB_AREA_LOCAL_KM2 / (km * km);
  const n28 = t => {
    const x0 = Math.floor(hx - m.vx * t + 0.5), y0 = Math.floor(hy - m.vy * t + 0.5);
    let n = 0;
    for (const [i, j] of off) { const X = x0 + i, Y = y0 + j; if (X >= 0 && Y >= 0 && X < W && Y < H && lab[Y * W + X] > 0 && g[Y * W + X] >= HIB_AVISO_DBZ) n++; }
    return n;
  };
  if (n28(0) >= nmin) return [{ status: "chovendo", chega28_min_imagem: 0, aviso: false }, false];
  let chega = null;
  for (let t = HIB_PASSO; t <= HIB_AVISO_CHEGA + idadeImg; t += HIB_PASSO) if (n28(t) >= nmin) { chega = t; break; }
  const ok = chega != null;
  return [{ status: ok ? "chega" : "sem chuva", chega28_min_imagem: chega, aviso: ok && !!antOk && idadeImg <= HIB_IDADE_MAX && !!ocr }, ok];
}

// cobertura de chuva (células) a até 50 km e regime aproximado; só registro
function hibRegime(G, cels, km, hx, hy) {
  const { W, H, g } = G, lab = G.cel.lab, r = hibArred(HIB_REGIME_KM / km), x0 = Math.floor(hx + 0.5), y0 = Math.floor(hy + 0.5);
  let tot = 0, chu = 0, zmax = 0;
  for (let Y = Math.max(0, y0 - r); Y < Math.min(H, y0 + r + 1); Y++) for (let X = Math.max(0, x0 - r); X < Math.min(W, x0 + r + 1); X++) {
    const dx = X - x0, dy = Y - y0;
    if (dx * dx + dy * dy > r * r) continue;
    tot++;
    if (lab[Y * W + X] > 0) { chu++; const z = g[Y * W + X]; if (z > zmax) zmax = z; }
  }
  const cov = tot ? 100 * chu / tot : 0;
  const perto = cels.filter(c => { const ex = c.cx - hx, ey = c.cy - hy; return Math.sqrt(ex * ex + ey * ey) * km <= HIB_REGIME_KM; });
  const linha = perto.some(c => c.comp >= 30 && c.comp >= 3 * c.larg);
  const faixa = cov < 3 ? "<3%" : cov < 8 ? "3-8%" : cov < 20 ? "8-20%" : ">20%";
  const regime = chu === 0 ? "sem chuva" : cov > 20 && zmax < 40 ? "estratiforme" : linha ? "linha" : cov < 8 ? "isolado" : "disperso";
  return { cobertura_50km_pct: hibArred(cov, 1), faixa_cobertura: faixa, regime, celulas_50km: perto.length, dbz_max_50km: hibArred(zmax) };
}

if (typeof module !== "undefined") module.exports = { hibAtualizar, hibLocal, hibCelulas, hibReferencia, hibRegime, HIB_VERSAO, HIB_R_LOCAL_KM, HIB_IDADE_MAX, IDADE_MAX_AVISO, filtrarCelulas, rotularRegioes, discoMax, VERSAO, METODO_ATIVO, CEL_LIMIAR_DBZ, CEL_AREA_MIN_KM2, CEL_NUCLEO_DBZ, CEL_NUCLEO_MIN_KM2, janelaDe, CAPE_INST, leadMax, ventoDe, ventoVel, computeNowcast, finishCity, sampleGrid, coneAt, isRain, dbzToMmH, DIRS, dirName, toDir, RAIN_DBZ, MOD_DBZ, CELL_DBZ, VARIANTES, METODO_PADRAO, parseMetodo, descMetodo };
