/**
 * Portabilidade da memória de um projeto: exportar para arquivo, importar de arquivo, esquecer um documento
 * e gerar um AGENTS.md a partir das skills. Funções puras sobre um MemoryClient; as tools são só a casca.
 * @module portability
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { basename } from "node:path";
import { randomBytes } from "node:crypto";
import { MIN_VERSIONS } from "./serverVersion.mjs";
import { TYPE_ACTIVE, TYPE_CANDIDATE } from "./skill.mjs";

const PAGE = 100;
const LIST_ATTEMPTS = 3;
/** Marca em metadata.status dos documentos esquecidos: o estado do lifecycle não aparece na listagem, então export e AGENTS.md filtram por isto. */
export const FORGOTTEN = "forgotten";
const AUTO_SOURCES = new Set(["copilot-autoskill", "copilot", "copilot-curator"]);

/**
 * Diz se o documento veio de curadoria humana ou de outra fonte, que a captura automática não pode remover.
 * @param {{metadata?: object}} doc
 * @returns {boolean}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::humanSource
 */
export const humanSource = (doc) => {
    const src = doc && doc.metadata && doc.metadata.source;
    return Boolean(src) && !AUTO_SOURCES.has(src);
};

const notForgotten = (d) => !(d.metadata && d.metadata.status === FORGOTTEN);
const IMPORT_BATCH = 20;
const INSPECT_CONCURRENCY = 8;
const DELETE_CODE_TTL_MS = 10 * 60 * 1000;
const deleteCodes = new Map();
const EXPORT_VERSION = 1;
const AGENTS_MD_MARK = "exportadas da memória (copilot-memory)";

/**
 * overwrite só vale sobre um arquivo que esta ferramenta gerou; qualquer outro é recusado mesmo com overwrite.
 * @param {string} path
 * @param {(text: string) => boolean} isOurs
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::assertOverwritable
 */
function assertOverwritable(path, isOurs) {
    if (!isOurs(readFileSync(path, "utf8"))) throw new Error(`${path} existe e não foi gerado por esta ferramenta; overwrite não o sobrescreve`);
}
const isExportFile = (text) => { try { const j = JSON.parse(text); return j && typeof j === "object" && "documents" in j && "exportedAt" in j; } catch { return false; } };

/**
 * Todos os documentos do projeto, paginando até esgotar. Paginar por offset pula ou repete documentos quando outro
 * entra ou sai durante a leitura: o total declarado precisa ficar igual em todas as páginas e bater com o que foi
 * lido; senão a leitura recomeça, e só depois de 3 tentativas falha alto.
 * @param {{list: Function}} client
 * @param {string} projectId
 * @param {object} [extraMetadata] filtros adicionais de metadata
 * @param {{pageSize?: number}} [opts]
 * @returns {Promise<object[]>}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::listAllDocuments
 */
export async function listAllDocuments(client, projectId, extraMetadata = {}, { pageSize = PAGE } = {}) {
    let last;
    for (let attempt = 0; attempt < LIST_ATTEMPTS; attempt++) {
        const { docs, totals } = await readAllPages(client, projectId, extraMetadata, pageSize);
        const declared = totals.length ? totals[totals.length - 1] : undefined;
        const stable = totals.every((t) => t === totals[0]) && (declared === undefined || declared === docs.length);
        if (stable) return docs;
        last = { read: docs.length, declared };
    }
    throw new Error(`a memória mudou durante a leitura (declarados ${last.declared}, lidos ${last.read}) em ${LIST_ATTEMPTS} tentativas; exportar agora truncaria a memória em silêncio`);
}

/**
 * Uma leitura completa por offset, guardando o total que o servidor declarou em cada página.
 * @param {{list: Function}} client
 * @param {string} projectId
 * @param {object} extraMetadata
 * @param {number} pageSize
 * @returns {Promise<{docs: object[], totals: number[]}>}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::readAllPages
 */
