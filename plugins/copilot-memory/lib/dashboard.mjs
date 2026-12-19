// Painel de memória (canvas) — SERVER + snapshot, SEM dependência do SDK (testável em smoke/CI).
// A extensão registra o canvas com createCanvas() DENTRO do guard do host (onde o SDK já é importado
// dinamicamente); aqui só servimos o HTML + os endpoints JSON e compomos o snapshot lendo o daemon
// e o estado local. Cliente-puro: nunca sobe o servidor (exceto quando o usuário clica em
// "Provisionar", que delega a provision.ensureServer — o mesmo caminho consentido do memory_setup).
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { discover, resolveDaemon, health } from "./daemon.mjs";
import { readConfig, saveDaemonUrl, clearDaemonUrl, configuredDaemonUrl, saveRecallEnabled, recallEnabled } from "./daemonConfig.mjs";
import { MemoryClient } from "./client.mjs";
import { tryResolveProjectId, projectIdStrength, isFragileScope, resolveFallbackProjectId, fallbackStrength } from "./projectId.mjs";
import { projectConfigPath, loadProjectConfig } from "./projectConfig.mjs";
import { TYPE_ACTIVE, TYPE_CANDIDATE } from "./skill.mjs";
import { stateDir } from "./paths.mjs";

// id/instância FIXOS: o host é last-writer-wins, então a sessão MAIS RECENTE possui o canvas — que é
// exatamente a que o usuário está usando. Simples e alinhado ao mcp-bridge-dashboard.
export const DASHBOARD_CANVAS_ID = "copilot-memory-dashboard";
export const DASHBOARD_INSTANCE_ID = "copilot-memory-dashboard";
export const DASHBOARD_TITLE = "🧠 Memory";

// Regra PURA (testável) de quando oferecer o botão "autorizar baixar servidor local". Finding 1 da revisão:
// NÃO oferecer em "configured-unreachable" — enquanto há URL configurada, resolveDaemon faz short-circuit
// nela e o servidor local recém-subido fica INVISÍVEL (dead-wait + processo órfão). Nesse estado, a saída
// correta é REMOVER a URL configurada primeiro. Só "none"/"registry-dead" (sem URL configurada) provisionam ok.
export function offerProvision(source, canProvision) {
    return !!canProvision && (source === "none" || source === "registry-dead");
}

const clampText = (s, n) => {
    s = String(s || "").replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
};

// Diretório de estado local + porta preferida do painel, persistida
// para sobreviver a reloads (ver ensureServer). Tudo best-effort: falha silenciosa → porta efêmera.
function portFile() {
    return join(stateDir(), "dashboard-port.json");
}
function readPreferredPort() {
    try {
        const o = JSON.parse(readFileSync(portFile(), "utf8"));
        const p = o && Number(o.port);
        return Number.isInteger(p) && p > 1024 && p < 65536 ? p : null;
    } catch {
        return null;
    }
}
function writePreferredPort(port) {
    try {
        mkdirSync(stateDir(), { recursive: true });
        writeFileSync(portFile(), JSON.stringify({ port }), "utf8");
    } catch { /* best-effort */ }
}

/**
 * O painel só atende a própria página: Host de loopback (bloqueia DNS rebinding) e, quando o navegador
 * manda Origin, o mesmo host (bloqueia requisição cruzada de outro site).
 * @param {{headers?: Record<string, string|undefined>}} req
 * @returns {boolean}
 * Technical doc: docs/scope/technical/lib.md#lib/dashboard.mjs::isLocalRequest
 */
function isLocalRequest(req) {
    const host = String(req.headers?.host || "");
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false;
    const origin = req.headers?.origin;
    if (!origin) return true;
    try { return new URL(origin).host === host; } catch { return false; }
}

export class MemoryDashboard {
    // cwdProvider: () => diretório de trabalho atual (o toolCwd() capturado dos hooks).
    // provisioner: async () => resultado (injeta provision.ensureServer sem acoplar o SDK aqui).
    constructor({ cwdProvider, provisioner } = {}) {
        this._cwd = typeof cwdProvider === "function" ? cwdProvider : () => process.cwd();
        this._provision = typeof provisioner === "function" ? provisioner : null;
        this._server = null;
        this._serverPromise = null;
        this.url = null;
    }

