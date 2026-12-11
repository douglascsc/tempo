// ===================== 1. Previsão =====================
async function loadForecast() {
  const params = new URLSearchParams({
    latitude: CITIES.map(c => c.lat).join(","),
    longitude: CITIES.map(c => c.lon).join(","),
    current: "temperature_2m,precipitation,weather_code,is_day",
    daily: "weather_code,temperature_2m_max,temperature_2m_min",
    minutely_15: "precipitation",
    hourly: "temperature_2m,precipitation,precipitation_probability,wind_gusts_10m,cape,weather_code,wind_speed_700hPa,wind_direction_700hPa",
    forecast_days: 5,
    timezone: "America/Sao_Paulo",
  });
  try {
    const data = await (await fetchWithTimeout("https://api.open-meteo.com/v1/forecast?" + params, 20000)).json();
    const list = Array.isArray(data) ? data : [data];
    if (list.length !== CITIES.length || list.some(f => !f || !f.hourly)) throw new Error("Open-Meteo: resposta incompleta");
    CITIES.forEach((c, i) => forecasts[c.id] = list[i]);
    forecastAt = new Date();
    forecastSaved = false;
    forecastDown = false;
    // guarda a última previsão boa: se a Open-Meteo cair, o site mostra esta com o horário
    localStorageSet(FC_KEY, JSON.stringify({ t: forecastAt.getTime(), d: forecasts }));
  } catch (e) {
    // a página ainda não tem previsão: tenta a última salva neste aparelho (até FC_MAX_AGE_H horas)
    if (!Object.keys(forecasts).length) {
      let s = null;
      try { s = JSON.parse(localStorageGet(FC_KEY)); } catch {}
      if (s && s.d && Date.now() - s.t < FC_MAX_AGE_H * 3600e3 && CITIES.every(c => s.d[c.id]?.hourly)) {
        CITIES.forEach(c => forecasts[c.id] = s.d[c.id]);
        forecastAt = new Date(s.t);
        forecastSaved = true;
      }
    }
    forecastDown = !Object.keys(forecasts).length;
    throw e;
  }
}

// Última previsão boa da Open-Meteo, para quando ela estiver fora do ar
const FC_KEY = "previsao";
const FC_MAX_AGE_H = 48;  // mais velha que isso não serve: o site mostra só o radar
let forecastAt = null;    // horário da previsão que está na tela
let forecastSaved = false; // true = veio do aparelho, não da Open-Meteo agora
let forecastDown = false;  // Open-Meteo fora do ar e nada salvo: a página mostra só o radar de POA
const savedTxt = () => `previsão salva às ${hhmm(forecastAt)}${forecastAt.toDateString() !== new Date().toDateString() ? ` de ${forecastAt.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })}` : ""}`;

// Frase direta: está chovendo? quando começa/para?
function summarize(f) {
  const now = Date.now();
  const m = f.minutely_15.time.map((t, i) => ({ t: parseT(t), p: f.minutely_15.precipitation[i] ?? 0 }))
    .filter(x => x.t.getTime() + 15 * 60e3 > now);
  const h = f.hourly.time.map((t, i) => ({
    t: parseT(t), p: f.hourly.precipitation[i] ?? 0, prob: f.hourly.precipitation_probability[i] ?? 0,
  })).filter(x => x.t.getTime() + 3600e3 > now);

  const next1h = m.slice(0, 4).reduce((s, x) => s + x.p, 0);
  const rainingNow = (m[0] && m[0].p >= RAIN_MIN) || (f.current.precipitation ?? 0) >= RAIN_MIN;

  if (rainingNow) {
    const stop = m.findIndex(x => x.p < RAIN_MIN);
    const until = stop > 0 && stop < 12 ? `; a previsão indica parar por volta das ${hhmm(m[stop].t)}` : "";
    return { wet: true, badge: "Possível chuva", text: `Possivelmente chovendo agora${until}.`,
      sub: `~${fmtMm(next1h)} mm previstos na próxima hora · confira no radar` };
  }
  const start = m.slice(0, 12).find(x => x.p >= RAIN_MIN); // próximas 3 h
  if (start) {
    const i = m.indexOf(start);
    const mm = m.slice(i, i + 4).reduce((s, x) => s + x.p, 0);
    return { wet: true, badge: "Chuva em breve?", text: `Pode chover a partir das ${hhmm(start.t)}.`,
      sub: `~${fmtMm(mm)} mm previstos na primeira hora` };
  }
  const later = h.slice(0, 12).find(x => x.p >= 0.2 || x.prob >= 60);
  if (later) {
    return { wet: false, badge: "Seco por ora", text: `Sem chuva prevista nas próximas 3 h.`,
      sub: `Possível chuva a partir das ${hh(later.t)} (${later.prob}%)` };
  }
  const maxProb = Math.max(0, ...h.slice(0, 12).map(x => x.prob));
  return { wet: false, badge: "Seco", text: "Sem chuva prevista nas próximas 12 h.",
    sub: `Probabilidade máxima: ${maxProb}%` };
}

