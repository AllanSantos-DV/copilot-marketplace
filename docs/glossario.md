# Glossário

| Termo | Significado |
|---|---|
| vitrine | A página pública (GitHub Pages) e o catálogo gerados a partir do manifesto. |
| manifesto | `.github/plugin/marketplace.json`: fonte de verdade do que a vitrine publica. |
| vender / vendado | Copiar o runtime já empacotado de um plugin, vindo da origem, para `plugins/<nome>/`. |
| origem | O repositório onde um plugin é desenvolvido; este repo só o vende. |
| página dedicada | `docs/p/<nome>/`, gerada a partir de `docs/content/<nome>.json`. |
| marcador de revisado | Entrada de `docs/.reviewed.json` (versão + hash) que prova a página revisada. |
| gate | `docs/gate.mjs`: `check` confere a working tree, `mark` grava o marcador, `prepush` confere o push. |
| canvas | Painel de interface de um plugin no app do Copilot; exige `extensions` no `plugin.json`. |
| canvas-sync | Plugin de infraestrutura que espelha os canvases de `installed-plugins/` para `extensions/`. |
| boot / bootstrap | `boot.mjs`: hook de `SessionStart` que garante o canvas-sync e o aciona. |
| motor | O `sync.mjs` do canvas-sync. |
| pin | `sync.pin.json`: sha256 do motor enviado com a release; o boot só executa um motor que o satisfaça. |
| PROPRIOS | Lista em `tools/sync-boot.mjs` dos plugins com bootstrap próprio, cada um com o motivo. |
| kind `daemon` | Item do manifesto de infraestrutura provisionada, sem instalação pela CLI. |
