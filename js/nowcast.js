// ===================== Nowcast pelo radar =====================
// Fonte principal: radar de Porto Alegre (Climatempo, js/radarpoa.js). Reserva: RainViewer.
// Lê os pixels das imagens do radar (~1 km por pixel), converte cor -> dBZ,
// estima o deslocamento da chuva entre duas imagens e extrapola para as próximas 2 h.
const RV_COLORS = {15:"88ddee",16:"6cd1eb",17:"51c5e8",18:"36bae5",19:"1baee2",20:"00a3e0",21:"009ad5",22:"0091ca",23:"0088bf",24:"007fb4",25:"0077aa",26:"0070a3",27:"00699c",28:"006295",29:"005b8e",30:"005588",31:"005180",32:"004e78",33:"004a70",34:"004768",35:"ffee00",36:"ffe000",37:"ffd200",38:"ffc500",39:"ffb700",40:"ffaa00",41:"ff9f00",42:"ff9500",43:"ff8b00",44:"ff8100",45:"ff4400",46:"f23600",47:"e62800",48:"d91b00",49:"cd0d00",50:"c10000",51:"a80000",52:"8f0000",53:"760000",54:"5d0000",55:"ffaaff",56:"ff9fff",57:"ff95ff",58:"ff8bff",59:"ff81ff",60:"ff77ff",61:"ff6cff",62:"ff62ff",63:"ff58ff",64:"ff4eff",65:"ffffff"};
const COLOR_DBZ = new Map(Object.entries(RV_COLORS).map(([d, h]) => [parseInt(h, 16), +d]));
const Z = 7, TILE = 256, WORLD = TILE * 2 ** Z;
const NC_BOX = { west: -52.6, east: -48.8, north: -28.4, south: -31.3 }; // área analisada
const lonToX = lon => (lon + 180) / 360 * WORLD;
const latToY = lat => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * WORLD; };
const xToLon = x => x / WORLD * 360 - 180;
const yToLat = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / WORLD))) * 180 / Math.PI;
const PX_KM = 40075 * Math.cos(29.8 * Math.PI / 180) / WORLD; // ~1,06 km por pixel
let nowcast = {}, radarMotion = null;
let radarImgTime = null; // horário da imagem mais nova do radar de POA (a que o mini-radar mostra)

// O RainViewer usa outra escala de cores: converte o dBZ dele para a escala da legenda de POA
// pela cor (azul/verde -> fraca, amarelo/laranja -> moderada, vermelho -> intensa, rosa/branco -> muito intensa),
// para os mesmos limites valerem nas duas fontes
function rvToPoa(d) {
  if (d < 15) return 0;
  if (d < 35) return Math.floor(15 + (d - 15) * 13 / 20);   // 15–27 fraca
  if (d < 45) return Math.floor(28 + (d - 35) * 16 / 10);   // 28–43 moderada
  if (d < 55) return Math.floor(44 + (d - 45) * 16 / 10);   // 44–59 intensa
  return Math.min(66, Math.floor(60 + (d - 55) * 6 / 10));  // 60+ muito intensa
}

// Monta uma grade de dBZ (Uint8Array) a partir dos tiles de um quadro
async function radarGrid(host, path) {
  const x0 = Math.floor(lonToX(NC_BOX.west) / TILE), x1 = Math.floor(lonToX(NC_BOX.east) / TILE);
  const y0 = Math.floor(latToY(NC_BOX.north) / TILE), y1 = Math.floor(latToY(NC_BOX.south) / TILE);
  const W = (x1 - x0 + 1) * TILE, H = (y1 - y0 + 1) * TILE;
  const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  const jobs = []; let failed = 0;
  for (let tx = x0; tx <= x1; tx++) for (let ty = y0; ty <= y1; ty++) {
    const img = new Image(); img.crossOrigin = "anonymous";
    img.src = `${host}${path}/256/${Z}/${tx}/${ty}/2/0_0.png`;
    // tempo limite por imagem: um tile que não responde não trava o cálculo
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 15000));
    jobs.push(Promise.race([img.decode(), timeout]).then(() => ctx.drawImage(img, (tx - x0) * TILE, (ty - y0) * TILE)).catch(() => { failed++; }));
  }
  await Promise.all(jobs);
  const px = ctx.getImageData(0, 0, W, H).data, g = new Uint8Array(W * H);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) {
    if (px[i + 3] < 250) continue; // tons translúcidos = abaixo de 15 dBZ
    g[j] = rvToPoa(COLOR_DBZ.get((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]) || 0);
  }
  const ox = x0 * TILE, oy = y0 * TILE;
  const geo = { x: lon => lonToX(lon) - ox, y: lat => latToY(lat) - oy, lon: x => xToLon(x + ox), lat: y => yToLat(y + oy), pxKm: PX_KM };
  return { g, W, H, ox, oy, cv, failed, geo };
}