// O modelo prevê chuva na próxima hora? (usado para comparar com o radar)
function modelWetNextHour(f) {
  const now = Date.now();
  const m = f.minutely_15.time.map((t, i) => ({ t: parseT(t), p: f.minutely_15.precipitation[i] ?? 0 }))
    .filter(x => x.t.getTime() + 15 * 60e3 > now).slice(0, 4);
  return m.reduce((a, x) => a + x.p, 0) >= 0.3;
}

// Radar (o que existe agora) x modelo (simulação). Para a próxima hora vale o radar;
// quando os dois discordam, a página avisa em vez de mostrar duas respostas diferentes.
function confidence(n, f) {
  if (!n || n.error) return null;
  const radarWet = n.firstMin != null && n.firstMin <= 60, modelWet = modelWetNextHour(f);
  if (radarWet === modelWet) return { ok: true, txt: `${uIcon("check")} radar e previsão do modelo concordam` };
  return { ok: false, txt: radarWet
    ? `${uIcon("alert")} O radar vê chuva chegando, mas o modelo não previa: confiança média`
    : `${uIcon("alert")} O modelo previa chuva, mas o radar não vê chuva por perto: confiança baixa` };
}

// ===================== Alerta de temporal =====================
// Olha as próximas 12 h: trovoada (código 95–99), rajadas fortes e instabilidade (CAPE)
function stormAlert(f) {
  const now = Date.now();
  const h = f.hourly.time.map((t, i) => ({
    t: parseT(t), gust: f.hourly.wind_gusts_10m[i] ?? 0, cape: f.hourly.cape[i] ?? 0,
    code: f.hourly.weather_code[i] ?? 0, prob: f.hourly.precipitation_probability[i] ?? 0,
  })).filter(x => x.t.getTime() + 3600e3 > now).slice(0, 12);
  if (!h.length) return null;

  const items = [];
  let level = 0; // 0 nada, 1 atenção, 2 forte
  const thunder = h.find(x => x.code >= 95);
  if (thunder) { items.push(`${wIcon("storm", "w-in")} Possível trovoada a partir das ${hh(thunder.t)}`); level = Math.max(level, 1); }
  const g = h.reduce((a, b) => (b.gust > a.gust ? b : a));
  if (g.gust >= 60) {
    items.push(`${uIcon("wind")} Rajadas de até ${Math.round(g.gust)} km/h por volta das ${hh(g.t)}`);
    level = Math.max(level, g.gust >= 80 ? 2 : 1);
  }
  const c = h.reduce((a, b) => (b.cape > a.cape ? b : a));
  if (!thunder && c.cape >= 1500 && c.prob >= 40) {
    items.push(`${uIcon("bolt")} Atmosfera instável: risco de temporal por volta das ${hh(c.t)}`);
    level = Math.max(level, 1);
  }
  if (thunder && (c.cape >= 2500 || g.gust >= 80)) level = 2;
  return { level, items, maxGust: Math.round(g.gust) };
}