    // Snapshot completo do estado da memória para o projeto aberto. NUNCA lança (cada seção é isolada).
    async snapshot() {
        const workdir = this._cwd();
        const snap = {
            ts: new Date().toISOString(),
            daemon: { online: false, url: null, version: null, status: null },
            scope: { projectId: null, strength: "none", fragile: true, hasConfig: false, configPath: null, workdir },
            recent: [],
            skills: { active: [], candidate: [] },
            staleScope: null,
            canProvision: !!this._provision,
            server: { configuredUrl: null, envOverride: false, source: "none", online: false },
            recall: { enabled: recallEnabled(), envOverride: process.env.COPILOT_MEMORY_DISABLE === "1" },
        };

        // Estado do SERVIDOR de memória (config + origem) — para a seção "Servidor de memória" da UI.
        try {
            const cfg = this.getServerConfig();
            snap.server.configuredUrl = cfg.daemonUrl;
            snap.server.envOverride = cfg.envOverride;
            const res = await resolveDaemon();
            snap.server.source = res.source;                 // configured|configured-unreachable|registry|registry-dead|none
            snap.server.online = !!res.info;
            if (res.configuredUrl) snap.server.configuredUrl = snap.server.configuredUrl || res.configuredUrl;
        } catch { /* mantém defaults */ }

        // Escopo (independe do daemon estar vivo).
        try {
            snap.scope.projectId = tryResolveProjectId(workdir);
            snap.scope.strength = projectIdStrength(workdir);
            snap.scope.fragile = isFragileScope(workdir);
            snap.scope.configPath = projectConfigPath(workdir);
            snap.scope.hasConfig = !!loadProjectConfig(workdir);
        } catch { /* mantém defaults */ }

        // Daemon + dados escopados.
        let info = null;
        try { info = await discover(); } catch { info = null; }
        if (info) {
            snap.daemon.online = true;
            snap.daemon.url = info.url;
            snap.daemon.version = info.version ?? null;
            const client = new MemoryClient(info.url);
            try {
                const h = await client.health();
                snap.daemon.status = (h && h.status) || "ok";
                if (h && h.version && !snap.daemon.version) snap.daemon.version = h.version;
            } catch { snap.daemon.status = "sem resposta"; }

            const pid = snap.scope.projectId;
            if (pid) {
                try {
                    const r = await client.recent({ limit: 8, metadata: { project_id: pid } });
                    snap.recent = ((r && r.data) || []).map((d) => ({
                        id: d.id,
                        text: clampText(d.content, 160),
                        type: (d.metadata && d.metadata.type) || null,
                    }));
                } catch { /* lista vazia */ }
                for (const t of [TYPE_ACTIVE, TYPE_CANDIDATE]) {
                    try {
                        const r = await client.list({ limit: 20, metadata: { project_id: pid, type: t } });
                        const bucket = t === TYPE_ACTIVE ? snap.skills.active : snap.skills.candidate;
                        for (const d of (r && r.data) || []) {
                            bucket.push({
                                id: d.id,
                                name: (d.metadata && d.metadata.name) || "(sem nome)",
                                status: (d.metadata && d.metadata.status) || (t === TYPE_ACTIVE ? "active" : "candidate"),
                            });
                        }
                    } catch { /* tipo sem resultados */ }
                }

                // Escopo OBSOLETO: há memória sob o id de fallback (o que o projeto teria sem o
                // .memory/project.json) diferente do id atual? Sinaliza para migração aprovada.
                try {
                    const from = resolveFallbackProjectId(workdir);
                    if (from && from !== pid) {
                        const r = await client.list({ limit: 200, metadata: { project_id: from } });
                        const count = ((r && r.data) || []).length;
                        if (count > 0) {
                            snap.staleScope = {
                                fromId: from,
                                toId: pid,
                                count,
                                capped: count >= 200,
                                shared: /^git-/.test(fallbackStrength(workdir)),
                            };
                        }
                    }
                } catch { /* best-effort */ }
            }
        }
        return snap;
    }

    async search(query) {
        const q = String(query || "").trim();
        if (!q) return { results: [] };
        const workdir = this._cwd();
        const pid = tryResolveProjectId(workdir);
        // Escopo ESTRITO: sem project_id estável NÃO faz busca ABERTA (vazaria memória de outros
        // produtos no painel). Retorna erro acionável em vez de degradar para cross-project.
        if (!pid) return { error: "sem project_id estável — crie .memory/project.json na raiz OU trabalhe num repo com git remote", results: [] };
        let info = null;
        try { info = await discover(); } catch { info = null; }
        if (!info) return { error: "daemon offline" };
        try {
            const client = new MemoryClient(info.url);
            const r = await client.search(q, { topK: 6, metadata: { project_id: pid } });
            const results = ((r && r.results) || []).map((x) => ({
                id: x.documentId, score: x.score, text: clampText(x.text, 200),
            }));
            return { results };
        } catch (e) {
            return { error: String(e?.message || e) };
        }
    }

    async provision() {
        if (!this._provision) return { ok: false, reason: "provisionamento indisponível" };
        try { return await this._provision(); } catch (e) { return { ok: false, reason: String(e?.message || e) }; }
    }

    // Estado do servidor de memória p/ a UI: a URL configurada (canvas/env) e a origem atual. `_health` é
    // injetável (testes). Só leitura.
    getServerConfig() {
        let daemonUrl = null;
        try { daemonUrl = readConfig().daemonUrl || null; } catch { daemonUrl = null; }
        return { daemonUrl, envOverride: !!(process.env.COPILOT_MEMORY_DAEMON_URL || "").trim() };
    }