async function readAllPages(client, projectId, extraMetadata, pageSize) {
    const docs = [];
    const totals = [];
    for (let offset = 0; ;) {
        const r = await client.list({ limit: pageSize, offset, metadata: { project_id: projectId, ...extraMetadata } });
        if (r && r.pagination && Number.isFinite(r.pagination.total)) totals.push(r.pagination.total);
        if (!r || !Array.isArray(r.data)) throw new Error("a listagem do servidor veio sem resposta válida; exportar agora devolveria uma memória vazia em silêncio");
        const page = r.data;
        const known = new Set(docs.map((d) => d.id));
        const fresh = page.filter((d) => !known.has(d.id));
        docs.push(...fresh);
        if (page.length && !fresh.length) throw new Error("o servidor repetiu a mesma página: ignorou o offset; exportar agora truncaria a memória em silêncio");
        const pagination = r && r.pagination;
        if (!page.length) {
            if (pagination && pagination.hasMore) throw new Error("o servidor informou mais páginas mas devolveu uma vazia; exportar agora truncaria a memória em silêncio");
            return { docs, totals };
        }
        if (pagination && !pagination.hasMore) return { docs, totals };
        offset += page.length;
    }
}

/**
 * Exporta a memória do projeto para um arquivo JSON.
 * @param {object} client
 * @param {string} projectId
 * @param {string} path destino; precisa terminar em .json e não pode já existir (a menos que overwrite)
 * @param {{overwrite?: boolean}} [opts]
 * @returns {Promise<{count: number, path: string}>}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::exportProject
 */
export async function exportProject(client, projectId, path, { overwrite = false } = {}) {
    if (!/\.json$/i.test(path)) throw new Error(`o destino do export precisa terminar em .json (recebi ${path})`);
    if (existsSync(path)) {
        if (!overwrite) throw new Error(`${path} já existe; confirme com overwrite:true para sobrescrever`);
        assertOverwritable(path, isExportFile);
    }
    const docs = (await listAllDocuments(client, projectId)).filter(notForgotten);
    const documents = docs.map((d) => ({ documentId: d.id, content: d.content, metadata: d.metadata || {} }));
    writeFileSync(path, JSON.stringify({ version: EXPORT_VERSION, projectId, exportedAt: new Date().toISOString(), documents }, null, 2), "utf8");
    return { count: documents.length, path };
}

const scopeType = (e) => String((e.scope && typeof e.scope === "object" ? e.scope.type : e.scope) || "");

const scopeRepoPath = (e) => {
    const r = e.scope && typeof e.scope === "object" ? e.scope.repository : null;
    return r && r.owner && r.name ? `${r.owner}/${r.name}`.toLowerCase() : null;
};

const citationText = (c) => (typeof c === "string" ? c : c.path ? (c.line ? `${c.path}:${c.line}` : c.path) : c.url || JSON.stringify(c));

/**
 * Converte o JSONL de memórias do Copilot CLI (scope, subject, fact, reason, citations) em documentos. Memória de
 * escopo de usuário, de outro repositório e entrada sem fato ficam de fora, e cada motivo é devolvido em `notes`
 * para o chamador mostrar.
 * @param {string} text
 * @param {string} projectId projeto de destino; só entram memórias do repositório que ele identifica
 * @returns {{entries: {content: string, metadata: object}[], notes: string[]}}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::parseCliMemories
 */
export function parseCliMemories(text, projectId = "") {
    const entries = [];
    const target = String(projectId).toLowerCase();
    let userScope = 0, otherRepo = 0, noFact = 0;
    text.split(/\r?\n/).filter((l) => l.trim()).forEach((line, i) => {
        let e;
        try { e = JSON.parse(line); } catch (err) { throw new Error(`linha ${i + 1} do JSONL não é JSON válido: ${err.message}`); }
        if (/user/i.test(scopeType(e))) { userScope++; return; }
        const repoPath = scopeRepoPath(e);
        if (repoPath && target && target !== repoPath && !target.endsWith("/" + repoPath)) { otherRepo++; return; }
        const fact = String(e.fact || "").trim();
        if (!fact) { noFact++; return; }
        const subject = String(e.subject || "").trim();
        const citations = Array.isArray(e.citations) ? e.citations.filter(Boolean) : [];
        const content = [subject ? `${subject}: ${fact}` : fact, e.reason ? `Motivo: ${e.reason}` : null, citations.length ? `Fontes: ${citations.map(citationText).join("; ")}` : null].filter(Boolean).join("\n\n");
        entries.push({ content, metadata: { source: "copilot-cli-memory", ...(subject ? { subject } : {}) } });
    });
    const notes = [];
    if (userScope) notes.push(`${userScope} entrada(s) de escopo de usuário ignoradas (preferências entre projetos estão desligadas)`);
    if (otherRepo) notes.push(`${otherRepo} entrada(s) de outro repositório ignoradas`);
    if (noFact) notes.push(`${noFact} entrada(s) sem fato ignoradas`);
    return { entries, notes };
}

