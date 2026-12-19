// copilot-memory — extensão do GitHub Copilot CLI/app que dá memória por PROJETO ao agente,
// consumindo o daemon do servidor de memória (native-java).
//
// PRINCÍPIO (decidido com o dono): o plugin é CLIENTE PURO. Ele descobre o daemon, deriva o
// project_id do projeto aberto (mesma escada do servidor) e CONSOME o recall. Toda a
// inteligência de escopo/hierarquia (project_id no topo; skills/tools/metadata abaixo; só
// skills globais em home) e a composição do recall são do SERVIDOR — o plugin nunca decide isso.
//
// Exporta { tools (15), canvases (painel), hooks (onSessionStart/onUserPromptSubmitted) }: memória
// escopada (status/search/recent/get/save), recall passivo two-tier, ciclo de skill (guide/save/promote/
// invalidate/list), o destilador (distill), o painel visual (memory_dashboard) e a migração de escopo
// aprovada (memory_migrate_scope).
// NB: o import de joinSession é DINÂMICO (dentro do guard no fim) — assim importar { tools, hooks }
// num harness de smoke não exige resolver @github/copilot-sdk/extension (que só existe no host).
import { resolveDaemon } from "./lib/daemon.mjs";
import { recallEnabled } from "./lib/daemonConfig.mjs";
import { serverGate } from "./lib/serverGate.mjs";
import { tryResolveProjectId, isFragileScope, resolveFallbackProjectId, fallbackStrength } from "./lib/projectId.mjs";
import { configMetadata, projectConfigPath } from "./lib/projectConfig.mjs";
import { shouldOfferScaffold, markAsked, scaffoldGuidance } from "./lib/scaffold.mjs";
import { existsSync as existsSyncSafe } from "node:fs";
import { MemoryClient } from "./lib/client.mjs";
import { composeRecall, recallOptsFromEnv } from "./lib/recall.mjs";
import { createBreaker } from "./lib/circuitBreaker.mjs";
import { guardedRecall, guardedFlush } from "./lib/recallGuard.mjs";
import { runDoctor, formatDoctor } from "./lib/doctor.mjs";
import { assertInsideRoots } from "./lib/pathGuard.mjs";
import { stateDir } from "./lib/paths.mjs";
import { exportProject, importProject, forgetDocument, restoreDocument, ownDocument, listAllDocuments, renderAgentsMd, writeAgentsMd, FORGOTTEN, humanSource, inspectId } from "./lib/portability.mjs";
import { validateSkill, buildSkillDocument, TYPE_CANDIDATE, TYPE_ACTIVE } from "./lib/skill.mjs";
import { SKILL_GUIDE } from "./lib/skillGuide.mjs";
import { createSupervisor, isLoopbackUrl } from "./lib/supervisor.mjs";
import { recordDistillation, fingerprint, findFingerprint } from "./lib/ledger.mjs";
import { ensureServer, autoProvisionEnabled, resolveJava } from "./lib/provision.mjs";
import { previewMigration, migrateScope } from "./lib/migrate.mjs";
import { runCuration } from "./lib/curation.mjs";
import { reconcileSkill } from "./lib/curator.mjs";
import { bumpTurn, turnsSince, resetTurns } from "./lib/curationTurns.mjs";
import { INGESTION_GUIDE, ingestionCapabilityNote, serverIngestionOff, consumerIngestionEnabled, ingestEveryTurns } from "./lib/ingestionGuide.mjs";
import { createOrUpdateSkill, decideSkill, applyDecisionsBatch } from "./lib/skillCreator.mjs";
import { MemoryDashboard, DASHBOARD_CANVAS_ID, DASHBOARD_INSTANCE_ID, DASHBOARD_TITLE } from "./lib/dashboard.mjs";
import { readPersistedCwd, persistCwd } from "./lib/sessionCwd.mjs";
import { enableGate, disableGate, gateStatus } from "./lib/gates/gateAdmin.mjs";
import { ensureSeeded, readPolicies } from "./lib/gates/policyCache.mjs";
import { runGateReview, overrideReceipt } from "./lib/gates/gateReview.mjs";
import { graphTools } from "./lib/graphTools.mjs";
import { buildScopeAlert, inferSuggestedId } from "./lib/scopeAlert.mjs";

// Disjuntores (3 falhas seguidas pausam 5 min): um para o recall dos hooks, outro para as gravações da curadoria.
let daemonSource = "none";
let daemonUrl;
const supervisor = createSupervisor({ isLocal: () => !/^configured/.test(daemonSource) || isLoopbackUrl(daemonUrl) });
const recallBreaker = createBreaker({ onOpen: (err) => supervisor.onBreakerOpen(err) });
const curatorBreaker = createBreaker({ onOpen: (err) => supervisor.onBreakerOpen(err) });
let recallPauseAnnounced = false;
/** Último recall injetado, só em memória deste processo (nada é gravado em disco). */
let lastInjectedRecall = null;

// Provisionamento em background disparado no máximo 1× por processo (não repete a cada hook).
let serverAlerted = false;
// Curadoria de aprendizado (o distiller) disparada 1× por processo, em background.
let curationKicked = false;

// Aviso CRAVADO e ACIONÁVEL quando o escopo não resolve (sem marcador declarado e sem git remote). O
// resolver ESTRITO (ADR project_id) retorna null nesse caso — nenhuma tool grava/consulta em escopo-lixo.
// buildScopeAlert(workdir) dá VISIBILIDADE de que a memória está DESATIVADA e instrui o agente a avisar o
// usuário + ligar via git remote ou memory_init_project. Dispara a CADA uso sem escopo (não asked-once).

// Curadoria ligada por padrão; COPILOT_MEMORY_NO_CURATION=1 desliga (ex.: economizar tokens).
function curationEnabled() {
    return process.env.COPILOT_MEMORY_NO_CURATION !== "1";
}

// Persiste uma skill CURADA via o SKILL CREATOR (busca semântica projeto+global → decide criar/atualizar/
// promover a global → aplica). Não é save cego: reconcilia contra o que já existe (corrige contradições,
// evita duplicata, evolui a global lições generalizáveis). O reconciliador é o curador LLM. Nunca lança.
function makePersistSkill(c, sessionId, workingDirectory) {
    return async (skill /*, meta */) => {
        const res = await createOrUpdateSkill(skill, {
            client: c.client,
            projectId: c.projectId,
            sessionId,
            reconcile: (lesson, candidates) => reconcileSkill(lesson, candidates, { workingDirectory }),
        });
        if (res.action === "skip") throw new Error(res.reason || "skip");
        return res;
    };
}

// Batch persist: coleta skills e usa saveBatch no final. Retorna { results, succeeded, failed, skipped }.
function makeBatchPersistSkill(c, sessionId, workingDirectory) {
    const decisions = [];
    const reconcile = (lesson, candidates) => reconcileSkill(lesson, candidates, { workingDirectory });
    
    return {
        // Coleta uma skill (roda reconcile mas não aplica)
        collect: async (skill) => {
            try {
                const result = await decideSkill(skill, {
                    client: c.client,
                    projectId: c.projectId,
                    sessionId,
                    reconcile,
                });
                decisions.push(result);
                return result;
            } catch (e) {
                return { action: "skip", reason: e.message, name: skill?.name };
            }
        },
        // Aplica todas as decisões coletadas em batch
        flush: async () => {
            if (decisions.length === 0) return { results: [], succeeded: 0, failed: 0, skipped: 0 };
            const result = await guardedFlush(curatorBreaker, () =>
                applyDecisionsBatch(c.client, c.projectId, sessionId, decisions, { batchSupported: !c.client.capabilities.known || c.client.supports("batch") }));
            decisions.length = 0; // limpa após flush
            return result;
        },
        // Conta quantas decisões estão pendentes
        pending: () => decisions.length,
    };
}

// Monta o leitor de histórico da session do host (getEvents no host; getMessages no smoke). null se nenhum.
function hostHistoryReader() {
    if (hostSession && typeof hostSession.getEvents === "function") return () => hostSession.getEvents();
    if (hostSession && typeof hostSession.getMessages === "function") return () => hostSession.getMessages();
    return null;
}

// Curadoria por TURNOS (modo ingestão client-side): quando o usuário liga COPILOT_MEMORY_INGEST=1 E o
// servidor anuncia features.ingestion=false, o plugin consolida os turnos vivos a cada X prompts
// (COPILOT_MEMORY_INGEST_EVERY) — NÃO a cada stop. Entre user e assistant há muito resíduo de máquina
// (tool calls/results); acumular turnos antes de curar dá contexto ao destilador. Fire-and-forget em
// background (nunca bloqueia o hook); incremental via curationLedger (não recura). Não duplica a cura
// do SessionStart: essa é 1× por processo; a de turnos é periódica e o ledger serializa.
let turnsCurationKicked = false;
function maybeCureByTurns(input, features) {
    if (turnsCurationKicked) return;
    if (!consumerIngestionEnabled()) return;
    if (!serverIngestionOff(features)) return;
    if (!curationEnabled()) return;
    const every = ingestEveryTurns();
    const n = bumpTurn(input.sessionId);
    if (n < every || n % every !== 0) return;
    turnsCurationKicked = true; // 1× por processo: o ledger/ledger de blocos segue no background
    const sid = input.sessionId;
    const wd = input.workingDirectory;
    setTimeout(() => {
        (async () => {
            try {
                const c = await connect(wd);
                if (!c.ok || !c.projectId) return;
                const getEvents = hostHistoryReader();
                if (!getEvents) return;
                await runCuration({
                    sessionId: sid,
                    workingDirectory: wd,
                    getEvents,
                    batchPersist: makeBatchPersistSkill(c, sid, wd),
                    maxUnits: 2,
                    log: (m) => { try { hostSession?.log?.("[curator-turns] " + m); } catch { /* ignore */ } },
                });
                resetTurns(sid, turnsSince(sid));
            } catch { /* background, fail-open */ }
        })();
    }, 2500);
}

