/**
 * Disjuntor aplicado ao recall dos hooks e ao flush de gravações da curadoria. Com o disjuntor aberto o
 * recall é pulado (o hook não paga timeout contra um servidor que já falhou 3 vezes) e o flush falha alto,
 * dizendo quando volta. Erros de configuração não contam para abrir.
 * @module recallGuard
 */
import { isConfigError } from "./circuitBreaker.mjs";

/** Origens em que o recall nem chegou ao servidor: não provam que ele voltou. */
const NO_SERVER_CONTACT = new Set(["none", "no-scope"]);

/** Primeira falha que não é de configuração, como Error; undefined se todas forem de configuração. */
function firstCountable(failures) {
    const f = failures.find((x) => !isConfigError(new Error(x.error)));
    return f ? new Error(f.error) : undefined;
}

/**
 * Roda o recall sob o disjuntor, com teto de tempo e medição de latência.
 * @param {ReturnType<import("./circuitBreaker.mjs").createBreaker>} breaker
 * @param {() => Promise<object>} run produz o resultado de composeRecall
 * @param {{deadlineMs?: number}} [opts]
 * @returns {Promise<{recall: object|null, ms: number, failures: {leg: string, error: string}[], skipped?: true}>}
 * Technical doc: docs/scope/technical/lib.md#lib/recallGuard.mjs::guardedRecall
 */
export async function guardedRecall(breaker, run, { deadlineMs = 4500 } = {}) {
    if (breaker.isOpen()) return { recall: null, ms: 0, failures: [], skipped: true };
    const t0 = Date.now();
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(null), deadlineMs); });
    try {
        const recall = await Promise.race([run(), deadline]);
        const ms = Date.now() - t0;
        if (recall === null) {
            const failures = [{ leg: "recall", error: `deadline de ${deadlineMs} ms excedido` }];
            breaker.recordFailure(new Error(failures[0].error));
            return { recall: null, ms, failures };
        }
        const failures = recall.failures || [];
        if (recall.exhausted) {
            const countable = firstCountable(failures);
            if (countable) breaker.recordFailure(countable);
        } else if (!NO_SERVER_CONTACT.has(recall.source)) {
            breaker.recordSuccess();
        }
        return { recall, ms, failures };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Roda o flush da curadoria sob o disjuntor. Aberto → lança com o tempo restante. Lançamento ou lote que só
 * falhou contam como falha (o erro original sobe); sucesso zera.
 * @param {ReturnType<import("./circuitBreaker.mjs").createBreaker>} breaker
 * @param {() => Promise<{succeeded: number, failed: number, results: object[]}>} flush
 * @returns {Promise<{succeeded: number, failed: number, results: object[]}>}
 * Technical doc: docs/scope/technical/lib.md#lib/recallGuard.mjs::guardedFlush
 */
export async function guardedFlush(breaker, flush) {
    if (breaker.isOpen()) {
        const left = Math.ceil(breaker.state().remainingMs / 1000);
        throw new Error(`disjuntor da curadoria aberto após falhas seguidas do servidor: gravação pausada (retoma em ~${left}s)`);
    }
    let result;
    try {
        result = await flush();
    } catch (e) {
        breaker.recordFailure(e);
        throw e;
    }
    if (result.failed > 0 && result.succeeded === 0) {
        const firstError = (result.results || []).find((r) => r.error)?.error;
        breaker.recordFailure(new Error(firstError || "lote inteiro falhou"));
    } else {
        breaker.recordSuccess();
    }
    return result;
}
