// canvas-sync/boot.mjs — bootstrap mínimo embutido em CADA plugin da vitrine.
// No SessionStart: garante o canvas-sync (baixa se faltar, atualiza quando a vitrine
// publica o conteúdo que o pin desta release aponta) e o aciona. Assim o usuário só escolhe o plugin —
// o sync vem/atualiza sozinho e espelha quem é canvas. Self-contained, nunca lança.
// Nada baixado ou em cache é executado sem bater com o sha256 de sync.pin.json, enviado com a release.

import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync, appendFileSync, renameSync, rmSync } from "node:fs";
import { join, sep, dirname } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url)); // pasta do plugin (p/ semear a lib bundled do ask-bridge)

export const DEFAULT_RAW_URL =
    "https://raw.githubusercontent.com/AllanSantos-DV/copilot-marketplace/main/plugins/canvas-sync/sync.mjs";
const FAIL_BACKOFF_MS = 10 * 60 * 1000; // após falha de download não paga o prazo a cada sessão
const FETCH_TIMEOUT_MS = 6000;
const FETCH_ATTEMPTS = 2;
const RETRY_BACKOFF_MS = 500;
const PIN_FILE = "sync.pin.json";

/**
 * @param {Buffer|Uint8Array} bytes
 * @returns {string} sha256 em hexadecimal
 */
export function sha256Hex(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Lê o pin de integridade enviado com a release, ao lado deste arquivo.
 * @param {string} [dir]
 * @returns {{sha256: string, version?: string}|null} null se ausente ou inválido
 */
export function readPin(dir = dirname(fileURLToPath(import.meta.url))) {
    try {
        const pin = JSON.parse(readFileSync(join(dir, PIN_FILE), "utf8"));
        return pin && /^[0-9a-f]{64}$/.test(String(pin.sha256)) ? pin : null;
    } catch {
        return null;
    }
}

export function resolveCopilotHome() {
    const r = process.env.COPILOT_PLUGIN_ROOT || process.env.PLUGIN_ROOT || process.env.CLAUDE_PLUGIN_ROOT || "";
    const marker = sep + "installed-plugins" + sep;
    const i = r.indexOf(marker);
    if (i > 0) return r.slice(0, i);
    if (process.env.COPILOT_HOME) return process.env.COPILOT_HOME;
    return join(homedir(), ".copilot");
}

// Lê `export const CANVAS_SYNC_VERSION = "x.y.z"` de um texto de sync.mjs.
export function extractVersion(text) {
    const m = /CANVAS_SYNC_VERSION\s*=\s*["']([^"']+)["']/.exec(String(text || ""));
    return m ? m[1] : null;
}

/**
 * Grava em arquivo temporário vizinho e renomeia por cima: um boot paralelo nunca lê o arquivo pela metade.
 * @param {string} path
 * @param {string | Buffer} data
 * @param {{write?: typeof writeFileSync, rename?: typeof renameSync}} [io]
 */
export function writeFileAtomic(path, data, { write = writeFileSync, rename = renameSync } = {}) {
    const tmp = `${path}.${process.pid}.tmp`;
    try {
        write(tmp, data);
        rename(tmp, path);
    } catch (e) {
        rmSync(tmp, { force: true });
        throw e;
    }
}

// true se a > b (semver-ish, componente a componente).
export function isNewer(a, b) {
    const pa = String(a || "0").split(".").map((x) => parseInt(x, 10) || 0);
    const pb = String(b || "0").split(".").map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] || 0, y = pb[i] || 0;
        if (x !== y) return x > y;
    }
    return false;
}

// canvas-sync instalado como PLUGIN (gerenciado pelo plugin system) — fonte usada
// só quando não há cache.
function locateInstalled(home) {
    const installedRoot = join(home, "installed-plugins");
    if (!existsSync(installedRoot)) return null;
    for (const mp of readdirSync(installedRoot, { withFileTypes: true })) {
        if (!mp.isDirectory()) continue;
        const p = join(installedRoot, mp.name, "canvas-sync", "sync.mjs");
        if (existsSync(p)) return p;
    }
    return null;
}

// Compat p/ testes: cache tem prioridade, depois installed-plugins.
export function locateSync(home) {
    const cache = join(home, "canvas-sync", "sync.mjs");
    if (existsSync(cache)) return cache;
    return locateInstalled(home);
}