    // Salva/testa/remove a URL do servidor (chamado por POST /api/config). url vazia/ausente → REMOVE
    // (volta ao registry/opt-in). URL inválida → { ok:false, error } (não grava). URL válida → grava e faz
    // health-check: status "ok" se respondeu, "error" (fail-loud) se não — mas a URL fica salva (a intenção
    // do usuário é preservada; ele vê que está fora do ar e decide). Reusa saveDaemonUrl (escrita atômica).
    async saveServerConfig(url) {
        const _health = this._health || health;
        if (url == null || String(url).trim() === "") {
            const r = clearDaemonUrl();
            return r.ok ? { ok: true, removed: true } : { ok: false, error: r.error };
        }
        const saved = saveDaemonUrl(url);
        if (!saved.ok) return { ok: false, error: saved.error };
        let alive = false;
        try { alive = await _health(saved.url, 5000); } catch { alive = false; }
        return alive
            ? { ok: true, url: saved.url, status: "ok" }
            : { ok: true, url: saved.url, status: "error", message: "servidor salvo, mas não respondeu ao health-check em " + saved.url + " — verifique se está no ar e acessível." };
    }

    // Sobe (uma vez) o HTTP server local que serve o painel. Memoiza a promise em voo.
    // Prefere uma porta ESTÁVEL persistida: após um reload da extensão (processo novo, server novo),
    // a webview já aberta — que faz fetch RELATIVO à mesma origem — volta a responder sozinha no
    // próximo poll, sem "Failed to fetch". Só há um painel por vez (canvas last-writer-wins) e o
    // processo antigo morre antes, então a porta preferida costuma estar livre; se estiver ocupada,
    // cai para uma porta efêmera e a persiste (converge no próximo reload).
    async ensureServer() {
        if (this._server) return this.url;
        if (this._serverPromise) return this._serverPromise;
        const listenOn = (port) => new Promise((resolve, reject) => {
            const server = createServer(async (req, res) => {
                try { await this._route(req, res); }
                catch (e) { res.statusCode = 500; res.end(String(e?.message || e)); }
            });
            const onErr = (e) => { server.removeListener("listening", onOk); reject(e); };
            const onOk = () => {
                server.removeListener("error", onErr);
                this._server = server;
                const p = server.address().port;
                this.url = `http://127.0.0.1:${p}/`;
                writePreferredPort(p);
                resolve(this.url);
            };
            server.once("error", onErr);
            server.listen(port, "127.0.0.1", onOk);
        });
        const preferred = readPreferredPort();
        this._serverPromise = (preferred ? listenOn(preferred).catch(() => listenOn(0)) : listenOn(0))
            .catch((e) => { this._serverPromise = null; throw e; });
        return this._serverPromise;
    }

    async _route(req, res) {
        const u = new URL(req.url, "http://x");
        if (!isLocalRequest(req)) {
            res.statusCode = 403;
            res.end("origem não permitida");
            return;
        }
        if (req.method === "GET" && u.pathname === "/") {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(PAGE_HTML);
            return;
        }
        if (req.method === "GET" && u.pathname === "/api/data") {
            const snap = await this.snapshot();
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(snap));
            return;
        }
        if (req.method === "GET" && u.pathname === "/api/search") {
            const out = await this.search(u.searchParams.get("q") || "");
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(out));
            return;
        }
        if (req.method === "POST" && u.pathname === "/api/setup") {
            const out = await this.provision();
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(out));
            return;
        }
        if (req.method === "POST" && u.pathname === "/api/recall") {
            let body = "";
            await new Promise((resolve) => { req.on("data", (c) => { body += c; }); req.on("end", resolve); });
            let parsed = {};
            try { parsed = JSON.parse(body || "{}"); } catch { parsed = {}; }
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(saveRecallEnabled(parsed && parsed.enabled)));
            return;
        }
        if (req.method === "GET" && u.pathname === "/api/config") {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(this.getServerConfig()));
            return;
        }
        if (req.method === "POST" && u.pathname === "/api/config") {
            let body = "";
            await new Promise((resolve) => { req.on("data", (c) => { body += c; }); req.on("end", resolve); });
            // Body vazio → remover (clear). Body NÃO-vazio mas inválido → erro EXPLÍCITO (NÃO limpa a config
            // por engano — hardening do review, invariante #8). Só { } ou vazio removem intencionalmente.
            const trimmed = String(body || "").trim();
            let out;
            if (trimmed === "") {
                out = await this.saveServerConfig(undefined);
            } else {
                let parsed, bad = false;
                try { parsed = JSON.parse(trimmed); } catch { bad = true; }
                const removal = !bad && parsed && typeof parsed === "object" && !Array.isArray(parsed) && (!Object.keys(parsed).length || parsed.url === "");
                const save = !bad && parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.url === "string" && parsed.url !== "";
                if (!removal && !save) {
                    out = { ok: false, error: "corpo inválido — envie JSON { url } ou { } para remover." };
                } else {
                    out = await this.saveServerConfig(parsed.url);
                }
            }
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(out));
            return;
        }
        res.statusCode = 404;
        res.end("not found");
    }
}

