// ===================== 2. Radar =====================
// Duas fontes: Climatempo (imagens do radar de POA, 1 a cada 5 min) e RainViewer (mapa, 1 a cada 10 min).
// A previsão desenhada (próximas 2 h) sai da fonte usada nos cálculos (radar de POA; reserva RainViewer).
// Em ambas, o quadro 1 é o mais recente.
let src = "ct"; // sempre abre na Climatempo (mais detalhada); o RainViewer fica na aba ao lado
// período da animação: "15" (últimos 20 min), "120" (últimas 2 h), "next" (próximas 2 h), "all" (últimas 2 h + próximas 2 h)
// "next" e "all": previsão desenhada (na Climatempo só quando os cálculos vêm do radar de POA)
let mode = "15";
const MODES = {
  ct: [["15", "Últimos 20 min"], ["next", "Próximas 2 h"], ["all", "Últimas 2 h + próximas 2 h"], ["120", "Últimas 2 h"]],
  rv: [["next", "Próximas 2 h"], ["all", "Últimas 2 h + próximas 2 h"], ["120", "Últimas 2 h"]],
};
let frame = 1;
let playing = true, timer = null, frames = [];
let rv = { map: null, layers: [], times: [], markers: [], future: [], arrow: null };
let rvFuture = null;       // preenchido pelo nowcast: imagem mais nova + velocidade da chuva
const FUTURE_STEPS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]; // previsão desenhada: até 2 h após a imagem mais nova

const STEP_MIN = () => (src === "ct" ? 5 : 10);
const available = () => (src === "ct" ? RADAR_FRAMES : rv.layers.length);
// "Próximas 2 h" sem previsão desenhada (sem chuva andando): mostra a última hora em vez de uma imagem parada
const nFrames = () => Math.max(1, Math.min(available(),
  mode === "next" ? (hasFuture() ? 1 : Math.floor(60 / STEP_MIN()) + 1) : mode === "15" ? Math.floor(15 / STEP_MIN()) + 1 : 99));
// previsão desenhada disponível nesta aba? (na Climatempo, só se veio do radar de POA)
const hasFuture = () => src === "rv" ? rv.future.length > 0 : !!rvFuture?.ct;
// quadros <= 0 são a previsão (0 = +10 min, -1 = +20 min ...)
const minFrame = () => ((mode === "next" || mode === "all") && hasFuture() ? 1 - FUTURE_STEPS.length : 1);

function cityPos(c) {
  const b = RADAR_BOUNDS;
  return { x: (c.lon - b.west) / (b.east - b.west) * 100, y: (b.north - c.lat) / (b.north - b.south) * 100 };
}

function buildMarkers() {
  document.getElementById("markers").innerHTML = CITIES.map(c => {
    const p = cityPos(c);
    return `<div class="marker" style="left:${p.x}%;top:${p.y}%">
      <div class="pin" style="background:${c.color}"></div>${c.id === "poa" ? "" : `<div class="lbl ${c.lbl || ""}">${c.name}</div>`}</div>`; // a imagem já escreve "Porto Alegre"
  }).join("");
}

// ----- Climatempo -----
// Cada imagem tem ~740 KB. Só baixa os quadros que a animação vai usar
// (4 no padrão "últimos 20 min"); os outros só se a pessoa escolher "2 h".
const preloaded = new Set();
function loadClimatempo() {
  const stamp = Math.floor(Date.now() / REFRESH_MS); // muda a cada 5 min: evita cache velho
  frames = [];
  // com o intermediário, as imagens vêm por ele (sempre a versão nova, na ordem certa)
  for (let i = 1; i <= RADAR_FRAMES; i++) frames[i] = POA_PROXY ? `${RADAR_URL_PROXY(i)}&t=${stamp}` : `${RADAR_URL(i)}?v=${stamp}`;
  preloaded.clear();
  preloadClimatempo();
}
function preloadClimatempo() {
  if (src !== "ct") return; // aba RainViewer aberta: não baixa nada da Climatempo
  for (let i = 1; i <= nFrames(); i++) {
    if (preloaded.has(frames[i])) continue;
    preloaded.add(frames[i]);
    new Image().src = frames[i];
  }
}