/**
 * Uma tentativa de download com prazo; devolve os bytes crus.
 * @param {string} url
 * @param {Function} fetchImpl
 * @param {number} timeoutMs
 * @returns {Promise<Buffer>}
 */
async function fetchOnce(url, fetchImpl, timeoutMs) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetchImpl(url, { signal: ctrl.signal });
        if (!res || !res.ok) throw new Error("HTTP " + (res && res.status));
        const bytes = typeof res.arrayBuffer === "function" ? Buffer.from(await res.arrayBuffer()) : Buffer.from(await res.text(), "utf8");
        if (bytes.length < 50) throw new Error("conteúdo vazio/curto");
        return bytes;
    } finally { clearTimeout(t); }
}

/**
 * Baixa com tentativas limitadas. Os bytes são hasheados como vieram: res.text() descartaria um BOM e o hash
 * não bateria com o pin.
 * @param {string} url
 * @param {Function} fetchImpl
 * @param {{timeoutMs: number, attempts: number, sleepImpl: Function}} opts
 * @returns {Promise<Buffer>}
 */
async function fetchBytes(url, fetchImpl, { timeoutMs, attempts, sleepImpl }) {
    let last;
    for (let i = 0; i < attempts; i++) {
        try { return await fetchOnce(url, fetchImpl, timeoutMs); } catch (e) {
            last = e;
            if (i < attempts - 1) await sleepImpl(RETRY_BACKOFF_MS);
        }
    }
    throw last;
}

function readMeta(metaPath) {
    try { return JSON.parse(readFileSync(metaPath, "utf8")); } catch { return {}; }
}

/**
 * Garante o canvas-sync e o aciona. Só executa um sync cujo sha256 bate com o pin; um download que não bate é
 * recusado e reportado em integridade. Deps injetáveis (fetch/import/now/pin). Nunca lança.
 * @param {object} [deps]
 * @returns {Promise<object>} relatório do boot
 */
