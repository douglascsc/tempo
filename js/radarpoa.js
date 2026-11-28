// ===================== Radar de Porto Alegre (Climatempo) para os cálculos =====================
// A Climatempo não deixa o navegador ler os pixels das imagens (CORS). Um intermediário
// (Cloudflare Worker, código em worker/radar-poa.js) busca a imagem e a repassa liberada.
// Daqui saem: o horário de cada imagem (lido dos dígitos dela) e a grade de chuva (cor -> dBZ).

// Área do mapa dentro da imagem de 2000 x 1400 px (fora disso: margens, legenda)
const POA_IMG = { W: 2000, H: 1400, x0: 334, x1: 1665, y0: 32, y1: 1366, legX: 1235, legY: 1180 };
const POA_DS = 3; // junta 3 x 3 pixels em 1 (~0,9 km), parecido com o RainViewer
// escala de cores da imagem (22 faixas de 0 a 70 dBZ; a última, preta, fica de fora:
// é a mesma cor das linhas do mapa)
const POA_PAL = ["00ecec", "01bef2", "017ff6", "001ef6", "006a90", "00dd00", "00bb00", "009600", "7dc600", "fdf900", "eed300",
  "eeb200", "fd9500", "ff4700", "fa0000", "df0000", "c00000", "e50095", "ec10f5", "ae43d4", "5c3379"];
// dBZ do início de cada faixa da legenda (mesma tabela do Home Assistant): assim os limites
// fraca/moderada/intensa batem com as cores da Defesa Civil (amarelo = 28, vermelho = 44, roxo = 60)
const POA_DBZ_INI = [0, 3, 6, 9, 12, 15, 19, 22, 25, 28, 31, 34, 38, 41, 44, 47, 50, 53, 57, 60, 63];
const POA_DBZ = new Map(POA_PAL.map((h, k) => [parseInt(h, 16), POA_DBZ_INI[k]]));
const POA_DOT = 0xff0000; // bolinhas das cidades desenhadas na imagem (não são chuva)
const POA_LAND = [0xec, 0xe5, 0xc3]; // cor do continente
const POA_FRAMES = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23]; // navegador: 1 a cada 10 min, ~2 h
const POA_FRAMES_ROBO = Array.from({ length: 24 }, (_, i) => i + 1); // robô: todas (1 a cada 5 min)

// imagem (pixels) <-> lat/lon: a imagem é lat/lon simples (RADAR_BOUNDS)
const poaB = RADAR_BOUNDS, poaDX = poaB.east - poaB.west, poaDY = poaB.north - poaB.south;
// ds = quantos pixels da imagem viram 1 da grade (1 = ~0,3 km; 3 = ~0,9 km)
const poaGeo = ds => ({
  ds, W: Math.floor((POA_IMG.x1 - POA_IMG.x0 + 1) / ds), H: Math.floor((POA_IMG.y1 - POA_IMG.y0 + 1) / ds),
  x: lon => ((lon - poaB.west) / poaDX * POA_IMG.W - POA_IMG.x0) / ds,
  y: lat => ((poaB.north - lat) / poaDY * POA_IMG.H - POA_IMG.y0) / ds,
  lon: x => poaB.west + (POA_IMG.x0 + x * ds) / POA_IMG.W * poaDX,
  lat: y => poaB.north - (POA_IMG.y0 + y * ds) / POA_IMG.H * poaDY,
  pxKm: poaDY / POA_IMG.H * ds * 111.2,
});
const POA_GEO = poaGeo(POA_DS); // navegador: ~0,9 km