// ----- RainViewer -----
function initRainViewerMap() {
  if (rv.map) return;
  const c = CITIES.find(x => x.id === selected);
  rv.map = L.map("rvMap", { zoomControl: true, minZoom: 3 }).setView([c.lat, c.lon], 8);
  if (focusAll) rv.map.fitBounds(FOCUS.map(x => [x.lat, x.lon]), { padding: [60, 60], maxZoom: 10 });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 12,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · Radar <a href="https://www.rainviewer.com/">RainViewer</a>',
  }).addTo(rv.map);
  CITIES.forEach(c => L.circleMarker([c.lat, c.lon], { radius: 7, color: "#fff", weight: 2, fillColor: c.color, fillOpacity: 1 })
    .bindTooltip(c.name, { permanent: true, direction: c.lbl || "right", className: "city-tip" }).addTo(rv.map));
}

// O RainViewer grátis (desde jan/2026) só entrega imagens até o zoom 7, sem previsão própria,
// e aceita no máximo ~100 pedidos por minuto por IP. Por isso:
// - cada quadro usa o zoom nativo mais próximo (0 a 7): de longe, poucos tiles; de perto, amplia o zoom 7;
// - os quadros só entram no mapa quando vão aparecer (não baixa as 13 imagens de uma vez);
// - mesma URL do cálculo da chuva (0_0), então no zoom 7+ os tiles já vêm do cache do navegador;
// - tile recusado pelo limite é pedido de novo depois de um tempo.
async function loadRainViewer() {
  initRainViewerMap();
  const d = await (await fetchWithTimeout("https://api.rainviewer.com/public/weather-maps.json", 15000)).json();
  rv.layers.forEach(l => rv.map.removeLayer(l));
  const past = d.radar.past;                // mais antiga -> mais recente
  rv.times = past.map(p => new Date(p.time * 1000)).reverse(); // índice 0 = mais recente
  rv.layers = past.map((p, k) => {
    const l = L.tileLayer(`${d.host}${p.path}/256/{z}/{x}/{y}/2/0_0.png`, {
      opacity: 0, maxNativeZoom: 7, maxZoom: 12, zIndex: 10 + k, updateWhenIdle: true, keepBuffer: 1,
    });
    l.on("tileerror", e => retryTile(e.tile));
    return l;
  }).reverse();
}

// tile que falhou (geralmente o limite de pedidos): tenta de novo em 30 s, até 3 vezes
function retryTile(img) {
  const n = +(img.dataset.retry || 0);
  if (n >= 3) return;
  img.dataset.retry = n + 1;
  const base = img.src.split("?")[0];
  setTimeout(() => { if (img.isConnected) img.src = `${base}?r=${n + 1}`; }, 30000 * (n + 1));
}

// põe no mapa só o quadro que vai aparecer (k = índice em rv.layers, 0 = mais recente)
function ensureLayer(k) {
  const l = rv.layers[k];
  if (l && !rv.map.hasLayer(l)) l.addTo(rv.map);
  return l;
}

// ----- Previsão desenhada no mapa -----
// Desloca a imagem mais recente do radar ao longo do vetor de movimento (extrapolação).
function buildFuture() {
  if (!rv.map) return;
  rv.future.forEach(l => rv.map.removeLayer(l));
  rv.future = [];
  if (rv.arrow) { rv.arrow.forEach(l => rv.map.removeLayer(l)); rv.arrow = null; }
  if (!rvFuture) { if (src === "rv") showFrame(frame); return; }
  const f = rvFuture, b = f.bounds;
  rv.future = FUTURE_STEPS.map(m => L.imageOverlay(f.url,
    [[b.south + f.dlat * m, b.west + f.dlon * m], [b.north + f.dlat * m, b.east + f.dlon * m]],
    { opacity: 0, className: "rv-future" }).addTo(rv.map));
  drawArrow();
  if (src === "rv") showFrame(frame);
}
// na Climatempo a previsão é desenhada na própria imagem: atualiza se estiver nela
function refreshCtFuture() { if (src === "ct") showFrame(frame); }