export async function bootstrap({
    home = resolveCopilotHome(),
    rawUrl = DEFAULT_RAW_URL,
    fetchImpl = globalThis.fetch,
    importImpl = (href) => import(href),
    now = () => Date.now(),
    pin = readPin(),
    fetchTimeoutMs = FETCH_TIMEOUT_MS,
    sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
    failBackoffMs = FAIL_BACKOFF_MS,
} = {}) {
    const report = { home, downloaded: false, updated: false, ran: false, syncPath: null, version: null, error: null, updateCheckError: null, integrityError: null, autoUpdate: process.env.CANVAS_SYNC_AUTOUPDATE !== "0" };
    const matchesPin = (bytes) => Boolean(pin) && sha256Hex(bytes) === pin.sha256;
    const mismatch = (bytes) => `o canvas-sync recebido tem sha256 ${sha256Hex(bytes).slice(0, 12)}…, diferente do pin ${pin.sha256.slice(0, 12)}… enviado com este plugin`;
    try {
        const cacheDir = join(home, "canvas-sync");
        const cachePath = join(cacheDir, "sync.mjs");
        const metaPath = join(cacheDir, "installed.json");
        const download = () => fetchBytes(rawUrl, fetchImpl, { timeoutMs: fetchTimeoutMs, attempts: FETCH_ATTEMPTS, sleepImpl });
        let syncPath = null;

        if (existsSync(cachePath)) {
            const meta = readMeta(metaPath);
            const cacheTrusted = matchesPin(readFileSync(cachePath));
            const backedOff = Boolean(meta.failedAt) && now() - meta.failedAt < failBackoffMs;
            let trusted = cacheTrusted;
            if (report.autoUpdate && !backedOff && !cacheTrusted) {
                try {
                    if (!pin) throw new Error(`sem ${PIN_FILE} na release: o canvas-sync não é baixado`);
                    const bytes = await download();
                    const text = bytes.toString("utf8");
                    if (!matchesPin(bytes)) {
                        report.integrityError = mismatch(bytes);
                        writeFileAtomic(metaPath, JSON.stringify({ ...meta, failedAt: now() }));
                    } else {
                        const remoteVer = extractVersion(text);
                        writeFileAtomic(cachePath, bytes);
                        report.updated = true;
                        report.version = remoteVer;
                        trusted = true;
                        writeFileAtomic(metaPath, JSON.stringify({ version: remoteVer, checkedAt: now() }));
                    }
                } catch (e) {
                    report.updateCheckError = String(e?.message || e);
                    writeFileAtomic(metaPath, JSON.stringify({ ...meta, failedAt: now() }));
                }
            } else {
                report.version = meta.version || null;
            }
            if (trusted) {
                syncPath = cachePath;
            } else {
                report.error = pin
                    ? "verificação de integridade: o canvas-sync em cache não bate com o pin desta versão do plugin e não pôde ser corrigido; não foi executado"
                    : `verificação de integridade: sem ${PIN_FILE} na release; o canvas-sync em cache não foi executado`;
            }
        } else {
            const inst = locateInstalled(home);
            if (inst && matchesPin(readFileSync(inst))) {
                syncPath = inst;
            } else if (!pin) {
                report.integrityError = `sem ${PIN_FILE} na release: o canvas-sync não é baixado nem executado`;
            } else {
                const meta = readMeta(metaPath);
                if (Boolean(meta.failedAt) && now() - meta.failedAt < failBackoffMs) {
                    report.updateCheckError = "download recusado há pouco; nova tentativa após o recuo";
                } else {
                    try {
                        const bytes = await download();
                        if (!matchesPin(bytes)) {
                            report.integrityError = mismatch(bytes);
                            mkdirSync(cacheDir, { recursive: true });
                            writeFileAtomic(metaPath, JSON.stringify({ failedAt: now() }));
                        } else {
                            mkdirSync(cacheDir, { recursive: true });
                            writeFileAtomic(cachePath, bytes);
                            const ver = extractVersion(bytes.toString("utf8"));
                            writeFileAtomic(metaPath, JSON.stringify({ version: ver, checkedAt: now() }));
                            report.downloaded = true;
                            report.version = ver;
                            syncPath = cachePath;
                        }
                    } catch (e) {
                        mkdirSync(cacheDir, { recursive: true });
                        writeFileAtomic(metaPath, JSON.stringify({ failedAt: now() }));
                        throw e;
                    }
                }
            }
        }

        report.syncPath = syncPath;
        if (syncPath) {
            const mod = await importImpl(pathToFileURL(syncPath).href);
            if (mod && typeof mod.syncCanvases === "function") {
                report.result = mod.syncCanvases(home, {});
                report.ran = true;
            } else {
                report.error = "sync.mjs sem export syncCanvases";
            }
        }
    } catch (e) {
        report.error = String(e?.message || e);
    }
    return report;
}

/**
 * Avisos visíveis do boot: sync atualizado, falha na checagem de update e falha de download/execução.
 * @param {object} report relatório de bootstrap()
 * @returns {string[]}
 */
export function noticeMessages(report) {
    const msgs = [];
    if (!report) return msgs;
    if (report.updated) msgs.push(`\u2139\uFE0F canvas-sync atualizado para v${report.version}.`);
    if (report.downloaded) msgs.push(`\u2139\uFE0F canvas-sync v${report.version} instalado.`);
    if (report.integrityError) msgs.push(`\u26A0\uFE0F canvas-sync: verificação de integridade falhou (${report.integrityError}); nada foi gravado nem executado a partir do download.`);
    if (report.updateCheckError) msgs.push(`\u26A0\uFE0F canvas-sync: não consegui checar atualização (${report.updateCheckError}); segue com a versão instalada.`);
    if (report.error) msgs.push(`\u26A0\uFE0F canvas-sync: falhou (${report.error}); o plugin não será espelhado/atualizado nesta sessão.`);
    if (report.fatal) msgs.push(`\u26A0\uFE0F canvas-sync: erro fatal no boot (${report.fatal}).`);
    return msgs;
}

// Aviso visível na timeline quando houve canvas novo/atualizado (gatilho de reinício).
export function emitRestartAlert(mirrored) {
    if (!Array.isArray(mirrored) || mirrored.length === 0) return;
    const n = mirrored.length;
    const msg = `\u26A0\uFE0F canvas-sync: ${n} canvas ${n === 1 ? "novo/atualizado" : "novos/atualizados"} (${mirrored.join(", ")}). Reinicie o app para carregar.`;
    try { process.stdout.write(JSON.stringify({ type: "progress", message: msg }) + "\n"); } catch {}
}

