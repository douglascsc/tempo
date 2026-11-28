// ===================== Rios (ANA) =====================
// Estações telemétricas da ANA: nível (cm), vazão e chuva a cada 5–15 min.
// Cada cidade com rio tem uma estação principal e outras ao longo do rio: rio acima (a água que
// ainda vai chegar) e rio abaixo. Algumas usam outra referência de altura, por isso nelas vale a VARIAÇÃO.
// Cotas: Campo Bom 6,80 m (informada para Campo Bom); São Leopoldo 4,50 m (Sema/DRHS);
// Guaíba no Cais Mauá: alerta 2,55 m e inundação 3,00 m (Governo do RS).
const ST = {
  caraa:   { code: "87318700", name: "Caraá" },
  rolante: { code: "87351000", name: "Rolante" },
  ararica: { code: "87377500", name: "Araricá/Sapiranga" },
  campobom:{ code: "87380000", name: "Campo Bom" },
  saoleo:  { code: "87382000", name: "São Leopoldo" },
  esteio:  { code: "87385010", name: "Esteio" },
  caismaua:{ code: "87450004", name: "Cais Mauá" },
  gasom:   { code: "87450020", name: "Usina do Gasômetro" },
};
// rel: como a estação se relaciona com a principal · up: subida nela é aviso antecipado
const rSt = (k, rel, where, up) => ({ ...ST[k], rel, where, up });
const RIVERS = {
  cb: { river: "Rio dos Sinos", title: "Rio dos Sinos em Campo Bom", main: ST.campobom, floodCm: 680, floodSrc: "cota de inundação de 6,80 m informada para Campo Bom",
    others: [rSt("caraa", "rio acima", "nascente do Sinos", true), rSt("rolante", "rio acima", "Rio Rolante (afluente)", true),
      rSt("ararica", "rio acima", "logo acima de Campo Bom", true), rSt("saoleo", "rio abaixo", "abaixo de Campo Bom", false), rSt("esteio", "rio abaixo", "perto de Sapucaia", false)] },
  ss: { river: "Rio dos Sinos", title: "Rio dos Sinos em São Leopoldo (vizinha de Sapucaia)", main: ST.saoleo, floodCm: 450,
    floodSrc: "cota de inundação de 4,50 m em São Leopoldo (Sema/DRHS); a estação fica na divisa com Sapucaia",
    others: [rSt("rolante", "rio acima", "Rio Rolante (afluente)", true), rSt("ararica", "rio acima", "Araricá/Sapiranga", true),
      rSt("campobom", "rio acima", "Campo Bom", true), rSt("esteio", "rio abaixo", "Esteio, divisa com Sapucaia", false)] },
  sp: { river: "Rio dos Sinos", title: "Rio dos Sinos em Araricá/Sapiranga", main: ST.ararica, floodCm: null,
    floodSrc: "esta estação não tem cota de inundação oficial: vale a variação do nível",
    others: [rSt("caraa", "rio acima", "nascente do Sinos", true), rSt("rolante", "rio acima", "Rio Rolante (afluente)", true),
      rSt("campobom", "rio abaixo", "Campo Bom", false), rSt("saoleo", "rio abaixo", "São Leopoldo", false)] },
  poa: { river: "Guaíba", title: "Guaíba no Cais Mauá (Centro)", main: ST.caismaua, floodCm: 300, alertCm: 255,
    floodSrc: "cotas do Cais Mauá: alerta 2,55 m e inundação 3,00 m (Governo do RS). O Guaíba sobe mais com o Jacuí e o Taquari, que não aparecem aqui",
    others: [rSt("gasom", "outra régua", "Gasômetro (cota de inundação dela: 3,60 m)", false),
      rSt("saoleo", "afluente", "Rio dos Sinos em São Leopoldo", false), rSt("esteio", "afluente", "Rio dos Sinos em Esteio", false)] },
};
const riverOf = id => RIVERS[id] || null;
const RISE_ALERT_CM = 20; // subida em 6 h rio acima que dispara o aviso
let riverOpen = !matchMedia("(max-width: 600px)").matches; // no celular a tabela começa fechada

const dmy = d => `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
const fmtCm = v => `${v > 0 ? "+" : ""}${Math.round(v)} cm`;
const fmtM = cm => (cm / 100).toFixed(2).replace(".", ",");

async function fetchStation(code, days, timeoutMs = 20000) {
  const end = new Date(), start = new Date(Date.now() - days * 86400e3);
  const url = `https://telemetriaws1.ana.gov.br/ServiceANA.asmx/DadosHidrometeorologicos?codEstacao=${code}&dataInicio=${dmy(start)}&dataFim=${dmy(end)}`;
  // tempo limite: uma estação lenta não pode travar o cartão inteiro
  const xml = new DOMParser().parseFromString(await (await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })).text(), "text/xml");
  const rows = [...xml.getElementsByTagName("DadosHidrometereologicos")].map(r => ({
    t: new Date(r.getElementsByTagName("DataHora")[0]?.textContent.trim().replace(" ", "T")),
    lvl: parseFloat(r.getElementsByTagName("Nivel")[0]?.textContent),
    rain: parseFloat(r.getElementsByTagName("Chuva")[0]?.textContent),
  })).filter(r => !isNaN(r.lvl) && !isNaN(r.t)).sort((a, b) => a.t - b.t);
  if (!rows.length) throw new Error("sem leituras recentes");
  return rows;
}