let radarVec = null;     // movimento da chuva em pixels/min (para a seta do mini-radar)
let radarLatest = null;  // imagem mais nova do radar (canvas) para o mini-radar

let poaWarn = null;      // radar de POA fora do padrão (aviso)
let poaStale = false;    // radar de POA atrasado na origem (Climatempo)
let radarScore = null;   // acerto da previsão nos últimos dias (calculado pelo robô)
let radarLearn = null;   // aprendizado e ecos fixos (calculados pelo robô)

// Resultado do robô do GitHub (scripts/nowcast), repassado pelo Worker: o celular não precisa calcular
async function serverNowcast() {
  const j = await (await fetchWithTimeout(`${POA_PROXY}nowcast?t=${Math.floor(Date.now() / 60000)}`, 10000)).json();
  radarScore = j.acerto || null;
  radarLearn = j.metodo ? { metodo: j.metodo, clutter: j.clutter, hib: j.cities && j.cities.cb ? j.cities.cb.hibrido : null, base: j.time } : null;
  if (j.status === "formato") { poaWarn = j.motivo || "imagem fora do padrão"; return null; }
  poaWarn = null;
  const age = Date.now() / 1000 - (j.time || 0);
  // resultado velho: o site confere a imagem mais nova antes de concluir que a Climatempo está atrasada
  // (o robô pode ter atrasado ou ter recebido uma imagem velha do cache)
  if (j.status !== "ok" || age > SERVER_MAX_AGE_MIN * 60) return null;
  return { src: "poa", ...j };
}

// vento previsto a ~3 km de altura em cada cidade (da previsão do Open-Meteo já carregada)
const ventoCidades = t => Object.fromEntries(CITIES.map(c => [c.id, ventoDe(forecasts[c.id] && forecasts[c.id].hourly, t)]));

// Calcula aqui mesmo: radar de POA (se o robô estiver atrasado) ou RainViewer (reserva)
async function localNowcast() {
  if (POA_PROXY && !poaWarn) {
    try {
      // primeiro só a imagem mais nova: se ela já estiver velha, nem baixa as outras
      const res1 = await fetchWithTimeout(poaUrl(1), 20000);
      const f1 = await poaFrame(await res1.blob(), true), tag1 = res1.headers.get("etag");
      if (tag1 && f1.time) poaCache.set(tag1, f1);
      poaStale = !f1.time || Date.now() / 1000 - f1.time > POA_MAX_AGE_MIN * 60;
      if (poaStale) throw new Error("imagem mais nova da Climatempo atrasada");
      const past = await poaFrames();
      const age = past.length ? Date.now() / 1000 - past.at(-1).time : 1e9;
      if (past.length >= 4 && age < POA_MAX_AGE_MIN * 60) return { src: "poa", ...computeNowcast(past, CITIES, { metodo: radarLearn?.metodo?.ativo, vento: ventoCidades(past.at(-1).time) }), latest: past.at(-1) };
      console.warn(`radar POA: ${past.length} imagens, a mais nova com ${Math.round(age / 60)} min; usando o RainViewer`);
    } catch (e) { console.warn("radar POA falhou; usando o RainViewer", e); }
  }
  const d = await (await fetchWithTimeout("https://api.rainviewer.com/public/weather-maps.json", 15000)).json();
  const list = d.radar.past.slice(-13);         // até 2 h de imagens (1 a cada 10 min)
  const grids = await Promise.all(list.map(f => radarGrid(d.host, f.path)));
  // tile que não veio (ex.: limite de pedidos do RainViewer) apareceria como "sem chuva": melhor avisar erro
  if (grids.slice(-4).some(G => G.failed)) throw new Error("imagens do radar não carregaram");
  const past = grids.map((G, i) => Object.assign(G, { time: list[i].time }));
  return { src: "rv", ...computeNowcast(past, CITIES, { metodo: radarLearn?.metodo?.ativo, vento: ventoCidades(past.at(-1).time) }), latest: past.at(-1) };
}