// Sessão do host (capturada no joinSession) — dá às tools acesso ao histórico via getEvents()
// (host/produção) ou getMessages() (smoke via createSession). No harness de smoke, __setHostSession
// injeta a sessão de teste.
let hostSession = null;
export function __setHostSession(s) { hostSession = s; }

// Painel visual (canvas) do host — instanciado no joinSession (guard); null em smoke/testes.
let dashboard = null;

// workingDirectory autoritativo. Os hooks recebem input.workingDirectory (BaseHookInput), mas a
// ToolInvocation do SDK NÃO expõe cwd. A extensão roda como processo filho forkado e normalmente
// herda o cwd da sessão — mas para blindar contra um host que forke com cwd diferente (o que faria
// as TOOLS resolverem o project_id ERRADO em silêncio, enquanto os hooks acertariam), capturamos o
// workingDirectory dos hooks e as tools preferem esse valor. No boot semeamos com o último cwd
// PERSISTIDO desta sessão — assim, após um reload da extensão, o painel/tools já resolvem o escopo
// certo sem esperar o 1º hook (evita mostrar ~/.copilot/raiz git por alguns segundos). Só cai para
// process.cwd() se não houver nada persistido.
const MAX_BATCH_DOCUMENTS = 20;
const SELF_SESSION_ID = process.env.SESSION_ID || "";
let sessionCwd = readPersistedCwd(SELF_SESSION_ID);
function rememberCwd(wd) {
    if (wd && typeof wd === "string" && wd.trim()) {
        sessionCwd = wd.trim();
        persistCwd(SELF_SESSION_ID, sessionCwd);
    }
}
function toolCwd() {
    return sessionCwd || process.cwd();
}

/**
 * Caminho pedido pelo modelo para uma tool de arquivo, confinado ao projeto aberto e à pasta de estado da memória.
 * @param {{workdir: string}} c conexão resolvida
 * @param {unknown} requested
 * @returns {string}
 */
function projectPath(c, requested) {
    return assertInsideRoots(String(requested || ""), [c.workdir, stateDir()]);
}

/**
 * Descobre o daemon vivo e monta o cliente e o project_id do diretório de trabalho dado; lembra a origem e o endereço do daemon para o supervisor. Cliente puro: com o daemon offline devolve { ok: false }, nunca sobe nada e nunca lança.
 * @param {string} workingDirectory
 * @returns {Promise<{ok: boolean, source?: string, reason?: string, url?: string, client?: object, projectId?: string, workdir?: string}>}
 * Technical doc: docs/scope/technical/_root.md#extension.mjs::connect
 */
async function connect(workingDirectory) {
    const { info, source, configuredUrl } = await resolveDaemon();
    daemonSource = source;
    daemonUrl = info?.url || configuredUrl;
    if (!info) return { ok: false, source, reason: "daemon offline (sem daemon.json vivo em ~/.mcp-memory/run)" };
    return {
        ok: true,
        url: info.url,
        version: info.version ?? null,
        features: info.features ?? null,
        client: new MemoryClient(info.url, { version: info.version }),
        projectId: tryResolveProjectId(workingDirectory),
        workdir: workingDirectory,
    };
}

// Metadata escopada para escritas/buscas. Paridade REST com o mergeMetadata do servidor: aplica
// metadata.defaults + branch do .memory/project.json, garante o project_id, e deixa o metadata do
// CHAMADOR (extra) com PRIORIDADE (aplicado por último). Nunca lança.
function scopedMeta(c, extra = {}) {
    const base = {};
    try { Object.assign(base, configMetadata(c.workdir)); } catch { /* best-effort */ }
    if (c.projectId) base.project_id = c.projectId;   // o resolver já honra o declared; garante consistência
    Object.assign(base, extra);                       // chamador vence
    return base;
}

