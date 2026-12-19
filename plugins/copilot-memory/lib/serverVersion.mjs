/**
 * Versões mínimas do servidor de memória por capacidade e a leitura de quais o servidor conectado oferece.
 * Funções puras; nunca lançam.
 * @module serverVersion
 */

/** Versão mínima por capacidade: lifecycle = feedback/PATCH; batch e documentId = saveBatch e upsert idempotente. */
export const MIN_VERSIONS = { lifecycle: "2.19.0", batch: "2.33.0", documentId: "2.33.0" };

/**
 * @param {unknown} tag versão no formato X.Y.Z (aceita prefixo "v" e sufixo)
 * @returns {number[]|null} [maior, menor, patch] ou null se não parseável
 */
export function parseVersion(tag) {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(tag ?? "").trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** @returns {number} negativo, zero ou positivo conforme a < b, a == b, a > b */
export function compareVersions(a, b) {
    for (let i = 0; i < 3; i++) {
        if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
    }
    return 0;
}

/**
 * Capacidades que o servidor da versão dada oferece. Versão desconhecida desliga batch/documentId (a escrita
 * individual funciona em qualquer servidor) e não acusa `missing`, porque não há evidência de defasagem.
 * @param {unknown} version
 * @returns {{version: string|null, known: boolean, lifecycle: boolean, batch: boolean, documentId: boolean, missing: string[]}}
 */
export function serverCapabilities(version) {
    const parsed = parseVersion(version);
    if (!parsed) return { version: null, known: false, lifecycle: false, batch: false, documentId: false, missing: [] };
    const has = (feature) => compareVersions(parsed, parseVersion(MIN_VERSIONS[feature])) >= 0;
    const caps = { version: parsed.join("."), known: true, lifecycle: has("lifecycle"), batch: has("batch"), documentId: has("documentId") };
    return { ...caps, missing: ["lifecycle", "batch", "documentId"].filter((f) => !caps[f]) };
}
