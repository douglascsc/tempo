// ===================== Inicialização =====================
let lastOk = null;      // horário da última atualização da previsão que deu certo
let lastRefresh = 0;

async function refresh() {
  lastRefresh = Date.now();
  loadRadar();
  if (riverOf(selected)) loadRiver();
  loadInmet().then(renderCards); // avisos do INMET chegam por fora, sem segurar o resto
  const st = document.getElementById("updated");
  let ok = true;
  try {
    await loadForecast();
    lastOk = new Date();
  } catch (e) {
    ok = false;
    console.error(e);
  }
  // com ou sem previsão: os cartões e o radar de POA aparecem do mesmo jeito
  renderCards();
  renderChart();
  runNowcast().then(() => { renderCards(); renderCitySel(); tickClock(); }); // pílulas de chuva no seletor
  if (ok) {
    st.className = "muted";
    tickClock();
    if (!navigator.onLine) showOffline();
    return;
  }
  // Open-Meteo falhou: diz o que está na tela (previsão velha/salva ou só o radar) e oferece tentar de novo
  st.className = "stale-msg";
  st.innerHTML = `${uIcon("alert")} ` + (forecastAt
    ? `Previsão do tempo fora do ar: mostrando a ${forecastSaved ? savedTxt().replace("previsão ", "") : `das ${hhmm(forecastAt)}`} (${agoTxt(forecastAt)}) · o radar segue atualizando`
    : "Previsão do tempo fora do ar: mostrando só o radar de POA") +
    ` <button class="linkbtn" onclick="refresh()">Tentar de novo</button>`;
}

// Sem internet: o site instalado abre com os últimos dados salvos, e avisa isso
function showOffline() {
  const st = document.getElementById("updated");
  st.className = "stale-msg";
  st.innerHTML = `${uIcon("alert")} Sem internet: mostrando os últimos dados salvos (veja o horário de cada um)`;
}
addEventListener("offline", showOffline);
addEventListener("online", () => refresh());

// Horários relativos ("há X min") avançam sozinhos, sem recarregar a página
function tickClock() {
  const st = document.getElementById("updated");
  // horário da busca + horário da imagem mais nova do radar (a do mini-radar) e, se o robô ainda
  // não processou essa imagem, o horário da imagem usada nos cálculos
  if (lastOk && st.className === "muted") {
    let txt = "";
    if (radarMotion) {
      const img = radarImgTime && radarImgTime > radarMotion.time ? radarImgTime : radarMotion.time;
      txt = ` · radar das ${hhmm(img)} (${agoTxt(img)})`;
      if (img - radarMotion.time >= 60e3) txt += ` · previsão calculada com o das ${hhmm(radarMotion.time)}`;
    }
    st.textContent = "Atualizado " + atAgo(lastOk) + txt;
  }
  renderRadarMotion();
}
setInterval(tickClock, 30000);

// ícones fixos da página
document.getElementById("h1Icon").innerHTML = uIcon("umbrella", "u-ic h1-ic");
document.getElementById("prevBtn").innerHTML = uIcon("prev");
document.getElementById("nextBtn").innerHTML = uIcon("next");
document.getElementById("zoomIcon").innerHTML = uIcon("search");

if (!CITIES.some(c => c.id === selected)) selected = CITIES[0].id;
renderCitySel();
updateRiver();
document.getElementById("chartSrc").innerHTML = `${uIcon("info")} <b>Fonte:</b> previsão do tempo ${SRC.om} · janela seca calculada por este site (sem chuva e chance abaixo de 30%)`;
if (FROM_LINK) { focusAll = false; } // link de uma cidade: radar centraliza nela
document.title = `Vai chover em ${CITIES.find(c => c.id === selected).name}?`;
// clicar num link do seletor (ou mudar o # do endereço) troca a cidade
addEventListener("hashchange", () => { const id = cityFromUrl(); if (id && id !== selected) selectCity(id); });
buildMarkers();
// no celular o radar já abre aproximado em Campo Bom + Sapucaia
if (IS_PHONE) document.getElementById("zoom").value = 4; // zoom máximo
applyZoom();
document.getElementById("radarImg").addEventListener("load", () => IS_PHONE && applyZoom(), { once: true });
let resizeT;
addEventListener("resize", () => {
  if (IS_PHONE) applyZoom();
  clearTimeout(resizeT); resizeT = setTimeout(renderChart, 200); // gráfico acompanha a largura da tela
});
watchSwipe(document.getElementById("cards"));
watchSwipe(document.getElementById("details"));
refresh();
setSource(src === "rv" ? "rv" : "ct");
// quem pediu ao sistema "reduzir movimento" recebe o radar parado no quadro mais recente
setPlaying(!REDUCED_MOTION);

// Atualiza a cada 5 min, mas não com a aba em segundo plano (economiza dados e bateria).
// Ao voltar para a aba, atualiza na hora se já passou do tempo.
setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - lastRefresh > REFRESH_MS) refresh();
});

// Site instalável no celular (PWA): guarda os arquivos e os últimos dados para abrir sem internet
if ("serviceWorker" in navigator) addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(console.error));
