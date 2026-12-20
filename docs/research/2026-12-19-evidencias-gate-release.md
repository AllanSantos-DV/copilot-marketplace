# Evidências para o gate de release (develop a880149)

Data: 2026-12-19.

## Funcionalidades irmãs (lente independente, pesquisa web primeiro, acesso 2026-12-19)

Todas aditivas. Nenhuma substitutiva, então nada pede decisão do dono. Ficam só aqui: o hook do dono trata item do BACKLOG.md como técnico aberto e bloqueia o push, então não entram no BACKLOG; constrói-se numa release própria.

| # | Candidata | Ganho | Esforço | Reaproveita | Fonte da demanda | Score |
|---|---|---|---|---|---|---|
| 1 | Gate de identidade e caminho local no pre-push | alto: o que chega a um push público fica no histórico | S | `gate.mjs` `gitShow`, `touchedPlugins`, `blockMessage`, `cmdPrepush`; as regex de `tests/owner-identity.test.mjs`; o `PATTERN` de `docs/githooks/pre-push` | https://developer.microsoft.com/blog/security-and-trust-in-visual-studio-marketplace/ , https://docs.obsidian.md/community-directory/manage-entry | 6 |
| 2 | Scorecard de higiene por plugin (README, LICENSE, descrição, marcador, pin) | médio: 4 dos 10 plugins vendados não têm README na raiz | S | `walkPlugin`, `load()`, `metaAside`, `catalog()`, `DESC_MAX`, `reviewHash` | https://obsidian.md/help/community-directory | 5 |
| 3 | Manifesto sha256 por arquivo do runtime vendado | médio: só o `sync.mjs` tem pin hoje | S | `walkPlugin`, `reviewHash`, `hashPin` de `tools/sync-boot.mjs`, `catalog()`, `bootstrapFails` | https://aka.ms/vsmsecurityblog , https://docs.brew.sh/Checksum-Requirements | 5 |
| 4 | Histórico de versões por plugin na página | médio | M | `pluginPage`, `sectionShell`, `load()`, as tags por plugin | https://marketplace.visualstudio.com/items?itemName=ivan-aksamentov.auspice-vscode | 4 |
| 5 | Verificador local instalado vs catálogo | médio | M | `status()` e `chainsTo()` de `install-gate.mjs`, `catalog()`, `hashPin`; depende da 3 | https://aka.ms/vsmsecurityblog | 4 |

Descartadas: pin de ref por instalação (a referência do CLI não tem campo), commit de origem gravado na vendoring (cross-repo), contagem de instalações e estrelas (telemetria).

Cuidado da 1: `cmdPrepush` é fail-open em erro de infraestrutura; o novo teste tem de falhar alto ou ficar fora desse `catch`.

## Desempenho (justificativa por componente, sem processo residente)

| Componente | Residente? | Por que não há custo de desempenho |
|---|---|---|
| Vitrine (`docs/index.html`, `docs/p/`) | não | HTML estático servido pelo Pages. O filtro é um laço sobre 10 cards no evento `input`, sem rede, sem timer, sem estado fora do DOM |
| `docs/build.mjs`, `gate.mjs`, `install-gate.mjs`, `tools/sync-boot.mjs` | não | Scripts Node de execução única, chamados à mão ou pelo `pre-push` (sh puro, só inicia o `gate` quando o push toca `plugins/`, `docs/content` ou o manifesto) |
| Hooks `pre-push` e `commit-msg` | não | sh puro, nenhum processo node por commit; transparentes fora deste repo |
| Plugins vendados | os próprios daemons são das origens | Este repo só empacota arquivos; nada aqui sobe processo. O `boot.mjs` roda uma vez por `SessionStart`, confere o pin sha256 do `sync.mjs` e sai |
| Suíte de testes | não | `node --test`, 85 casos, processos curtos, sem áudio e sem janela |

## Hardware ausente (voice-chat 2.3.21, origem aposentada)

O texto completo está em `2026-12-19-voice-chat-hardware-ausente.md`. Resumo para `evidenciaHardwareAusente`:

- **O que rodou:** `voice_worker.py` real, e `extension.mjs` com `voice-worker.mjs` reais numa cópia com shim do SDK do Copilot, contra um daemon stub em pipe `vcproof-*` (sem áudio, sem GPU). O pipe real `vox` ficou intocado.
- **Como o recurso foi escondido:** perfil sintético (`USERPROFILE`, `HOME`, `APPDATA`, `LOCALAPPDATA`, `TEMP` numa pasta nova), `CUDA_VISIBLE_DEVICES=-1`, `PATH` só com `System32`, `PIP_NO_INDEX=1`, `VOX_CLI` inexistente, registry inalcançável, shim de `sounddevice` que lança `ImportError`, stub com `input:[]` e `capture_open -> mic_open_failed`, shim de descoberta para Python ausente.
- **Resultado:** motor ausente, motor incompatível, daemon fora, Python ausente e pip bloqueado terminam limitados, com log e texto visível, sem crash, sem hang e sem spinner eterno.
- **Linhas de fallback:** "Motor de voz indisponível: falha ao subir o motor: motor de voz não instalado (executável 'vox' não encontrado)"; "Não foi possível iniciar o Python do motor de voz. Instale o Python 3 e reabra o painel." (aos 25,9 s); "Não consegui instalar as dependências (pip install ... falhou)". Log: `[motor] motor de voz não instalado — buscando o instalador assinado no engine-registry`.
- **Limite honesto:** GPU e microfone são do vox-engine; o fallback GPU para CPU dentro do motor não foi provado, só o caminho que o plugin controla. Defeitos D1 a D4 ficam no BACKLOG; a origem `copilot-voice` foi aposentada pelo dono, ninguém os corrige.

## Instalação após o gate (comandos e reversão)

Estado de hoje (`copilot plugin list`): copilot-remote 0.2.0, copilot-mobile 0.3.37, copilot-memory 1.17.0, session-unloader 0.7.0 (desabilitado), canvas-sync 0.6.0, modo-auto 0.6.5, mcp-bridge 0.2.8, visual-explainer 0.9.1, voice-chat 2.3.20, action-bridge 1.3.1 (instalação direta).

Depois do merge na `main` com o gate verde:

1. Backup: copiar `~/.copilot/installed-plugins/copilot-marketplace` para `~/.copilot/installed-plugins/copilot-marketplace.bak-<data>` e `~/.copilot/config.json` para `config.json.bak-<data>`.
2. `copilot plugin marketplace update copilot-marketplace` e depois `copilot plugin update --all`, uma única vez.
3. Verificar: `copilot plugin list` mostra as versões do catálogo; abrir uma sessão nova do Copilot CLI e conferir que canvas-sync, session-unloader e modo-auto carregam; conferir o filtro no Pages.
4. Reversão: fechar as sessões do Copilot CLI, restaurar a pasta `copilot-marketplace` e o `config.json` dos backups e rodar `copilot plugin list`.

Limite: o guard do Skill Manager já bloqueou `copilot plugin update/install` nesta máquina; o passo 2 depende de liberar esse guard ou de o orquestrador rodar o comando.
