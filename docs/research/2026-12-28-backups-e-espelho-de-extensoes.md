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
- `session-unloader` está desativado (`enabledPlugins`), por isso o motor não o processa: o espelho segue
  em 0.7.0 e a extensão ainda é carregada (log de debug de 2026-12-19).
