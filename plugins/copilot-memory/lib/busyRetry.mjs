/**
 * Retentativa de escritas quando o servidor responde "banco ocupado" (DatabaseBusyException do native-java:
 * outra operação segura o lock do banco além do prazo). Qualquer outro erro, e o próprio busy depois de
 * esgotadas as tentativas, sobe sem ser mascarado.
 * @module busyRetry
 */

/** @returns {boolean} se o erro é a resposta de banco ocupado do servidor */
export function isDatabaseBusy(err) {
    return /banco ocupado|DatabaseBusy|database is (busy|locked)|SQLITE_BUSY/i.test(String(err?.message || ""));
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {() => Promise<T>} fn escrita a executar
 * @param {{retries?: number, baseMs?: number, sleep?: (ms: number) => Promise<void>}} [opts] espera = baseMs * 2^tentativa
 * @returns {Promise<T>}
 * @template T
 */
export async function withBusyRetry(fn, { retries = 3, baseMs = 500, sleep = realSleep } = {}) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fn();
        } catch (e) {
            if (!isDatabaseBusy(e) || attempt >= retries) throw e;
            await sleep(baseMs * 2 ** attempt);
        }
    }
}