// Trunca texto para exibição concisa nos resultados das tools.
function clamp(s, n) {
    s = String(s || "").replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

// Query usada na abertura da sessão (não há prompt ainda): traz o estado do projeto.
const OPEN_QUERY =
    "visão geral, decisões de arquitetura, convenções e pendências recentes do projeto";

/**
 * Gera o recall do projeto para uma consulta. Nunca lança; com o servidor fora, `source` é "none". Um teto global
 * (overallDeadlineMs) impede que o hook bloqueie a sessão, e `features` do daemon voltam junto para decidir a nota
 * de capacidade e a curadoria por turnos sem um segundo connect.
 * @param {string} workingDirectory
 * @param {string} query
 * @param {object} [extraOpts] opções de composeRecall
 * @param {{track?: boolean}} [opts] track=false não registra o texto como "último recall injetado" (memory_why)
 * @returns {Promise<{text: string|null, count: number, projectId: string|null, source: string, pointerIds: string[], features: object|null, ms: number, failures: object[]}>}
 * Technical doc: docs/scope/technical/_root.md#extension.mjs::recallBlock
 */
async function recallBlock(workingDirectory, query, extraOpts = {}, { track = true } = {}) {
    const empty = { text: null, count: 0, projectId: null, source: "none", pointerIds: [], features: null, ms: 0, failures: [] };
    if (recallBreaker.isOpen()) return { ...empty, source: "breaker-open", notice: recallPauseNotice() };
    const c = await connect(workingDirectory);
    if (!c.ok) {
        if (c.source === "registry-dead") recallBreaker.recordFailure(new Error("servidor local não responde ao /health"));
        if (c.source === "configured-unreachable") recallBreaker.recordFailure(new Error(isLoopbackUrl(daemonUrl) ? "servidor local não responde ao /health" : "HTTP: o servidor configurado não responde ao /health"));
        return empty;
    }
    empty.features = c.features;
    const opts = { ...recallOptsFromEnv(), ...extraOpts };
    const g = await guardedRecall(recallBreaker, () => composeRecall(c.client, workingDirectory, query, opts), { deadlineMs: opts.overallDeadlineMs || 4500 });
    recallPauseAnnounced = false;
    if (track && g.recall && g.recall.text) lastInjectedRecall = { text: g.recall.text, projectId: g.recall.projectId, at: new Date().toISOString() };
    return { ...(g.recall || empty), features: c.features, ms: g.ms, failures: g.failures };
}

/**
 * Aviso ÚNICO por pausa: o recall pausado pelo disjuntor tem de ser visível, mas não a cada prompt.
 * @returns {string|null} null se a pausa já foi anunciada
 * Technical doc: docs/scope/technical/_root.md#extension.mjs::recallPauseNotice
 */
function recallPauseNotice() {
    if (recallPauseAnnounced) return null;
    recallPauseAnnounced = true;
    const min = Math.ceil(recallBreaker.state().remainingMs / 60000);
    return `🧠 RECALL PAUSADO — o servidor de memória falhou 3 vezes seguidas; o recall automático fica pausado por ~${min} min e volta sozinho. AVISE O USUÁRIO; a tool \`memory_doctor\` mostra o diagnóstico.`;
}

/**
 * Um documentId que já pertence a outro projeto nunca é regravado: o upsert o reescreveria e o moveria de projeto.
 * @param {{client: object, projectId: string}} c
 * @param {(string|undefined)[]} ids
 * @returns {Promise<string|null>} mensagem de recusa, ou null quando todos os ids são livres ou do projeto
 * Technical doc: docs/scope/technical/_root.md#extension.mjs::foreignIdRefusal
 */
async function foreignIdRefusal(c, ids) {
    for (const id of ids.filter(Boolean)) {
        const { conflict, live } = await inspectId(c.client, id, c.projectId);
        if (live && humanSource({ metadata: live })) return `Recusado: o documento [${id}] tem source="${live.source}" (curado por humano ou outra fonte); a captura automática não o sobrescreve.`;
        if (conflict) return `Recusado: o documento [${id}] ${conflict}; nada foi salvo para não sobrescrevê-lo.`;
    }
    return null;
}

/**
 * documentId (upsert idempotente) exige servidor ≥2.33.0; num servidor conhecido e defasado o id é descartado
 * e a resposta avisa — nunca em silêncio.
 * @returns {boolean} se o documentId pedido deve ser descartado
 * Technical doc: docs/scope/technical/_root.md#extension.mjs::documentIdUnsupported
 */
function documentIdUnsupported(c, documentId) {
    return !!documentId && c.client.capabilities.known && !c.client.supports("documentId");
}
/**
 * @returns {string} aviso visível de que o documentId foi descartado
 * Technical doc: docs/scope/technical/_root.md#extension.mjs::idDroppedNote
 */
function idDroppedNote(c) {
    return ` · ⚠️ documentId ignorado: servidor v${c.client.capabilities.version} não faz upsert idempotente (exige 2.33.0); salvo como documento novo`;
}

/**
 * Servidor sem saveBatch: grava um a um e relata o resultado agregado.
 * @returns {Promise<string>}
 * Technical doc: docs/scope/technical/_root.md#extension.mjs::saveIndividually
 */
async function saveIndividually(c, docs) {
    let ok = 0, failed = 0, dropped = 0;
    const ids = [];
    const errors = [];
    for (const d of docs) {
        const idDropped = documentIdUnsupported(c, d.documentId);
        if (idDropped) dropped++;
        try {
            const res = await c.client.save(d.content, d.metadata, { documentId: idDropped ? undefined : d.documentId });
            ids.push((res && (res.id || res.documentId)) || "?");
            ok++;
        } catch (e) { failed++; errors.push(String(e?.message || e)); }
    }
    const note = dropped ? ` · ⚠️ ${dropped} documentId ignorado(s) (servidor v${c.client.capabilities.version} < 2.33.0)` : "";
    return `Salvo individualmente (servidor sem batch, v${c.client.capabilities.version}) (${c.projectId}) · ${ok} sucesso(s), ${failed} falha(s)${ids.length ? " · ids=" + ids.join(", ") : ""}${errors.length ? " · erros: " + errors.slice(0, 3).join(" | ") : ""}${note}`;
}

export const tools = [
        {
            name: "memory_init_project",
            description:
                "Cria o .memory/project.json na raiz do workspace para dar um project_id ESTÁVEL e portável à memória " +
                "(em vez do caminho da pasta, que não casa entre máquinas). Analise a estrutura do projeto antes e passe " +
                "um name e um project_id canônico (ex.: 'owner/projeto'). Use skip:true para registrar que NÃO se deve " +
                "sugerir isto de novo neste workspace (ex.: pasta avulsa). Não sobrescreve um arquivo existente.",
            parameters: {
                type: "object",
                properties: {
                    name: { type: "string", description: "Nome do projeto (curto)" },
                    projectId: { type: "string", description: "project_id canônico e estável (ex.: 'owner/projeto')" },
                    client: { type: "string", description: "Cliente (opcional)" },
                    team: { type: "string", description: "Time (opcional)" },
                    skip: { type: "boolean", description: "Se true, NÃO cria — só marca para não sugerir de novo neste workspace" },
                },
                additionalProperties: false,
            },
            handler: async (args) => {
                const wd = toolCwd();
                if (args && args.skip) {
                    markAsked(wd, "declined");
                    return "Ok — não vou sugerir criar o .memory/project.json neste workspace de novo. (A memória do projeto fica DESATIVADA aqui até você aplicar uma identificação — marcador ou git remote.)";
                }
                const path = projectConfigPath(wd);
                if (existsSyncSafe(path)) return `Já existe ${path} — não sobrescrevi. Edite-o à mão se precisar ajustar.`;
                const name = String((args && args.name) || "").trim();
                const projectId = String((args && args.projectId) || "").trim();
                if (!name || !projectId) return "Faltou name e/ou projectId. Analise a estrutura do projeto e proponha um project_id canônico estável (ex.: 'owner/projeto').";
                const cfg = {
                    version: "1",
                    project: { name, ...(args.client ? { client: String(args.client) } : {}), ...(args.team ? { team: String(args.team) } : {}) },
                    metadata: { defaults: { project_id: projectId }, branches: { "feat/*": { type: "feature" }, "fix/*": { type: "bugfix" }, "main": { type: "production" } } },
                    user: { identifyBy: "git-email" },
                };
                try {
                    const { mkdirSync, writeFileSync } = await import("node:fs");
                    const { dirname } = await import("node:path");
                    mkdirSync(dirname(path), { recursive: true });
                    writeFileSync(path, JSON.stringify(cfg, null, 2), "utf8");
                    markAsked(wd, "asked"); // resolvido, não sugere mais
                } catch (e) {
                    return "Erro ao criar o arquivo: " + (e?.message || e);
                }
                // Detecção de escopo OBSOLETO: há memória carimbada com o id anterior (o fallback,
                // sem a declaração)? Se sim, SINALIZA — nunca migra sozinho (migração exige aprovação
                // explícita via memory_migrate_scope). Best-effort: nunca derruba a criação do arquivo.
                let migrateHint = "";
                try {
                    const from = resolveFallbackProjectId(wd);
                    if (from && from !== projectId) {
                        const c = await connect(wd);
                        if (c.ok) {
                            const pv = await previewMigration(c.client, from, projectId, { limit: 200 });
                            if (pv.count > 0) {
                                const shared = /^git-/.test(fallbackStrength(wd));
                                migrateHint =
                                    `\n\n⚠️ Há ${pv.count}${pv.capped ? "+" : ""} documento(s) sob o escopo antigo "${from}". ` +
                                    `Para movê-los ao novo, rode memory_migrate_scope (previsualiza; confirm:true aplica).` +
                                    (shared ? ` Atenção: o escopo antigo é COMPARTILHADO (git) — migrar pode deixar a memória órfã para quem não tem o .memory/project.json.` : "");
                            }
                        }
                    }
                } catch { /* sinalização best-effort */ }
                return `✅ Criado ${path} com project_id="${projectId}". A partir de agora a memória deste projeto é escopada de forma estável (independe do caminho da pasta).` + migrateHint;
            },
        },

        {
            name: "memory_migrate_scope",
            description:
                "Migra (reatribui) documentos de um project_id ANTIGO para o NOVO via PATCH metadata-only — " +
                "sem re-chunkar/re-embedar. SEM confirm=true apenas PREVISUALIZA (conta + amostra) e NÃO altera nada. " +
                "Padrões: fromProjectId = o escopo que o projeto teria sem o .memory/project.json; toProjectId = o " +
                "project_id atual. Nunca move lições globais (só docs carimbados exatamente com fromProjectId). " +
                "Avisa quando o escopo antigo é compartilhado (git), pois migrar pode deixar a memória órfã.",
            parameters: {
                type: "object",
                properties: {
                    fromProjectId: { type: "string", description: "Escopo antigo (padrão: o id de fallback sem o .memory/project.json)" },
                    toProjectId: { type: "string", description: "Escopo novo (padrão: o project_id atual resolvido)" },
                    confirm: { type: "boolean", description: "true APLICA a migração; ausente/false só previsualiza" },
                },
                additionalProperties: false,
            },
            handler: async (args) => {
                const wd = toolCwd();
                const c = await connect(wd);
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                const to = String((args && args.toProjectId) || c.projectId || "").trim();
                const fallback = resolveFallbackProjectId(wd);
                const from = String((args && args.fromProjectId) || fallback || "").trim();
                if (!from || !to) return "Não consegui determinar os escopos. Passe fromProjectId e toProjectId explicitamente.";
                if (from === to) return `Escopos iguais ("${from}") — nada a migrar.`;

                const pv = await previewMigration(c.client, from, to, { limit: 200 });
                if (pv.error) return "Erro ao previsualizar: " + pv.error;
                if (pv.count === 0) return `Nenhum documento sob o escopo antigo "${from}". Nada a migrar.`;

                // Alerta de órfão só quando o "from" é de fato o escopo git-compartilhado deste workspace.
                const shared = from === fallback && /^git-/.test(fallbackStrength(wd));

                if (!(args && args.confirm)) {
                    const sample = pv.sample
                        .map((s, i) => `  ${i + 1}. [${s.id}] ${s.name || s.type || ""}${s.text ? " · " + s.text : ""}`)
                        .join("\n");
                    return (
                        `Prévia da migração (nada foi alterado):\n` +
                        `  de:   ${from}\n` +
                        `  para: ${to}\n` +
                        `  docs: ${pv.count}${pv.capped ? "+" : ""}\n` +
                        (sample ? sample + "\n" : "") +
                        (shared ? `\n⚠️ O escopo antigo é COMPARTILHADO (git). Migrar pode deixar a memória órfã para quem não tem o .memory/project.json.\n` : "") +
                        `\nRevise. Para APLICAR, rode de novo com confirm:true.`
                    );
                }

                const res = await migrateScope(c.client, from, to, {});
                if (!res.ok && res.reason) return `❌ Migração falhou: ${res.reason} (migrados até aqui: ${res.migrated}).`;
                let msg = `✅ Migração concluída: ${res.migrated} documento(s) movido(s) de "${from}" para "${to}".`;
                if (res.failed) msg += ` ${res.failed} falharam (${res.errors.slice(0, 3).map((e) => e.id).join(", ")}${res.errors.length > 3 ? "…" : ""}).`;
                return msg;
            },
        },

        {
            name: "memory_setup",
            description:
                "Provisiona o servidor de memória quando ele ainda não existe na máquina: se não houver daemon " +
                "vivo, baixa a release pública (verificada por sha256), sobe o servidor e aguarda ele anunciar. " +
                "Se já existir, apenas reusa. É o passo de bootstrap inicial — depois o próprio servidor cuida de " +
                "singleton e updates. Pode demorar na 1ª vez (download + warmup). Requer Java 21 no PATH.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            handler: async () => {
                const r = await ensureServer({ waitMs: 120000 });
                if (r.ok && r.reused) return `🧠 Memória já estava ONLINE (v${r.version || "?"}). Nada a fazer.`;
                if (r.ok && r.installed) return `✅ Servidor de memória instalado e ONLINE (v${r.version || "?"}). O recall do projeto já está disponível.`;
                if (r.pending) return `⏳ ${r.reason}. Tente memory_status em alguns segundos.`;
                return `❌ Não foi possível provisionar: ${r.reason}\nAlternativa: instale o mcp-memory-server manualmente (release em AllanSantos-DV/mcp-memory-server-releases).`;
            },
        },

        {
            name: "memory_status",
            description:
                "Mostra o estado da memória do projeto: se o daemon do servidor de memória está vivo, " +
                "a URL/porta e versão, e o project_id derivado do projeto aberto. Não altera nada.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            handler: async (_args, _invocation) => {
                const cwd = toolCwd();
                const c = await connect(cwd);
                if (!c.ok) {
                    const java = resolveJava();
                    const canProvision = autoProvisionEnabled();
                    return (
                        `🧠 Memória: OFFLINE — ${c.reason}.\n` +
                        (canProvision
                            ? `Posso instalar/subir o servidor automaticamente: rode memory_setup. (Java detectado: ${java}.)`
                            : `Auto-provisionamento desligado (COPILOT_MEMORY_AUTOPROVISION=0).`)
                    );
                }
                let status = "ok";
                try {
                    const h = await c.client.health();
                    status = (h && h.status) || "ok";
                } catch {
                    status = "sem resposta ao /health";
                }
                return [
                    `🧠 Memória: ONLINE (${status})`,
                    `daemon: ${c.url}${c.version ? ` (v${c.version})` : ""}`,
                    `projeto aberto: ${cwd}`,
                    `project_id: ${c.projectId ?? "(não resolvido — crie .memory/project.json na raiz OU use um repo com git remote)"}`,
                ].join("\n");
            },
        },

        {
            name: "memory_doctor",
            description:
                "Diagnostica o servidor de memória: daemon vivo (e componentes degradados), versão mínima para batch/" +
                "documentId/lifecycle, um recall de teste no projeto aberto e a capacidade de ingestão. Só leitura.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            handler: async () => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória: OFFLINE — ${c.reason}. Rode memory_setup ou aponte um servidor pelo memory_dashboard.`;
                return formatDoctor(await runDoctor({ url: c.url, client: c.client, projectId: c.projectId }));
            },
        },

        {
            name: "memory_dashboard",
            description:
                "Abre o painel visual da memória no canvas lateral: saúde do daemon, escopo do projeto (com a " +
                "escada de resolução do project_id), documentos recentes, skills e busca escopada. Só leitura.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            handler: async () => {
                if (!hostSession || !dashboard) return "Painel indisponível nesta sessão (host não conectado).";
                try {
                    await dashboard.ensureServer();
                    await hostSession.rpc.canvas.open({ canvasId: DASHBOARD_CANVAS_ID, instanceId: DASHBOARD_INSTANCE_ID });
                    return "🧠 Painel de memória aberto no canvas lateral.";
                } catch (e) {
                    return "Não consegui abrir o painel: " + (e?.message || e);
                }
            },
        },

        {
            name: "memory_search",
            description:
                "Busca semântica na memória DO PROJETO aberto (escopada por project_id — nunca traz " +
                "memória de outros produtos). Use para recuperar decisões, conhecimento ou notas específicas " +
                "além do que já entrou automaticamente no contexto.",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string", description: "O que buscar" },
                    topK: { type: "integer", description: "Máximo de resultados (padrão 5)" },
                    type: { type: "string", description: "Só documentos deste tipo (ex.: skill, decision). Sem isso, todos os tipos." },
                },
                required: ["query"],
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                let r;
                try {
                    r = await c.client.search(String(args.query || ""), { topK: args.topK || 5, metadata: { project_id: c.projectId, ...(args.type ? { type: String(args.type) } : {}) } });
                } catch (e) {
                    return "Erro na busca: " + (e?.message || e);
                }
                const hits = (r && r.results) || [];
                if (!hits.length) return `Nada encontrado na memória do projeto (${c.projectId}).`;
                return hits.map((h, i) => `${i + 1}. (${(Number(h.score) || 0).toFixed(2)}) [${h.documentId}]\n   ${clamp(h.text, 240)}`).join("\n");
            },
        },

        {
            name: "memory_recent",
            description: "Lista os documentos mais recentes da memória DO PROJETO aberto (escopado por project_id).",
            parameters: {
                type: "object",
                properties: { limit: { type: "integer", description: "Máximo de itens (padrão 10)" } },
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                let r;
                try {
                    r = await c.client.recent({ limit: args.limit || 10, metadata: { project_id: c.projectId } });
                } catch (e) {
                    return "Erro: " + (e?.message || e);
                }
                const docs = (r && r.data) || [];
                if (!docs.length) return `Sem documentos recentes no projeto (${c.projectId}).`;
                return docs.map((d, i) => `${i + 1}. [${d.id}] ${clamp(d.content, 160)}`).join("\n");
            },
        },

        {
            name: "memory_get",
            description: "Recupera o conteúdo completo de um documento da memória pelo seu id (drill-down de um item mostrado na busca/recall).",
            parameters: {
                type: "object",
                properties: { documentId: { type: "string", description: "Id do documento" } },
                required: ["documentId"],
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                let d;
                try {
                    d = await ownDocument(c.client, c.projectId, String(args.documentId || ""));
                } catch (e) {
                    return "Documento não encontrado ou recusado: " + (e?.message || e);
                }
                const meta = d.metadata ? JSON.stringify(d.metadata) : "{}";
                return `[${d.id}]\nmetadata: ${meta}\n\n${d.content || ""}`;
            },
        },

        {
            name: "memory_save",
            description:
                "Salva uma decisão/nota/conhecimento na memória DO PROJETO aberto, carimbando o escopo (project_id). " +
                "Isolado ao projeto — não afeta outros produtos. Para procedimentos reusáveis (skills), use memory_save_skill; " +
                "para destilar aprendizados da sessão em skills, use memory_distill.",
            parameters: {
                type: "object",
                properties: {
                    content: { type: "string", description: "O conteúdo a salvar" },
                    type: { type: "string", description: "Categoria: knowledge (padrão), decision, note, bugfix" },
                    tags: { type: "array", items: { type: "string" }, description: "Tags para busca futura" },
                },
                required: ["content"],
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                const content = String(args.content || "").trim();
                if (!content) return "Conteúdo vazio — nada salvo.";
                // scopedMeta aplica os defaults/branch do .memory/project.json (paridade REST); o
                // type/source/tags do chamador vencem.
                const extra = { type: args.type || "knowledge", source: "copilot" };
                if (Array.isArray(args.tags) && args.tags.length) extra.tags = args.tags;
                const metadata = scopedMeta(c, extra);
                let res;
                try {
                    res = await c.client.save(content, metadata);
                } catch (e) {
                    return "Erro ao salvar: " + (e?.message || e);
                }
                const id = (res && (res.id || res.documentId)) || "?";
                return `Salvo na memória do projeto (${c.projectId}) · id=${id} · type=${metadata.type}`;
            },
        },

        {
            name: "memory_save_document",
            description:
                "Salva um ou vários documentos JÁ TRATADOS (curados/consolidados) na memória do projeto, com upsert " +
                "IDEMPOTENTE via documentId (o servidor ≥2.33.0 re-escreve o MESMO doc em vez de duplicar). " +
                "Use quando o servidor estiver com a curadoria local desligada (features.ingestion=false): " +
                "você consolida vários turnos user/assistant (sem tool calls/results), destila o que é " +
                "generalizável e salva por tipo (decision/knowledge/note). Para conhecimento cru do momento, " +
                "use memory_save; para skills reusáveis, use memory_save_skill. Consulte memory_ingest_guide " +
                "para o template de documento tratado e o ritmo de consolidação. " +
                "Para batch: passe um array de documentos no campo 'documents'.",
            parameters: {
                type: "object",
                properties: {
                    content: { type: "string", description: "O documento já tratado (template: título + Contexto + Decisão/Fato + Porquê + Aplicar quando)" },
                    documentId: { type: "string", description: "Id ESTÁVEL para upsert idempotente (ex.: 'dec-rest-contract-007'); sem ele o servidor cria um novo" },
                    type: { type: "string", description: "Categoria: decision, knowledge (padrão), note, bugfix" },
                    tags: { type: "array", items: { type: "string" }, description: "Tags para busca futura" },
                    documents: {
                        type: "array",
                        description: "Array de documentos para batch (máx. 20). Cada item: {content, documentId?, type?, tags?}",
                        items: {
                            type: "object",
                            properties: {
                                content: { type: "string" },
                                documentId: { type: "string" },
                                type: { type: "string" },
                                tags: { type: "array", items: { type: "string" } },
                            },
                            required: ["content"],
                        },
                    },
                },
                anyOf: [
                    { required: ["content"] },
                    { required: ["documents"] },
                ],
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);

                // Modo batch: array de documentos
                if (Array.isArray(args.documents) && args.documents.length > 0) {
                    if (args.documents.length > MAX_BATCH_DOCUMENTS) return `Lote recusado: recebi ${args.documents.length} documentos e o máximo por chamada é ${MAX_BATCH_DOCUMENTS}. Divida em lotes menores; nada foi gravado.`;
                    const docs = args.documents;
                    const batchDocs = docs.map((d) => {
                        const content = String(d.content || "").trim();
                        const extra = { type: d.type || "knowledge", source: "copilot" };
                        if (Array.isArray(d.tags) && d.tags.length) extra.tags = d.tags;
                        const metadata = scopedMeta(c, extra);
                        return { content, metadata, documentId: d.documentId };
                    }).filter((d) => d.content); // remove vazios

                    if (!batchDocs.length) return "Nenhum documento válido no batch.";
                    const foreign = await foreignIdRefusal(c, batchDocs.map((d) => d.documentId));
                    if (foreign) return foreign;
                    if (batchDocs.length === 1 || !c.client.supports("batch") && c.client.capabilities.known) {
                        if (batchDocs.length > 1) return saveIndividually(c, batchDocs);
                        // Fallback para 1 doc: usa save individual
                        const doc = batchDocs[0];
                        try {
                            const idDropped = documentIdUnsupported(c, doc.documentId);
                            const res = await c.client.save(doc.content, doc.metadata, { documentId: idDropped ? undefined : doc.documentId });
                            const id = (res && (res.id || res.documentId)) || doc.documentId || "?";
                            const upsert = doc.documentId && !idDropped ? " · upsert idempotente" : "";
                            return `Documento tratado salvo (${c.projectId}) · id=${id}${upsert} · type=${doc.metadata.type}${idDropped ? idDroppedNote(c) : ""}`;
                        } catch (e) {
                            return "Erro ao salvar: " + (e?.message || e);
                        }
                    }

                    // Batch real
                    try {
                        const res = await c.client.saveBatch(batchDocs);
                        const succeeded = res.succeeded || 0;
                        const failed = res.failed || 0;
                        const ids = (res.results || []).filter((r) => r.status === "ok").map((r) => r.id).join(", ");
                        return `Batch salvo (${c.projectId}) · ${succeeded} sucesso(s), ${failed} falha(s)${ids ? " · ids=" + ids : ""}`;
                    } catch (e) {
                        return "Erro no batch: " + (e?.message || e);
                    }
                }

                // Modo single: documento individual
                const content = String(args.content || "").trim();
                if (!content) return "Conteúdo vazio — nada salvo.";
                const extra = { type: args.type || "knowledge", source: "copilot" };
                if (Array.isArray(args.tags) && args.tags.length) extra.tags = args.tags;
                const metadata = scopedMeta(c, extra);
                const foreign = await foreignIdRefusal(c, [args.documentId]);
                if (foreign) return foreign;
                const idDropped = documentIdUnsupported(c, args.documentId);
                let res;
                try {
                    res = await c.client.save(content, metadata, { documentId: idDropped ? undefined : args.documentId });
                } catch (e) {
                    return "Erro ao salvar: " + (e?.message || e);
                }
                const id = (res && (res.id || res.documentId)) || args.documentId || "?";
                const upsert = args.documentId && !idDropped ? " · upsert idempotente" : "";
                return `Documento tratado salvo (${c.projectId}) · id=${id}${upsert} · type=${metadata.type}${idDropped ? idDroppedNote(c) : ""}`;
            },
        },

        {
            name: "memory_ingest_guide",
            description:
                "Retorna o GUIA de ingestão para o modo 'curadoria local desligada' (features.ingestion=false): " +
                "como limpar o transcript cru (só user+assistant, sem tool calls/results), consolidar turnos a " +
                "cada intervalo, destilar o que é generalizável, salvar por tipo com documentId estável e o " +
                "template de documento tratado. Use ANTES de memory_save_document quando for consolidar a conversa.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            handler: async () => INGESTION_GUIDE,
        },

        {
            name: "memory_distill",
            description:
                "DESTILADOR de aprendizado (curadoria por AGENTE): força AGORA a curadoria dos checkpoints e turnos " +
                "ainda não processados desta sessão. Um agente curador (LLM) LÊ a conversa (usuário+assistente, sem " +
                "ruído de tool) e extrai lições reusáveis — técnicas E comportamentais (anti-padrões do assistente que " +
                "você criticou) — de forma SEMÂNTICA, salvando-as escopadas no projeto. Já roda sozinho em background no " +
                "início da sessão; use esta tool só para adiantar. Incremental: não recura o que já foi curado.",
            parameters: {
                type: "object",
                properties: {
                    reason: { type: "string", description: "Opcional: o marco que justifica curar agora (ex.: 'testes passaram')" },
                },
                additionalProperties: false,
            },
            handler: async (args, invocation) => {
                const wd = toolCwd();
                const c = await connect(wd);
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                const getEvents = hostHistoryReader();
                if (!getEvents) return "Histórico indisponível: a session do host não expõe getEvents (plugin carregado pelo host?).";
                const sid = invocation?.sessionId || SELF_SESSION_ID;
                const sum = await runCuration({
                    sessionId: sid,
                    workingDirectory: wd,
                    getEvents,
                    batchPersist: makeBatchPersistSkill(c, sid, wd),
                    maxUnits: 2,
                });
                if (!sum.checkpoints && !sum.liveBlocks && !sum.skills) {
                    return `🧠 Nada novo a curar — tudo já processado.${sum.errors.length ? " Avisos: " + sum.errors.slice(0, 2).join("; ") : ""}`;
                }
                let msg = `🧠 Curadoria: ${sum.skills} skill(s) salva(s) de ${sum.checkpoints} checkpoint(s) + ${sum.liveBlocks} bloco(s) de turnos vivos.`;
                if (sum.remaining) msg += ` Faltam ~${sum.remaining} unidade(s) — chame de novo para continuar (o background também segue curando).`;
                if (sum.errors.length) msg += ` (${sum.errors.length} aviso(s): ${sum.errors.slice(0, 2).join("; ")})`;
                return msg;
            },
        },

        {
            name: "memory_skill_guide",
            description:
                "Retorna o GUIA de autoria de skill de memória (o quê / porquê / fazer / não fazer): formato " +
                "name+description PT + corpo EN (## What / ## When to use / ## Do / ## Don't), regras da description " +
                "(específica, com 'não use quando'), atomicidade, pitfalls e um exemplo real. " +
                "Chame ANTES de memory_save_skill quando for destilar um aprendizado em skill.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            handler: async () => SKILL_GUIDE,
        },

        {
            name: "memory_save_skill",
            description:
                "Salva uma SKILL de conhecimento (procedimento reusável) na memória do projeto aberto. " +
                "name+description em PT (casam com a busca em PT); body em EN com seções ## What / ## When to use / ## Do / ## Don't. " +
                "Em dúvida sobre o formato, chame memory_skill_guide antes. " +
                "Nasce como CANDIDATE (não entra em recall automático até ser promovida). NÃO sobrescreve skill similar existente. " +
                "Skills globais estão desabilitadas no MVP (apenas projeto).",
            parameters: {
                type: "object",
                properties: {
                    name: { type: "string", description: "Nome curto em PT (≤64)" },
                    description: { type: "string", description: "PT (≤1024): o que faz E quando usar (e quando NÃO usar)" },
                    body: { type: "string", description: "Corpo em EN. Seções: ## What / ## When to use / ## Do / ## Don't" },
                    tags: { type: "array", items: { type: "string" }, description: "Tags de recuperação" },
                    evidence: { type: "array", items: { type: "string" }, description: "Ids de evidência (de memory_distill: ids de [TOOL success=true]/[USER confirmação]) que provam que a skill é verificada. Recomendado ao destilar." },
                },
                required: ["name", "description", "body"],
                additionalProperties: false,
            },
            handler: async (args, invocation) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                const v = validateSkill(args);
                if (!v.ok) return "Skill inválida:\n- " + v.errors.join("\n- ");
                // Duplicação temporal (ledger): a mesma lição já foi destilada antes?
                const fp = fingerprint(c.projectId, args.name, args.description);
                const prior = findFingerprint(fp);
                // Dedup PRÉVIO — guardrail: NÃO sobrescreve, só avisa. Busca SEM minScore: passar
                // minScore faz o servidor entrar num modo de score NÃO-normalizado (BM25/híbrido,
                // escala ~0..N) em vez do cosine 0..1 — validado ao vivo (sem minScore=0.63; com
                // minScore=17.9/85.9 pra mesma dupla). Aplicamos o corte no CLIENTE sobre o cosine:
                // só >=0.90 é duplicata REAL. Assim skills do mesmo domínio (ex.: várias sobre o SDK
                // do Copilot) não se bloqueiam entre si por vocabulário compartilhado.
                try {
                    const sim = await c.client.search(`${args.name}\n${args.description}`, { topK: 3, metadata: { project_id: c.projectId } });
                    const dupe = (sim.results || []).find((r) => Number(r.score) >= 0.90);
                    if (dupe) {
                        return `⚠️ Já existe skill muito similar (cosine ${(Number(dupe.score) || 0).toFixed(2)}) [${dupe.documentId}]. NÃO sobrescrevi. Revise com memory_get; para substituir, invalide a antiga (memory_invalidate_skill) e recrie.`;
                    }
                } catch { /* dedup best-effort */ }
                if (prior) {
                    return `⚠️ Lição equivalente já destilada ${prior.occurrences}× antes (ledger, fp=${fp}). Recorrência é sinal de que é generalizável, mas NÃO duplique: promova/revise a skill existente em vez de criar outra. Se for genuinamente nova, ajuste name/description.`;
                }
                const evidence = Array.isArray(args.evidence) && args.evidence.length ? args.evidence : ["agent_capture"];
                const { content, metadata } = buildSkillDocument({ ...args, projectId: c.projectId, sessionId: invocation?.sessionId, evidence });
                let res;
                try {
                    res = await c.client.save(content, metadata);
                } catch (e) {
                    return "Erro ao salvar skill: " + (e?.message || e);
                }
                const id = (res && (res.id || res.documentId)) || "?";
                // registra no ledger de destilação (duplicação temporal)
                recordDistillation({ sessionId: invocation?.sessionId, projectId: c.projectId, name: args.name, description: args.description, memoryId: id });
                const hasRealEvidence = Array.isArray(args.evidence) && args.evidence.length;
                const warn = v.warnings.length ? "\nAvisos: " + v.warnings.join("; ") : "";
                const evNote = hasRealEvidence ? "" : "\n⚠️ Sem evidência citada — se veio de destilação, cite os ids de tool success/confirmação (o gate de qualidade depende disso).";
                return `Skill salva como CANDIDATE · id=${id} · project_id=${c.projectId}${warn}${evNote}\nEla NÃO entra em recall automático até ser validada com memory_promote_skill.`;
            },
        },

        {
            name: "memory_promote_skill",
            description:
                "Promove uma skill CANDIDATE a ATIVA — só então ela passa a entrar no recall automático. " +
                "Use apenas após validar que a skill está correta e é reusável (é o gate de qualidade: nada auto-injetável sem confirmação).",
            parameters: {
                type: "object",
                properties: { documentId: { type: "string", description: "Id da skill candidate" } },
                required: ["documentId"],
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                let doc;
                try {
                    doc = await ownDocument(c.client, c.projectId, String(args.documentId || ""));
                } catch (e) {
                    return "Skill não encontrada ou recusada: " + (e?.message || e);
                }
                const md = doc.metadata || {};
                if (md.status === FORGOTTEN) return `Documento [${args.documentId}] está esquecido; restaure-o com memory_restore antes de promover.`;
                if (md.type !== TYPE_CANDIDATE) return `Documento [${args.documentId}] não é uma skill candidate (type=${md.type}). Nada a promover.`;
                const upserts = { type: TYPE_ACTIVE, status: "active", confidence: "medium", promoted_at: new Date().toISOString() };
                // Lifecycle (ADR-016, servidor ≥2.19.0): PATCH metadata-only — NÃO re-chunka/re-embeda.
                try {
                    await c.client.patchMetadata(String(args.documentId || ""), upserts);
                } catch (e) {
                    return `Erro ao promover [${args.documentId}]: ${e?.message || e}. A promoção usa PATCH /documents/{id} (metadata-only, ADR-016) — requer o servidor native-java 2.19.0+. Atualize o servidor.`;
                }
                return `Skill [${args.documentId}] PROMOVIDA → ativa (metadata-only, sem re-chunkar). Agora entra no recall automático (bloco skill do projeto).`;
            },
        },

        {
            name: "memory_invalidate_skill",
            description:
                "Invalida uma skill (ou documento) pelo id — o CAMINHO DE SAÍDA para conhecimento errado ou desatualizado, " +
                "para não contaminar recalls futuros. A skill SAI do recall mas os bytes são PRESERVADOS (auditável/reversível, " +
                "lifecycle ADR-016). Recusa invalidar conteúdo curado por humano (source diferente do auto-capture).",
            parameters: {
                type: "object",
                properties: {
                    documentId: { type: "string", description: "Id do documento/skill" },
                    reason: { type: "string", description: "Por que está invalidando" },
                },
                required: ["documentId"],
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                try {
                    const doc = await ownDocument(c.client, c.projectId, String(args.documentId || ""));
                    if (humanSource(doc)) {
                        return `Recusado: [${args.documentId}] tem source="${doc.metadata.source}" (curado por humano/outra fonte). Auto-capture não remove conteúdo humano.`;
                    }
                } catch (e) {
                    return "Recusado: " + (e?.message || e);
                }
                // Lifecycle (ADR-016, servidor ≥2.19.0): verdict=wrong → sai do recall (hard-filter),
                // PRESERVANDO os bytes (auditável/reversível). Provado ao vivo: some do search e do
                // compose, GET continua retornando o content. Sem fallback destrutivo (DELETE apagaria
                // os bytes, violando o invariante ADR-007/008).
                try {
                    await c.client.feedback(String(args.documentId || ""), "wrong", { reason: args.reason || "invalidada pelo agente" });
                    await c.client.patchMetadata(String(args.documentId || ""), { status: FORGOTTEN });
                } catch (e) {
                    return `Erro ao invalidar [${args.documentId}]: ${e?.message || e}. A invalidação usa POST /documents/{id}/feedback (lifecycle, ADR-016) — requer o servidor native-java 2.19.0+ (e o feedback habilitado). Atualize o servidor.`;
                }
                return `Invalidada [${args.documentId}] (lifecycle: verdict=wrong → sai do recall, bytes preservados)${args.reason ? " · motivo: " + args.reason : ""}.`;
            },
        },

        {
            name: "memory_list_skills",
            description: "Lista as skills (candidate e ativas) da memória do projeto aberto — para revisar, promover, invalidar ou evitar duplicar.",
            parameters: {
                type: "object",
                properties: { limit: { type: "integer", description: "Máximo de itens (padrão 20)" } },
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                const out = [];
                for (const t of [TYPE_ACTIVE, TYPE_CANDIDATE]) {
                    try {
                        const r = await c.client.list({ limit: args.limit || 20, metadata: { project_id: c.projectId, type: t } });
                        for (const d of (r && r.data) || []) {
                            const nm = (d.metadata && d.metadata.name) || "(sem nome)";
                            const st = (d.metadata && d.metadata.status) || (t === TYPE_ACTIVE ? "active" : "candidate");
                            out.push(`- [${d.id}] ${nm} · ${st}`);
                        }
                    } catch (e) {
                        return `Erro ao listar as skills (${t}) do projeto ${c.projectId}: ${e?.message || e}`;
                    }
                }
                if (!out.length) return `Sem skills no projeto (${c.projectId}).`;
                return `Skills do projeto (${c.projectId}):\n` + out.join("\n");
            },
        },

        {
            name: "memory_restore",
            description: "Traz de volta um documento esquecido ou invalidado do projeto aberto: grava os bytes preservados como documento novo, sem a marca de esquecido, e devolve o novo id (skill ativa volta como candidate; cada esquecido restaura uma vez).",
            parameters: {
                type: "object",
                properties: { documentId: { type: "string", description: "Id do documento esquecido" } },
                required: ["documentId"],
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                try {
                    const r = await restoreDocument(c.client, c.projectId, String(args.documentId || ""));
                    return `Restaurado [${r.restoredFrom}] como documento novo [${r.id}]; o esquecido continua marcado.`;
                } catch (e) {
                    return "Erro ao restaurar: " + (e?.message || e);
                }
            },
        },

        {
            name: "memory_forget",
            description:
                "Esquece um documento da memória do projeto aberto. Padrão: marca como errado (sai do recall, os bytes ficam); " +
                "com hardDelete apaga de vez, mas isso só funciona se o usuário ligou COPILOT_MEMORY_ALLOW_HARD_DELETE=1 no ambiente. Só age em documento do próprio projeto.",
            parameters: {
                type: "object",
                properties: {
                    documentId: { type: "string", description: "Id do documento" },
                    reason: { type: "string", description: "Motivo (opcional)" },
                    hardDelete: { type: "boolean", description: "true = apagar definitivamente (irreversível); só vale para documento já esquecido e exige confirmHardDelete; documento de origem humana nunca é apagado de vez" },
                    confirmHardDelete: { type: "string", description: "Com hardDelete: o código de uso único que a própria ferramenta devolve na primeira chamada; mostre o documento ao usuário e repita a chamada com o código só depois do OK explícito dele (a barreira real é a variável de ambiente, que só o usuário define)" },
                },
                required: ["documentId"],
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                try {
                    const r = await forgetDocument(c.client, c.projectId, String(args.documentId || ""), { reason: args.reason, hardDelete: args.hardDelete === true, confirmHardDelete: args.confirmHardDelete });
                    return r.mode === "delete" ? `Apagado [${r.id}] (definitivo).` : `Esquecido [${r.id}] (marcado como errado: sai do recall, bytes preservados). Para trazer de volta use memory_restore com este id.`;
                } catch (e) {
                    return "Erro ao esquecer: " + (e?.message || e);
                }
            },
        },

        {
            name: "memory_why",
            description:
                "Mostra o que o recall automático injetou no último prompt (itens e ids), para o usuário conferir por que o agente " +
                "respondeu assim. Com forget=<id> esquece um item errado (mesmo caminho do memory_forget). Só vale para esta sessão.",
            parameters: {
                type: "object",
                properties: { forget: { type: "string", description: "Id de um item do recall para esquecer (opcional)" } },
                additionalProperties: false,
            },
            handler: async (args) => {
                if (args.forget) {
                    const c = await connect(toolCwd());
                    if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                    if (!c.projectId) return buildScopeAlert(c.workdir);
                    try {
                        const r = await forgetDocument(c.client, c.projectId, String(args.forget), { reason: "esquecida a partir do recall injetado" });
                        return `Esquecido [${r.id}] (marcado como errado: sai do recall, bytes preservados).`;
                    } catch (e) {
                        return "Erro ao esquecer: " + (e?.message || e);
                    }
                }
                if (!lastInjectedRecall) return "Nenhum recall foi injetado nesta sessão ainda.";
                return `Recall injetado às ${lastInjectedRecall.at} (projeto ${lastInjectedRecall.projectId ?? "—"}):\n\n${lastInjectedRecall.text}\n\nPara tirar um item errado: memory_why com forget=<id>.`;
            },
        },

        {
            name: "memory_export",
            description: "Exporta toda a memória do projeto aberto para um arquivo JSON (backup/migração). Só leitura no servidor.",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "Caminho do arquivo .json de destino (não pode já existir)" },
                    overwrite: { type: "boolean", description: "true = sobrescrever um arquivo existente" },
                },
                required: ["path"],
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                try {
                    const r = await exportProject(c.client, c.projectId, projectPath(c, args.path), { overwrite: args.overwrite === true });
                    return `Exportei ${r.count} documento(s) de ${c.projectId} para ${r.path}.`;
                } catch (e) {
                    return "Erro ao exportar: " + (e?.message || e);
                }
            },
        },

        {
            name: "memory_import",
            description:
                "Importa documentos de um arquivo gerado por memory_export (.json) ou o JSONL de memórias do Copilot CLI (.jsonl) para o projeto aberto (o project_id é sempre o do " +
                "projeto atual). Usa lote quando o servidor suporta. Reimportar no mesmo projeto de origem é idempotente (servidor 2.33+); em outro projeto cria documentos novos. " +
                "No JSONL, memórias de escopo de usuário são ignoradas e avisadas.",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "Caminho do arquivo .json exportado ou .jsonl do Copilot CLI" },
                    dryRun: { type: "boolean", description: "true = só conta o que seria importado, sem gravar" },
                },
                required: ["path"],
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                try {
                    const r = await importProject(c.client, c.projectId, projectPath(c, args.path), { dryRun: args.dryRun === true });
                    if (r.dryRun) return `Simulação para ${c.projectId}: ${r.importable} importável(is), ${r.failed} ignorada(s)${r.errors.length ? " · " + r.errors.join(" | ") : ""}. Nada foi gravado.`;
                    return `Importei para ${c.projectId}: ${r.succeeded} sucesso(s), ${r.failed} falha(s)${r.errors.length ? " · " + r.errors.slice(0, 4).join(" | ") : ""}.`;
                } catch (e) {
                    return "Erro ao importar: " + (e?.message || e);
                }
            },
        },

        {
            name: "memory_export_agents_md",
            description:
                "Gera um AGENTS.md com as skills ativas do projeto aberto, para outros agentes (Claude Code, Cursor...) lerem no mesmo " +
                "repo. Não sobrescreve um AGENTS.md existente sem overwrite:true (o arquivo costuma ir para o git).",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "Destino (padrão: AGENTS.md na raiz do workspace)" },
                    overwrite: { type: "boolean", description: "true = sobrescrever um arquivo existente" },
                },
                additionalProperties: false,
            },
            handler: async (args) => {
                const c = await connect(toolCwd());
                if (!c.ok) return `🧠 Memória offline: ${c.reason}`;
                if (!c.projectId) return buildScopeAlert(c.workdir);
                try {
                    const { join } = await import("node:path");
                    const target = projectPath(c, args.path ? String(args.path) : join(c.workdir, "AGENTS.md"));
                    const skills = (await listAllDocuments(c.client, c.projectId, { type: TYPE_ACTIVE })).filter((d) => d.metadata?.status !== FORGOTTEN);
                    if (!skills.length) return `Sem skills ativas em ${c.projectId}: nada a exportar.`;
                    await writeAgentsMd(target, renderAgentsMd(c.projectId, skills), { overwrite: args.overwrite === true });
                    return `AGENTS.md gerado com ${skills.length} skill(s) em ${target}.`;
                } catch (e) {
                    return "Erro ao gerar o AGENTS.md: " + (e?.message || e);
                }
            },
        },

        {
            name: "memory_gate",
            description:
                "Gate obrigatório do projeto (opt-in, por repositório). action=status (padrão) mostra se está " +
                "ligado + policies ativas; action=enable liga o gate escrevendo o hook PreToolUse no " +
                ".github/hooks/hooks.json do repo aberto (barra git push sem revisão externa); action=disable desliga. " +
                "O gate é um command hook determinístico; as regras vivem como dados (policies + recibos locais). " +
                "Ligar taxa só ESTE repo — nunca as outras sessões da máquina.",
            parameters: {
                type: "object",
                properties: {
                    action: { type: "string", enum: ["status", "enable", "disable"], description: "status (padrão), enable ou disable" },
                },
                additionalProperties: false,
            },
            handler: async (args) => {
                const repo = toolCwd();
                const action = args.action || "status";
                try {
                    if (action === "enable") {
                        const seed = ensureSeeded();
                        const r = enableGate(repo);
                        const pol = readPolicies();
                        return [
                            `🚧 Gate LIGADO neste repositório.`,
                            `hooks.json: ${r.hooksJson}`,
                            `script: ${r.hookScript}`,
                            seed.seeded ? `policies semeadas: ${seed.count}` : `policies existentes: ${pol.length}`,
                            `Ativas: ${pol.map((p) => `${p.gate_id}(${p.enforcement}/${p.decision || "-"})`).join(", ") || "(nenhuma)"}`,
                            `⚠️ Vale a partir da PRÓXIMA sessão neste repo (userHooks carregam no início da sessão).`,
                            `Para publicar: rode memory_gate_review antes do git push (gera o recibo do commit atual).`,
                        ].join("\n");
                    }
                    if (action === "disable") {
                        const r = disableGate(repo);
                        return `Gate DESLIGADO neste repositório.\nhooks.json: ${r.hooksJson}${r.changed ? "" : " (nada a remover)"}`;
                    }
                    // status
                    const st = gateStatus(repo);
                    const pol = readPolicies();
                    return [
                        `🚧 Gate: ${st.enabled ? "LIGADO" : "desligado"} (repo: ${repo})`,
                        `hooks.json: ${st.hooksJson}`,
                        `script: ${st.hookScript}${st.scriptExists ? "" : " ⚠️ NÃO ENCONTRADO"}`,
                        `policies (${pol.length}): ${pol.map((p) => `${p.gate_id}(${p.enforcement}/${p.decision || "-"})`).join(", ") || "(nenhuma — rode enable p/ semear)"}`,
                    ].filter(Boolean).join("\n");
                } catch (e) {
                    return "Erro no gate: " + (e?.message || e);
                }
            },
        },

        {
            name: "memory_gate_review",
            description:
                "Roda o REVISOR EXTERNO sobre o que um git push enviaria (diff dos commits à frente do upstream) e, " +
                "se o parecer sair LIMPO, grava o RECIBO que libera o push do commit atual. É a forma de cumprir o " +
                "gate 'review-before-push'. A revisão roda num subprocesso independente (anti-echo-chamber); o recibo " +
                "é amarrado ao SHA de HEAD — se você commitar de novo, o recibo perde a validade e exige nova revisão. " +
                "Use override + reason só em emergência (break-glass auditado).",
            parameters: {
                type: "object",
                properties: {
                    override: { type: "boolean", description: "Break-glass: pula a revisão e libera (exige reason). Auditado." },
                    reason: { type: "string", description: "Motivo do override (obrigatório se override=true)." },
                    model: { type: "string", description: "Modelo do revisor (opcional)." },
                },
                additionalProperties: false,
            },
            handler: async (args) => {
                const repo = toolCwd();
                try {
                    if (args.override) {
                        const r = overrideReceipt(repo, { reason: args.reason });
                        if (!r.ok) return "Override recusado: " + r.error;
                        return `⚠️ BREAK-GLASS: push liberado por override auditado (commit ${String(r.subject).slice(0, 10)}).\nMotivo: ${args.reason}\nRecibo: ${r.receipt.actor} · expira ${r.receipt.expiry}`;
                    }
                    const res = await runGateReview({ repoRoot: repo, model: args.model });
                    if (!res.ok) return "Revisão não concluída: " + res.error;
                    if (res.clean) {
                        return [
                            `✅ Revisão externa LIMPA — recibo gravado (commit ${String(res.subject).slice(0, 10)}).`,
                            res.verdict?.summary ? `Resumo: ${res.verdict.summary}` : "",
                            `O git push do commit atual está liberado. (Se commitar de novo, revise outra vez.)`,
                        ].filter(Boolean).join("\n");
                    }
                    const finds = (res.verdict?.findings || []).map((f) => `- [${f.severity}] ${f.file || ""}: ${f.issue}${f.fix ? ` → ${f.fix}` : ""}`).join("\n");
                    return [
                        `⛔ Revisão externa achou problemas — push NÃO liberado (commit ${String(res.subject).slice(0, 10)}).`,
                        res.verdict?.summary ? `Resumo: ${res.verdict.summary}` : "",
                        finds || "(sem detalhes)",
                        `Corrija, commite e rode memory_gate_review de novo.`,
                    ].filter(Boolean).join("\n");
                } catch (e) {
                    return "Erro na revisão: " + (e?.message || e);
                }
            },
        },

        // Tools de GRAFO SEMÂNTICO (graph_*) — cliente REST do Session Graph Engine (native-java). Analisam
        // repos (o aberto ou externos via 'root') navegando o grafo em vez de garimpar arquivo por arquivo.
        ...graphTools({ toolCwd }),
];

