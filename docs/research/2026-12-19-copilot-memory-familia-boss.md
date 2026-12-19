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

| # | Eixo | Lacuna (evidência) | Correção, reusando o que existe | Tipo |
|---|---|---|---|---|
| 1 | Origem | `plugin.json` da origem ainda com autor pessoal e versão 1.17.0 < 1.17.1 vendado; o próximo sync reverte o autor neutro e o gate de bump recusa; o commit 4a64ba6 não foi enviado ao `origin` da origem | no repo de origem: autor neutro, versão >= 1.17.1, push de `main`; o `release.ps1` já vendora | técnico, repo copilot-memory |
| 2 | Resiliência | sem checagem de versão do servidor existente: `saveBatch` e `documentId` exigem >= 2.33.0, `feedback`/`PATCH` >= 2.19.0; servidor antigo dá HTTP 400 e a curadoria falha em silêncio | ler `version` do `/health` (já devolvido por `healthDetail`/`resolveDaemon`), comparar com `MIN_VERSION` de `provision.mjs` e cair para `save` unitário ou avisar | técnico, repo copilot-memory |
| 3 | Doctor | não há doctor: só `memory_status` (daemon vivo, versão, `project_id`) e o painel | `memory_status` + `dashboard.mjs` já têm `health()`; acrescentar versão mínima, recall de teste e `features.ingestion` num comando `memory_doctor`, no molde de `doctor.mjs` do Codex Boss | técnico, repo copilot-memory |
| 4 | Medição | a telemetria é local (`consumption.jsonl`: recalls, ponteiros, buscas de corpo); não mede latência nem falha do recall, nem recall degradado | `consumption.mjs` já registra por evento; acrescentar `ms` e `source` (compose/context/search/falha) e mostrar no painel | técnico, repo copilot-memory |
| 5 | Avisos | o `onSessionStart` só avisa servidor ausente ou URL fora do ar; sem aviso de servidor degradado (o `/health` do daemon 3.2.0 desta máquina traz `rerank` em `degraded` com o status geral `healthy`) nem de versão abaixo do mínimo | `serverGate` + `buildServerAlert` já montam o aviso; um terceiro motivo `degraded`/`outdated` com o `status` e a `version` do `/health` | técnico, repo copilot-memory |
| 6 | Resiliência | sem disjuntor nem retry: curador e recall falham em silêncio; um servidor lento é consultado a cada prompt | padrão do Codex Boss (3 falhas pausam 5 min) em torno de `recallBlock` e do flush do curador; erro de configuração não conta | técnico, repo copilot-memory |
| 7 | Lançador | sem supervisão: se o servidor cai no meio da sessão, nada o sobe (só o `memory_setup` manual) | o servidor já tem autostart de SO e a ponte do Boss achar o daemon; o plugin deve só continuar descobrindo (decisão de produto: manter cliente puro) | produto, decisão do dono |

Veredito: copilot-memory é cliente puro correto e compatível com as mudanças do native-java (nenhuma o afeta), mas está abaixo do padrão da família em doctor, medição, avisos de degradação e resiliência; a lacuna 1 é a mais urgente, porque faz o próximo sync desfazer o autor neutro.

Recomendação: tratar as lacunas 1 e 2 já (técnicas, pequenas, sem mudar o uso) e agrupar 3 a 6 numa entrega única do repo de origem, reusando `healthDetail`, `serverGate`/`buildServerAlert` e `consumption.mjs`. A lacuna 7 só entra se o dono quiser um servidor gerenciado pelo plugin.

## 5. Fechamento dos itens (2026-12-19, segunda rodada)

Rodada de fechamento sobre as lacunas da seção 4. O código do plugin nasce no repositório de origem
(`copilot-memory`), e esta vitrine só vende o que a origem publica (AGENTS §2): nada foi editado em
`plugins/copilot-memory/`. Estado lido em leitura no `develop` da origem (v1.18.0, ainda sem tag, sem push de `main`).