async function runNowcast(attempt = 1) {
  try {
    let r = null;
    poaStale = false;
    if (POA_PROXY) { try { r = await serverNowcast(); } catch (e) { console.warn("robô do radar indisponível", e); } }
    if (!r) r = await localNowcast();
    const ageMin = Math.max(0, Math.round((Date.now() / 1000 - r.time) / 60));
    const m = r.motion;
    radarMotion = { src: r.src, server: !r.latest, time: new Date(r.time * 1000), ageMin, speed: m.speed, from: m.from };
    radarVec = m.from ? { vx: m.vx, vy: m.vy } : null;
    radarLatest = r.src === "rv" ? { cv: r.latest.cv, ox: r.latest.ox, oy: r.latest.oy } : null;
    // base: momento do cálculo; os minutos (firstMin, endMin, eta) contam a partir dele
    const base = Date.now();
    // idade da imagem no momento do cálculo (robô: gerado; no navegador é a própria idade)
    const idadeCalc = r.gerado ? Math.max(0, (Date.parse(r.gerado) / 1000 - r.time) / 60) : ageMin;
    CITIES.forEach(c => nowcast[c.id] = r.cities[c.id] ? { ...finishCity(r.cities[c.id], ageMin, idadeCalc), base } : { error: true });

    // previsão desenhada: imagem da chuva + quanto ela anda (graus por minuto)
    let img = null, t0 = r.time * 1000;
    radarImgTime = null;
    if (r.src === "poa") {
      // resultado do robô: só a imagem mais nova é baixada (a mesma que a aba Climatempo e o mini-radar mostram)
      let L = r.latest;
      if (!L || !L.images) {
        try { L = await poaFrame(await (await fetchWithTimeout(frames[1] || poaUrl(1), 20000)).blob(), true); } catch (e) { L = null; }
      }
      if (L && L.time) radarImgTime = new Date(L.time * 1000);
      if (m.shift && L && L.images) { img = { url: L.images.rain, base: L.images.base, bounds: RADAR_BOUNDS, ct: true }; if (L.time) t0 = L.time * 1000; }
    } else if (m.shift) {
      const G = r.latest, geo = G.geo;
      img = { url: G.cv.toDataURL(), bounds: { north: geo.lat(0), south: geo.lat(G.H), west: geo.lon(0), east: geo.lon(G.W) } };
    }
    rvFuture = img ? { ...img, dlon: m.dlon, dlat: m.dlat, t0, speed: m.speed, from: m.from, src: r.src } : null;
    buildFuture();
    refreshCtFuture();
  } catch (e) {
    console.error(e);
    // (o limite do RainViewer é por minuto, então a 2ª tentativa espera mais)
    if (attempt < 3) { await new Promise(r => setTimeout(r, attempt === 1 ? 3000 : 40000)); return runNowcast(attempt + 1); }
    CITIES.forEach(c => nowcast[c.id] = { error: true });
    radarMotion = null; radarImgTime = null;
  }
  renderRadarMotion();
}

// ----- 8) Mini-radar: recorte de ~70 km em volta da cidade, com mapa de fundo e seta -----
const osmCache = new Map();
function osmTile(z, x, y) {
  const k = `${z}/${x}/${y}`;
  if (!osmCache.has(k)) {
    const img = new Image(); img.crossOrigin = "anonymous";
    img.src = `https://tile.openstreetmap.org/${k}.png`;
    osmCache.set(k, img.decode().then(() => img).catch(() => null));
  }
  return osmCache.get(k);
}