// O servidor da ANA às vezes falha por um instante: tenta de novo (após 3 s e 6 s)
// antes de mostrar "sem dados agora". Se a estação não tem leituras, não adianta repetir.
async function fetchStationRetry(code, days, timeoutMs, waits = [3000, 6000]) {
  for (let i = 0; ; i++) {
    try { return await fetchStation(code, days, timeoutMs); }
    catch (e) {
      if (i >= waits.length || e.message === "sem leituras recentes") throw e;
      await new Promise(r => setTimeout(r, waits[i]));
    }
  }
}

// Nível atual, variação em 6 h e 24 h e tendência
function riverStats(rows, stableCm = 3) {
  const last = rows[rows.length - 1];
  const at = hoursAgo => { // leitura mais próxima de X horas antes da última
    const target = last.t - hoursAgo * 3600e3;
    return rows.reduce((a, b) => (Math.abs(b.t - target) < Math.abs(a.t - target) ? b : a));
  };
  const d6 = last.lvl - at(6).lvl, d24 = last.lvl - at(24).lvl;
  const trend = Math.abs(d6) < stableCm ? [uIcon("right"), "estável"] : d6 > 0 ? [uIcon("up"), "subindo"] : [uIcon("down"), "baixando"];
  return { last, d6, d24, trend, age: Math.round((Date.now() - last.t) / 60000) };
}

async function loadRiver() {
  const box = document.getElementById("river"), cid = selected, R = riverOf(cid);
  if (!R) return;
  box.dataset.city = cid;
  const [main, ...others] = await Promise.allSettled([
    fetchStationRetry(R.main.code, 3, 30000), ...R.others.map(s => fetchStationRetry(s.code, 2, 15000)),
  ]);
  if (selected !== cid) return; // trocou de cidade enquanto carregava
  if (main.status !== "fulfilled") {
    box.innerHTML = `<h2>${uIcon("wave", "u-ic h-ic")}${R.title}</h2><div class="muted">Não foi possível buscar os dados da ANA (${main.reason.message}). <button class="linkbtn" onclick="loadRiver()">Tentar de novo</button></div>`;
    return;
  }
  renderRiver(R, main.value, others.map((r, i) => ({ ...R.others[i], stats: r.status === "fulfilled" ? riverStats(r.value, 5) : null })));
}

