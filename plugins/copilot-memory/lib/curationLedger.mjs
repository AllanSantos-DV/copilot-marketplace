// Ledger de CURADORIA — rastreia, por sessão, o que já foi curado, para a curadoria em background do
// SessionStart ser INCREMENTAL e IDEMPOTENTE: nunca recura um checkpoint/bloco já processado. É o
// determinismo LEGÍTIMO (rastreamento de progresso por id), distinto da extração de conhecimento
// (que é semântica, feita pelo curador LLM). Arquivo global keyed por sessionId.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";

import { stateDir as dir } from "./paths.mjs";
import { readJsonObject, writeJsonAtomic } from "./jsonFile.mjs";
function file() {
    return join(dir(), "curation-ledger.json");
}
const readAll = () => readJsonObject(file());
const writeAll = (obj) => writeJsonAtomic(file(), obj);

// Estado de uma sessão: { checkpoints: [id…], liveToId: <último event.id de turno curado> }.
function sessionState(sessionId) {
    const all = readAll();
    const s = all[sessionId];
    return s && typeof s === "object" ? { checkpoints: Array.isArray(s.checkpoints) ? s.checkpoints : [], liveToId: s.liveToId || null } : { checkpoints: [], liveToId: null };
}

export function isCheckpointCurated(sessionId, checkpointId) {
    return sessionState(sessionId).checkpoints.includes(checkpointId);
}

export function markCheckpointCurated(sessionId, checkpointId) {
    if (!sessionId || !checkpointId) return;
    const all = readAll();
    const s = all[sessionId] && typeof all[sessionId] === "object" ? all[sessionId] : { checkpoints: [], liveToId: null };
    s.checkpoints = Array.isArray(s.checkpoints) ? s.checkpoints : [];
    if (!s.checkpoints.includes(checkpointId)) s.checkpoints.push(checkpointId);
    s.ts = new Date().toISOString();
    all[sessionId] = s;
    writeAll(all);
}

// Último event.id de turno vivo já curado (para retomar a parte viva de onde parou).
export function liveProgress(sessionId) {
    return sessionState(sessionId).liveToId;
}

export function markLiveProgress(sessionId, toId) {
    if (!sessionId || !toId) return;
    const all = readAll();
    const s = all[sessionId] && typeof all[sessionId] === "object" ? all[sessionId] : { checkpoints: [], liveToId: null };
    s.liveToId = toId;
    s.ts = new Date().toISOString();
    all[sessionId] = s;
    writeAll(all);
}