// span = largura do recorte em pixels do mapa no zoom 8 (128 ≈ 68 km; 192 ≈ 100 km)
async function drawMini(cv, c, span = 128) {
  if (!cv || !radarLatest) return;
  const ctx = cv.getContext("2d"), S = cv.width, h = span / 2;
  const cx8 = lonToX(c.lon) * 2, cy8 = latToY(c.lat) * 2, x0 = cx8 - h, y0 = cy8 - h, sc = S / span;
  const tiles = [];
  for (let tx = Math.floor(x0 / 256); tx <= Math.floor((x0 + span) / 256); tx++)
    for (let ty = Math.floor(y0 / 256); ty <= Math.floor((y0 + span) / 256); ty++)
      tiles.push(osmTile(8, tx, ty).then(img => img && ctx.drawImage(img, (tx * 256 - x0) * sc, (ty * 256 - y0) * sc, 256 * sc, 256 * sc)));
  ctx.fillStyle = "#e8eef3"; ctx.fillRect(0, 0, S, S);
  await Promise.all(tiles);
  // chuva (zoom 7) por cima do mapa
  const r = radarLatest, sx = lonToX(c.lon) - r.ox - h / 2, sy = latToY(c.lat) - r.oy - h / 2;
  ctx.globalAlpha = 0.8; ctx.imageSmoothingEnabled = true;
  ctx.drawImage(r.cv, sx, sy, h, h, 0, 0, S, S);
  ctx.globalAlpha = 1;
  // seta: de onde vem a chuva até a cidade
  if (radarVec) {
    const L = Math.hypot(radarVec.vx, radarVec.vy), ux = radarVec.vx / L, uy = radarVec.vy / L;
    const k = S / 256; // traços proporcionais ao tamanho do canvas
    const ex = S / 2 - ux * 16 * k, ey = S / 2 - uy * 16 * k, bx = S / 2 - ux * 96 * k, by = S / 2 - uy * 96 * k;
    ctx.strokeStyle = "#111"; ctx.fillStyle = "#111"; ctx.lineWidth = 5 * k; ctx.setLineDash([10 * k, 8 * k]);
    ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(ex, ey); ctx.stroke(); ctx.setLineDash([]);
    ctx.beginPath(); ctx.moveTo(ex + ux * 6 * k, ey + uy * 6 * k);
    ctx.lineTo(ex - (ux * 14 + uy * 10) * k, ey - (uy * 14 - ux * 10) * k); ctx.lineTo(ex - (ux * 14 - uy * 10) * k, ey - (uy * 14 + ux * 10) * k);
    ctx.closePath(); ctx.fill();
  }
  // cidade
  const k2 = S / 256;
  ctx.beginPath(); ctx.arc(S / 2, S / 2, 10 * k2, 0, 7); ctx.fillStyle = c.color; ctx.fill();
  ctx.lineWidth = 4 * k2; ctx.strokeStyle = "#fff"; ctx.stroke();
  ctx.font = `${16 * k2}px system-ui, sans-serif`; ctx.fillStyle = "rgba(0,0,0,.6)"; ctx.textAlign = "right"; ctx.fillText("© OpenStreetMap", S - 8 * k2, S - 8 * k2); ctx.textAlign = "left";
}

// Mini-radar ampliado numa janela (abre ao tocar no mini-radar do cartão)
function openMini() {
  const c = CITIES.find(x => x.id === selected), dlg = document.getElementById("miniDlg");
  dlg.querySelector("h3").textContent = `Radar em volta de ${c.name}`;
  dlg.querySelector(".mini-dot").style.background = c.color;
  dlg.querySelector(".ct-time").style.backgroundImage = `url('${frames[1]}')`;
  dlg.showModal();
  ctCrop(dlg.querySelector(".ct-big"), c, 670); // ~200 km
}

function renderRadarMotion() {
  const el = document.getElementById("radarMotion");
  // linha da fonte usada nos cálculos: aparece na aba dessa fonte
  el.hidden = !radarMotion || (radarMotion.src === "poa" ? "ct" : "rv") !== src;
  const warn = poaWarn ? `<div class="stale-badge">${uIcon("alert")} Radar de POA fora do padrão (${poaWarn}): cálculos usando o RainViewer</div>` : "";
  if (poaWarn && src === "rv") el.hidden = false;
  if (!radarMotion) { el.innerHTML = warn; renderScore(); return; }
  const m = radarMotion;
  const mov = m.from ? ` · chuva andando de <b>${m.from}</b> para <b>${toDir(m.from)}</b> a ~${Math.round(m.speed)} km/h`
    : " · movimento da chuva: parado ou chuva insuficiente para estimar";
  el.innerHTML = warn + `${uIcon("compass")} ${m.src === "poa" ? "Radar de Porto Alegre" : "Radar RainViewer"} · imagem <b>${atAgo(m.time)}</b>${mov}`;
  renderScore();
}

