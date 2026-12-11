// Robô do nowcast (roda no GitHub Actions a cada 5 min, disparado pelo Worker da Cloudflare)
// 1. baixa as 24 imagens do radar de POA (Climatempo), 1 a cada 5 min, últimas ~2 h
// 2. confere se a imagem continua no formato esperado
// 3. grade fina (~0,3 km) para a chuva e grossa (~0,9 km) para o movimento
// 4. mapa de ecos fixos: pontos que aparecem isolados no mesmo lugar em muitas imagens são ignorados
// 5. calcula a chuva prevista para cada cidade (mesmo código do site: js/nowcore.js)
// 6. compara previsões antigas com o que o radar mostrou depois (acerto)
// 7. aprendizado: roda 24 métodos juntos e passa a usar o que acerta mais
// Saída: nowcast.json (lido pelo site, via Worker) e estado.json (memória do robô)
// Uso: node nowcast.mjs estado-anterior.json pasta-de-saida
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { PNG } from "pngjs";

const root = path.resolve(import.meta.dirname, "../..");
const read = f => fs.readFileSync(path.join(root, f), "utf8");
// do config.js do site só interessam as cidades e a área da imagem
const cfg = read("js/config.js");
const pick = re => { const m = cfg.match(re); if (!m) throw new Error("config.js mudou: " + re); return m[0]; };
vm.runInThisContext([pick(/const CITIES = \[[\s\S]*?\n\];/), pick(/const RADAR_BOUNDS = \{[^}]*\};/), pick(/const POA_PROXY = "[^"]*";/),
  read("js/radarpoa.js"), read("js/nowcore.js"),
  "globalThis.__ = { CITIES, POA_PROXY, poaGrid, poaCoarse, poaTime, poaCheck, POA_FRAMES_ROBO, computeNowcast, finishCity, coneAt, isRain, VARIANTES, METODO_PADRAO, descMetodo, ventoDe, filtrarCelulas, discoMax, METODO_ATIVO, VERSAO, CEL_LIMIAR_DBZ, CEL_AREA_MIN_KM2, CEL_NUCLEO_DBZ, CEL_NUCLEO_MIN_KM2, hibAtualizar, hibLocal, hibReferencia, hibRegime, CAPE_INST };"].join("\n"));
const { CITIES, POA_PROXY, poaGrid, poaCoarse, poaTime, poaCheck, POA_FRAMES_ROBO, computeNowcast, finishCity, coneAt, isRain, VARIANTES, METODO_PADRAO, descMetodo, ventoDe, filtrarCelulas, discoMax, METODO_ATIVO, VERSAO, CEL_LIMIAR_DBZ, CEL_AREA_MIN_KM2, CEL_NUCLEO_DBZ, CEL_NUCLEO_MIN_KM2, hibAtualizar, hibLocal, hibReferencia, hibRegime, CAPE_INST } = globalThis.__;
const PARAMETROS = { cel_limiar_dbz: CEL_LIMIAR_DBZ, cel_area_min_km2: CEL_AREA_MIN_KM2, cel_nucleo_dbz: CEL_NUCLEO_DBZ, cel_nucleo_min_km2: CEL_NUCLEO_MIN_KM2, metodo_ativo: METODO_ATIVO };

const [estadoPath, outDir] = process.argv.slice(2);
let estado = {};
try { estado = JSON.parse(fs.readFileSync(estadoPath, "utf8")); } catch {}
fs.mkdirSync(outDir, { recursive: true });
const now = Date.now(), bust = Math.floor(now / 60000);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// PNG cru (bytes) da imagem n (1 = mais recente); getPng devolve já decodificada
async function getBuf(n) {
  if (process.env.NOWCAST_LOCAL) return fs.readFileSync(path.join(process.env.NOWCAST_LOCAL, `radar_poa_${n}.png`)); // teste
  // Busca pelo Worker (Cloudflare, servidor perto do Brasil): direto da Climatempo, o robô (que roda
  // nos EUA) às vezes recebia imagens de ~30 min antes, vindas do cache. Na 3ª tentativa vai direto.
  // ?m= passa por cima do cache da Climatempo (que entrega imagens velhas e fora de ordem)
  for (let i = 0; i < 3; i++) {
    const url = POA_PROXY && i < 2 ? `${POA_PROXY}?n=${n}&t=${bust}`
      : `https://statics.climatempo.com.br/radar_poa/pngs/latest/radar_poa_${n}.png?m=${bust}`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) { if (i === 2) throw e; await new Promise(r => setTimeout(r, 3000)); }
  }
}
const getPng = async n => PNG.sync.read(await getBuf(n));
// grade fina (1 pixel da imagem = ~0,3 km) para a chuva; grossa (3 x 3 = ~0,9 km) para o movimento
const frameOf = png => {
  const t = poaTime(png.data, png.width);
  if (!t) return null;
  const F = { time: t / 1000, ...poaGrid(png.data, png.width, 1) };
  F.mot = poaCoarse(F, 3);
  return F;
};