| # | Item | Estado | Evidência (origem) |
|---|---|---|---|
| 1 | Origem desatualizada e autor | **Aberto na origem.** `plugin.json` já está em 1.18.0 (maior que o 1.17.1 vendado, então o gate de bump passa), mas `main` e `origin/main` ficaram em 1.17.0 e falta o release (`release.ps1`) que vende para cá. O autor pessoal deixou de ser defeito: o nome do dono é público e fica; só e-mail, caminho local e handle não publicado são privados (ver nota abaixo) | `plugin.json`, `release.ps1` |
| 2 | Versão do servidor existente | **Feito na origem**, não vendado | `lib/serverVersion.mjs` (`MIN_VERSIONS`: batch 2.33.0, lifecycle 2.19.0), `lib/client.mjs` rejeita `saveBatch` em servidor defasado com mensagem clara; commit `7e153d3` |
| 3 | Doctor | **Feito na origem**, não vendado | `lib/doctor.mjs` sobre `memory_status` e `health()`, tool `memory_doctor`; commit `7e153d3` |
| 4 | Telemetria de uso | **DECIDIDO, não construído.** Nada neste produto coleta, conta ou reporta uso. O doctor só mostra o estado vivo, lido sob demanda. A telemetria local de recall que a origem gravou em `consumption.jsonl` (`ms`, `source`, `failures`) fica só na máquina do usuário, mas a regra do dono de nada coletar não tem exceção: o orquestrador mandou remover o `consumption.jsonl` na origem. Itens 1 e 7 delegados à sessão da origem | `lib/consumption.mjs` |
| 5 | Aviso de servidor degradado | **Feito na origem**, não vendado | `lib/serverGate.mjs` (motivos `outdated` e `degraded` a partir do `/health`), `lib/serverAlert.mjs` |
| 6 | Disjuntor e retry limitado | **Feito na origem**, não vendado | `lib/circuitBreaker.mjs` (3 falhas, pausa de 5 min, sem contar HTTP 4xx), `lib/busyRetry.mjs` (só "banco ocupado"), `lib/recallGuard.mjs`; commits `7e153d3`, `d474e72` |
| 7 | Supervisão do servidor | **Aberto na origem.** `lib/daemon.mjs` declara que o plugin nunca sobe nem gerencia o servidor; se ele cai no meio da sessão, nada o religa. A regra zero do dono (nenhum produto faz polling quando há evento) exclui um laço de `/health`: a religação só pode nascer de um evento, a falha real de uma chamada de recall ou de curadoria (o mesmo ponto onde o disjuntor já conta falhas), acionando o autostart do SO ou a ponte do Boss | `lib/daemon.mjs`, `lib/circuitBreaker.mjs` |

### O que a sessão da origem precisa mudar

1. Publicar o que já existe: fechar o `develop` em `main`, tag e `release.ps1` (que vende para esta vitrine, sobe a versão e roda o build e o `gate mark`).
2. Item 7: ao abrir o disjuntor por falha de conexão (não por 4xx), pedir a religação uma vez pelo autostart do SO ou pela ponte do Boss, sem laço de verificação; registrar o motivo no aviso do `onSessionStart` seguinte.
3. Item 4: remover a telemetria local de recall (`consumption.jsonl`, com `ms`/`source`/`failures`); decisão tomada, sem pergunta ao dono.
4. Autor: manter o nome do dono (ver nota); o que a origem ainda deve limpar são e-mail, caminhos locais e o trailer de co-autor no `release.ps1`.

Nota sobre o autor nesta vitrine: a rodada de 2026-11-10 trocou o nome do dono por "o mantenedor" em
`marketplace.json`, nos `plugin.json` e no AGENTS §4.1. A regra de identidade em vigor manda o contrário (o nome é
público e fica; só e-mail, caminho local e handle não publicado saem). Reverter isso mexe em vários plugins e exige
versão nova de cada um, então não foi feito sem pedido: fica para o orquestrador decidir se entra no próximo
vendoring de cada plugin.