/**
 * Metadata de um documento importado: sempre do projeto atual, e uma skill ativa entra como candidata, porque
 * só a promoção explícita a põe no recall.
 * @param {object} [metadata]
 * @param {string} projectId
 * @returns {object}
 */
function importedMetadata(metadata, projectId) {
    const md = { ...(metadata || {}), project_id: projectId };
    if (md.type === TYPE_ACTIVE) {
        md.type = TYPE_CANDIDATE;
        md.status = "candidate";
        delete md.promoted_at;
    }
    return md;
}

/**
 * Decide se o import pode regravar o id: só quando o servidor não o conhece (404) ou ele já é deste projeto.
 * Qualquer outro caso (dono diferente, sem dono, falha na consulta) devolve o motivo para o id ser descartado.
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::inspectId
 */
export async function inspectId(client, id, projectId) {
    let doc;
    try { doc = await client.getDocument(id); } catch (e) {
        const msg = String(e && e.message || e);
        return /HTTP 404/.test(msg) ? {} : { conflict: `não foi possível conferir o dono (${msg})` };
    }
    const owner = doc && doc.metadata && doc.metadata.project_id;
    if (owner === projectId) return { live: doc.metadata };
    return { conflict: owner ? "hoje pertence a outro projeto" : "já existe sem projeto" };
}

/**
 * Roda fn sobre os itens com no máximo `limit` chamadas em voo, devolvendo os resultados na ordem dos itens.
 * @param {any[]} items
 * @param {number} limit
 * @param {(item: any) => Promise<any>|any} fn
 * @returns {Promise<any[]>}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::mapLimit
 */
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

/**
 * Mantém o ciclo de vida que o documento já tem no servidor: reimportar um backup não rebaixa nem reativa nada.
 * @param {object} metadata
 * @param {object} [live] metadata atual do documento no mesmo projeto
 * @returns {object}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::keepLifecycle
 */
function keepLifecycle(metadata, live) {
    if (!live) return metadata;
    const kept = { ...metadata };
    for (const k of ["type", "status", "promoted_at"]) {
        if (live[k] === undefined) delete kept[k]; else kept[k] = live[k];
    }
    return kept;
}

/**
 * Importa documentos de um arquivo gerado por exportProject (.json) ou de um JSONL de memórias do Copilot CLI (.jsonl), sempre no escopo do projeto atual. Só reimportar
 * no mesmo projeto de origem preserva o documentId (upsert idempotente); em outro projeto o id nunca vai, para
 * não sobrescrever documento alheio. Usa lote
 * quando o servidor suporta e grava um a um caso contrário; falhas por documento são contadas, não escondidas.
 * @param {object} client
 * @param {string} projectId projeto de destino (substitui o project_id de cada documento)
 * @param {string} path
 * @param {{dryRun?: boolean}} [opts] dryRun só conta o que seria importado
 * @returns {Promise<{succeeded: number, failed: number, errors: string[], importable?: number, dryRun?: boolean}>}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::importProject
 */
