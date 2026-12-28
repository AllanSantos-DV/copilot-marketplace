# Backups dentro de `installed-plugins` e espelho de extensões (2026-12-28)

Fontes: o sistema de arquivos de `~/.copilot`, o motor instalado (`plugins/canvas-sync/sync.mjs`),
`~/.copilot/canvas-sync/last-run.log` e o log de debug de uma sessão `copilot -p`.

## Backups

- Duas cópias feitas à mão (`cp -r`) ficaram em `~/.copilot/installed-plugins/`:
  `copilot-marketplace.bak-20261219` e `modo-auto-direct.bak-20261219`. A primeira traz um `mcp-bridge`,
  que a guarda pós-boot desse plugin conta como origem concorrente.
- Nenhum script deste repositório faz backup. A regra entrou no `CONTRIBUTING.md`.
- Antes de mover: nenhuma referência na configuração do Copilot, em processos, chaves Run, tarefas
  agendadas ou pasta Startup.
- Movidas para `~/.copilot/backups/`, mesmo nome, contagem igual antes e depois:
  185 arquivos (2.557.974 bytes) e 302 arquivos (1.819.557 bytes).

Outras sobras encontradas e mantidas, por não serem backups criados por este projeto:

- `installed-plugins/copilot-marketplace/voice-chat.bak-2.3.6` (datado de julho; nenhum comando nos
  transcritos deste projeto o criou);
- `installed-plugins/_direct/AllanSantos-DV--modo-auto` (instalação direta antiga, 0.6.5, sem registro no
  `config.json`; o `canvas-sync` a marca como `shadowed`);
- `extensions/apostas-bridge/extension.mjs.bak-eager` (outro projeto).

## Espelho de extensões

- O `canvas-sync` roda no `SessionStart` de sessões do app; sessões `copilot -p` não o dispararam.
- Rodado pelo mesmo ponto de entrada do hook (`node sync.mjs`), com backup dos destinos em
  `~/.copilot/backups/canvas-mirror-20261228/`: espelhou `copilot-remote`, `copilot-mobile`,
  `copilot-memory`, `modo-auto` e `action-bridge`, sem erros; a segunda passada não espelhou nada.
- Uma sessão nova carregou `extensions/modo-auto/extension.mjs` na versão 0.6.7.
- `session-unloader` estava desativado (`enabledPlugins`) e o motor 0.6.0 não o processava: o espelho
  0.7.0 seguia carregado, com três hooks dele no neural-link.

## Retirada do espelho (motor 0.7.0)

Fontes: `plugins/canvas-sync/sync.mjs`, `tests/canvas-sync-retire.test.mjs`, `~/.copilot/canvas-sync/boot.log`.

- Onde o desligamento é gravado (medido num `COPILOT_HOME` descartável): plugin da vitrine em
  `settings.json` → `enabledPlugins`; instalação direta só em `config.json` → `installedPlugins[].enabled`.
- Os boots que o neural-link dispara rodam a partir dos espelhos em `extensions/` e baixam o motor que o
  pin de cada espelho aponta. Trocar só os pins em `installed-plugins/` não vale: um boot de pin antigo
  regrava o cache com o motor publicado. Depois da publicação, o espelho ganha o pin novo numa sessão e o
  motor novo passa a rodar na seguinte.
- Numa sessão real, um boot com o 0.7.0 moveu o espelho de `session-unloader` para
  `~/.copilot/backups/canvas-mirrors/` (carimbo antigo, sem lista de arquivos para conferir).
- A retirada acontece no `SessionStart`, depois de o app já ter descoberto as extensões: vale a partir da
  sessão seguinte.
- Na sessão seguinte o app não tentou carregar a extensão. As três entradas do `session-unloader` no
  neural-link continuam `enabled`: ele só reconcilia ao instalar, calibrar ou quando a pasta de hooks muda
  (`discovery.js`, `autoRegister`), e até lá registra `non-existent script path` no log a cada evento, sem
  executar nada.
- Não exercitado em sessão real: a reativação trazendo o espelho de volta (coberta por teste; exigiria
  mudar o que o dono desativou) e a linha visível da retirada (a sessão real que retirou rodou o build
  anterior a ela; coberta por teste).

Quando um espelho sai:

- Vitrine: chave em `false` no `settings.json` (é como o CLI grava o desativado), ou chave ausente junto com a
  pasta do plugin sumida. Chave ausente com a pasta presente não retira.
- Instalação direta: `enabled: false` no `config.json`, ou sem registro nele e sem pasta. Sem `config.json`
  legível nada é retirado.
- Retirada que falha deixa o espelho e escreve a linha visível; a passada seguinte tenta de novo.

Limitação de transição: o `mcp-bridge` instalado roda o próprio `sync.mjs` (0.6.0) até ser atualizado. Esse
motor pode regravar o espelho de uma instalação direta desativada, que o 0.7.0 volta a retirar.

Ensaio no `~/.copilot` real e sessão nova com o motor final: cinco boots, nada retirado, nada espelhado,
sem erros.

## Sobra `voice-chat.bak-2.3.6`

Não está no `config.json` nem no `settings.json` e o `canvas-sync` não a processa (procura a pasta
`voice-chat` pelo nome). Tem dois `*.neural-link.json`. Fica onde está.
