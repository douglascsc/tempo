// Cloudflare Worker: busca as imagens do radar de Porto Alegre na Climatempo e as repassa
// com permissão (CORS) para o site douglasc.top/tempo ler os pixels.
// Uso: https://SEU-WORKER.workers.dev/?n=1   (n = 1 a 24; 1 = mais recente)
//      https://SEU-WORKER.workers.dev/nowcast  (resultado do robô do GitHub, branch "dados")
//
// Como publicar (grátis):
// 1. https://dash.cloudflare.com -> Workers & Pages -> Create -> Create Worker -> nome "radar-poa" -> Deploy
// 2. Edit code -> apague tudo, cole este arquivo -> Deploy
// 3. Copie o endereço (https://radar-poa.SEU-USUARIO.workers.dev) para POA_PROXY em js/config.js
//
// Agendamento do robô (o agendamento do próprio GitHub atrasa e às vezes pula execuções):
// 4. GitHub -> Settings -> Developer settings -> Fine-grained tokens -> Generate new token
//    Repositório: só douglascsc/tempo · Permissão: Actions = Read and write · Validade: a maior possível
// 5. Cloudflare -> Worker radar-poa -> Settings -> Variables and Secrets -> Add -> tipo Secret,
//    nome GH_TOKEN, valor = o token do passo 4
// 6. Cloudflare -> Worker radar-poa -> Settings -> Trigger events -> Add -> Cron triggers -> */15 * * * *
// Pronto: a cada 15 min o Worker pede ao GitHub para rodar o robô (scheduled abaixo).

const ORIGENS = ["https://douglasc.top", "http://localhost", "http://127.0.0.1"]; // quem pode ler
const ROBO = "https://api.github.com/repos/douglascsc/tempo/actions/workflows/nowcast.yml/dispatches";

export default {
  async fetch(req) {
    const origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ORIGENS.some(o => origin.startsWith(o)) ? origin : ORIGENS[0],
      "Access-Control-Expose-Headers": "ETag",
      "Vary": "Origin",
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: { ...cors, "Access-Control-Allow-Methods": "GET, HEAD" } });
    const url = new URL(req.url), m = Math.floor(Date.now() / 60000);
    // resultado do robô (GitHub Actions, a cada 5 min): repassa com permissão para o site
    if (url.pathname === "/nowcast") {
      const r = await fetch(`https://raw.githubusercontent.com/douglascsc/tempo/dados/nowcast.json?m=${m}`, { cf: { cacheTtl: 30, cacheEverything: true } });
      const h = new Headers(cors);
      h.set("Content-Type", "application/json");
      h.set("Cache-Control", "public, max-age=30");
      return new Response(r.ok ? r.body : JSON.stringify({ status: "erro" }), { status: r.ok ? 200 : 502, headers: h });
    }
    const n = Number(url.searchParams.get("n"));
    if (!["GET", "HEAD"].includes(req.method) || !Number.isInteger(n) || n < 1 || n > 24)
      return new Response("use ?n=1 a 24", { status: 400, headers: cors });

    // ?m= muda a cada minuto: passa por cima do cache de 1 h da Climatempo, que às vezes
    // entrega imagens antigas e fora de ordem
    const res = await fetch(`https://statics.climatempo.com.br/radar_poa/pngs/latest/radar_poa_${n}.png?m=${m}`,
      { method: req.method, cf: { cacheTtl: 60, cacheEverything: true } });
    const h = new Headers(cors);
    for (const k of ["Content-Type", "Content-Length", "ETag"]) if (res.headers.get(k)) h.set(k, res.headers.get(k));
    h.set("Cache-Control", "public, max-age=60");
    return new Response(req.method === "HEAD" ? null : res.body, { status: res.status, headers: h });
  },

  // Cron trigger da Cloudflare (a cada 15 min): dispara o robô do nowcast no GitHub
  async scheduled(event, env, ctx) {
    if (!env.GH_TOKEN) { console.log("falta o secret GH_TOKEN"); return; }
    const r = await fetch(ROBO, {
      method: "POST",
      headers: { "Authorization": `Bearer ${env.GH_TOKEN}`, "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "radar-poa-worker" },
      body: JSON.stringify({ ref: "main" }),
    });
    if (r.status !== 204) console.log("GitHub respondeu", r.status, await r.text());
  },
};