export async function importProject(client, projectId, path, { dryRun = false } = {}) {
    const notes = [];
    let parsed;
    if (/\.jsonl$/i.test(path)) {
        const cli = parseCliMemories(readFileSync(path, "utf8"), projectId);
        notes.push(...cli.notes);
        parsed = { documents: cli.entries };
    } else {
        try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch (e) {
            throw new Error(`não consegui ler o arquivo de importação ${path}: ${e instanceof SyntaxError ? "JSON inválido" : e.message}`);
        }
    }
    const entries = Array.isArray(parsed && parsed.documents) ? parsed.documents : [];
    const valid = entries.filter((d) => d && typeof d.content === "string" && d.content.trim());
    if (!valid.length) throw new Error(`nenhum documento importável em ${path}`);
    const keepIds = parsed.projectId === projectId && client.supports("documentId");
    if (parsed.projectId === projectId && !keepIds) notes.push("o servidor não suporta documentId; reimportar neste projeto duplica os documentos que já existem");
    const prepared = [];
    const importedAt = new Date().toISOString();
    const inspections = await mapLimit(valid, INSPECT_CONCURRENCY, (d) => (keepIds && d.documentId ? inspectId(client, d.documentId, projectId) : {}));
    for (const [i, d] of valid.entries()) {
        let id = keepIds ? d.documentId : undefined;
        const { conflict, live } = inspections[i];
        if (conflict) {
            notes.push(`documento [${id}] ${conflict}; importado sem o id para não sobrescrevê-lo`);
            id = undefined;
        }
        prepared.push({ content: d.content, metadata: { ...keepLifecycle(importedMetadata(d.metadata, projectId), live), imported_from: basename(path), imported_at: importedAt }, ...(id ? { documentId: id } : {}) });
    }

    const out = { succeeded: 0, failed: entries.length - valid.length, errors: notes };
    if (parsed.projectId === projectId && !keepIds) out.errors.push("servidor sem upsert por documentId: reimportar no mesmo projeto duplica os documentos");
    if (out.failed) out.errors.push(`${out.failed} entrada(s) do arquivo sem content: ignoradas`);
    if (dryRun) return { ...out, importable: prepared.length, dryRun: true };
    if (client.supports("batch")) {
        for (let i = 0; i < prepared.length; i += IMPORT_BATCH) {
            const chunk = prepared.slice(i, i + IMPORT_BATCH);
            try {
                const r = await client.saveBatch(chunk);
                const done = (r.succeeded || 0) + (r.failed || 0);
                out.succeeded += r.succeeded || 0;
                out.failed += (r.failed || 0) + Math.max(0, chunk.length - done);
                if (done < chunk.length) out.errors.push(`o servidor confirmou ${done} de ${chunk.length} documento(s) do lote`);
                for (const x of r.results || []) if (x.error) out.errors.push(x.error);
            } catch (e) {
                out.failed += chunk.length;
                out.errors.push(String(e?.message || e));
            }
        }
        return out;
    }
    for (const d of prepared) {
        try { await client.save(d.content, d.metadata, { documentId: d.documentId }); out.succeeded++; } catch (e) { out.failed++; out.errors.push(String(e?.message || e)); }
    }
    return out;
}

/**
 * Emite o código de uso único que autoriza apagar o documento de vez; um código novo invalida o anterior.
 * @param {string} id
 * @returns {string}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::issueDeleteCode
 */
function issueDeleteCode(id) {
    const code = randomBytes(4).toString("hex");
    deleteCodes.set(id, { code, expires: Date.now() + DELETE_CODE_TTL_MS });
    return code;
}

/**
 * Confere e consome o código de apagar; só vale uma vez e dentro do prazo.
 * @param {string} id
 * @param {string|undefined} given
 * @returns {boolean}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::consumeDeleteCode
 */
function consumeDeleteCode(id, given) {
    const issued = deleteCodes.get(id);
    if (!issued || !given || issued.code !== given || issued.expires < Date.now()) return false;
    deleteCodes.delete(id);
    return true;
}

/**
 * Busca o documento e recusa o que pertence a outro projeto, para nenhuma tool por id ler ou alterar memória fora do escopo aberto.
 * @param {object} client
 * @param {string} projectId
 * @param {string} id
 * @returns {Promise<{id: string, content?: string, metadata: object}>}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::ownDocument
 */
export async function ownDocument(client, projectId, id) {
    const doc = await client.getDocument(id);
    const owner = doc && doc.metadata && doc.metadata.project_id;
    if (owner !== projectId) throw new Error(`o documento [${id}] pertence a outro projeto ou não tem escopo; recusado para não tocar memória fora do escopo aberto (${projectId})`);
    return doc;
}

/**
 * Traz de volta um documento esquecido: o servidor não tem veredito que reverta o "errado", então os bytes
 * preservados são gravados como documento novo, sem a marca de esquecido. O esquecido continua como está.
 * @param {object} client
 * @param {string} projectId
 * @param {string} id
 * @returns {Promise<{id: string, restoredFrom: string}>}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::restoreDocument
 */
export async function restoreDocument(client, projectId, id) {
    const doc = await ownDocument(client, projectId, id);
    if (doc.metadata.status !== FORGOTTEN) throw new Error(`o documento [${id}] não está esquecido; nada a restaurar`);
    if (doc.metadata.restored_to) throw new Error(`o documento [${id}] já foi restaurado como [${doc.metadata.restored_to}]`);
    const { status, restored_to, ...metadata } = doc.metadata;
    if (metadata.type === TYPE_ACTIVE) { metadata.type = TYPE_CANDIDATE; metadata.status = "candidate"; }
    const res = await client.save(doc.content, { ...metadata, restored_from: id });
    const newId = res && (res.id || res.documentId);
    if (!newId) throw new Error(`o servidor não devolveu o id da cópia de [${id}]; confira a memória antes de repetir`);
    await client.patchMetadata(id, { restored_to: newId });
    return { id: newId, restoredFrom: id };
}

