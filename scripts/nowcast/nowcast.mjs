// Robô do nowcast (roda no GitHub Actions a cada 5 min)
// 1. baixa as imagens do radar de POA (Climatempo), 1 a cada 10 min, últimas ~2 h
// 2. confere se a imagem continua no formato esperado
// 3. calcula a chuva prevista para cada cidade (mesmo código do site: js/nowcore.js)
// 4. compara previsões antigas com o que o radar mostrou depois (acerto)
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
  "globalThis.__ = { CITIES, POA_PROXY, poaGrid, poaTime, poaCheck, POA_FRAMES, computeNowcast, finishCity, coneAt, isRain };"].join("\n"));
const { CITIES, POA_PROXY, poaGrid, poaTime, poaCheck, POA_FRAMES, computeNowcast, finishCity, coneAt, isRain } = globalThis.__;

const [estadoPath, outDir] = process.argv.slice(2);
let estado = {};
try { estado = JSON.parse(fs.readFileSync(estadoPath, "utf8")); } catch {}
fs.mkdirSync(outDir, { recursive: true });
const now = Date.now(), bust = Math.floor(now / 60000);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function getPng(n) {
  if (process.env.NOWCAST_LOCAL) return PNG.sync.read(fs.readFileSync(path.join(process.env.NOWCAST_LOCAL, `radar_poa_${n}.png`))); // teste
  // Busca pelo Worker (Cloudflare, servidor perto do Brasil): direto da Climatempo, o robô (que roda
  // nos EUA) às vezes recebia imagens de ~30 min antes, vindas do cache. Na 3ª tentativa vai direto.
  // ?m= passa por cima do cache da Climatempo (que entrega imagens velhas e fora de ordem)
  for (let i = 0; i < 3; i++) {
    const url = POA_PROXY && i < 2 ? `${POA_PROXY}?n=${n}&t=${bust}`
      : `https://statics.climatempo.com.br/radar_poa/pngs/latest/radar_poa_${n}.png?m=${bust}`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return PNG.sync.read(Buffer.from(await r.arrayBuffer()));
    } catch (e) { if (i === 2) throw e; await new Promise(r => setTimeout(r, 3000)); }
  }
}
const frameOf = png => { const t = poaTime(png.data, png.width); return t && { time: t / 1000, ...poaGrid(png.data, png.width) }; };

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
const png1 = await getPng(1);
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

// ----- 2) demais imagens (4 de cada vez) -----
const frames = [f1];
const rest = POA_FRAMES.filter(n => n !== 1);
for (let i = 0; i < rest.length; i += 4) {
  const part = await Promise.all(rest.slice(i, i + 4).map(n => getPng(n).then(frameOf).catch(e => { log("imagem", n, e.message); return null; })));
  frames.push(...part.filter(Boolean));
}
const seen = new Set();
const past = frames.filter(f => !seen.has(f.time) && seen.add(f.time)).sort((a, b) => a.time - b.time);
log(`${past.length} imagens: ${past.map(f => new Date(f.time * 1000).toISOString().slice(11, 16)).join(" ")}`);
if (past.length < 4) throw new Error("imagens insuficientes");

// ----- 3) nowcast -----
const res = computeNowcast(past, CITIES);
const Tn = res.time;
log("movimento:", res.motion.from || "parado", Math.round(res.motion.speed), "km/h ·", res.regions.length, "regiões com movimento");

// ----- 4) acerto das previsões antigas -----
const dias = estado.dias || {};
const pend = (estado.pend || []).filter(p => p.t > Tn - 3 * 3600);
const G = past[past.length - 1].geo;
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
    const obs = win.some(f => { const k = coneAt(f, G.x(c.lon), G.y(c.lat), null, 0, G.pxKm); return k && isRain(k[0], k[1], G.pxKm); });
    day[b][pr ? (obs ? 0 : 2) : (obs ? 1 : 3)]++; // acerto, chuva não avisada, alarme falso, seco certo
  }
}
const pendOut = pend.filter(p => p.done.some(d => !d));
pendOut.push({ t: Tn, done: [0, 0, 0, 0], p: Object.fromEntries(CITIES.map(c => {
  const s = finishCity(res.cities[c.id], 0);
  return [c.id, s.okBlocks];
})) });
for (const k of Object.keys(dias).sort().slice(0, -30)) delete dias[k]; // guarda 30 dias

const acerto = scoreSummary(dias);
save({ v: 1, status: "ok", gerado: new Date(now).toISOString(), ...res, acerto },
  { last: Tn, status: "ok", pend: pendOut, dias });
log("ok · acerto 0–30 min:", JSON.stringify(acerto.blocos[0]));