// ----- mapa de ecos fixos (na grade grossa) -----
// Média móvel (~300 imagens, ~1 dia) de "eco isolado": pixel com chuva e quase nada em volta (~11 km).
// Chuva de verdade não fica parada isolada no mesmo ponto por horas; eco fixo fica.
// Guardado só onde a média passa de 0,05% (quase tudo é zero), em centésimos de milésimo (100000 = 100%).
const CLUT_MIN_IMAGENS = 150, CLUT_LIMIAR = 0.25, CLUT_ALFA = 1 / 300;
function updateClutter(clut, M) {
  const { g, W, H } = M, k = Math.round(5.5 / M.geo.pxKm), n = 2 * k + 1;
  const I = new Float32Array((W + 1) * (H + 1)); // soma acumulada de "tem chuva"
  for (let y = 0; y < H; y++) { let row = 0; for (let x = 0; x < W; x++) { row += g[y * W + x] >= 15 ? 1 : 0; I[(y + 1) * (W + 1) + x + 1] = I[y * (W + 1) + x + 1] + row; } }
  const box = (x0, y0, x1, y1) => I[y1 * (W + 1) + x1] - I[y0 * (W + 1) + x1] - I[y1 * (W + 1) + x0] + I[y0 * (W + 1) + x0];
  const c = {};
  for (const [i, v] of Object.entries(clut.c || {})) c[i] = Math.floor(v * (1 - CLUT_ALFA)); // todos decaem
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x; if (g[i] < 15) continue;
    const viz = box(Math.max(0, x - k), Math.max(0, y - k), Math.min(W, x + k + 1), Math.min(H, y + k + 1));
    if (viz <= 5) c[i] = (c[i] || 0) + Math.round(1e5 * CLUT_ALFA); // isolado
  }
  for (const i of Object.keys(c)) if (c[i] < 50) delete c[i];
  return { n: (clut.n || 0) + 1, c };
}
// zera os ecos fixos na grade grossa e no bloco correspondente da grade fina
function applyClutter(clut, frames) {
  if ((clut.n || 0) < CLUT_MIN_IMAGENS) return 0;
  const cells = Object.entries(clut.c || {}).filter(([, v]) => v / 1e5 > CLUT_LIMIAR).map(([i]) => +i);
  for (const F of frames) for (const i of cells) {
    const M = F.mot, x = i % M.W, y = Math.floor(i / M.W);
    M.g[i] = 0;
    for (let j = 0; j < 3; j++) for (let q = 0; q < 3; q++) F.g[(y * 3 + j) * F.W + x * 3 + q] = 0;
  }
  return cells.length;
}

// ----- aprendizado: nota de cada método (chuva na cidade em até 60 min), últimos 21 dias -----
// 10 chuvas para começar a escolher (antes 15); depois continua conferindo e troca de novo se outro passar à frente
const MIN_CHUVAS_TROCA = 10, MARGEM_TROCA = 3;
function ranking(dias21) {
  const tot = {};
  for (const d of Object.values(dias21)) for (const [v, c] of Object.entries(d)) {
    if (!VARIANTES.includes(v)) continue;
    const a = tot[v] ||= [0, 0, 0, 0]; for (let i = 0; i < 4; i++) a[i] += c[i];
  }
  const rk = Object.entries(tot).map(([v, c]) => { const den = c[0] + c[1] + c[2]; return [v, den ? Math.round(1000 * c[0] / den) / 10 : 0, c[0], c[1], c[2]]; });
  rk.sort((a, b) => b[1] - a[1] || (a[0] !== METODO_PADRAO) - (b[0] !== METODO_PADRAO));
  return { rk, chuvas: Math.max(0, ...Object.values(tot).map(c => c[0] + c[2])) };
}

