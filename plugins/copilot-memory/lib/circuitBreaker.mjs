/**
 * Disjuntor: pausa uma operação depois de falhas seguidas do servidor, para o hook não pagar timeout a cada
 * prompt contra um servidor que já mostrou estar fora. Erros de configuração não contam: pausar não os resolve.
 * @module circuitBreaker
 */

/** Erro de configuração: marcado com `config: true` ou resposta HTTP 4xx. */
export function isConfigError(err) {
    if (!err) return false;
    if (err.config === true) return true;
    return /^HTTP 4(?!08\b|29\b)\d\d\b/.test(String(err.message || ""));
}

/**
 * @param {{threshold?: number, pauseMs?: number, now?: () => number, onOpen?: (err: unknown) => void}} [opts]
 * @returns {{isOpen: () => boolean, recordFailure: (err: unknown) => void, recordSuccess: () => void, state: () => {open: boolean, failures: number, reopensAt: number|null, remainingMs: number}}}
 */
export function createBreaker({ threshold = 3, pauseMs = 5 * 60 * 1000, now = Date.now, onOpen } = {}) {
    let failures = 0;
    let openUntil = 0;

    const isOpen = () => {
        if (!openUntil) return false;
        if (now() >= openUntil) { openUntil = 0; failures = 0; return false; }
        return true;
    };

    return {
        isOpen,
        recordFailure(err) {
            if (isConfigError(err)) return;
            failures++;
            if (failures >= threshold && !isOpen()) {
                openUntil = now() + pauseMs;
                if (onOpen) onOpen(err);
            }
        },
        recordSuccess() { if (!isOpen()) failures = 0; },
        state: () => ({ open: isOpen(), failures, reopensAt: openUntil || null, remainingMs: openUntil ? Math.max(0, openUntil - now()) : 0 }),
    };
}