// ----- Horário escrito na imagem ("28/11/2026 13:05:00"): lê os dígitos comparando com modelos -----
// modelos: dígitos da fonte DejaVu Sans (a mesma da imagem), 8 x 12 tons de cinza + largura/altura
const OCR_T = {"0":[0.0,0.29,0.82,0.98,0.94,0.71,0.13,0.0,0.2,0.98,0.84,0.53,0.61,0.93,0.86,0.03,0.57,0.99,0.1,0.0,0.0,0.36,1.0,0.29,0.8,0.71,0.0,0.0,0.0,0.04,0.95,0.51,0.97,0.48,0.0,0.0,0.0,0.0,0.75,0.69,1.0,0.4,0.0,0.0,0.0,0.0,0.68,0.75,1.0,0.41,0.0,0.0,0.0,0.0,0.69,0.74,0.97,0.48,0.0,0.0,0.0,0.0,0.75,0.69,0.8,0.71,0.0,0.0,0.0,0.04,0.95,0.51,0.45,1.0,0.38,0.03,0.11,0.61,1.0,0.18,0.06,0.96,1.0,1.0,1.0,1.0,0.74,0.0,0.0,0.29,0.82,0.98,0.94,0.71,0.13,0.0,0.71],"1":[0.54,0.73,0.88,1.0,1.0,0.05,0.0,0.0,0.83,0.78,0.63,0.94,1.0,0.05,0.0,0.0,0.0,0.0,0.0,0.87,1.0,0.05,0.0,0.0,0.0,0.0,0.0,0.87,1.0,0.05,0.0,0.0,0.0,0.0,0.0,0.87,1.0,0.05,0.0,0.0,0.0,0.0,0.0,0.87,1.0,0.05,0.0,0.0,0.0,0.0,0.0,0.87,1.0,0.05,0.0,0.0,0.0,0.0,0.0,0.87,1.0,0.05,0.0,0.0,0.0,0.0,0.0,0.87,1.0,0.05,0.0,0.0,0.0,0.0,0.0,0.87,1.0,0.05,0.0,0.0,0.71,1.0,1.0,1.0,1.0,1.0,1.0,0.89,0.71,1.0,1.0,1.0,1.0,1.0,1.0,0.89,0.62],"2":[0.52,0.81,0.92,0.98,0.92,0.64,0.2,0.0,0.78,0.69,0.58,0.53,0.67,0.99,1.0,0.34,0.0,0.0,0.0,0.0,0.0,0.56,1.0,0.64,0.0,0.0,0.0,0.0,0.0,0.27,1.0,0.69,0.0,0.0,0.0,0.0,0.0,0.45,1.0,0.44,0.0,0.0,0.0,0.0,0.21,0.95,0.59,0.03,0.0,0.0,0.0,0.02,0.87,0.64,0.0,0.0,0.0,0.0,0.06,0.68,0.8,0.07,0.0,0.0,0.0,0.33,0.95,0.78,0.06,0.0,0.0,0.0,0.41,0.97,0.55,0.05,0.0,0.0,0.0,0.0,0.94,1.0,1.0,1.0,1.0,1.0,1.0,0.78,0.94,1.0,1.0,1.0,1.0,1.0,1.0,0.78,0.67],"3":[0.33,0.76,0.91,0.97,0.95,0.71,0.31,0.01,0.53,0.71,0.59,0.53,0.59,0.94,1.0,0.47,0.0,0.0,0.0,0.0,0.0,0.35,1.0,0.76,0.0,0.0,0.0,0.0,0.0,0.14,1.0,0.79,0.0,0.0,0.0,0.0,0.1,0.59,1.0,0.49,0.0,0.07,1.0,1.0,1.0,0.86,0.33,0.01,0.0,0.07,1.0,1.0,1.0,1.0,0.95,0.17,0.0,0.0,0.0,0.0,0.08,0.45,1.0,0.79,0.0,0.0,0.0,0.0,0.0,0.0,0.8,1.0,0.33,0.13,0.05,0.01,0.1,0.48,1.0,0.89,0.9,1.0,1.0,1.0,1.0,1.0,1.0,0.47,0.56,0.85,0.94,0.99,0.92,0.7,0.37,0.03,0.67],"4":[0.0,0.0,0.0,0.0,0.7,1.0,0.41,0.0,0.0,0.0,0.0,0.33,0.83,1.0,0.41,0.0,0.0,0.0,0.0,0.8,0.38,1.0,0.41,0.0,0.0,0.0,0.27,0.85,0.05,1.0,0.41,0.0,0.0,0.03,0.85,0.26,0.02,1.0,0.41,0.0,0.0,0.51,0.63,0.0,0.02,1.0,0.41,0.0,0.03,0.95,0.15,0.0,0.02,1.0,0.41,0.0,0.45,0.68,0.0,0.0,0.02,1.0,0.41,0.0,0.79,1.0,1.0,1.0,1.0,1.0,1.0,0.91,0.4,0.5,0.5,0.5,0.51,1.0,0.71,0.46,0.0,0.0,0.0,0.0,0.02,1.0,0.41,0.0,0.0,0.0,0.0,0.0,0.02,1.0,0.41,0.0,0.76],"5":[0.44,1.0,1.0,1.0,1.0,1.0,1.0,0.18,0.44,0.94,0.5,0.5,0.5,0.5,0.5,0.09,0.44,0.88,0.0,0.0,0.0,0.0,0.0,0.0,0.44,0.88,0.0,0.0,0.0,0.0,0.0,0.0,0.44,0.97,0.85,0.98,0.91,0.62,0.18,0.0,0.4,0.69,0.57,0.52,0.67,0.98,1.0,0.36,0.0,0.0,0.0,0.0,0.0,0.47,1.0,0.76,0.0,0.0,0.0,0.0,0.0,0.07,0.99,0.91,0.0,0.0,0.0,0.0,0.0,0.07,0.99,0.92,0.33,0.14,0.05,0.02,0.16,0.72,1.0,0.65,0.88,1.0,1.0,1.0,1.0,1.0,1.0,0.21,0.55,0.85,0.95,0.98,0.9,0.61,0.18,0.0,0.67],"6":[0.0,0.05,0.56,0.89,0.98,0.93,0.71,0.07,0.02,0.79,0.99,0.67,0.52,0.55,0.79,0.13,0.33,1.0,0.55,0.0,0.0,0.0,0.0,0.0,0.63,0.95,0.08,0.0,0.0,0.0,0.0,0.0,0.88,0.67,0.11,0.44,0.47,0.35,0.04,0.0,0.97,0.67,0.94,1.0,1.0,1.0,0.86,0.1,0.96,1.0,0.67,0.09,0.13,0.61,1.0,0.5,0.91,0.87,0.03,0.0,0.0,0.02,0.81,0.73,0.73,0.74,0.0,0.0,0.0,0.0,0.67,0.79,0.37,0.98,0.36,0.04,0.06,0.32,0.96,0.57,0.02,0.91,1.0,1.0,1.0,1.0,1.0,0.16,0.0,0.22,0.77,0.97,0.97,0.83,0.35,0.0,0.71],"7":[0.82,1.0,1.0,1.0,1.0,1.0,1.0,0.96,0.41,0.5,0.5,0.5,0.5,0.67,1.0,0.64,0.0,0.0,0.0,0.0,0.0,0.54,1.0,0.35,0.0,0.0,0.0,0.0,0.0,0.84,0.95,0.08,0.0,0.0,0.0,0.0,0.24,1.0,0.33,0.0,0.0,0.0,0.0,0.0,0.64,0.78,0.0,0.0,0.0,0.0,0.0,0.0,0.94,0.49,0.0,0.0,0.0,0.0,0.0,0.24,1.0,0.2,0.0,0.0,0.0,0.0,0.0,0.64,0.81,0.0,0.0,0.0,0.0,0.0,0.15,0.97,0.42,0.0,0.0,0.0,0.0,0.0,0.69,1.0,0.13,0.0,0.0,0.0,0.0,0.15,0.99,0.84,0.0,0.0,0.0,0.0,0.67],"8":[0.01,0.48,0.82,0.95,0.98,0.8,0.47,0.05,0.45,1.0,0.87,0.59,0.55,0.87,1.0,0.67,0.71,0.87,0.0,0.0,0.0,0.15,1.0,0.93,0.74,0.69,0.0,0.0,0.0,0.0,0.92,0.96,0.44,0.93,0.36,0.09,0.05,0.44,1.0,0.65,0.0,0.47,0.98,1.0,1.0,0.93,0.46,0.03,0.11,0.94,1.0,1.0,1.0,1.0,1.0,0.27,0.72,0.83,0.29,0.07,0.04,0.32,0.92,0.9,0.99,0.45,0.0,0.0,0.0,0.0,0.46,1.0,0.88,0.83,0.29,0.07,0.04,0.32,0.92,1.0,0.53,1.0,1.0,1.0,1.0,1.0,1.0,0.75,0.05,0.58,0.85,0.96,0.98,0.84,0.58,0.14,0.67],"9":[0.02,0.53,0.84,0.97,0.94,0.65,0.18,0.0,0.59,1.0,0.79,0.56,0.58,0.93,1.0,0.31,0.94,0.67,0.0,0.0,0.0,0.29,1.0,0.71,1.0,0.4,0.0,0.0,0.0,0.02,0.98,0.94,0.98,0.55,0.0,0.0,0.0,0.17,1.0,1.0,0.63,1.0,0.79,0.56,0.58,0.91,0.82,1.0,0.08,0.93,1.0,1.0,1.0,0.62,0.61,1.0,0.0,0.11,0.36,0.47,0.38,0.05,0.89,1.0,0.0,0.0,0.0,0.0,0.0,0.32,1.0,0.85,0.18,0.2,0.06,0.03,0.29,0.91,1.0,0.39,0.41,1.0,1.0,1.0,1.0,1.0,0.66,0.0,0.23,0.79,0.94,0.98,0.84,0.42,0.0,0.0,0.67]};
const OCR_Y0 = 1196, OCR_Y1 = 1219;
function ocrDigit(dk, x0, x1) {
  let a = 1e9, b = -1, c = 1e9, d = -1;
  for (let j = OCR_Y0; j <= OCR_Y1; j++) for (let i = x0; i <= x1; i++)
    if (dk(i, j) > 0.45) { a = Math.min(a, i); b = Math.max(b, i); c = Math.min(c, j); d = Math.max(d, j); }
  if (b < 0) return null;
  const w = b - a + 1, h = d - c + 1, f = [];
  for (let r = 0; r < 12; r++) for (let q = 0; q < 8; q++) {
    const j0 = Math.floor(c + r * h / 12), j1 = Math.max(j0 + 1, Math.floor(c + (r + 1) * h / 12));
    const i0 = Math.floor(a + q * w / 8), i1 = Math.max(i0 + 1, Math.floor(a + (q + 1) * w / 8));
    let s = 0, n = 0;
    for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) { s += dk(i, j); n++; }
    f.push(s / n);
  }
  f.push(w / h);
  let best = null, bd = 1e9;
  for (const [ch, t] of Object.entries(OCR_T)) {
    let e = 4 * (f[96] - t[96]) ** 2;
    for (let k = 0; k < 96; k++) e += (f[k] - t[k]) ** 2;
    if (e < bd) { bd = e; best = ch; }
  }
  return best;
}
// dígitos (sem ":" e "/") de um trecho da linha do horário, separados pelas colunas vazias
function ocrDigits(dk, x0, x1) {
  const runs = []; let s = null;
  for (let i = x0; i <= x1 + 1; i++) {
    let any = false;
    for (let j = OCR_Y0; j <= OCR_Y1 && !any; j++) any = dk(i, j) > 0.45;
    if (any && s === null) s = i;
    if (!any && s !== null) { if (i - s >= 10) runs.push([s, i - 1]); s = null; } // "/" e ":" são mais estreitos
  }
  return runs.map(([a, b]) => ocrDigit(dk, a, b)).join("");
}
// horário da imagem (ms) ou null se não conseguir ler
function poaTime(px, W, anyDate) {
  const dk = (i, j) => { const k = (j * W + i) * 4; return 1 - (px[k] + px[k + 1] + px[k + 2]) / 765; };
  const dm = ocrDigits(dk, 1285, 1380), hm = ocrDigits(dk, 1455, 1625); // "2811" e "130500"
  if (!/^\d{4}$/.test(dm) || !/^\d{6}$/.test(hm)) return null;
  const now = new Date(), D = +dm.slice(0, 2), M = +dm.slice(2, 4), h = +hm.slice(0, 2), m = +hm.slice(2, 4);
  if (D < 1 || D > 31 || M < 1 || M > 12 || h > 23 || m > 59) return null;
  let y = now.getUTCFullYear();
  if (M === 12 && now.getUTCMonth() === 0) y--; // virada do ano
  const t = Date.UTC(y, M - 1, D, h + 3, m); // horário de Brasília (UTC-3)
  return !anyDate && (t > Date.now() + 15 * 60e3 || t < Date.now() - 2 * 864e5) ? null : t;
}

