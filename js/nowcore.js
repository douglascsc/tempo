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
const VERSAO = "2026-12-11-etapa1";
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
function finishCity(d, ageMin) {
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
  const confirmed = firstMin == null || firstMin === 0 || firstDbz >= CELL_DBZ || !("prevFirst" in d) ||
    (perto(d.prevFirst, 10) && (d.prevFirst2 === undefined || perto(d.prevFirst2, 10)) && !enfraquecendo && chanceOk);
  let cell = null;
  if (d.cell) {
    const e = d.cell.eta45 == null ? null : d.cell.eta45 - ageMin;
    cell = { km: d.cell.km, max: d.cell.max, dir: d.cell.dir, eta: e == null || e >= 90 ? null : Math.max(0, e) };
  }
  return { blocks, okBlocks, unc, firstMin, firstDbz, endMin, mm, confirmed, trend: d.trend, pastMm: d.pastMm, pastHours: d.pastHours, cell,
    spread: d.spread, nearKm: d.nearKm, nearDir: d.nearDir, from: d.from, speed: d.speed, mov: d.mov,
    concord, inst: !!d.inst, janela: janelaDe(firstMin),
    // intensidades do que dispara o aviso (null = resultado antigo do robô, sem esses campos)
    intLocal: d.dbzLocal ?? null, intCel: d.dbzCel ?? null, intInc: d.dbzInc ?? null };
}

if (typeof module !== "undefined") module.exports = { filtrarCelulas, rotularRegioes, discoMax, VERSAO, METODO_ATIVO, CEL_LIMIAR_DBZ, CEL_AREA_MIN_KM2, CEL_NUCLEO_DBZ, CEL_NUCLEO_MIN_KM2, janelaDe, CAPE_INST, leadMax, ventoDe, ventoVel, computeNowcast, finishCity, sampleGrid, coneAt, isRain, dbzToMmH, DIRS, dirName, toDir, RAIN_DBZ, MOD_DBZ, CELL_DBZ, VARIANTES, METODO_PADRAO, parseMetodo, descMetodo };