// ── Página (assinatura visual: a ESCADA DE ESCOPO — o resolver é literalmente uma escada) ──────────
// Tokens do preset "painel-escuro" do Smart Design: azul = marca/comando, verde = saudável, âmbar = frágil/degradado,
// vermelho = offline. Tipografia mono-forward (memória = registros).
const PAGE_HTML = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Memory</title>
<style>
  :root{
    color-scheme:dark;
    --color-bg:#0f1115; --color-surface:#171a21; --color-surface-alt:#1f232c; --color-text:#e8eaf0; --color-text-muted:#a3a9b8;
    --color-accent:#6ea8ff; --color-on-accent:#0a1224; --color-border:#2c313c; --color-danger:#ff7b7b; --color-success:#5fd38d; --color-warning:#f5c451;
    --font-mono:'Cascadia Mono',Consolas,monospace;
    --font-size-sm:12px; --font-size-md:14px; --font-size-lg:17px; --font-size-xl:22px;
    --font-weight-regular:400; --font-weight-semibold:600; --font-weight-bold:700;
    --line-height-normal:1.5;
    --space-xs:3px; --space-sm:7px; --space-md:10px; --space-lg:14px; --space-xl:20px; --space-xxl:27px;
    --radius-sm:4px; --radius-md:6px; --radius-lg:10px;
    --motion-duration-fast:0.12s;
  }
  *{box-sizing:border-box}
  body{margin:0;padding:0;background:var(--color-bg);color:var(--color-text);font-family:var(--font-mono);font-size:var(--font-size-md);line-height:var(--line-height-normal)}
  .wrap{padding:var(--space-lg) var(--space-lg) var(--space-xxl);max-width:640px;margin:0 auto}
  header{display:flex;align-items:center;gap:var(--space-md);margin-bottom:var(--space-lg)}
  .brand{font-weight:var(--font-weight-bold);font-size:var(--font-size-md)}
  .brand b{color:var(--color-accent)}
  .pill{margin-left:auto;display:inline-flex;align-items:center;gap:var(--space-sm);padding:var(--space-xs) var(--space-md);border-radius:var(--radius-lg);border:1px solid var(--color-border);font-size:var(--font-size-sm);font-weight:var(--font-weight-semibold);text-transform:uppercase}
  .dot{width:8px;height:8px;border-radius:50%;background:var(--color-text-muted)}
  .pill.on{border-color:var(--color-success);color:var(--color-success)} .pill.on .dot{background:var(--color-success)}
  .pill.deg{border-color:var(--color-warning);color:var(--color-warning)} .pill.deg .dot{background:var(--color-warning)}
  .pill.off{border-color:var(--color-danger);color:var(--color-danger)} .pill.off .dot{background:var(--color-danger)}
  .meta{color:var(--color-text-muted);font-size:var(--font-size-sm);margin:calc(-1 * var(--space-sm)) 0 var(--space-lg)}
  .card{background:var(--color-surface);border:1px solid var(--color-border);border-radius:var(--radius-lg);padding:var(--space-lg);margin-bottom:var(--space-lg)}
  .card h2{margin:0 0 var(--space-md);font-size:var(--font-size-sm);font-weight:var(--font-weight-bold);text-transform:uppercase;color:var(--color-text-muted)}
  .pid{color:var(--color-accent);font-weight:var(--font-weight-semibold);word-break:break-all}
  .ladder{display:flex;flex-direction:column;gap:var(--space-xs);margin-top:var(--space-xs)}
  .rung{display:flex;align-items:center;gap:var(--space-md);padding:var(--space-sm);border-radius:var(--radius-md);border:1px solid transparent;color:var(--color-text-muted)}
  .rung .rk{width:84px;flex:0 0 auto;font-size:var(--font-size-sm);text-transform:uppercase}
  .rung .rd{font-size:var(--font-size-sm);color:var(--color-text-muted)}
  .rung.past{opacity:.6;text-decoration:line-through}
  .rung.active{background:var(--color-surface-alt);border-color:var(--color-border);color:var(--color-text)}
  .rung.active .rk{color:var(--color-accent)} .rung.active .rd{color:var(--color-text-muted)}
  .rung .mark{margin-left:auto;font-size:var(--font-size-sm);color:var(--color-success)}
  .warn{margin-top:var(--space-md);background:color-mix(in srgb,var(--color-warning) 12%,var(--color-surface));border:1px solid var(--color-warning);border-radius:var(--radius-lg);padding:var(--space-md);color:var(--color-text);font-size:var(--font-size-sm)}
  .warn b{color:var(--color-warning)}
  .banner{margin:var(--space-lg) 0 var(--space-xs);border-radius:var(--radius-lg);padding:var(--space-md);font-size:var(--font-size-sm);line-height:var(--line-height-normal)}
  .banner.off{background:color-mix(in srgb,var(--color-danger) 14%,var(--color-surface));border:1px solid var(--color-danger);color:var(--color-text)}
  .banner.off b{color:var(--color-danger)}
  .banner code{background:var(--color-surface-alt);padding:var(--space-xs);border-radius:var(--radius-sm)}
  details{margin-top:var(--space-md)} summary{cursor:pointer;color:var(--color-accent);font-size:var(--font-size-sm)}
  pre{background:var(--color-surface-alt);border:1px solid var(--color-border);border-radius:var(--radius-md);padding:var(--space-md);overflow:auto;font-size:var(--font-size-sm);color:var(--color-text);margin:var(--space-md) 0 0}
  .grid{display:grid;grid-template-columns:repeat(3,1fr);gap:var(--space-md)}
  .stat{padding:var(--space-md);text-align:center;border-left:1px solid var(--color-border)} .stat:first-child{border-left:0}
  .stat .n{font-size:var(--font-size-xl);font-weight:var(--font-weight-bold);color:var(--color-text)} .stat .l{font-size:var(--font-size-sm);color:var(--color-text-muted);text-transform:uppercase;margin-top:var(--space-xs)}
  .bar{height:var(--space-sm);border-radius:var(--radius-sm);background:var(--color-surface-alt);border:1px solid var(--color-border);overflow:hidden;margin-top:var(--space-md)}
  .bar>i{display:block;height:100%;background:linear-gradient(90deg,var(--color-accent),var(--color-success))}
  .hint{color:var(--color-text-muted);font-size:var(--font-size-sm);margin-top:var(--space-sm)}
  ul{list-style:none;margin:0;padding:0} li{padding:var(--space-sm) 0;border-top:1px solid var(--color-border);font-size:var(--font-size-sm)}
  li:first-child{border-top:0}
  .id{color:var(--color-text-muted);font-size:var(--font-size-sm)} .tag{display:inline-block;padding:var(--space-xs) var(--space-sm);border-radius:var(--radius-lg);border:1px solid var(--color-border);font-size:var(--font-size-sm);color:var(--color-text-muted);margin-left:var(--space-sm)}
  .tag.active{color:var(--color-success);border-color:var(--color-success)} .tag.candidate{color:var(--color-warning);border-color:var(--color-warning)}
  .empty{color:var(--color-text-muted);font-style:italic;font-size:var(--font-size-sm)}
  .row{display:flex;gap:var(--space-sm);flex-wrap:wrap;align-items:center;margin-top:var(--space-xs)}
  button{cursor:pointer;font-family:var(--font-mono);font-size:var(--font-size-sm);border-radius:var(--radius-md);border:1px solid var(--color-border);background:var(--color-surface-alt);color:var(--color-text);padding:var(--space-sm) var(--space-lg);transition:var(--motion-duration-fast)}
  button:hover{border-color:var(--color-accent);color:var(--color-text)}
  button:focus-visible,input[type=text]:focus-visible{outline:2px solid var(--color-accent);outline-offset:2px}
  button.primary{background:var(--color-accent);border-color:var(--color-accent);color:var(--color-on-accent)} button.primary:hover{border-color:var(--color-text)}
  button:disabled{opacity:.5;cursor:default}
  input[type=text]{flex:1;min-width:140px;font-family:var(--font-mono);font-size:var(--font-size-sm);border-radius:var(--radius-md);border:1px solid var(--color-border);background:var(--color-bg);color:var(--color-text);padding:var(--space-sm) var(--space-md)}
  input[type=text]:focus{border-color:var(--color-accent)}
  .foot{display:flex;align-items:center;gap:var(--space-md);color:var(--color-text-muted);font-size:var(--font-size-sm);margin-top:var(--space-sm)}
  .foot .spin{margin-left:auto}
  a{color:var(--color-accent)}