// ===================== Tempo agora e 5 dias =====================
// Códigos WMO usados pela Open-Meteo -> ícone e texto
function wx(code, isDay = 1) {
  if (code === 0) return [isDay ? "sun" : "moon", "Céu limpo"];
  if (code === 1) return [isDay ? "partly" : "partlyNight", "Predomínio de sol"];
  if (code === 2) return [isDay ? "partly" : "partlyNight", "Parcialmente nublado"];
  if (code === 3) return ["cloud", "Nublado"];
  if (code === 45 || code === 48) return ["fog", "Neblina"];
  if (code >= 51 && code <= 57) return ["drizzle", "Garoa"];
  if (code >= 61 && code <= 67) return ["rain", "Chuvoso"];
  if (code >= 71 && code <= 77) return ["snow", "Neve"];
  if (code >= 80 && code <= 82) return ["showers", "Pancadas de chuva"];
  if (code === 85 || code === 86) return ["snow", "Pancadas de neve"];
  if (code >= 95) return ["storm", "Tempestade"];
  return ["cloud", "—"];
}
const deg = v => `${(Math.round(v * 10) / 10).toString().replace(".", ",")}°`;

function daysHtml(f) {
  const d = f.daily;
  return `<div class="wx-days">${d.time.slice(0, 5).map((t, i) => {
    const date = new Date(t + "T12:00");
    const name = i === 0 ? "hoje" : date.toLocaleDateString("pt-BR", { weekday: "short" });
    return `<div><div class="muted">${name}</div><div class="wx-di" title="${wx(d.weather_code[i])[1]}">${wIcon(wx(d.weather_code[i])[0])}<span class="vh">${wx(d.weather_code[i])[1]}</span></div>
      <div>${deg(d.temperature_2m_max[i])}</div><div class="muted">${deg(d.temperature_2m_min[i])}</div></div>`;
  }).join("")}</div>`;
}

// ----- Bloco "próxima hora" vindo do radar -----
// Escala da Defesa Civil para o radar: azul/verde = fraca, amarelo/laranja = moderada,
// vermelho/rosa = intensa, roxo a preto = muito intensa (limites em dBZ da legenda do radar)
const INT = [ // dBZ mínimo -> rótulo e cor
  // cores tiradas da própria legenda do radar: verde (fraca), laranja (moderada), vermelho (intensa), roxo (muito intensa)
  [60, "muito intensa", "#7a1fa2"], [44, "intensa", "#d81b1b"], [28, "moderada", "#ff9800"], [15, "fraca", "#1fa34a"],
];
const intensity = dbz => INT.find(([m]) => dbz >= m) || [0, "sem chuva", "var(--line)"];