// Compõe o additionalContext do hook: a NOTA de capacidade de ingestão (quando aplicável) vem ANTES do
// recall — é uma diretiva de comportamento do agente, não memória a relembrar. Sem nota nem recall → null.
function contextWithIngestNote(r, scaffoldBlock = null) {
    const note = ingestionCapabilityNote(r && r.features);
    const parts = [];
    if (r && r.notice) parts.push(r.notice);
    if (scaffoldBlock) parts.push(scaffoldBlock);
    if (note) parts.push(note);
    if (r && r.text) parts.push(r.text);
    return parts.length ? parts.join("\n\n") : null;
}

export const hooks = {
        // Abertura da sessão: injeta o estado/decisões do projeto aberto como contexto inicial.
        onSessionStart: async (input) => {
            rememberCwd(input.workingDirectory);
            // Servidor de memória — OPT-IN (não baixa mais em background). Resolve o estado UMA vez por
            // sessão e, se não há servidor usável (sem config e sem daemon, OU a URL configurada está fora
            // do ar), computa um aviso ACIONÁVEL para injeção — o download só acontece por AÇÃO EXPLÍCITA
            // do usuário (botão "Provisionar local" no canvas, ou a tool memory_setup). Nunca provisiona só.
            let serverBlock = null;
            let serverDown = false;
            if (!serverAlerted) {
                serverAlerted = true;
                try {
                    const sg = await serverGate();
                    if (sg.alert) { serverBlock = sg.alert; serverDown = !sg.usable; }
                } catch { /* fail-open */ }
            }
            const restartNote = supervisor.consumeNote();
            if (restartNote) serverBlock = serverBlock ? serverBlock + "\n\n" + restartNote : restartNote;
            // Curadoria de aprendizado (o distiller) em BACKGROUND, 1× por processo. Um agente curador lê os
            // checkpoints já curados + os turnos vivos e destila lições (técnicas E comportamentais),
            // salvando-as escopadas no projeto. Incremental via ledger (não recura). Delay curto para não
            // competir com o recall de abertura; fire-and-forget, nunca bloqueia nem derruba a sessão.
            if (!curationKicked && curationEnabled()) {
                curationKicked = true;
                const sid = input.sessionId;
                const wd = input.workingDirectory;
                setTimeout(() => {
                    (async () => {
                        try {
                            const c = await connect(wd);
                            if (!c.ok || !c.projectId) return;
                            const getEvents = hostHistoryReader();
                            if (!getEvents) return;
                            await runCuration({
                                sessionId: sid,
                                workingDirectory: wd,
                                getEvents,
                                batchPersist: makeBatchPersistSkill(c, sid, wd),
                                log: (m) => { try { hostSession?.log?.("[curator] " + m); } catch { /* ignore */ } },
                            });
                        } catch { /* background, fail-open */ }
                    })();
                }, 4000);
            }
            // Sem servidor usável → injeta o aviso e PARA (recall/scaffold não fazem sentido sem servidor;
            // o aviso manda o agente abrir o memory_dashboard p/ apontar o server OU autorizar o download).
            if (serverDown) return { additionalContext: serverBlock };
            if (!recallEnabled()) return serverBlock ? { additionalContext: serverBlock } : undefined;
            // Nudge asked-once de scaffold: se o escopo é FRÁGIL (path/nome) e eu ainda não perguntei
            // neste workspace, injeto UMA vez a guia p/ criar o .memory/project.json e marco "asked"
            // (nas próximas, silêncio — X de zero). Não força; a criação é decisão do agente/usuário.
            let scaffoldBlock = null;
            try {
                const wd = input.workingDirectory;
                if (shouldOfferScaffold(wd, isFragileScope(wd))) {
                    scaffoldBlock = scaffoldGuidance(wd, { suggestedName: inferSuggestedId(wd), suggestedProjectId: inferSuggestedId(wd) ? `owner/${inferSuggestedId(wd)}` : undefined });
                    markAsked(wd, "asked");
                }
            } catch { /* best-effort, nunca derruba a sessão */ }
            const preamble = [serverBlock, scaffoldBlock].filter(Boolean).join("\n\n") || null;
            try {
                const r = await recallBlock(input.workingDirectory, OPEN_QUERY, { minScore: 0.5 });
                if (r && r.text) return { additionalContext: contextWithIngestNote(r, preamble) };
                const note = ingestionCapabilityNote(r && r.features);
                if (note || (r && r.notice)) return { additionalContext: contextWithIngestNote(r, preamble) };
            } catch { /* hook nunca derruba a sessão */ }
            if (preamble) return { additionalContext: preamble };
        },

        /**
         * Hook onSubagentStart: o recall do projeto entra no prompt inicial do subagente; a consulta vem do papel dele.
         * Technical doc: docs/scope/technical/_root.md#extension.mjs::hooks.onSubagentStart
         */
        onSubagentStart: async (input) => {
            rememberCwd(input.workingDirectory);
            if (!recallEnabled()) return;
            const q = [input.agentDisplayName || input.agentName, input.agentDescription].filter(Boolean).join(": ").trim();
            if (q.length < 12) return;
            try {
                const r = await recallBlock(input.workingDirectory, q, {}, { track: false });
                if (r && r.text) return { additionalContext: r.text };
            } catch { /* hook nunca derruba a sessão */ }
        },

        // A cada prompt: recall relevante ao que o usuário pediu (RAG por turno).
        onUserPromptSubmitted: async (input) => {
            rememberCwd(input.workingDirectory);
            if (!recallEnabled()) return;
            const q = String(input.prompt || "").trim();
            if (q.length < 4) return; // ignora prompts triviais
            try {
                const r = await recallBlock(input.workingDirectory, q);
                // Curadoria por TURNOS (modo ingestão client-side, features.ingestion=false): dispara em
                // background a consolidação dos turnos vivos a cada X prompts — NÃO a cada stop.
                maybeCureByTurns(input, r && r.features);
                if (r && r.text) return { additionalContext: contextWithIngestNote(r) };
                const note = ingestionCapabilityNote(r && r.features);
                if (note || (r && r.notice)) return { additionalContext: contextWithIngestNote(r) };
            } catch { /* hook nunca derruba a sessão */ }
        },
};