function save(nowcast, est) {
  fs.writeFileSync(path.join(outDir, "nowcast.json"), JSON.stringify(nowcast));
  fs.writeFileSync(path.join(outDir, "estado.json"), JSON.stringify(est));
}

// ----- acerto: resumo dos últimos 7 dias -----
const dayOf = t => new Date((t - 3 * 3600) * 1000).toISOString().slice(0, 10); // dia em Brasília
function scoreSummary(dias) {
  const keys = Object.keys(dias).sort().slice(-7);
  const blocos = [0, 1, 2, 3].map(b => keys.reduce((s, k) => {
    const d = dias[k][b]; return { hits: s.hits + d[0], misses: s.misses + d[1], fa: s.fa + d[2], cn: s.cn + d[3] };
  }, { hits: 0, misses: 0, fa: 0, cn: 0 }));
  return { dias: keys.length, blocos };
}

// ----- 1) imagem mais nova e formato -----
const buf1 = await getBuf(1), png1 = PNG.sync.read(buf1);
const motivo = poaCheck(png1.data, png1.width, png1.height);
if (motivo) {
  log("formato:", motivo);
  if (estado.status !== "formato") save({ v: 1, status: "formato", motivo, gerado: new Date(now).toISOString(), acerto: estado.dias ? scoreSummary(estado.dias) : null },
    { ...estado, status: "formato" });
  process.exit(0);
}
const f1 = frameOf(png1);
if (!f1) throw new Error("horário da imagem 1 ilegível");
log("imagem mais nova:", new Date(f1.time * 1000).toISOString());
if (estado.last === f1.time && estado.status === "ok") { log("sem imagem nova, nada a fazer"); process.exit(0); }

// ----- 2) demais imagens: só baixa as novas; as anteriores vêm da pasta guardada entre execuções -----
// (cache do GitHub em FRAMES_DIR, arquivos <horário>.png). Assim cada execução baixa ~3 imagens
// da Climatempo em vez de 24.
const DIR = process.env.FRAMES_DIR || "";
const cached = new Map(); // horário (s) -> arquivo
if (DIR) {
  fs.mkdirSync(DIR, { recursive: true });
  for (const f of fs.readdirSync(DIR)) { const m = /^(\d+)\.png$/.exec(f); if (m) cached.set(+m[1], path.join(DIR, f)); }
}
const guarda = (t, buf) => { if (DIR) fs.writeFileSync(path.join(DIR, `${t}.png`), buf); };
const lim = f1.time - 2 * 3600 - 600; // ~2 h 10 min
guarda(f1.time, buf1);
const frames = [f1];
let baixadas = 1, doCache = 0, n = 2;
// imagens novas desde a execução anterior: baixa em ordem até chegar numa que já está guardada
for (; n <= 24; n++) {
  let buf;
  try { buf = await getBuf(n); } catch (e) { log("imagem", n, e.message); continue; }
  baixadas++;
  const F = frameOf(PNG.sync.read(buf));
  if (!F) continue;
  const ja = cached.has(F.time);
  frames.push(F);
  if (!ja) guarda(F.time, buf);
  if (ja) break; // daqui para trás já está guardado
}
// as demais (últimas ~2 h) saem da pasta
for (const [t, file] of cached) {
  if (t < lim || frames.some(f => f.time === t)) continue;
  try { const F = frameOf(PNG.sync.read(fs.readFileSync(file))); if (F && F.time === t) { frames.push(F); doCache++; } } catch {}
}
// pasta vazia ou com buracos (primeira execução, imagem que faltou): baixa o resto (4 de cada vez)
if (frames.length < 20 && n < 24) {
  const rest = POA_FRAMES_ROBO.filter(k => k > n);
  for (let i = 0; i < rest.length; i += 4) {
    const part = await Promise.all(rest.slice(i, i + 4).map(k => getBuf(k).then(buf => {
      baixadas++;
      const F = frameOf(PNG.sync.read(buf));
      if (F && !frames.some(f => f.time === F.time)) { guarda(F.time, buf); return F; }
      return null;
    }).catch(e => { log("imagem", k, e.message); return null; })));
    frames.push(...part.filter(Boolean));
  }
}
// limpa a pasta: fica só o que ainda serve (últimas ~2 h 10 min)
if (DIR) for (const f of fs.readdirSync(DIR)) { const m = /^(\d+)\.png$/.exec(f); if (m && +m[1] < lim) fs.unlinkSync(path.join(DIR, f)); }
log(`imagens: ${baixadas} baixadas da Climatempo, ${doCache} da pasta guardada`);
const seen = new Set();
const past = frames.filter(f => !seen.has(f.time) && seen.add(f.time)).sort((a, b) => a.time - b.time);
log(`${past.length} imagens: ${past.map(f => new Date(f.time * 1000).toISOString().slice(11, 16)).join(" ")}`);
if (past.length < 4) throw new Error("imagens insuficientes");

