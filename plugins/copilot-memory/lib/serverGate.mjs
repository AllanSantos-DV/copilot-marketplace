// serverGate — decide o bloco de AVISO do servidor de memória para injeção (onSessionStart / uso), no modelo
// OPT-IN: NUNCA provisiona. Só resolve o estado (resolveDaemon: configured | configured-unreachable | registry
// | registry-dead | none) e devolve { alert, source, usable }: alert = string a injetar por contexto (ou null
// quando o servidor está usável e saudável); usable = false só quando não há servidor. Servidor vivo mas
// defasado ou degradado devolve alert NÃO bloqueante (usable = true): o recall continua.
// FAIL-OPEN: qualquer erro → { alert:null, usable:true } (não trava a sessão; a memória degrada em silêncio).
import { resolveDaemon } from "./daemon.mjs";
import { buildServerAlert } from "./serverAlert.mjs";
import { serverCapabilities } from "./serverVersion.mjs";

/**
 * @param {{_resolveDaemon?: Function}} [opts]
 * @returns {Promise<{alert: string|null, source: string, usable: boolean}>}
 * Technical doc: docs/scope/technical/lib.md#lib/serverGate.mjs::serverGate
 */
export async function serverGate(opts = {}) {
    const _resolve = opts._resolveDaemon || resolveDaemon;
    let state;
    try { state = await _resolve(); } catch (e) {
        return { alert: `🧠 MEMÓRIA: não consegui verificar o servidor de memória (${e?.message || e}); o recall pode falhar nesta sessão. AVISE O USUÁRIO e, se ele quiser, rode a tool \`memory_doctor\`.`, source: "error", usable: true };
    }
    if (state && state.info) {
        const notices = liveServerNotices(state.info);
        return { alert: notices.length ? notices.join("\n\n") : null, source: state.source, usable: true };
    }
    if (state && state.source === "configured-unreachable") {
        return { alert: buildServerAlert("unreachable", state.configuredUrl), source: state.source, usable: false };
    }
    // none | registry-dead | (qualquer outro sem info) → sem servidor e sem config utilizável.
    return { alert: buildServerAlert("unconfigured"), source: state ? state.source : "none", usable: false };
}

function liveServerNotices(info) {
    const notices = [];
    const caps = serverCapabilities(info.version);
    if (caps.missing.length) notices.push(buildServerAlert("outdated", null, { version: caps.version, missing: caps.missing }));
    if (Array.isArray(info.degraded) && info.degraded.length) notices.push(buildServerAlert("degraded", null, { components: info.degraded }));
    return notices;
}