// Entry do host: só junta à sessão quando NÃO está em modo smoke/teste (evita joinSession no import,
// permitindo importar { tools, hooks } num harness isolado).
if (!process.env.COPILOT_MEMORY_SMOKE) {
    const { joinSession, createCanvas } = await import("@github/copilot-sdk/extension");
    // Painel visual (canvas): o server é SDK-free (lib/dashboard.mjs) e testável; o provisioner injeta
    // ensureServer sem acoplar o SDK ao módulo. createCanvas só existe aqui, no host.
    dashboard = new MemoryDashboard({
        cwdProvider: () => toolCwd(),
        provisioner: async () => ensureServer({ waitMs: 120000 }),
    });
    const memoryCanvas = createCanvas({
        id: DASHBOARD_CANVAS_ID,
        displayName: "Memory",
        description: "Painel da memória do projeto: saúde do daemon, escopo, documentos, skills e busca escopada.",
        open: async () => {
            await dashboard.ensureServer();
            return { title: DASHBOARD_TITLE, url: dashboard.url };
        },
    });
    const session = await joinSession({ tools, canvases: [memoryCanvas], hooks });
    hostSession = session;
    session.log?.("copilot-memory ativo — discovery + auto-provisionamento + recall two-tier + painel + tools de memória, skill e destilação.");
}