// ----- 3) ecos fixos: atualiza com a imagem mais nova (antes de zerar) e aplica em todas -----
const clut = updateClutter(estado.clut || {}, past[past.length - 1].mot);
const clutPx = applyClutter(clut, past);
log(`ecos fixos: ${clutPx} pontos ignorados (${clut.n} imagens no mapa)`);

// ----- 4) nowcast, com o método FIXO (11/12/2026: sem troca automática, igual ao Home Assistant) -----
const metodo = METODO_ATIVO;
// vento previsto a ~3 km de altura em cada cidade (plano B quando o radar não consegue medir o movimento)
let vento = null;
try {
  const q = new URLSearchParams({ latitude: CITIES.map(c => c.lat).join(","), longitude: CITIES.map(c => c.lon).join(","),
    hourly: "wind_speed_700hPa,wind_direction_700hPa,cape", forecast_days: 2, past_days: 1, timezone: "America/Sao_Paulo" });
  const r = await fetch("https://api.open-meteo.com/v1/forecast?" + q, { signal: AbortSignal.timeout(15000) });
  const j = await r.json(), list = Array.isArray(j) ? j : [j];
  vento = Object.fromEntries(CITIES.map((c, i) => [c.id, ventoDe(list[i] && list[i].hourly, f1.time)]));
} catch (e) { log("vento previsto indisponível:", e.message); }
const res = computeNowcast(past, CITIES, { metodo, variantes: true, vento });
const Tn = res.time;
log("movimento:", res.motion.from || "parado", Math.round(res.motion.speed), "km/h ·", res.regions.length, "regiões com movimento");

