// Aviso CRAVADO e ACIONÁVEL sobre o SERVIDOR de memória (espelha lib/scopeAlert.mjs). Injetado por
// CONTEXTO nos hooks (panel-independent: o painel pode estar fechado) — o canvas NÃO abre sozinho, então o
// texto INSTRUI o agente a ABRIR o painel (chamar a tool memory_dashboard) e a avisar o usuário. Consentimento
// OPT-IN: nada é baixado sem autorização explícita. Funções puras, nunca lançam (caem no fallback).

import { MIN_VERSIONS } from "./serverVersion.mjs";

// Fallback estático — usado só se a montagem lançar. Nunca vazio; sempre nomeia memory_dashboard.
export const SERVER_ALERT_FALLBACK =
    "🧠 MEMÓRIA DO PROJETO INDISPONÍVEL — nenhum servidor de memória ativo. AVISE O USUÁRIO e ABRA o painel " +
    "chamando a tool `memory_dashboard`: lá ele pode APONTAR um servidor existente OU AUTORIZAR provisionar um " +
    "local. Nada é baixado sem a autorização dele (opt-in).";

/**
 * Monta o aviso para o estado do servidor. `reason`: "unreachable" (URL configurada fora do ar), "outdated"
 * (servidor vivo sem capacidades que o plugin usa), "degraded" (vivo com componente degradado) ou qualquer
 * outro / ausente = "unconfigured" (sem servidor e sem config).
 * @param {string} [reason]
 * @param {string} [url] só usado em "unreachable"
 * @param {{version?: string, missing?: string[], components?: string[]}} [detail] estado do servidor vivo
 * @returns {string} sempre não-vazia; nunca lança
 * Technical doc: docs/scope/technical/lib.md#lib/serverAlert.mjs::buildServerAlert
 */
export function buildServerAlert(reason, url, detail) {
    try {
        if (reason === "unreachable") {
            const u = url && String(url).trim() ? String(url).trim() : "(configurado)";
            return (
                "🧠 SERVIDOR DE MEMÓRIA INALCANÇÁVEL — o servidor configurado `" + u + "` não respondeu ao " +
                "health-check. A memória está TEMPORARIAMENTE indisponível (degraded): nada será salvo nem " +
                "injetado até reconectar, e NENHUM servidor local é baixado no lugar (respeitando a sua " +
                "configuração — não trocamos o seu servidor em silêncio). AVISE O USUÁRIO e ABRA o painel " +
                "(chame a tool `memory_dashboard`) para revisar/testar a URL ou apontar outro servidor."
            );
        }
        if (reason === "outdated") {
            const d = detail || {};
            const missing = Array.isArray(d.missing) ? d.missing : [];
            return (
                "🧠 SERVIDOR DE MEMÓRIA DEFASADO — o servidor" + (d.version ? " (v" + d.version + ")" : "") + " é mais antigo que o " +
                "mínimo que o plugin usa por inteiro (batch e documentId: " + MIN_VERSIONS.batch + "; feedback e PATCH: " + MIN_VERSIONS.lifecycle + "). " +
                (missing.length ? "Sem suporte aqui: " + missing.join(", ") + ". " : "") +
                "A memória continua funcionando, mas as gravações da curadoria caem para o salvamento individual (um a um) " +
                "e o upsert idempotente por documentId fica indisponível. AVISE O USUÁRIO para atualizar o servidor de memória."
            );
        }
        if (reason === "degraded") {
            const comps = detail && Array.isArray(detail.components) && detail.components.length ? detail.components.join(", ") : "um componente";
            return (
                "🧠 SERVIDOR DE MEMÓRIA DEGRADADO — o servidor está no ar, mas " + comps + " reportou status degraded. " +
                "A memória continua funcionando (salvar e buscar), possivelmente com qualidade ou latência menor. " +
                "AVISE O USUÁRIO e, se ele quiser, rode a tool `memory_doctor` para o diagnóstico."
            );
        }
        // "unconfigured" (padrão): sem servidor e sem configuração.
        return (
            "🧠 MEMÓRIA DESATIVADA — nenhum servidor de memória está configurado nem rodando nesta máquina. " +
            "Enquanto isso, a memória **não salva nem injeta recall**. AVISE O USUÁRIO agora e ABRA o painel " +
            "para ele decidir: chame a tool `memory_dashboard` e, na seção \"Servidor de memória\", ele pode " +
            "APONTAR um servidor existente (informe a URL) OU AUTORIZAR provisionar um local (baixar o servidor). " +
            "Nada é baixado sem a autorização explícita dele — o download é opt-in."
        );
    } catch {
        return SERVER_ALERT_FALLBACK;
    }
}
