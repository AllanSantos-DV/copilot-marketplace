// Discovery CLIENTE-PURO do daemon único de memória (native-java).
// Lê o registry auto-anunciado ~/.mcp-memory/run/daemon.json, faz health-check e reusa a URL.
// Só descobre o daemon; o reinício por falha de conexão é pedido em supervisor.mjs, pelo lançador de autostart do SO.
// Espelha DaemonRegistryPath.java:49-69, DaemonInfo.java:22-36 e HttpHealthChecker.java:36-43,
// mas só a parte read+health (sem spawn).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { configuredDaemonUrl } from "./daemonConfig.mjs";

// run-dir: env MCP_RUN_DIR → ~/.mcp-memory/run/ (o plugin não precisa da system property da JVM).
export function resolveRunDir() {
    const env = process.env.MCP_RUN_DIR;
    if (env && env.trim()) return env.trim();
    return join(homedir(), ".mcp-memory", "run");
}

// Leitura TOLERANTE do registry: ausente/vazio/corrompido → null (nunca lança).
// Só precisamos de `url`; campos desconhecidos são ignorados (forward-compat, schemaVersion).
export function readRegistry(runDir = resolveRunDir()) {
    try {
        const raw = readFileSync(join(runDir, "daemon.json"), "utf8");
        if (!raw || !raw.trim()) return null;
        const info = JSON.parse(raw);
        if (info && typeof info.url === "string" && info.url) return info;
        return null;
    } catch {
        return null;
    }
}

const DEAD_HEALTH = { alive: false, features: null, version: null, status: null, degraded: [] };

/**
 * Nomes dos componentes do /health com status "degraded". O servidor reporta "healthy" no geral mesmo com um
 * componente (ex.: rerank) degradado: só o status por componente mostra o problema.
 * @param {Record<string, unknown>} body corpo do /health
 * @returns {string[]}
 * Technical doc: docs/scope/technical/lib.md#lib/daemon.mjs::degradedComponents
 */
function degradedComponents(body) {
    return Object.entries(body)
        .filter(([, v]) => v && typeof v === "object" && !Array.isArray(v) && v.status === "degraded")
        .map(([k]) => k);
}

/**
 * Health-check detalhado: GET {url}/health. Vivo = 200 (healthy) OU 503 (degraded). Além do bool, devolve a
 * versão, o status geral, os componentes degradados e `features` (ex.: { ingestion: bool }, native-java
 * ≥2.33.0), que o consumidor usa para decidir capacidades e se cura do próprio lado. Nunca lança.
 * @param {string} url base do daemon
 * @param {number} [timeoutMs]
 * @returns {Promise<{alive: boolean, features: object|null, version: string|null, status: string|null, degraded: string[]}>}
 * Technical doc: docs/scope/technical/lib.md#lib/daemon.mjs::healthDetail
 */
export async function healthDetail(url, timeoutMs = 2000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(String(url).replace(/\/+$/, "") + "/health", { signal: ctrl.signal });
        if (res.status !== 200 && res.status !== 503) return { ...DEAD_HEALTH };
        let body = null;
        try { body = await res.json(); } catch { /* body não-JSON: servidor antigo */ }
        const obj = body && typeof body === "object" ? body : {};
        return {
            alive: true,
            features: obj.features || null,
            version: typeof obj.version === "string" && obj.version ? obj.version : null,
            status: typeof obj.status === "string" ? obj.status : null,
            degraded: degradedComponents(obj),
        };
    } catch {
        return { ...DEAD_HEALTH };
    } finally {
        clearTimeout(t);
    }
}

// Health-check simples (backward-compat): só o bool de vivo. Nunca lança.
export async function health(url, timeoutMs = 2000) {
    return (await healthDetail(url, timeoutMs)).alive;
}

/**
 * Resolvedor RICO da escada (etapa 0 configurada → registry local → none) com estado EXPLÍCITO, para o
 * consentimento opt-in distinguir "sem config" de "configurada mas fora do ar". Deps injetáveis em `opts`.
 * FAIL-LOUD: URL configurada INALCANÇÁVEL NÃO cai pro registry local (respeita a intenção de quem apontou
 * um servidor). A versão e os componentes degradados vêm do /health; o registry só serve de reserva da versão.
 * @param {object} [opts]
 * @returns {Promise<{info: object|null, source: string, configuredUrl?: string}>} nunca lança
 * Technical doc: docs/scope/technical/lib.md#lib/daemon.mjs::resolveDaemon
 */
export async function resolveDaemon(opts = {}) {
    const _readConfig = opts._readConfig;                      // undefined → configuredDaemonUrl usa o default
    const _readRegistry = opts._readRegistry || readRegistry;
    const _health = opts._health || healthDetail;              // contrato: retorna bool (legado) OU {alive,features}
    const _env = opts._env || process.env;

    // Normaliza o retorno de _health (bool legado OU {alive,features}) → { alive, features }.
    const check = async (url, ms) => {
        const r = await _health(url, ms);
        if (r && typeof r === "object") return r;               // {alive,features} (healthDetail real)
        return { alive: !!r, features: null };                  // bool legado (testes/mocks antigos)
    };
    const liveInfo = (hd, base) => ({ ...base, features: hd.features, version: hd.version ?? base.version ?? null, degraded: hd.degraded || [] });

    // etapa 0 — URL CONFIGURADA (env > config.json), já validada/normalizada.
    const configured = _readConfig ? configuredDaemonUrl(_env, _readConfig) : configuredDaemonUrl(_env);
    if (configured) {
        const hd = await check(configured, 5000);               // timeout maior p/ WAN/VPN
        if (hd.alive) return { info: liveInfo(hd, { url: configured, source: "configured" }), source: "configured", configuredUrl: configured };
        return { info: null, source: "configured-unreachable", configuredUrl: configured };
    }

    // etapa 1 — registry local (auto-anúncio do daemon nesta máquina).
    const reg = _readRegistry();
    if (reg && reg.url) {
        const hd = await check(reg.url, 2000);
        if (hd.alive) return { info: liveInfo(hd, { ...reg, source: "registry" }), source: "registry" };
        return { info: null, source: "registry-dead" };
    }

    // etapa 2 — nada configurado nem registrado.
    return { info: null, source: "none" };
}

// Cliente-puro: DaemonInfo | null (backward-compat p/ os consumidores existentes). Delega ao resolvedor.
export async function discover() {
    return (await resolveDaemon()).info;
}