</style></head>
<body><div class="wrap">
  <header>
    <div class="brand">🧠 copilot-<b>memory</b></div>
    <div id="pill" class="pill"><span class="dot"></span><span id="pillt">…</span></div>
  </header>
  <div id="dmeta" class="meta">verificando o daemon…</div>
  <div id="scopebanner" class="banner" hidden></div>
  <div id="app"><div class="card"><span class="empty">carregando…</span></div></div>
  <div class="foot">
    <button id="refresh">↻ Atualizar</button>
    <span id="setup"></span>
    <span class="spin" id="spin"></span>
  </div>
</div>
<script>
  const $=(id)=>document.getElementById(id);
  const esc=(s)=>String(s==null?'':s).replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
  const RUNGS=[
    ['declared','.memory/project.json (raiz)'],
    ['git-remote','git remote origin'],
    ['none','sem id estável → erro (fail-loud)'],
  ];
  const TEMPLATE=JSON.stringify({version:"1",project:{name:"<nome>",client:"<cliente|opcional>",team:"<time|opcional>"},metadata:{defaults:{project_id:"<owner>/<projeto>"},branches:{"feat/*":{type:"feature"},"fix/*":{type:"bugfix"},"main":{type:"production"}}},user:{identifyBy:"git-email"}},null,2);
  let busy=false;
  let reconnecting=false;

  function ladder(strength){
    const order=RUNGS.map(r=>r[0]); const ai=order.indexOf(strength);
    return '<div class="ladder">'+RUNGS.map(([k,d],i)=>{
      let cls='rung'; if(ai>=0&&i<ai)cls+=' past'; if(k===strength)cls+=' active';
      const mark=(k===strength)?('<span class="mark">◀ '+(k==='none'?'erro':'resolve')+'</span>'):'';
      return '<div class="'+cls+'"><span class="rk">'+k+'</span><span class="rd">'+d+'</span>'+mark+'</div>';
    }).join('')+'</div>';
  }
  function when(ts){ if(!ts)return 'nunca'; try{const d=new Date(ts);const s=Math.round((Date.now()-d)/1000);
    if(s<60)return s+'s atrás'; if(s<3600)return Math.round(s/60)+'min atrás'; if(s<86400)return Math.round(s/3600)+'h atrás'; return Math.round(s/86400)+'d atrás';}catch{return ts;} }

  function setScopeBanner(s){
    const b=$('scopebanner');
    if(!b) return;
    // Escopo NÃO resolvido (sem marcador e sem git remote) = memória DESATIVADA para este projeto,
    // mesmo com o daemon no ar. Mostra no TOPO, independente do card lá embaixo — visibilidade de golpe
    // de vista (canal complementar; o principal é o aviso na resposta da tool, que não depende do painel).
    if(s.scope && s.scope.fragile){
      b.className='banner off'; b.hidden=false;
      b.innerHTML='⛔ <b>Memória do projeto DESATIVADA</b> — sem identificador estável (nem <code>.memory/project.json</code> na raiz, nem <code>git remote</code>). Nada é salvo nem injetado aqui até identificar o projeto: peça ao agente <code>memory_init_project</code> (ou trabalhe num repo com git remote).';
    } else {
      b.hidden=true; b.className='banner'; b.innerHTML='';
    }
  }

  function setPill(s){
    const p=$('pill'),t=$('pillt');
    if(!s.daemon.online){p.className='pill off';t.textContent='offline';}
    else if(s.daemon.status&&/degrad/i.test(s.daemon.status)){p.className='pill deg';t.textContent='degradado';}
    else if(s.scope&&s.scope.fragile){p.className='pill deg';t.textContent='sem escopo';}
    else {p.className='pill on';t.textContent='online';}
    $('dmeta').innerHTML = s.daemon.online
      ? 'daemon '+esc(s.daemon.url)+(s.daemon.version?' · v'+esc(s.daemon.version):'')+(s.daemon.status?' · '+esc(s.daemon.status):'')
      : 'nenhum daemon vivo em ~/.mcp-memory/run';
    // O provisionar/apontar servidor vive na seção "Servidor de memória" (serverCard) — opt-in consentido.
    const su=$('setup'); if(su) su.innerHTML='';
  }

  function scopeCard(s){
    const sc=s.scope;
    let h='<div class="card"><h2>Escopo do projeto</h2>';
    h+='<div class="pid">'+esc(sc.projectId||'(não resolvido)')+'</div>';
    h+=ladder(sc.strength);
    if(sc.fragile){
      h+='<div class="warn"><b>Sem identificador estável.</b> Sem <code>.memory/project.json</code> na raiz nem git remote, a memória <b>não é gravada nem injetada</b> (fail-loud, evita escopo-lixo). Peça ao agente: <code>memory_init_project</code>, ou trabalhe num repo com git remote.';
      h+='<details><summary>modelo do project.json</summary><pre>'+esc(TEMPLATE)+'</pre></details></div>';
    } else if(sc.hasConfig){
      h+='<div class="hint">✓ escopo estável via '+esc(sc.configPath)+'</div>';
    } else {
      h+='<div class="hint">✓ escopo estável ('+esc(sc.strength)+')</div>';
    }
    return h+'</div>';
  }

  function staleCard(s){
    const st=s.staleScope; if(!st) return '';
    let h='<div class="card"><h2>Escopo obsoleto</h2>';
    h+='<div class="warn"><b>'+st.count+(st.capped?'+':'')+' documento(s)</b> ainda sob o escopo antigo:';
    h+='<div style="margin:var(--space-sm) 0"><span class="id">de:&nbsp;&nbsp;</span> '+esc(st.fromId)+'</div>';
    h+='<div style="margin:var(--space-sm) 0"><span class="id">para:</span> <span style="color:var(--color-success)">'+esc(st.toId)+'</span></div>';
    h+='Para movê-los, peça ao agente: <code>memory_migrate_scope</code> (ele previsualiza; só migra com a sua confirmação).';
    if(st.shared) h+='<div style="margin-top:var(--space-md);color:var(--color-warning)">⚠️ O escopo antigo é compartilhado (git) — migrar pode deixar a memória órfã para quem não tem o <code>.memory/project.json</code>.</div>';
    h+='</div>';
    return h+'</div>';
  }

  function docsCard(s){
    let h='<div class="card"><h2>Documentos recentes</h2>';
    if(!s.daemon.online){h+='<span class="empty">daemon offline</span></div>';return h;}
    if(!s.recent.length){h+='<span class="empty">sem documentos neste projeto</span></div>';return h;}
    h+='<ul>'+s.recent.map(d=>'<li>'+esc(d.text)+(d.type?'<span class="tag">'+esc(d.type)+'</span>':'')+'<div class="id">'+esc(d.id)+'</div></li>').join('')+'</ul>';
    return h+'</div>';
  }

  function skillsCard(s){
    const a=s.skills.active,c=s.skills.candidate;
    let h='<div class="card"><h2>Skills do projeto</h2>';
    if(!s.daemon.online){h+='<span class="empty">daemon offline</span></div>';return h;}
    if(!a.length&&!c.length){h+='<span class="empty">nenhuma skill destilada ainda</span></div>';return h;}
    const li=(x,k)=>'<li>'+esc(x.name)+'<span class="tag '+k+'">'+esc(x.status)+'</span><div class="id">'+esc(x.id)+'</div></li>';
    h+='<ul>'+a.map(x=>li(x,'active')).concat(c.map(x=>li(x,'candidate'))).join('')+'</ul>';
    return h+'</div>';
  }

  function searchCard(s){
    let h='<div class="card"><h2>Buscar na memória</h2><div class="row">';
    h+='<input type="text" id="q" placeholder="buscar no projeto…" autocomplete="off"'+(s.daemon.online?'':' disabled')+'/>';
    h+='<button id="go"'+(s.daemon.online?'':' disabled')+'>Buscar</button></div>';
    h+='<div id="results"></div></div>';
    return h;
  }

  function render(s){
    setPill(s);
    setScopeBanner(s);
    $('app').innerHTML = serverCard(s)+scopeCard(s)+staleCard(s)+searchCard(s)+docsCard(s)+skillsCard(s);
    wireServer(s);
    const go=$('go'),q=$('q');
    if(go){ go.onclick=doSearch; }
    if(q){ q.addEventListener('keydown',e=>{if(e.key==='Enter')doSearch();}); }
  }

  // Seção "Servidor de memória": aponta um servidor existente (Testar & Salvar / Remover) OU autoriza
  // provisionar um local. É AQUI que o consentimento de download acontece (opt-in) — nada baixa sozinho.
  function serverCard(s){
    const sv=s.server||{source:'none',configuredUrl:null,online:false,envOverride:false};
    const src=sv.source;
    let badge='', hint='';
    if(src==='configured'){ badge='<span class="pill on"><span class="dot"></span>conectado</span>'; hint='usando o servidor configurado.'; }
    else if(src==='configured-unreachable'){ badge='<span class="pill off"><span class="dot"></span>fora do ar</span>'; hint='o servidor configurado não respondeu — a memória está indisponível até reconectar (nenhum local é baixado no lugar). Para usar um servidor local, clique em Remover primeiro.'; }
    else if(src==='registry'){ badge='<span class="pill on"><span class="dot"></span>local ativo</span>'; hint='usando o servidor local desta máquina.'; }
    else { badge='<span class="pill off"><span class="dot"></span>desativada</span>'; hint='nenhum servidor configurado nem rodando. Aponte o seu servidor OU autorize baixar um local — nada é baixado sem você autorizar.'; }
    let h='<div class="card"><h2>Servidor de memória '+badge+'</h2>';
    h+='<div class="meta" style="margin-bottom:var(--space-md)">'+esc(hint)+'</div>';
    h+='<div class="row"><input type="text" id="srvurl" placeholder="http://host:porta do seu servidor" autocomplete="off" value="'+esc(sv.configuredUrl||'')+'"'+(sv.envOverride?' disabled':'')+'/>';
    h+='<button id="srvsave"'+(sv.envOverride?' disabled':'')+'>Testar &amp; Salvar</button>';
    if(sv.configuredUrl&&!sv.envOverride) h+='<button id="srvclear">Remover</button>';
    h+='</div>';
    if(sv.envOverride) h+='<div class="meta" style="margin-top:var(--space-sm)">URL definida por variável de ambiente (COPILOT_MEMORY_DAEMON_URL) — edite por lá.</div>';
    h+='<div id="srvmsg" class="meta" style="margin-top:var(--space-md)"></div>';
    const rc=s.recall||{enabled:true,envOverride:false};
    h+='<div class="row" style="margin-top:var(--space-md)"><label class="meta"><input type="checkbox" id="recalltoggle"'+(rc.enabled?' checked':'')+(rc.envOverride?' disabled':'')+'/> Recall automático nos prompts</label></div>';
    if(rc.envOverride) h+='<div class="meta">Desligado pela variável COPILOT_MEMORY_DISABLE — edite por lá.</div>';
    // Autorização de download (opt-in): só quando NÃO há URL configurada travando o resolve (Finding 1:
    // em 'configured-unreachable' o resolve faz short-circuit na URL e o local subiria invisível).
    if((src==='none'||src==='registry-dead')&&s.canProvision){
      h+='<div style="margin-top:var(--space-md)"><button class="primary" id="srvprov">⬇ Autorizar baixar servidor local</button></div>';
    }
    h+='</div>';
    return h;
  }
  function wireServer(s){
    const save=$('srvsave'); if(save) save.onclick=srvSave;
    const clr=$('srvclear'); if(clr) clr.onclick=srvClear;
    const prov=$('srvprov'); if(prov) prov.onclick=doProvision;
    const inp=$('srvurl'); if(inp) inp.addEventListener('keydown',e=>{if(e.key==='Enter')srvSave();});
    const rt=$('recalltoggle'); if(rt) rt.onchange=()=>recallSave(rt.checked);
  }
  async function recallSave(enabled){
    const msg=$('srvmsg');
    try{
      const r=await fetch('/api/recall',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled})});
      const j=await r.json();
      if(msg)msg.textContent=j.ok?(enabled?'✅ recall automático ligado':'⏸ recall automático desligado'):'❌ '+(j.error||'falha ao salvar');
    }catch(e){ if(msg)msg.textContent='❌ '+e.message; }
  }
  async function srvSave(){
    const inp=$('srvurl'),msg=$('srvmsg'); if(!inp||busy)return;
    const url=inp.value.trim(); busy=true; if(msg)msg.textContent='⏳ testando…';
    try{
      const r=await fetch('/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url})});
      const j=await r.json();
      if(j.ok===false){ if(msg)msg.textContent='❌ '+(j.error||'URL inválida'); busy=false; return; }
      if(j.removed){ if(msg)msg.textContent='✔ removido'; }
      else if(j.status==='ok'){ if(msg)msg.textContent='✅ conectado e salvo'; }
      else { if(msg)msg.textContent='⚠ '+(j.message||'salvo, mas sem resposta'); }
    }catch(e){ if(msg)msg.textContent='❌ '+e.message; }
    setTimeout(()=>{ busy=false; load(); }, 1200);
  }
  async function srvClear(){
    const msg=$('srvmsg'); if(busy)return; busy=true; if(msg)msg.textContent='⏳ removendo…';
    try{ await fetch('/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({})}); }catch(e){}
    setTimeout(()=>{ busy=false; load(); }, 900);
  }

  async function load(){
    try{ const r=await fetch('/api/data'); const s=await r.json(); render(s); reconnecting=false; }
    catch(e){
      // Servidor reiniciou (reload da extensão)? A porta é estável, então o próximo poll costuma
      // reconectar sozinho. Mostra um estado calmo em vez de um erro cru, sem apagar o cabeçalho.
      reconnecting=true;
      $('app').innerHTML='<div class="card"><span class="empty">reconectando ao painel…</span></div>';
      $('pill').className='pill'; $('pillt').textContent='…';
      $('dmeta').textContent='o servidor do painel reiniciou — reconectando…';
    }
  }
  async function doSearch(){
    const q=$('q'); if(!q||!q.value.trim())return; const box=$('results');
    box.innerHTML='<div class="hint">buscando…</div>';
    try{
      const r=await fetch('/api/search?q='+encodeURIComponent(q.value.trim())); const j=await r.json();
      if(j.error){box.innerHTML='<div class="hint">'+esc(j.error)+'</div>';return;}
      if(!j.results||!j.results.length){box.innerHTML='<div class="empty">nada encontrado</div>';return;}
      box.innerHTML='<ul>'+j.results.map(x=>'<li>'+esc(x.text)+'<div class="id">'+esc(x.id)+' · score '+(x.score!=null?Number(x.score).toFixed(2):'—')+'</div></li>').join('')+'</ul>';
    }catch(e){ box.innerHTML='<div class="hint">erro: '+esc(e.message)+'</div>'; }
  }
  async function doProvision(){
    const b=$('srvprov'),msg=$('srvmsg'); if(busy)return; busy=true; if(b){b.disabled=true;b.textContent='⏳ provisionando…';}
    if(msg)msg.textContent='⏳ baixando e subindo o servidor local…';
    try{ await fetch('/api/setup',{method:'POST'}); }catch(e){}
    setTimeout(()=>{ busy=false; load(); }, 2500);
  }
  $('refresh').onclick=()=>load();
  load(); setInterval(()=>{ if(!busy && !(document.activeElement && document.activeElement.tagName==='INPUT')) load(); }, 5000);
</script>
</body></html>`;