// ----- 4) acerto das previsões antigas -----
const dias = estado.dias || {};
const pend = (estado.pend || []).filter(p => p.t > Tn - 3 * 3600);
for (const p of pend) for (let b = 0; b < 4; b++) {
  if (p.done[b] || Tn < p.t + 30 * 60 * (b + 1)) continue;
  p.done[b] = 1;
  const win = past.filter(f => f.time >= p.t + 1800 * b && f.time < p.t + 1800 * (b + 1));
  if (win.length < 2) continue; // faltam imagens desse período
  const day = dias[dayOf(p.t)] ||= [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  for (const c of CITIES) {
    const pr = p.p[c.id]?.[b];
    if (pr == null) continue;
    // choveu na cidade? mesma regra do aviso (chuva fraca só se cobrir a área mínima)
    const obs = win.some(f => { const k = coneAt(f, f.geo.x(c.lon), f.geo.y(c.lat), null, 0, f.geo.pxKm); return k && isRain(k[0], k[1], f.geo.pxKm); });
    day[b][pr ? (obs ? 0 : 2) : (obs ? 1 : 3)]++; // acerto, chuva não avisada, alarme falso, seco certo
  }
}
const pendOut = pend.filter(p => p.done.some(d => !d));
pendOut.push({ t: Tn, done: [0, 0, 0, 0], p: Object.fromEntries(CITIES.map(c => {
  const s = finishCity(res.cities[c.id], 0);
  return [c.id, s.okBlocks];
})) });
for (const k of Object.keys(dias).sort().slice(0, -30)) delete dias[k]; // guarda 30 dias

// ----- 5) aprendizado: confere cada método 60 min depois -----
const lv = estado.lv || {};
const lvDias = lv.dias || {};
const lvPend = [];
for (const p of lv.pend || []) {
  if (p.t < Tn - 2 * 3600) continue;                     // sem imagens suficientes para conferir
  if (Tn < p.t + 3600 + 60) { lvPend.push(p); continue; } // ainda dentro do prazo
  const win = past.filter(f => f.time > p.t && f.time <= p.t + 3600);
  if (win.length < 6) continue;
  const day = lvDias[dayOf(p.t)] ||= {};
  for (const [cid, bits] of Object.entries(p.p)) {
    const c = CITIES.find(x => x.id === cid); if (!c) continue;
    const obs = win.some(f => { const k = coneAt(f, f.geo.x(c.lon), f.geo.y(c.lat), null, 0, f.geo.pxKm); return k && isRain(k[0], k[1], f.geo.pxKm); });
    VARIANTES.forEach((v, i) => {
      if (i >= bits.length) return; // previsão feita antes de este método existir
      const pr = bits[i] === "1", a = day[v] ||= [0, 0, 0, 0];
      a[pr && obs ? 0 : pr ? 1 : obs ? 2 : 3]++; // acerto, alarme falso, chuva perdida, seco certo
    });
  }
}
// previsões desta imagem (cidades onde ainda não chove)
lvPend.push({ t: Tn, p: Object.fromEntries(CITIES.filter(c => res.cities[c.id].pv && !res.cities[c.id].ok[0]).map(c => [c.id, res.cities[c.id].pv])) });
const pvs = Object.fromEntries(CITIES.map(c => [c.id, res.cities[c.id].pv || null]));
for (const c of CITIES) delete res.cities[c.id].pv; // não vai para o site
for (const k of Object.keys(lvDias).sort().slice(0, -31)) delete lvDias[k];
const lim21 = dayOf(Tn - 21 * 86400);
const { rk, chuvas } = ranking(Object.fromEntries(Object.entries(lvDias).filter(([d]) => d >= lim21)));
const notas = Object.fromEntries(rk.map(r => [r[0], r[1]]));
// 11/12/2026: o ranking continua sendo calculado, mas só como SUGESTÃO; nada troca sozinho
const hist = estado.metodo_hist || [];
// só entram métodos já conferidos em pelo menos MIN_CHUVAS_TROCA chuvas
const chuvasDe = r => r[2] + r[4];
const aptos = rk.filter(r => chuvasDe(r) >= MIN_CHUVAS_TROCA);
const atual = rk.find(r => r[0] === metodo);
const recomendado = aptos.length && aptos[0][0] !== metodo && aptos[0][1] >= (notas[metodo] || 0) + MARGEM_TROCA ? aptos[0][0] : null;
const infoMetodo = { ativo: metodo, desc: descMetodo(metodo), nota: notas[metodo] ?? null, chuvas,
  chuvas_ativo: atual ? chuvasDe(atual) : 0, min: MIN_CHUVAS_TROCA,
  troca_automatica: false, recomendado, desc_recomendado: recomendado ? descMetodo(recomendado) : null,
  top: (aptos.length ? aptos : rk).slice(0, 3).map(r => [...r, descMetodo(r[0])]),
  hist: hist.slice(-3).map(x => ({ ...x, desc_de: descMetodo(x.de), desc_para: descMetodo(x.para) })) };

const acerto = scoreSummary(dias);
// ----- 5b) método híbrido em SOMBRA (11/12/2026, igual ao HA): só registra; não muda a previsão do site -----
const hib = estado.hib || {};
try {
  const Nh = past[past.length - 1], Ph = past.length >= 2 ? past[past.length - 2] : null;
  const NFh = filtrarCelulas(Nh), PFh = Ph ? filtrarCelulas(Ph) : null, kmh = Nh.geo.pxKm;
  const mg = res.motion && (res.motion.vx || res.motion.vy) ? { vx: res.motion.vx, vy: res.motion.vy } : null;
  const cels = hibAtualizar(hib, NFh, PFh, kmh, Nh.time, Ph ? Ph.time : null, mg);
  hib.hits ||= {};
  const idadeH = (now / 1000 - Nh.time) / 60;
  for (const c of CITIES) {
    const inst = !!(vento && vento[c.id] && vento[c.id].cape >= CAPE_INST);
    const hx = Nh.geo.x(c.lon), hy = Nh.geo.y(c.lat);
    // o robô só usa imagens com horário lido (frameOf), então ocr = true
    const [o, ab] = hibLocal(cels, NFh, kmh, hx, hy, inst, idadeH, hib.hits[c.id] || [], Nh.time, true);
    hib.hits[c.id] = [...(hib.hits[c.id] || []), [Nh.time, ab]].slice(-2);
    hib.ref ||= {};
    const [rf, rok] = hibReferencia(NFh, kmh, hx, hy, mg, idadeH, hib.ref[c.id] && hib.ref[c.id][0] === Ph?.time && hib.ref[c.id][1], true);
    hib.ref[c.id] = [Nh.time, rok];
    o.referencia = rf;
    o.regime = hibRegime(NFh, cels, kmh, hx, hy);
    res.cities[c.id].hibrido = o;
  }
  log("híbrido (sombra):", cels.length, "células;", CITIES.map(c => `${c.id}=${res.cities[c.id].hibrido.status}`).join(" "));
} catch (e) { log("híbrido:", e.message); }

// ----- 6) histórico (11/12/2026, igual ao HA): uma linha por imagem com o que o robô sabia e previu -----
// fica no branch "dados" em historico/AAAAMMDD.jsonl (últimos HIST_DIAS dias; HIST_IN = cópia da execução anterior)
const HIST_DIAS = 30;
try {
  const hin = process.env.HIST_IN || "", hout = path.join(outDir, "historico");
  fs.mkdirSync(hout, { recursive: true });
  const limH = dayOf(Tn - HIST_DIAS * 86400).replaceAll("-", "");
  if (hin && fs.existsSync(hin)) for (const f of fs.readdirSync(hin)) if (/^\d{8}\.jsonl$/.test(f) && f.slice(0, 8) >= limH) fs.copyFileSync(path.join(hin, f), path.join(hout, f));
  const Nraw = past[past.length - 1], NF = filtrarCelulas(Nraw), km = Nraw.geo.pxKm;
  const linha = { t_img: Tn, t_rec: Math.round(now / 100) / 10, versao: VERSAO, metodo, parametros: PARAMETROS,
    movimento: { from: res.motion.from, speed: Math.round(res.motion.speed) }, cidades: {} };
  for (const c of CITIES) {
    const x = Nraw.geo.x(c.lon), y = Nraw.geo.y(c.lat), d = res.cities[c.id], s = finishCity(d, 0, (now / 1000 - Tn) / 60);
    const r2 = Math.round(2 / km), r10 = Math.round(10 / km);
    const [ob] = discoMax(Nraw, x, y, r2), [oc] = discoMax(NF, x, y, r2), [oc10] = discoMax(NF, x, y, r10);
    linha.cidades[c.id] = { apto: s.apto, idade_calc: Math.round((now / 1000 - Tn) / 60), obs_bruto_2km: ob, obs_cel_2km: oc, obs_cel_ate_10km: oc10, chega: s.firstMin, confirmado: s.confirmed,
      int_local: s.intLocal, int_celula: s.intCel, int_incerteza: s.intInc, concordancia: s.concord, inst: s.inst, pv: pvs[c.id],
      hibrido: d.hibrido || null };
  }
  fs.appendFileSync(path.join(hout, dayOf(Tn).replaceAll("-", "") + ".jsonl"), JSON.stringify(linha) + "\n");
} catch (e) { log("histórico:", e.message); }

save({ v: 1, status: "ok", gerado: new Date(now).toISOString(), versao: VERSAO, parametros: PARAMETROS, ...res, acerto, metodo: infoMetodo,
  clutter: { pontos: clutPx, imagens: clut.n, min: CLUT_MIN_IMAGENS } },
  { last: Tn, status: "ok", pend: pendOut, dias, clut, lv: { pend: lvPend, dias: lvDias }, metodo, metodo_hist: hist.slice(-10), mig_sc: 1, hib });
log("ok · acerto 0–30 min:", JSON.stringify(acerto.blocos[0]));