/**
 * Esquece um documento do projeto: por padrão feedback "wrong" (sai do recall, bytes preservados); com
 * hardDelete apaga de fato. Recusa documento de outro projeto.
 * @param {object} client
 * @param {string} projectId
 * @param {string} id
 * @param {{reason?: string, hardDelete?: boolean, confirmHardDelete?: string}} [opts] hardDelete só apaga documento já esquecido e com o código de uso único devolvido pela primeira chamada
 * @returns {Promise<{mode: "feedback"|"delete", id: string}>}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::forgetDocument
 */
export async function forgetDocument(client, projectId, id, { reason, hardDelete = false, confirmHardDelete } = {}) {
    const doc = await ownDocument(client, projectId, id);
    if (hardDelete) {
        if (process.env.COPILOT_MEMORY_ALLOW_HARD_DELETE !== "1") throw new Error("apagar de vez está desligado: o usuário precisa definir COPILOT_MEMORY_ALLOW_HARD_DELETE=1 no ambiente do Copilot (fora do agente) e reabrir a sessão; sem isso só o esquecimento reversível é permitido");
        if (humanSource(doc)) throw new Error(`o documento [${id}] tem source="${doc.metadata.source}" (curado por humano ou outra fonte): a captura automática não o apaga de vez`);
        if (doc.metadata.status !== FORGOTTEN) throw new Error(`o documento [${id}] ainda está ativo: esqueça-o primeiro (sem hardDelete, reversível) e só então apague de vez`);
        if (!consumeDeleteCode(id, confirmHardDelete)) {
            const code = issueDeleteCode(id);
            throw new Error(`apagar de vez é irreversível: mostre o documento [${id}] ao usuário, peça o OK explícito dele e só então repita a chamada com confirmHardDelete: "${code}" (código de uso único, vale 10 minutos)`);
        }
        await client.deleteDocument(id);
        return { mode: "delete", id };
    }
    if (!client.supports("lifecycle")) throw new Error(`esquecer sem apagar usa o lifecycle REST e exige o servidor ${MIN_VERSIONS.lifecycle}+; atualize o servidor ou use hardDelete`);
    await client.feedback(id, "wrong", { reason: reason || "esquecida a pedido do usuário" });
    await client.patchMetadata(id, { status: FORGOTTEN });
    return { mode: "feedback", id };
}

const stripFrontmatter = (content) => String(content || "").replace(/^---\n[\s\S]*?\n---\n?/, "").trim();

/**
 * Gera o texto de um AGENTS.md com as skills do projeto.
 * @param {string} projectId
 * @param {{metadata?: {name?: string, description?: string}, content?: string}[]} skills
 * @returns {string}
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::renderAgentsMd
 */
export function renderAgentsMd(projectId, skills) {
    const blocks = skills.map((s) => {
        const md = s.metadata || {};
        const body = stripFrontmatter(s.content);
        return [`## ${md.name || "(sem nome)"}`, md.description ? `_${md.description}_` : null, body || null].filter(Boolean).join("\n\n");
    });
    return [`# AGENTS.md`, `Lições do projeto \`${projectId}\`, ${AGENTS_MD_MARK}.`, ...blocks].join("\n\n") + "\n";
}

/**
 * Grava o AGENTS.md; não sobrescreve um existente sem `overwrite`, porque o arquivo costuma ir para o git.
 * @param {string} path
 * @param {string} text
 * @param {{overwrite?: boolean}} [opts]
 * Technical doc: docs/scope/technical/lib.md#lib/portability.mjs::writeAgentsMd
 */
export async function writeAgentsMd(path, text, { overwrite = false } = {}) {
    if (!/\.md$/i.test(path)) throw new Error(`o AGENTS.md só pode ser gravado em arquivo .md (recebi ${path})`);
    if (existsSync(path)) {
        if (!overwrite) throw new Error(`${path} já existe; confirme com overwrite:true para sobrescrever`);
        assertOverwritable(path, (t) => t.startsWith("# AGENTS.md") && t.includes(AGENTS_MD_MARK));
    }
    writeFileSync(path, text, "utf8");
}