// ----- Uma imagem -> grade de dBZ (px = pixels RGBA, W = largura) -----
function poaGrid(px, W, ds = POA_DS) {
  const G = ds === POA_DS ? POA_GEO : poaGeo(ds), g = new Uint8Array(G.W * G.H), dots = [];
  const { x0, y0, legX, legY } = POA_IMG;
  for (let gy = 0; gy < G.H; gy++) for (let gx = 0; gx < G.W; gx++) {
    let v = 0;
    for (let j = 0; j < ds; j++) for (let i = 0; i < ds; i++) {
      const x = x0 + gx * ds + i, y = y0 + gy * ds + j;
      if (x >= legX && y >= legY) continue; // legenda (tem a escala de cores!)
      const k = (y * W + x) * 4, c = (px[k] << 16) | (px[k + 1] << 8) | px[k + 2];
      if (c === POA_DOT) { dots.push(gy * G.W + gx); continue; }
      const d = POA_DBZ.get(c); if (d > v) v = d;
    }
    g[gy * G.W + gx] = v;
  }
  // em volta das bolinhas das cidades o contorno pode cair numa cor da escala: zera (~2,7 km)
  const rd = Math.round(2.7 / G.pxKm);
  for (const p of dots) for (let j = -rd; j <= rd; j++) for (let i = -rd; i <= rd; i++) {
    const q = p + j * G.W + i; if (q >= 0 && q < g.length) g[q] = 0;
  }
  return { g, W: G.W, H: G.H, geo: G };
}