// Seta mostrando de onde vem a chuva, terminando na cidade selecionada (trajeto de 60 min)
function drawArrow() {
  if (!rv.map || !rvFuture || !rvFuture.from) return;
  if (rv.arrow) rv.arrow.forEach(l => rv.map.removeLayer(l));
  const c = CITIES.find(x => x.id === selected), f = rvFuture;
  const start = L.latLng(c.lat - f.dlat * 60, c.lon - f.dlon * 60);
  const p0 = rv.map.project(start, 7), p1 = rv.map.project([c.lat, c.lon], 7);
  const ang = Math.atan2(p1.y - p0.y, p1.x - p0.x) * 180 / Math.PI;
  const line = L.polyline([start, [c.lat, c.lon]], { color: "#111", weight: 3, dashArray: "6 6", interactive: false });
  const head = L.marker([c.lat, c.lon], { interactive: false, icon: L.divIcon({ className: "rv-arrow",
    html: `<div style="transform:rotate(${ang}deg)">${uIcon("right")}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }) });
  // rótulo do lado de fora da seta (oposto à cidade)
  const ox = Math.cos(ang * Math.PI / 180) > 0 ? "calc(-100% - 8px)" : "8px";
  const lbl = L.marker(start, { interactive: false, icon: L.divIcon({ className: "",
    html: `<div class="rv-arrow-lbl" style="transform:translate(${ox},-50%)">${f.from} → ${toDir(f.from)} · ${Math.round(f.speed)} km/h</div>`,
    iconSize: [0, 0] }) });
  rv.arrow = [line, head, lbl].map(l => l.addTo(rv.map));
}

// ----- Controles comuns -----
function showFrame(i) {
  frame = Math.min(Math.max(minFrame(), i), nFrames());
  const n = nFrames();
  const t = document.getElementById("radarTime");
  const fut = document.getElementById("radarFuture");
  if (src === "ct" && frame <= 0) {
    // previsão: mapa sem a chuva + a chuva da imagem mais nova deslocada pelo movimento
    const f = rvFuture, m = FUTURE_STEPS[-frame], when = new Date(f.t0 + m * 60e3);
    const fromNow = Math.round((when - Date.now()) / 60000);
    document.getElementById("radarImg").src = f.base;
    fut.src = f.url; fut.hidden = false;
    fut.style.transform = `translate(${f.dlon * m / (RADAR_BOUNDS.east - RADAR_BOUNDS.west) * 100}%, ${-f.dlat * m / (RADAR_BOUNDS.north - RADAR_BOUNDS.south) * 100}%)`;
    document.getElementById("frameInfo").textContent = `· previsão ${hhmm(when)}`;
    t.className = "future";
    t.innerHTML = `${uIcon("sparkle")} <b>Previsão para ${hhmm(when)}</b> (${fromNow > 0 ? `daqui ~${durTxt(fromNow)}` : "agora"}) · extrapolação do movimento, pode mudar`;
  } else if (src === "ct") {
    fut.hidden = true;
    if (frames[frame]) document.getElementById("radarImg").src = frames[frame];
    // a Climatempo não deixa o navegador ler os pixels, então o horário exato é mostrado
    // recortado da própria imagem (canto da legenda), ao lado do título, trocando a cada quadro
    document.getElementById("frameInfo").innerHTML = frames[frame]
      ? `<span class="ct-time" style="background-image:url('${frames[frame]}')" role="img" aria-label="Horário da imagem do radar"></span>` : "";
    t.className = "";
    // aviso só aparece ao tocar no ⓘ (em qualquer tela)
    const noFut = (mode === "next" || mode === "all") && !hasFuture()
      ? `<div class="muted">Sem previsão desenhada agora: ${!POA_PROXY || radarMotion?.src === "rv" ? "cálculos usando o RainViewer (veja na aba dele)" : "pouca chuva ou chuva parada na região"} · mostrando a última hora</div>` : "";
    t.innerHTML = noFut + `${infoBtn("ctNote").replace('class="ibtn"', 'class="ibtn always"')}<span id="ctNote" class="muted all-info${openInfo.has("ctNote") ? " show" : ""}">${uIcon("clock")} Horário da imagem ao lado do título.${POA_PROXY ? "" : " Este radar pode chegar com até ~1 h de atraso; para o horário exato, use o RainViewer."}</span>`;
  } else if (rv.layers.length && frame <= 0) {
    rv.layers.forEach(l => l.setOpacity(0));
    rv.future.forEach((l, k) => l.setOpacity(k === -frame ? 0.75 : 0));
    const m = FUTURE_STEPS[-frame], when = new Date(rvFuture.t0 + m * 60e3);
    const fromNow = Math.round((when - Date.now()) / 60000);
    document.getElementById("frameInfo").textContent = `· previsão ${hhmm(when)}`;
    t.className = "future";
    t.innerHTML = `${uIcon("sparkle")} <b>Previsão para ${hhmm(when)}</b> (${fromNow > 0 ? `daqui ~${durTxt(fromNow)}` : "agora"}) · extrapolação do movimento, pode mudar`;
  } else if (rv.layers.length) {
    rv.future.forEach(l => l.setOpacity(0));
    ensureLayer(frame - 1);
    rv.layers.forEach((l, k) => l.setOpacity(k === frame - 1 ? 0.75 : 0));
    const when = rv.times[frame - 1];
    const newestAge = Math.round((Date.now() - rv.times[0]) / 60000);
    document.getElementById("frameInfo").textContent = `· ${hhmm(when)}`;
    t.className = newestAge > 25 ? "stale" : "";
    t.innerHTML = `${uIcon("clock")} Imagem <b>${atAgo(when)}</b>` +
      (newestAge > 25 ? ` · ${uIcon("alert")} a imagem mais nova já tem ${newestAge} min` : "") +
      ((mode === "next" || mode === "all") && !hasFuture()
        ? ` · sem previsão desenhada agora: pouca chuva ou chuva parada na região (mostrando ${mode === "next" ? "a última hora" : "as últimas 2 h"})` : "");
  }
  const s = document.getElementById("frame");
  s.max = n - minFrame();
  s.value = n - frame; // slider: esquerda = antiga, direita = previsão
}

function step(dir) { // dir = +1 avança no tempo
  const n = nFrames();
  let i = frame - dir;
  if (i < minFrame()) i = n; if (i > n) i = minFrame();
  showFrame(i);
}

function tick() {
  // velocidade conforme a quantidade de quadros: poucos quadros andam mais devagar
  // Climatempo 20 min (4 quadros): 1 s cada · 2 h (24 quadros): 0,4 s · RainViewer: 0,8 s
  const per = frame <= 0 ? 600 : src === "rv" ? 800 : nFrames() <= 4 ? 1000 : 400;
  const hold = 2500; // pausa no último quadro (mais recente, ou fim da previsão)
  const delay = frame === minFrame() ? hold : frame === 1 && minFrame() < 1 ? 1200 : per;
  // com a aba em segundo plano a animação não avança (economiza bateria)
  // RainViewer: antes de avançar, espera o próximo quadro terminar de carregar (no máx. ~8 s)
  timer = setTimeout(function go(waited = 0) {
    if (!playing) return;
    const next = frame - 1; // próximo quadro (mais novo); <= 0 é previsão, que não baixa nada
    if (src === "rv" && next >= 1 && next <= nFrames() && waited < 8000) {
      const l = ensureLayer(next - 1);
      if (l && l.isLoading()) { timer = setTimeout(() => go(waited + 300), 300); return; }
    }
    if (!document.hidden) step(1);
    tick();
  }, delay);
}

function setPlaying(p) {
  playing = p; clearTimeout(timer);
  document.getElementById("playBtn").innerHTML = uIcon(p ? "pause" : "play");
  if (p) tick();
}

async function setSource(s) {
  src = s;
  document.querySelectorAll("#srcTabs button").forEach(b => b.classList.toggle("on", b.dataset.src === s));
  document.getElementById("radarBox").hidden = s !== "ct";
  document.getElementById("rvMap").hidden = s !== "rv";
  document.querySelector("label.zoom").hidden = s !== "ct";
  fillModes();
  renderRadarMotion();
  document.getElementById("radarSrc").innerHTML = s === "ct"
    ? `${uIcon("info")} <b>Fonte:</b> radar meteorológico de Porto Alegre, imagens da ${SRC.ct} · previsão desenhada: extrapolação do movimento da chuva feita por este site`
    : `${uIcon("info")} <b>Fonte:</b> radar ${SRC.rv} · previsão desenhada: extrapolação do movimento da chuva feita por este site${rvFuture?.src === "poa" ? " a partir do radar de Porto Alegre" : ""} · mapa ${SRC.osm}`;
  if (s === "ct") preloadClimatempo();
  if (s === "rv") {
    initRainViewerMap();
    rv.map.invalidateSize();
    if (!rv.future.length) buildFuture();
    if (!rv.layers.length) {
      try { await loadRainViewer(); }
      catch (e) { document.getElementById("radarTime").textContent = "Erro ao carregar RainViewer: " + e.message; }
    }
  }
  showFrame(nFrames());
}

async function loadRadar() {
  loadClimatempo();
  if (rv.map) { try { await loadRainViewer(); } catch {} }
  showFrame(frame);
}

// ----- Mini-radar da Climatempo: recorte da imagem mais recente em volta da cidade -----
// spanOrig = largura do recorte em pixels da imagem original (2000 px = 6,2° de longitude; 226 px ≈ 70 km)
function ctCrop(el, c, spanOrig = 226) {
  if (!el || !frames[1]) return;
  const w = el.clientWidth || 110, sc = w / spanOrig, bw = 2000 * sc, bh = 1400 * sc, p = cityPos(c);
  el.style.backgroundImage = `url('${frames[1]}')`;
  el.style.backgroundSize = `${bw}px ${bh}px`;
  el.style.backgroundPosition = `${w / 2 - p.x / 100 * bw}px ${w / 2 - p.y / 100 * bh}px`;
  // seta de onde vem a chuva (movimento calculado pelo RainViewer)
  const svg = el.querySelector("svg.mini-arrow");
  if (svg) {
    if (radarVec) {
      const L = Math.hypot(radarVec.vx, radarVec.vy), ux = radarVec.vx / L, uy = radarVec.vy / L;
      svg.innerHTML = `<line x1="${50 - ux * 42}" y1="${50 - uy * 42}" x2="${50 - ux * 9}" y2="${50 - uy * 9}" stroke="#111" stroke-width="3" stroke-dasharray="5 4"/>
        <polygon points="${50 - ux * 5},${50 - uy * 5} ${50 - ux * 15 - uy * 6},${50 - uy * 15 + ux * 6} ${50 - ux * 15 + uy * 6},${50 - uy * 15 - ux * 6}" fill="#111"/>`;
    } else svg.innerHTML = "";
  }
}

// No celular o radar abre com zoom máximo em Campo Bom + Sapucaia; ao escolher uma cidade, centraliza nela.
let focusAll = IS_PHONE;
const FOCUS = CITIES.filter(c => ["cb", "ss"].includes(c.id)); // cidades principais
const CENTER_ALL = { lat: FOCUS.reduce((s, c) => s + c.lat, 0) / FOCUS.length, lon: FOCUS.reduce((s, c) => s + c.lon, 0) / FOCUS.length };

function applyZoom() {
  const c = focusAll ? CENTER_ALL : CITIES.find(x => x.id === selected);
  if (rv.map) {
    if (focusAll) rv.map.fitBounds(FOCUS.map(x => [x.lat, x.lon]), { padding: [60, 60], maxZoom: 10 });
    else rv.map.setView([c.lat, c.lon], rv.map.getZoom());
    drawArrow();
  }
  const z = parseFloat(document.getElementById("zoom").value);
  const p = cityPos(c);
  const layer = document.getElementById("radarLayer");
  if (IS_PHONE) {
    // celular: põe o ponto de foco no centro do quadro, sem deixar sobrar borda vazia
    const box = document.getElementById("radarBox");
    const bw = box.clientWidth, bh = box.clientHeight, lw = layer.offsetWidth, lh = layer.offsetHeight, m = layer.offsetLeft;
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const tx = clamp(bw / 2 - m - z * p.x / 100 * lw, bw - m - z * lw, -m);
    const ty = clamp(bh / 2 - z * p.y / 100 * lh, bh - z * lh, 0);
    layer.style.transformOrigin = "0 0";
    layer.style.transform = `translate(${tx}px, ${ty}px) scale(${z})`;
  } else {
    layer.style.transformOrigin = `${p.x}% ${p.y}%`;
    layer.style.transform = `scale(${z})`;
  }
  // marcadores mantêm o tamanho na tela
  document.querySelectorAll(".marker").forEach(m => m.style.transform = `translate(-50%,-50%) scale(${1 / z})`);
}

document.getElementById("playBtn").onclick = () => setPlaying(!playing);
document.getElementById("prevBtn").onclick = () => { setPlaying(false); step(-1); };
document.getElementById("nextBtn").onclick = () => { setPlaying(false); step(1); };
document.getElementById("frame").oninput = e => { setPlaying(false); showFrame(nFrames() - +e.target.value); };
document.getElementById("span").onchange = e => { mode = e.target.value; preloadClimatempo(); showFrame(nFrames()); };

// opções do período conforme a fonte do radar
function fillModes() {
  const sel = document.getElementById("span"), opts = MODES[src];
  if (!opts.some(([v]) => v === mode)) mode = opts[0][0]; // padrão: Climatempo 20 min, RainViewer próximas 2 h
  sel.innerHTML = opts.map(([v, t]) => `<option value="${v}"${v === mode ? " selected" : ""}>${t}</option>`).join("");
}
document.getElementById("zoom").oninput = applyZoom;
document.querySelectorAll("#srcTabs button").forEach(b => b.onclick = () => setSource(b.dataset.src));

