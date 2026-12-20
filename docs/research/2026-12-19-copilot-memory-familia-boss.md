# copilot-memory na família Boss: estado e lacunas (2026-12-19)

Análise só de leitura do plugin `plugins/copilot-memory` (v1.17.1) contra o servidor MCP Memory (native-java), o Claude Code Boss 3.20.0 e o Codex Boss. Nada foi alterado no código.

## Material aplicado

- `2026-11-10-action-bridge-neutral-author.md`: mesma regra de autor neutro. Aplicada à comparação entre o vendado e o repositório de origem (ver lacuna 1).
- Pesquisas do codex-boss `docs/research/2026-10-31-paridade-claude-code-boss.md` e `docs/adr/0001-codexboss-harness.md`: o arquivo `docs/patterns/crowdcodeboss-harness.md` citado no pedido não existe no codex-boss (nem em outra branch); a matriz de paridade `tools/parity/matrix.json` e essa pesquisa são o padrão da família usado aqui, nos eixos medição, avisos, resiliência e doctor.
- CHANGELOG do claude-code-boss 3.20.0 (2026-12-16): servidor gerenciado, falha de atualização visível, ponte nativa.

## 1. Estado

| Item | Valor |
|---|---|
| Versão vendada | 1.17.1, tag `copilot-memory-v1.17.1` em `main` |
| Marketplace | `main` = `develop` = `origin` (b805404); `develop` não está à frente de `main` |
| Backlog do marketplace | sem item de copilot-memory |
| Instalado | `~/.copilot/extensions/copilot-memory` idêntico ao vendado (diff recursivo vazio, fora o carimbo do espelhador) |
| Repositório de origem | `main` à frente de `origin/main` por 1 commit (4a64ba6, persistência em lote, 2026-08-04) que já está no vendado; `plugin.json` da origem em 1.17.0 com autor pessoal; última tag v1.16.0 |

## 2. Como chega ao servidor

Cliente REST puro. A escada é: URL configurada (`COPILOT_MEMORY_DAEMON_URL` ou `config.json`) → registro `~/.mcp-memory/run/daemon.json` → nenhum. A saúde é `GET /health` (2 s no registro, 5 s na URL configurada); 200 e 503 contam como vivo, então servidor degradado não é tratado como inalcançável, como o Boss 3.16.0. URL configurada fora do ar não cai para o registro local.

Servidor ausente ou degradado:
- Ausente: o `onSessionStart` injeta o aviso `MEMÓRIA DESATIVADA` (ou `INALCANÇÁVEL`) mandando abrir o `memory_dashboard`; o recall não é injetado.
- Provisionamento é opt-in (`memory_setup` ou botão do painel): baixa o JAR da release pública, confere o sha256 (só se o `.sha256` existir), sobe `java -jar --daemon` desacoplado e espera o auto-anúncio. Exige Java 21 no PATH.
- Recall: compose 2,5 s, depois `context` escopado, depois `search`, com teto global de 3,5 s por prompt; acima disso injeta nada.

Comparação:

| | copilot-memory 1.17.1 | Claude Code Boss 3.20.0 | Codex Boss |
|---|---|---|---|
| Lançador | nenhum permanente; JAR baixado uma vez, sem supervisor | daemon gerenciado, porta em arquivo de estado, ponte nativa (C# AOT) por sessão, `healHungDaemon` | MCP Memory obrigatório (ADR 0001) |
| Descoberta | URL configurada > registro > nenhum | arquivo de estado da porta, pino do usuário | registro do servidor |
| Versão mínima | só filtra a release a baixar (>= 2.19.0); um servidor existente é reusado sem checar versão | 2.18 no doctor | 2.18 no doctor |
| Falha | aviso visível por contexto, sem retry nem disjuntor | uma linha por queda, retry com espera crescente, falha de atualização no próximo prompt | disjuntor (3 falhas, pausa de 5 min) |

## 3. O que chama no servidor e o efeito das mudanças do native-java

Rotas REST usadas (extraídas do código): `POST /api/v1/search`, `/context`, `/compose`, `/documents` (um ou `{documents:[...]}`), `GET /documents`, `GET /documents/recent`, `GET|PUT|PATCH|DELETE /documents/{id}`, `POST /documents/{id}/feedback`, `POST /api/v1/graph/<sub>`, `GET /health`.

O plugin não chama nenhuma tool MCP do servidor nem estas: `remove_duplicates`, `cleanup_memory`, `project_archive`, `webhook_*`, `list_documents`, `get_documents`.

| Mudança no native-java (develop, 2026-12-18) | Efeito no copilot-memory |
|---|---|
| `remove_duplicates` e `cleanup_memory` devolvem só prévia sem `dry_run:false` | nenhum: o plugin não os chama |
| `project_archive` inalterado | nenhum |
| `webhook_rotate` / `POST /api/v1/webhooks/rotate` | nenhum |
| `format=csv` em `GET /api/v1/documents` | nenhum enquanto o plugin não enviar `format`; `AdminCsv.requested` só liga o CSV quando pedido e o padrão é json |
| `as_of` em `get_documents` / `batch-get` | nenhum: o plugin lê por `GET /documents/{id}` |
| fix: escrita espera o lock e falha alto (`DatabaseBusyException`) | pode chegar como erro HTTP no `save`/`saveBatch`; o curador é fail-open e perde a lição daquela rodada sem retry (lacuna 6) |

## 4. Lacunas contra o padrão da família

| # | Eixo | Lacuna (evidência) | Correção, reusando o que existe | Tipo | Estado |
|---|---|---|---|---|---|
| 1 | Origem | `plugin.json` da origem ainda com autor pessoal e versão 1.17.0 < 1.17.1 vendado; o próximo sync reverte o autor neutro e o gate de bump recusa; o commit 4a64ba6 não foi enviado ao `origin` da origem | no repo de origem: autor neutro, versão >= 1.17.1, push de `main`; o `release.ps1` já vendora | técnico, repo copilot-memory | [x] feito (bd95c8a) |
| 2 | Resiliência | sem checagem de versão do servidor existente: `saveBatch` e `documentId` exigem >= 2.33.0, `feedback`/`PATCH` >= 2.19.0; servidor antigo dá HTTP 400 e a curadoria falha em silêncio | ler `version` do `/health` (já devolvido por `healthDetail`/`resolveDaemon`), comparar com `MIN_VERSION` de `provision.mjs` e cair para `save` unitário ou avisar | técnico, repo copilot-memory | [x] feito (7e153d3) |
| 3 | Doctor | não há doctor: só `memory_status` (daemon vivo, versão, `project_id`) e o painel | `memory_status` + `dashboard.mjs` já têm `health()`; acrescentar versão mínima, recall de teste e `features.ingestion` num comando `memory_doctor`, no molde de `doctor.mjs` do Codex Boss | técnico, repo copilot-memory | [x] feito (7e153d3) |
| 4 | Medição | a telemetria é local (`consumption.jsonl`: recalls, ponteiros, buscas de corpo); não mede latência nem falha do recall, nem recall degradado | `consumption.mjs` já registra por evento; acrescentar `ms` e `source` (compose/context/search/falha) e mostrar no painel | técnico, repo copilot-memory | [x] decidido (42069e0) |
| 5 | Avisos | o `onSessionStart` só avisa servidor ausente ou URL fora do ar; sem aviso de servidor degradado (o `/health` do daemon 3.2.0 desta máquina traz `rerank` em `degraded` com o status geral `healthy`) nem de versão abaixo do mínimo | `serverGate` + `buildServerAlert` já montam o aviso; um terceiro motivo `degraded`/`outdated` com o `status` e a `version` do `/health` | técnico, repo copilot-memory | [x] feito (7e153d3) |
| 6 | Resiliência | sem disjuntor nem retry: curador e recall falham em silêncio; um servidor lento é consultado a cada prompt | padrão do Codex Boss (3 falhas pausam 5 min) em torno de `recallBlock` e do flush do curador; erro de configuração não conta | técnico, repo copilot-memory | [x] feito (d474e72) |
| 7 | Lançador | sem supervisão: se o servidor cai no meio da sessão, nada o sobe (só o `memory_setup` manual) | o servidor já tem autostart de SO e a ponte do Boss achar o daemon; o plugin deve só continuar descobrindo (decisão de produto: manter cliente puro) | produto, decisão do dono | [x] feito (42069e0) |

Veredito: copilot-memory é cliente puro correto e compatível com as mudanças do native-java (nenhuma o afeta), mas está abaixo do padrão da família em doctor, medição, avisos de degradação e resiliência; a lacuna 1 é a mais urgente, porque faz o próximo sync desfazer o autor neutro.

Recomendação: tratar as lacunas 1 e 2 já (técnicas, pequenas, sem mudar o uso) e agrupar 3 a 6 numa entrega única do repo de origem, reusando `healthDetail`, `serverGate`/`buildServerAlert` e `consumption.mjs`. A lacuna 7 só entra se o dono quiser um servidor gerenciado pelo plugin.

## 5. Fechamento dos itens (2026-12-19, terceira rodada)

O código do plugin nasce no repositório de origem (`copilot-memory`), e esta vitrine só vende o que a origem publica
(AGENTS §2). Estado conferido em leitura na origem (tag `v1.18.0`, `main` em `be3145b`) e no que está vendado aqui
(`plugins/copilot-memory`, release `bd95c8a`, versão 1.18.0). Nada foi editado na origem.

| # | Item | Estado | Evidência |
|---|---|---|---|
| 1 | Origem desatualizada, autor e versão | **Feito** | Origem publicada: tag `v1.18.0` e `main` à frente de 1.17.0. Vendado aqui em `bd95c8a release(copilot-memory): v1.18.0`. O `plugin.json` vendado leva o nome público do dono como autor (regra de identidade; `tests/owner-identity.test.mjs`) |
| 2 | Versão do servidor existente | **Feito** | `lib/serverVersion.mjs`, `lib/client.mjs` (`saveBatch` recusado em servidor defasado), commit de origem `7e153d3`; presente em `plugins/copilot-memory/lib/`; teste `bench/serverVersion.test.mjs` |
| 3 | Doctor | **Feito** | `lib/doctor.mjs` e tool `memory_doctor`, commit `7e153d3`; presente no vendado; teste `bench/doctor.test.mjs` |
| 4 | Telemetria de uso | **Decidido: nada coleta, conta ou reporta uso**, e a origem removeu o que existia | Regra do dono sem exceção. Commit de origem `42069e0` removeu os observadores de uso dos gates; o vendado tem 0 ocorrências de `consumption`; a origem tem `bench/noUsageCollection.test.mjs` que trava a regressão |
| 5 | Aviso de servidor degradado | **Feito** | `lib/serverGate.mjs` e `lib/serverAlert.mjs` (motivos `outdated` e `degraded`); presentes no vendado; testes `bench/serverGate.test.mjs` e `bench/serverAlertState.test.mjs` |
| 6 | Disjuntor e retry limitado | **Feito** | `lib/circuitBreaker.mjs` (3 falhas, 5 min, 4xx não conta, exceto 408 e 429), `lib/busyRetry.mjs`, `lib/recallGuard.mjs`; commits `7e153d3` e `d474e72`; presentes no vendado; testes `bench/circuitBreaker.test.mjs`, `bench/busyRetry.test.mjs`, `bench/recallGuard.test.mjs` |
| 7 | Supervisão do servidor | **Feito, por evento (regra zero)** | `lib/supervisor.mjs`: quando o disjuntor abre por falha de conexão, pede UM reinício pelo lançador de autostart do SO e deixa o aviso para o próximo `onSessionStart`; sem timer e sem consulta ao `/health`. Commits de origem `b6d64ca` (módulo), `42069e0`, `a5bc1d0` (só reage a falha de conexão) e `a78579b` (só reinicia servidor local); presente no vendado; testes `bench/supervisor.test.mjs` e `bench/supervisorConfiguredLoopback.test.mjs` |

## 6. O que ainda precisa de código em outro projeto

Nenhum item deste relatório. Os sete estão feitos ou decididos, e o vendado aqui já contém o resultado.

Fora do relatório, e já reportado ao orquestrador: `modo-auto` e `session-unloader` precisam, nas suas origens, da mesma mudança que foi aplicada aqui no vendado (smoke sem caminho de usuário literal e nome do dono como autor), senão a próxima vendoring desfaz.
