/**
 * Diagnóstico do servidor de memória (memory_doctor): daemon vivo, versão mínima, recall de teste e a
 * capacidade de ingestão. Reusa o healthDetail do daemon; só lê (a única chamada ao servidor além do /health
 * é uma busca escopada).
 * @module doctor
 */
import { healthDetail } from "./daemon.mjs";
import { MIN_VERSIONS, serverCapabilities } from "./serverVersion.mjs";

const RECALL_PROBE_QUERY = "visão geral do projeto";

function checkDaemon(hd, url) {
    if (!hd.alive) return { name: "daemon", ok: false, detail: `sem resposta ao /health em ${url}` };
    const degraded = hd.degraded.length ? ` · degradado: ${hd.degraded.join(", ")}` : "";
    return { name: "daemon", ok: true, detail: `${url} · status ${hd.status || "?"}${degraded}` };
}

function checkVersion(hd) {
    const caps = serverCapabilities(hd.version);
    if (!caps.known) return { name: "version", ok: false, detail: `versão do servidor não informada no /health (mínimo ${MIN_VERSIONS.batch})` };
    if (caps.missing.length) {
        return { name: "version", ok: false, detail: `v${caps.version} sem ${caps.missing.join(", ")}: batch e documentId exigem ${MIN_VERSIONS.batch}; feedback e PATCH ${MIN_VERSIONS.lifecycle}` };
    }
    return { name: "version", ok: true, detail: `v${caps.version} (mínimo ${MIN_VERSIONS.batch})` };
}

async function checkRecall(client, projectId) {
    if (!projectId) return { name: "recall", ok: false, detail: "project_id não resolvido: sem escopo não há recall (crie .memory/project.json ou use um repo com git remote)" };
    const t0 = Date.now();
    try {
        const r = await client.search(RECALL_PROBE_QUERY, { topK: 3, metadata: { project_id: projectId }, timeoutMs: 5000 });
        const n = ((r && r.results) || []).length;
        return { name: "recall", ok: true, detail: `${n} resultado(s) em ${Date.now() - t0} ms para ${projectId}` };
    } catch (e) {
        return { name: "recall", ok: false, detail: String(e?.message || e) };
    }
}

function checkIngestion(hd) {
    const flag = hd.features && typeof hd.features.ingestion === "boolean" ? hd.features.ingestion : null;
    if (flag === null) return { name: "ingestion", ok: true, detail: "servidor não anuncia features.ingestion (anterior a 2.33.0)" };
    return { name: "ingestion", ok: true, detail: flag ? "ingestion=true: o servidor cura sozinho" : "ingestion=false: curadoria local desligada no servidor (o plugin pode curar por turnos com COPILOT_MEMORY_INGEST=1)" };
}

/**
 * @param {{url: string, client: {search: Function}, projectId: string|null, _health?: Function}} deps
 * @returns {Promise<{ok: boolean, checks: {name: string, ok: boolean, detail: string}[]}>} ok = nenhum check reprovou
 * Technical doc: docs/scope/technical/lib.md#lib/doctor.mjs::runDoctor
 */
export async function runDoctor({ url, client, projectId, _health = healthDetail }) {
    const hd = await _health(url, 5000);
    const checks = [checkDaemon(hd, url), checkVersion(hd), await checkRecall(client, projectId), checkIngestion(hd)];
    return { ok: checks.every((c) => c.ok), checks };
}

/**
 * @param {{ok: boolean, checks: {name: string, ok: boolean, detail: string}[]}} report
 * @returns {string} texto para a resposta da tool
 * Technical doc: docs/scope/technical/lib.md#lib/doctor.mjs::formatDoctor
 */
export function formatDoctor(report) {
    const lines = report.checks.map((c) => `${c.ok ? "✅" : "❌"} ${c.name}: ${c.detail}`);
    return [`🩺 memory_doctor: ${report.ok ? "tudo certo" : "há problemas"}`, ...lines].join("\n");
}