// PRUNE DO INSTALADOR (pedido explícito do dono): o mirror ~/.copilot/extensions/<plugin> é a INSTALAÇÃO que o
// app carrega — deve ter SÓ os arquivos de RUNTIME, jamais artefatos de dev (test/probes/docs/.memory/…). O
// canvas-sync copia a pasta INTEIRA (extensions:["."]); aqui, DEPOIS do sync, podamos o mirror por ALLOWLIST de
// runtime. Roda em todo SessionStart (após o 1º prune não há o que remover → barato). Best-effort, NUNCA lança.
const RUNTIME_KEEP = new Set([
  "extension.mjs", "boot.mjs", "sync.pin.json", "plugin.json", "hooks.json", "package.json", "LICENSE",
  "src", "embed-house", "agents", "selftest", ".canvas-sync.json", ".canvas-sync-ignore",
  // Alvo do `npm test` do pacote publicado: sem ele a poda apagaria o script e o `npm test` do runtime voltaria
  // a falhar com "Cannot find module" — o mesmo erro opaco que ele existe para eliminar.
  "scripts",
  ".build-provenance.json", // PROVA de qual commit/tag/branch/remote originou o build (buildProvenance.mjs) — sem
                             // isso o modo-sombra audita o mirror podado e não tem como distinguir "não existe" de
                             // "não foi possível medir aqui" (falso negativo). Artefato de DADOS, não de dev.
]);
export function resolvePluginName(env = process.env) {
  try {
    const pdir = env.COPILOT_PLUGIN_ROOT || env.PLUGIN_ROOT || env.CLAUDE_PLUGIN_ROOT || "";
    const pj = pdir && existsSync(join(pdir, "plugin.json")) ? JSON.parse(readFileSync(join(pdir, "plugin.json"), "utf8")) : null;
    if (pj?.name) return String(pj.name);
  } catch { /* ignora */ }
  return "modo-auto";
}
// Poda o mirror deixando só o runtime (allowlist). Retorna os nomes removidos. Nunca lança.
export function pruneMirror(home, pluginName = resolvePluginName()) {
  const removed = [];
  try {
    const dir = join(home, "extensions", pluginName);
    if (!existsSync(dir)) return removed;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (RUNTIME_KEEP.has(ent.name)) continue;
      try { rmSync(join(dir, ent.name), { recursive: true, force: true }); removed.push(ent.name); } catch { /* travado: ignora */ }
    }
  } catch { /* nunca lança (hook não pode quebrar a sessão) */ }
  return removed;
}

// SEMEIA a lib COMPARTILHADA do ask-bridge (~/.ask-bridge/lib) a partir da cópia BUNDLED deste plugin. Idempotente
// e "maior versão vence" (ver askBridgeShared). Roda no SessionStart p/ a lib existir mesmo que o modo-auto não
// seja armado (outro plugin pode depender do seed). Best-effort: NUNCA lança (hook não pode quebrar a sessão).
export async function seedAskBridge(home = homedir()) {
  try {
    const mod = await import(pathToFileURL(join(HERE, "src", "adapters", "session", "askBridgeShared.mjs")).href);
    if (mod && typeof mod.ensureAskBridgeLib === "function") return mod.ensureAskBridgeLib({ home, log: () => {} });
  } catch (e) { return { error: String(e?.message || e) }; }
  return { error: "askBridgeShared sem ensureAskBridgeLib" };
}

// Runner do hook: roda e loga em arquivo (nunca stdout, exceto o alerta). Nunca lança.
export async function runAsHook() {
    let report;
    try { report = await bootstrap(); }
    catch (e) { report = { fatal: String(e?.message || e) }; }
    let pruned = [];
    try { pruned = pruneMirror(resolveCopilotHome()); } catch { /* nunca lança */ }
    let askBridge = null;
    try { askBridge = await seedAskBridge(); } catch (e) { askBridge = { error: String(e?.message || e) }; }
    try {
        const home = resolveCopilotHome();
        const dir = join(home, "canvas-sync");
        mkdirSync(dir, { recursive: true });
        appendFileSync(join(dir, "boot.log"), JSON.stringify({ at: new Date().toISOString(), ...report, pruned, askBridge }) + "\n");
    } catch {}
    for (const message of noticeMessages(report)) {
        try { process.stdout.write(JSON.stringify({ type: "progress", message }) + "\n"); } catch {}
    }
    if (report && report.result) emitRestartAlert(report.result.mirrored);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runAsHook();
}