const NC_LABELS = ["0–30", "30–60", "60–90", "90–120"];
// horário (hh:mm) daqui a m minutos, contados a partir do cálculo do radar (não muda ao reabrir a página)
const atMin = (n, m) => hhmm(new Date((n.base || Date.now()) + m * 60e3));
// minutos que ainda faltam agora (o cálculo pode ter sido feito há alguns minutos)
const leftMin = (n, m) => Math.max(0, Math.round(m - (Date.now() - (n.base || Date.now())) / 60e3));
const durTxt = m => m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? " " + String(m % 60).padStart(2, "0") : ""}`;

// Resposta do radar em duas partes: texto (o que vem aí) e linha do tempo (4 blocos de 15 min)
// intensidade do aviso (11/12/2026, igual ao HA): a prevista sobre a cidade; a célula inteira só se for mais forte
const intAviso = n => {
  const loc = n.intLocal != null && n.intLocal > 0 ? n.intLocal : n.firstDbz;
  const txt = intensity(loc)[1];
  return n.intCel != null && n.intCel > loc && intensity(n.intCel)[1] !== txt ? `${txt} (célula ${intensity(n.intCel)[1]})` : txt;
};
function nowcastHtml(n) {
  if (!n) return `<div class="nc-text"><div class="skel-line"></div><div class="skel-line short"></div><div class="skel-line short"></div></div>
    <div class="nc-tl"><div class="nc-blocks skel-blocks"></div></div>`;
  if (n.error) return `<div class="nc-text muted">Radar indisponível no momento. <button class="linkbtn" onclick="refresh()">Tentar de novo</button></div><div class="nc-tl"></div>`;
  let head;
  // a imagem do radar tem alguns minutos: chuva a poucos km pode já estar chegando
  if (n.firstMin === 0 && n.nearKm != null && n.nearKm >= 2) head = `${wIcon("rain", "w-in")} <b>Chuva chegando agora</b> — ${intAviso(n)}`;
  else if (n.firstMin === 0) head = `${wIcon("rain", "w-in")} <b>Possível chuva agora</b> — ${intAviso(n)}`;
  // mais de 1 h à frente a previsão erra muito (a chuva muda de forma, se desfaz ou desvia): só "pode chegar"
  else if (n.firstMin != null && n.firstMin > 60) head = `${wIcon("partly", "w-in")} <b>Chuva pode chegar por volta das ${atMin(n, n.firstMin)}</b> — incerto, mais de 1 h à frente`;
  else if (n.firstMin != null && n.apto === false) head = `${wIcon("partly", "w-in")} <b>Chuva pode chegar por volta das ${atMin(n, n.firstMin)}</b> — imagem do radar atrasada, aguardando uma nova para confirmar`;
  else if (n.firstMin != null && n.confirmed === false) head = `${wIcon("partly", "w-in")} <b>Chuva pode chegar por volta das ${atMin(n, n.firstMin)}</b> — aguardando o radar confirmar que ela vem mesmo`;
  // janela de horário: a incerteza da chegada cresce com a antecedência
  else if (n.firstMin != null && n.janela) head = `${wIcon("rain", "w-in")} <b>Possível chuva entre ${atMin(n, Math.max(n.janela[0], (Date.now() - (n.base || Date.now())) / 60e3))} e ${atMin(n, n.janela[1])}</b> — ${intAviso(n)}`;
  else if (n.firstMin != null) head = `${wIcon("rain", "w-in")} <b>Possível chuva por volta das ${atMin(n, n.firstMin)}</b> — ${intAviso(n)}`;
  else head = `${wIcon("partly", "w-in")} <b>Sem sinal de chuva</b> nas próximas 2 h`;

  // 1) até quando · 2) quantos mm · 3) se fortalecendo ou enfraquecendo
  const sub = [];
  if (n.firstMin != null) {
    sub.push(n.endMin != null ? `até ~${atMin(n, n.endMin)}` : "por mais de 2 h");
    if (n.mm >= 0.1) sub.push(`~${fmtMm(n.mm)} mm na próxima hora`);
  }
  // concordância entre as variações do radar: NÃO é probabilidade de chuva (11/12/2026)
  if (n.firstMin > 0 && n.firstMin <= 60 && n.concord != null) sub.push(`${n.concord}% das variações do radar concordam (não é probabilidade)`);
  if (n.inst && n.firstMin > 0) sub.push("dia instável: pancadas mudam rápido");
  if (n.trend === "up") sub.push(`${uIcon("up")} se intensificando`);
  else if (n.trend === "down") sub.push(`${uIcon("down")} enfraquecendo`);

  // 9) espalhada ou isolada (raio de 50 km)
  const spread = n.spread >= 0.4 ? "chuva espalhada pela região" : n.spread >= 0.1 ? "chuva em parte da região"
    : n.spread > 0.005 ? "pancadas isoladas na região" : "";
  const near = n.nearKm == null ? "nenhuma num raio de 120 km"
    : n.nearKm < 2 ? (n.firstMin === 0 ? "sobre a cidade" : "sobre a cidade na última imagem, já passando") : `<b>${Math.round(n.nearKm)} km</b> ao ${n.nearDir}`;

  // 4) quanto choveu nas últimas ~2 h
  // "Sem chuva nas últimas X h" não acrescenta nada: só mostra quando choveu
  const pastTxt = n.pastMm >= 0.1 ? `Choveu ~${fmtMm(n.pastMm)} mm nas últimas ${n.pastHours} h` : "";

  // 5) célula forte (intensa ou mais) até 50 km
  let cellHtml = "";
  if (n.cell) {
    const k = n.cell, hail = k.max >= 60; // roxo da legenda = muito intensa (Defesa Civil)
    const what = `${hail ? "Célula muito forte" : "Célula de chuva intensa"}`;
    const where = k.km < 2 ? "sobre a cidade" : `a ${Math.round(k.km)} km ao ${k.dir}`;
    const when = k.km < 2 ? "" : k.eta != null ? `, chega por volta das ${atMin(n, k.eta)}` : ", sem previsão de chegar aqui";
    cellHtml = `<div class="alert ${hail || k.eta != null ? "lv2" : "lv1"}">${uIcon("alert")} <b>${what}</b> ${where}${when}${hail ? " · possível granizo" : ""}</div>`;
  }

  // 10) imagem do radar velha: avisa com destaque (o texto abaixo vale para aquele horário)
  const stale = radarMotion && Date.now() - radarMotion.time > RADAR_STALE_MIN * 60e3
    ? `<div class="stale-badge">${uIcon("alert")} Radar atrasado: última imagem ${atAgo(radarMotion.time)}</div>` : "";
  return `<div class="nc-text">
      ${stale}
      <div class="nc-head">${head}</div>
      ${sub.length ? `<div class="nc-sub">${sub.join(" · ")}</div>` : ""}
      <div class="nc-near">Chuva mais próxima: ${near}${spread ? ` · ${spread}` : ""}</div>
      ${n.mov === "vento" ? (n.from && n.nearKm != null ? `<div class="nc-move">${uIcon("compass")} Pouca chuva no radar para medir o movimento; pelo vento previsto a ~3 km de altura, ela iria de <b>${n.from}</b> para <b>${toDir(n.from)}</b>, a ~${Math.round(n.speed)} km/h</div>` : "")
        : (n.from || radarMotion?.from) ? `<div class="nc-move">${uIcon("compass")} A chuva ${n.from ? "perto daqui " : ""}está andando de <b>${n.from || radarMotion.from}</b> para <b>${toDir(n.from || radarMotion.from)}</b>, a ~${Math.round(n.from ? n.speed : radarMotion.speed)} km/h</div>` : ""}
      ${pastTxt ? `<div class="nc-past muted">${pastTxt} (estimativa do radar)</div>` : ""}
      ${cellHtml}
    </div>
    <div class="nc-tl">
      <div class="nc-lbl">Próximas 2 h em min (tendência)${radarMotion ? ` <span class="muted">· calculado com o radar das ${hhmm(radarMotion.time)}</span>` : ""}</div>
      <div class="nc-blocks">${n.blocks.map((v, i) => {
        const t = NC_LABELS[i];
        if (v == null) return `<div class="far out"><div class="muted nc-t">${t}</div><span class="sq sq-out"></span><div class="muted">fora do alcance</div></div>`;
        if (n.unc && n.unc[i]) return `<div class="far unc"><div class="muted nc-t">${t}</div><span class="sq sq-unc"></span><div class="muted">incerta</div></div>`;
        const [, lbl, col] = intensity(v);
        return `<div${i >= 2 ? ' class="far"' : ""}><div class="muted nc-t">${t}</div><span class="sq" style="background:${col}"></span><div>${lbl}${i >= 2 && v >= RAIN_DBZ ? "?" : ""}</div></div>`;
      }).join("")}</div>
      ${n.blocks.some((v, i) => i >= 2 && v >= RAIN_DBZ) || (n.unc && n.unc.some(Boolean)) ? `<div class="nc-note muted">Depois de 1 h a previsão erra mais: use como alerta, não como certeza${n.unc && n.unc.some(Boolean) ? ". “Incerta”: há chuva vindo, mas pequena demais para durar até aqui ou ainda não confirmada pelo radar" : ""}.</div>` : ""}
    </div>`;
}

// a direção pelo vento previsto (quando o radar não consegue medir o movimento) vem da Open-Meteo
const windSrc = n => n && n.mov === "vento" && n.from && n.nearKm != null ? ` · direção da chuva: vento previsto ${SRC.om}` : "";

// Mostra só a cidade escolhida no seletor, em cartões largos e baixos
function renderCards() {
  const box = document.getElementById("cards"), det = document.getElementById("details");
  const c = CITIES.find(x => x.id === selected), f = forecasts[c.id];
  if (!f && !forecastDown) return; // ainda carregando
  const a = f ? stormAlert(f) : null;
  const alertHtml = a && a.level
    ? `<div class="alert lv${a.level}">${a.level === 2 ? "<b>Risco de temporal</b><br>" : ""}${a.items.join("<br>")}</div>`
    : (a ? `<div class="sub">${uIcon("wind")} Rajadas até ${a.maxGust} km/h nas próximas 12 h</div>` : `<div class="sub">Sem alertas nas próximas 12 h</div>`);

  // do modelo fica só máx/mín do dia; o resto do cartão vem do radar
  box.innerHTML = `<article class="card wide city-top" style="--city:${c.color}">
    <h3 class="vh">${c.name}</h3>
    <div class="wx-head">
      <div class="mini-col">
        <button class="mini-btn" onclick="openMini()" aria-label="Ampliar o mini-radar de ${c.name}" title="Toque para ampliar">
          <div class="mini ct-mini" role="img" aria-label="Mini-radar da Climatempo em volta de ${c.name}">
            <svg class="mini-arrow" viewBox="0 0 100 100" aria-hidden="true"></svg><span class="mini-dot" style="background:${c.color}"></span></div>
          <span class="mini-zoom">${uIcon("search")}</span></button>
        ${frames[1] ? `<span class="ct-time-sm" style="background-image:url('${frames[1]}')" role="img" aria-label="Horário da imagem do mini-radar"></span>` : ""}
      </div>
      ${f ? `<div class="wx-mm"><div class="muted">hoje</div>
        <div><span class="nw">máx <b>${deg(f.daily.temperature_2m_max[0])}</b></span></div>
        <div><span class="nw">mín <b>${deg(f.daily.temperature_2m_min[0])}</b></span></div></div>` : ""}
    </div>
    ${nowcastHtml(nowcast[c.id])}
    ${srcLine(`mini-radar: radar de Porto Alegre, imagem da ${SRC.ct} (horário embaixo dele) ·
      chuva nas próximas 2 h, distâncias, mm e direção: ${radarMotion?.src === "rv" ? `radar ${SRC.rv}${POA_PROXY ? ` (radar de POA ${poaWarn ? "fora do padrão" : poaStale ? "atrasado na Climatempo" : "indisponível"} no momento)` : ""}` : `radar de Porto Alegre (${SRC.ct})${radarMotion?.server ? ", calculado a cada 5 min" : ""}`}${radarMotion ? ` (imagem às ${hhmm(radarMotion.time)})` : ""}, mm são estimativa${windSrc(nowcast[c.id])} ·
      ${f ? `máx/mín: previsão do tempo ${SRC.om}${forecastSaved ? ` (${savedTxt()})` : ""} · ` : ""}cores: Defesa Civil`)}
  </article>`;
  ctCrop(box.querySelector(".ct-mini"), c);

  // Open-Meteo fora do ar e nada salvo: fica só o que vem do radar de POA
  if (!f) {
    det.innerHTML = `<article class="card wide-det"><div class="det-side">
      <h3 class="city"><span><span class="dot" style="background:${c.color}"></span>${c.name}</span></h3>
      <div class="stale-badge">${uIcon("alert")} Previsão do tempo (Open-Meteo) fora do ar</div>
      <div class="sub">Alertas de trovoada e rajada, os 5 dias e o gráfico voltam quando ela responder. O radar acima continua funcionando.
        <button class="linkbtn" onclick="refresh()">Tentar de novo</button></div>
    </div></article>`;
    return;
  }
  det.innerHTML = `<article class="card wide-det">
    <div class="det-side">
      <h3 class="city"><span><span class="dot" style="background:${c.color}"></span>${c.name}</span></h3>
      ${alertHtml}
      ${forecastSaved ? `<div class="stale-badge">${uIcon("alert")} Open-Meteo fora do ar: ${savedTxt()}</div>` : ""}
    </div>
    ${daysHtml(f)}
    ${srcLine(`previsão do tempo ${SRC.om} (alertas de trovoada e rajada e os 5 dias)`)}
  </article>`;
}

// ----- Seletor de cidade: controla os cartões, o gráfico e o radar -----
// Pílula no botão da cidade: cor da intensidade e em quanto tempo a chuva chega (radar, próximas 2 h)
function selRain(c) {
  const n = nowcast[c.id];
  // sem pílula enquanto não confirma ou se a chuva só chegaria daqui a mais de 1 h (previsão incerta)
  if (!n || n.error || n.firstMin == null || n.confirmed === false || leftMin(n, n.firstMin) > 60) return "";
  const [, lbl, col] = intensity(n.firstDbz);
  const left = leftMin(n, n.firstMin);
  const when = left === 0 ? uIcon("drop") : `${left}′`; // chovendo agora: só a gota
  const txt = left === 0 ? `possível chuva ${lbl} agora` : `possível chuva ${lbl} por volta das ${atMin(n, n.firstMin)} (em ~${left} min)`;
  return ` <span class="sel-rain" style="background:${col}" title="${txt}" aria-label="${txt}">${when}</span>`;
}

function renderCitySel() {
  // cada cidade é um link de verdade (#campo-bom, #gramado...): dá para copiar e compartilhar
  document.getElementById("citySel").innerHTML = CITIES.map(c =>
    `<a href="#${c.slug}" data-id="${c.id}"${c.id === selected ? ' aria-current="true"' : ""}><span class="dot" style="background:${c.color}"></span>${c.short || c.name}${selRain(c)}</a>`).join("");
  // no celular o seletor desliza: mantém a cidade escolhida visível
  document.querySelector('#citySel [aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

// No celular, deslizar o dedo sobre o cartão troca para a cidade seguinte/anterior
function watchSwipe(el) {
  let x0 = null, y0 = null;
  el.addEventListener("touchstart", e => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
  el.addEventListener("touchend", e => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    x0 = null;
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return; // só gesto horizontal claro
    const i = CITIES.findIndex(c => c.id === selected);
    const next = CITIES[(i + (dx < 0 ? 1 : -1) + CITIES.length) % CITIES.length];
    selectCity(next.id);
  }, { passive: true });
}

function selectCity(id) {
  selected = id;
  focusAll = false;
  localStorageSet("cidade", id);
  const c = CITIES.find(x => x.id === id);
  // endereço e título da aba acompanham a cidade (sem criar histórico a cada troca)
  if (location.hash.slice(1) !== c.slug) history.replaceState(null, "", "#" + c.slug);
  document.title = `Vai chover em ${c.name}?`;
  renderCitySel();
  if (Object.keys(forecasts).length || forecastDown) { renderCards(); renderChart(); }
  applyZoom();
  updateRiver();
}

// O cartão do rio só aparece (e só é consultado) nas cidades com rio: Campo Bom, Sapucaia,
// Sapiranga (Rio dos Sinos) e Porto Alegre (Guaíba)
function updateRiver() {
  const box = document.getElementById("river"), R = riverOf(selected);
  box.hidden = !R;
  if (!R || box.dataset.city === selected) return; // sem rio, ou já carregado para esta cidade
  box.dataset.city = selected;
  box.innerHTML = `<h2>${R.title}</h2><div class="skel-line"></div><div class="skel-line"></div><div class="skel-line short"></div><div class="skel-box"></div>`;
  loadRiver();
}

