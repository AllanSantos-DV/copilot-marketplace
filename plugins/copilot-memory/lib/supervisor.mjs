/**
 * Supervisão por evento do servidor de memória: quando o disjuntor abre por falha de conexão, pede UM reinício
 * pelo lançador de autostart do SO e deixa o aviso para o próximo onSessionStart. Sem timer e sem consulta
 * periódica de saúde: o único gatilho é o evento de abertura do disjuntor.
 * @module supervisor
 */
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stateDir } from "./paths.mjs";

/**
 * Falha de conexão: o servidor não respondeu (recusou ou caiu). Resposta HTTP e estouro de prazo provam que o
 * processo está vivo, e o lançador idempotente reusaria esse mesmo processo.
 * @param {unknown} err
 * @returns {boolean}
 * Technical doc: docs/scope/technical/lib.md#lib/supervisor.mjs::isConnectionFailure
 */
export function isConnectionFailure(err) {
    if (!err || err.config === true) return false;
    const code = String(err.cause?.code || err.code || "");
    if (/^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET)$/.test(code)) return true;
    return /fetch failed|servidor local não responde|socket hang up|other side closed/i.test(String(err.message || ""));
}

/**
 * Endereço que aponta para a própria máquina: um servidor configurado assim também é o daemon local.
 * @param {string|undefined} url
 * @returns {boolean}
 * Technical doc: docs/scope/technical/lib.md#lib/supervisor.mjs::isLoopbackUrl
 */
export function isLoopbackUrl(url) {
    try { return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname); } catch { return false; }
}

/** Lançador idempotente do servidor: reusa o daemon vivo ou sobe o jar mais novo. */
export function launcherPath() {
    const override = process.env.COPILOT_MEMORY_LAUNCHER;
    if (override && override.trim()) return override.trim();
    const name = process.platform === "win32" ? "mcp-memory-daemon.cmd" : "mcp-memory-daemon.sh";
    return join(homedir(), ".mcp-memory", "bin", name);
}

const CLOCK_SKEW_MS = 60 * 1000;
const RESTART_WINDOW_MS = 5 * 60 * 1000;
const requestFile = () => join(stateDir(), "restart-request.json");
const lockFile = () => join(stateDir(), "restart-lock.json");

const claimFile = () => lockFile() + ".claim";

/**
 * Idade de um arquivo de controle: o instante gravado nele, ou o mtime quando ainda está sem conteúdo. Instante no futuro vale como vencido.
 * Technical doc: docs/scope/technical/lib.md#lib/supervisor.mjs::ageOf
 */
function ageOf(path, nowMs) {
    let age;
    try { age = nowMs - JSON.parse(readFileSync(path, "utf8")).at; } catch { /* sem conteúdo legível: vale o mtime */ }
    if (!Number.isFinite(age)) { try { age = nowMs - statSync(path).mtimeMs; } catch { return Infinity; } }
    return age < -CLOCK_SKEW_MS ? Infinity : Math.max(age, 0);
}

/** Idade do lock: o instante gravado nele, ou o mtime quando outra sessão acabou de criá-lo e ainda não escreveu. */
function lockAgeMs(nowMs) {
    return ageOf(lockFile(), nowMs);
}

/**
 * Só uma sessão por vez renova um lock vencido: ela cria o claim de forma exclusiva, remove o lock vencido e o recria.
 * Depois do claim a idade do lock é conferida de novo: se outra sessão já o renovou, o claim é devolvido e nada é removido.
 * Um claim abandonado (sessão morta no meio) vence junto com a janela.
 * @param {() => Date} now
 * @returns {boolean} true se esta sessão pode recriar o lock
 * Technical doc: docs/scope/technical/lib.md#lib/supervisor.mjs::claimExpiredLock
 */