// Grade grossa a partir de uma fina (maior valor de cada bloco f x f), mesma área
function poaCoarse(F, f) {
  const G = poaGeo(F.geo.ds * f), g = new Uint8Array(G.W * G.H);
  for (let y = 0; y < G.H; y++) for (let x = 0; x < G.W; x++) {
    let v = 0;
    for (let j = 0; j < f; j++) { const row = (y * f + j) * F.W + x * f; for (let i = 0; i < f; i++) { const w = F.g[row + i]; if (w > v) v = w; } }
    g[y * G.W + x] = v;
  }
  return { g, W: G.W, H: G.H, geo: G };
}

// A imagem continua no formato esperado? (tamanho, escala de cores e horário no lugar de sempre)
// Devolve null se está tudo certo, ou o motivo.
const POA_BAR = { x0: 1243, w: 400, y: 1255, n: 22 };
function poaCheck(px, W, H) {
  if (W !== POA_IMG.W || H !== POA_IMG.H) return `tamanho ${W}x${H}`;
  let bad = 0;
  for (let k = 0; k < POA_BAR.n; k++) {
    const x = Math.round(POA_BAR.x0 + (k + 0.5) * POA_BAR.w / POA_BAR.n), i = (POA_BAR.y * W + x) * 4;
    const c = (px[i] << 16) | (px[i + 1] << 8) | px[i + 2];
    if (k < POA_PAL.length ? c !== parseInt(POA_PAL[k], 16) : c !== 0) bad++;
  }
  if (bad) return "escala de cores mudou";
  if (!poaTime(px, W, true)) return "horário ilegível";
  return null;
}