function renderRiver(R, rows, others) {
  const FLOOD_CM = R.floodCm, ALERT_CM = R.alertCm || (FLOOD_CM ? FLOOD_CM * 0.8 : null);
  const s = riverStats(rows);
  const last = s.last;
  const rain24 = rows.filter(r => r.t > last.t - 24 * 3600e3).reduce((acc, r) => acc + (r.rain || 0), 0);
  const hasRain = rows.some(r => Number.isFinite(r.rain)); // algumas estações não medem chuva

  // mini gráfico dos últimos 3 dias
  const W = 600, H = 70, min = Math.min(...rows.map(r => r.lvl)), max = Math.max(...rows.map(r => r.lvl));
  // cota de inundação: com o rio a menos de 2 m dela, a escala vai até a cota e aparece a linha vermelha;
  // longe dela, a escala fica no sobe-e-desce do rio e a cota aparece como texto acima do gráfico
  const nearFlood = FLOOD_CM != null && max >= FLOOD_CM - 200;
  const top = nearFlood ? Math.max(max, FLOOD_CM + 10) : max;
  const t0 = rows[0].t, t1 = last.t, span = Math.max(1, top - min);
  const yOf = v => H - 6 - (v - min) / span * (H - 12);
  const ticks = [top, (top + min) / 2, min]; // eixo Y: topo, meio e mínimo
  const yAxis = ticks.map(v => `<span style="top:${yOf(v).toFixed(1)}px">${fmtM(v)} m</span>`).join("");
  const grid = ticks.map(v => `<line x1="0" x2="${W}" y1="${yOf(v).toFixed(1)}" y2="${yOf(v).toFixed(1)}"/>`).join("");
  const pts = rows.map(r => `${((r.t - t0) / (t1 - t0 || 1) * W).toFixed(1)},${yOf(r.lvl).toFixed(1)}`).join(" ");
  const floodLine = nearFlood ? `<line class="flood-line" x1="0" x2="${W}" y1="${yOf(FLOOD_CM).toFixed(1)}" y2="${yOf(FLOOD_CM).toFixed(1)}"/>` : "";
  const floodNote = FLOOD_CM == null ? "" : nearFlood
    ? `<div class="flood-note">- - - cota de inundação (${fmtM(FLOOD_CM)} m)</div>`
    : `<div class="flood-note">${uIcon("up")} cota de inundação (${fmtM(FLOOD_CM)} m): ${fmtM(FLOOD_CM - last.lvl)} m acima do nível atual, fora da escala</div>`;
  // 10) leitura velha: a estação pode ter parado de transmitir
  const staleRiver = Date.now() - last.t > RIVER_STALE_H * 3600e3
    ? `<div class="stale-badge">${uIcon("alert")} Leitura atrasada: a última é ${atAgo(last.t)}. A estação pode estar sem transmitir.</div>` : "";

  // aviso antecipado: água subindo rio acima tende a chegar a Campo Bom horas depois
  const rising = others.filter(o => o.up && o.stats && o.stats.d6 >= RISE_ALERT_CM);
  const upAlert = rising.length
    ? `<div class="alert lv1">${uIcon("alert")} <b>Rio subindo rio acima</b> (${rising.map(o => `${o.name} ${fmtCm(o.stats.d6)} em 6 h`).join(", ")}): o nível em ${R.main.name} tende a subir nas próximas horas.</div>`
    : "";

  const table = `<table class="rtable">
    <thead><tr><th>Estação</th><th>Tendência</th><th>6 h</th><th>24 h</th><th>Leitura</th></tr></thead>
    <tbody>${others.map(o => o.stats ? `<tr>
        <td><b>${o.name}</b><div class="muted">${o.rel === "rio acima" ? uIcon("up") : o.rel === "rio abaixo" ? uIcon("down") : uIcon("right")} ${o.rel} · ${o.where}</div></td>
        <td>${o.stats.trend[0]} ${o.stats.trend[1]}</td>
        <td>${fmtCm(o.stats.d6)}</td><td>${fmtCm(o.stats.d24)}</td>
        <td class="muted">${hhmm(o.stats.last.t)}</td></tr>`
      : `<tr><td><b>${o.name}</b></td><td colspan="4" class="muted">sem dados agora</td></tr>`).join("")}
    </tbody></table>`;

  document.getElementById("river").innerHTML = `
    <h2>${uIcon("wave", "u-ic h-ic")}${R.title}</h2>
    ${staleRiver}
    <div class="river-grid">
      <div><div class="big">${fmtM(last.lvl)} m</div><div class="muted">nível ${atAgo(last.t)}</div></div>
      <div><div class="big">${s.trend[0]} ${s.trend[1]}</div><div class="muted">${fmtCm(s.d6)} em 6 h · ${fmtCm(s.d24)} em 24 h</div></div>
      ${hasRain ? `<div><div class="big">${fmtMm(rain24)} mm</div><div class="muted">chuva medida na estação em 24 h</div></div>` : ""}
    </div>
    ${FLOOD_CM != null ? `<div class="flood">
      <div class="flood-txt">Cota de inundação: <b>${fmtM(FLOOD_CM)} m</b>${R.alertCm ? ` (alerta: ${fmtM(R.alertCm)} m)` : ""} · ${last.lvl >= FLOOD_CM
        ? `<b class="flood-over">${uIcon("alert")} acima da cota em ${fmtM(last.lvl - FLOOD_CM)} m</b>`
        : `faltam <b>${fmtM(FLOOD_CM - last.lvl)} m</b> (${Math.round(last.lvl / FLOOD_CM * 100)}% da cota)`}</div>
      <div class="flood-bar"><div style="width:${Math.min(100, last.lvl / FLOOD_CM * 100)}%;background:${last.lvl >= FLOOD_CM ? "#e5534b" : last.lvl >= ALERT_CM ? "#d4a72c" : "var(--accent)"}"></div></div>
    </div>` : `<div class="muted">Sem cota de inundação oficial nesta estação: acompanhe a tendência e a variação.</div>`}
    ${floodNote}
    <div class="spark-wrap"><div class="spark-y" aria-hidden="true">${yAxis}</div>
      <svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Nível do rio nos últimos 3 dias, de ${fmtM(min)} m a ${fmtM(max)} m">${grid}${floodLine}<polyline points="${pts}"/></svg></div>
    <div class="muted">Últimos 3 dias · de ${fmtM(min)} m a ${fmtM(max)} m</div>
    ${upAlert}
    <details class="rdet" ${riverOpen ? "open" : ""} ontoggle="riverOpen = this.open">
      <summary class="rh3">Ao longo do rio</summary>
      <div class="rwrap">${table}</div>
      <div class="muted">Nas outras estações a referência de altura é diferente da de ${R.main.name}, por isso aparece só a variação.</div>
    </details>
    ${srcLine(`nível${hasRain ? " e chuva" : ""} medidos pelas estações da <a href="https://www.snirh.gov.br/hidrotelemetria/" target="_blank" rel="noopener">ANA</a> (${R.main.name}: ${R.main.code}) ·
      ${R.floodSrc} · tendência calculada por este site · em emergência, siga a Defesa Civil`)}`;
}