// Acerto da previsão (robô compara o que previu com o que o radar mostrou depois)
function renderScore() {
  const el = document.getElementById("radarScore");
  if (!el) return;
  const s = radarScore;
  // aprendizado: método em uso e quanto falta para o robô começar a escolher sozinho
  const L = radarLearn, lm = L && L.metodo;
  // 11/12/2026: método fixo (igual ao Home Assistant); o ranking só sugere, não troca sozinho
  const learn = lm ? `<div class="muted">${uIcon("sparkle")} Método em uso: ${lm.desc}` +
    (lm.troca_automatica === false ? " · fixo, sem troca automática"
      : lm.chuvas < lm.min ? ` · aprendendo (${lm.chuvas} de ${lm.min} chuvas para começar a escolher sozinho)`
      : lm.chuvas_ativo != null && lm.chuvas_ativo < lm.min ? ` · método novo, juntando dados (${lm.chuvas_ativo} de ${lm.min} chuvas para comparar com os outros)`
      : lm.nota != null ? ` · nota ${Math.round(lm.nota)} de 100` : "") +
    (lm.hist && lm.hist.length ? ` · última troca: ${new Date(lm.hist.at(-1).t * 1000).toLocaleDateString("pt-BR")}` : "") +
    (L.clutter && L.clutter.imagens >= L.clutter.min ? ` · ${L.clutter.pontos} ecos fixos ignorados` : "") + `</div>` +
    // método experimental (11/12/2026, igual ao HA): roda em sombra, não muda a previsão acima
    (L.hib ? `<div class="muted">${uIcon("info")} Experimental (em teste, não muda a previsão): Campo Bom — ` +
      ({ chega: "chuva chegando", "atenção": "só na faixa de incerteza", "sem chuva": "sem chuva" }[L.hib.status] || L.hib.status) +
      (L.hib.chega_min_imagem != null && L.base ? ` em ~${Math.max(0, Math.round(L.hib.chega_min_imagem - (Date.now() / 1000 - L.base) / 60))} min` : "") +
      (L.hib.chega28_min_imagem != null && L.base ? ` · moderada em ~${Math.max(0, Math.round(L.hib.chega28_min_imagem - (Date.now() / 1000 - L.base) / 60))} min` : "") +
      (L.hib.status !== "sem chuva" ? ` · confiança ${L.hib.faixa}` + (L.hib.confirmado ? " · confirmado" : "") : "") +
      (L.hib.motivo && L.hib.status !== "sem chuva" ? ` · ${L.hib.motivo}` : "") + `</div>` : "") : "";
  const tot = s ? s.blocos.reduce((a, b) => a + b.hits + b.misses, 0) : 0;
  if (!s || tot < 5) { el.innerHTML = ((s ? `${uIcon("info")} Acerto da previsão: ainda juntando dados${s.dias ? ` (${s.dias} ${s.dias > 1 ? "dias" : "dia"})` : ""}` : "") + learn) || "Ainda sem dados."; return; }
  const pct = (a, b) => (b ? `${Math.round(a / b * 100)}%` : "–");
  const lbl = ["0–30", "30–60", "60–90", "90–120"];
  el.innerHTML = `${uIcon("info")} <b>Acerto da previsão</b> (últimos ${s.dias} dias, todas as cidades): quando choveu, foi avisado ` +
    s.blocos.map((b, i) => `${pct(b.hits, b.hits + b.misses)} <span class="muted">(${lbl[i]} min)</span>`).join(" · ") +
    ` · avisos que não se confirmaram: ${pct(s.blocos[0].fa, s.blocos[0].hits + s.blocos[0].fa)} <span class="muted">(0–30 min)</span>` + learn;
}