async function poaFrame(blob, keepImages) {
  const bm = await createImageBitmap(blob);
  const cv = document.createElement("canvas"); cv.width = bm.width; cv.height = bm.height;
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bm, 0, 0);
  const img = ctx.getImageData(0, 0, cv.width, cv.height), px = img.data, W = cv.width;
  const time = poaTime(px, W);
  const fr = { time: time && time / 1000, ...poaGrid(px, W) };
  if (keepImages) fr.images = await poaImages(img, ctx);
  return fr;
}

// Para a previsão desenhada: só a chuva (fundo transparente) e o mapa sem a chuva
async function poaImages(img, ctx) {
  const W = img.width, H = img.height, src = img.data;
  const rain = new ImageData(W, H), base = new ImageData(new Uint8ClampedArray(src), W, H);
  const { x0, x1, y0, y1, legX, legY } = POA_IMG;
  for (let y = y0; y <= y1; y++) {
    let fill = POA_LAND; // chuva some do fundo: pinta com a cor do pixel sem chuva à esquerda (terra, lago ou mar)
    for (let x = x0; x <= x1; x++) {
      if (x >= legX && y >= legY) continue;
      const k = (y * W + x) * 4;
      if (!POA_DBZ.has((src[k] << 16) | (src[k + 1] << 8) | src[k + 2])) {
        if (src[k] + src[k + 1] + src[k + 2] > 480) fill = [src[k], src[k + 1], src[k + 2]]; // ignora linhas do mapa (escuras)
        continue;
      }
      rain.data.set(src.subarray(k, k + 4), k);
      base.data[k] = fill[0]; base.data[k + 1] = fill[1]; base.data[k + 2] = fill[2];
    }
  }
  const toUrl = async data => { ctx.putImageData(data, 0, 0); return URL.createObjectURL(await new Promise(r => ctx.canvas.toBlob(r))); };
  return { rain: await toUrl(rain), base: await toUrl(base) };
}