function claimExpiredLock(now) {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            writeFileSync(claimFile(), "", { flag: "wx" });
            if (lockAgeMs(now().getTime()) < RESTART_WINDOW_MS) {
                rmSync(claimFile(), { force: true });
                return false;
            }
            rmSync(lockFile(), { force: true });
            return true;
        } catch (e) {
            if (e.code !== "EEXIST") throw e;
            if (ageOf(claimFile(), now().getTime()) < RESTART_WINDOW_MS) return false;
            rmSync(claimFile(), { force: true });
        }
    }
    return false;
}

/**
 * Cria o lock de forma exclusiva: de várias sessões simultâneas só uma o obtém e roda o lançador, uma vez por janela.
 * Um lock vencido é removido e disputado de novo na mesma criação exclusiva.
 * @param {() => Date} now
 * @returns {boolean} true se esta sessão obteve o lock
 * Technical doc: docs/scope/technical/lib.md#lib/supervisor.mjs::acquireRestartLock
 */
function acquireRestartLock(now) {
    mkdirSync(stateDir(), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            writeFileSync(lockFile(), JSON.stringify({ at: now().getTime() }), { encoding: "utf8", flag: "wx" });
            rmSync(claimFile(), { force: true });
            return true;
        } catch (e) {
            if (e.code !== "EEXIST") throw e;
            if (lockAgeMs(now().getTime()) < RESTART_WINDOW_MS) return false;
            if (!claimExpiredLock(now)) return false;
        }
    }
    return false;
}

function writeRequest(record) {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(requestFile(), JSON.stringify(record), "utf8");
}

function describe(record) {
    if (record.requested) {
        return `🔁 REINÍCIO DO SERVIDOR PEDIDO — o recall falhou por conexão (${record.cause}); o plugin pediu UM reinício pelo lançador do SO (${record.launcher}) em ${record.at}. Se o recall não voltar, \`memory_doctor\` mostra o diagnóstico.`;
    }
    return `⚠️ SERVIDOR DE MEMÓRIA FORA DO AR — o recall falhou por conexão (${record.cause}) e não foi possível pedir o reinício: ${record.reason}. AVISE O USUÁRIO; \`memory_doctor\` mostra o diagnóstico.`;
}

/**
 * @param {{spawn?: typeof nodeSpawn, exists?: (p: string) => boolean, launcher?: string, platform?: string, now?: () => Date, isLocal?: () => boolean}} [deps] isLocal diz se o servidor em uso é o local; um servidor remoto configurado nunca aciona o lançador local
 * @returns {{onBreakerOpen: (err: unknown) => void, consumeNote: () => string|null}}
 */
export function createSupervisor({ spawn = nodeSpawn, exists = existsSync, launcher, platform = process.platform, now = () => new Date(), isLocal = () => true } = {}) {
    function run(path) {
        const [cmd, args] = platform === "win32" ? [process.env.ComSpec || "cmd.exe", ["/c", path]] : [path, []];
        const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
        const failed = (reason) => writeRequest({ requested: false, cause: "conexão", launcher: path, reason, at: now().toISOString() });
        child.once("error", (e) => failed(String(e?.message || e)));
        child.once("exit", (code) => { if (code) failed(`o lançador saiu com código ${code}`); });
        child.unref();
    }

    return {
        onBreakerOpen(err) {
            if (!isConnectionFailure(err) || !isLocal()) return;
            const path = launcher || launcherPath();
            const base = { cause: String(err?.message || err), launcher: path, at: now().toISOString() };
            try {
                if (!exists(path)) return writeRequest({ ...base, requested: false, reason: `lançador do servidor ausente (${path})` });
                if (!acquireRestartLock(now)) return;
                run(path);
                writeRequest({ ...base, requested: true });
            } catch (e) {
                writeRequest({ ...base, requested: false, reason: String(e?.message || e) });
            }
        },
        consumeNote() {
            let record;
            try { record = JSON.parse(readFileSync(requestFile(), "utf8")); } catch { return null; }
            try { rmSync(requestFile(), { force: true }); } catch { /* o aviso já foi lido; o arquivo some no próximo consumo */ }
            return describe(record);
        },
    };
}