// ----- Quadros das últimas ~2 h, reaproveitando o que já foi baixado (pela "impressão digital" ETag) -----
const poaCache = new Map(); // etag -> quadro
const poaUrl = n => `${POA_PROXY}?n=${n}&t=${Math.floor(Date.now() / 60000)}`;
async function poaFrames() {
  const heads = await Promise.all(POA_FRAMES.map(n => fetchWithTimeout(poaUrl(n), 15000, { method: "HEAD" })
    .then(r => r.headers.get("etag")).catch(() => null)));
  const out = [];
  // baixa no máximo 3 de cada vez (cada imagem tem ~550 KB)
  for (let i = 0; i < POA_FRAMES.length; i += 3) {
    const part = await Promise.all(POA_FRAMES.slice(i, i + 3).map(async (n, k) => {
      const tag = heads[i + k], newest = i + k === 0;
      const hit = tag && poaCache.get(tag);
      if (hit && (!newest || hit.images)) return hit;
      try {
        const res = await fetchWithTimeout(poaUrl(n), 20000);
        const fr = await poaFrame(await res.blob(), newest);
        const key = res.headers.get("etag") || tag;
        if (key) poaCache.set(key, fr);
        return fr;
      } catch (e) { console.warn("radar POA: quadro", n, e); return null; }
    }));
    out.push(...part);
  }
  // limpa o cache: fica só o que ainda está em uso
  const keep = new Set(out.filter(Boolean));
  for (const [k, fr] of poaCache) if (!keep.has(fr)) {
    if (fr.images) { URL.revokeObjectURL(fr.images.rain); URL.revokeObjectURL(fr.images.base); }
    poaCache.delete(k);
  }
  // em ordem: mais antiga -> mais recente, sem repetidas e sem as de horário ilegível
  const seen = new Set();
  return out.filter(f => f && f.time && !seen.has(f.time) && seen.add(f.time)).sort((a, b) => a.time - b.time);
}

if (typeof module !== "undefined") module.exports = { poaGrid, poaCoarse, poaGeo, poaTime, poaCheck, POA_GEO, POA_FRAMES, POA_FRAMES_ROBO };
