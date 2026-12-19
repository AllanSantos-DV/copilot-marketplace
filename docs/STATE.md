# Estado do projeto — copilot-marketplace

Vitrine pública de plugins do GitHub Copilot CLI. O commit em `main` é a publicação: não há Actions, build no servidor nem releases públicas. O guia completo de publicação é o [AGENTS.md](../AGENTS.md); este arquivo é o mapa de onde as coisas estão e como rodar.

## Estrutura

| Caminho | Papel |
|---|---|
| `.github/plugin/marketplace.json` | Fonte de verdade do catálogo: o CLI e a vitrine leem daqui. |
| `plugins/<nome>/` | Runtime vendado de cada plugin. Nunca se edita à mão; vem da origem de cada plugin. |
| `docs/build.mjs` | Gera `docs/index.html`, `docs/catalog.json`, `docs/p/<nome>/` e a tabela do README. |
| `docs/content/<nome>.json` | Conteúdo da página dedicada de cada plugin. |
| `docs/gate.mjs` | Gate de publicação: `check`, `mark <nome>`, `prepush`. |
| `docs/.reviewed.json` | Marcador de revisado por plugin (versão + hash), gravado por `gate mark`. |
| `docs/githooks/`, `docs/install-gate.mjs` | Hooks globais de `pre-push` e `commit-msg` e o instalador. |
| `tools/sync-boot.mjs` | Uma fonte para o bootstrap (`boot.mjs`), o motor (`sync.mjs`) e o pin `sync.pin.json`. |
| `tests/` | Suíte do repositório (`node --test`). |
| `docs/research/` | Medições e decisões, com data. |
| `docs/BACKLOG.md` | O que muda o uso do produto e ainda está aberto. |
| `docs/MILESTONES.md` | Uma linha por marco concluído. |
| `docs/glossario.md` | Termos do projeto. |

## Pontos de entrada

- `node docs/build.mjs` — regenera a vitrine.
- `node docs/gate.mjs check` — confere a working tree inteira.
- `node docs/gate.mjs mark <nome>` — marca a página de um plugin como revisada (um nome por vez).
- `node tools/sync-boot.mjs [--fix]` — verifica ou propaga bootstrap, motor e pins.
- `node docs/install-gate.mjs [--status|--uninstall]` — hook global, uma vez por máquina.

## Como rodar e testar

```sh
node --test tests/*.test.mjs
node docs/gate.mjs check
```

Os testes rodam sem rede, sem áudio e sem janelas, em pastas temporárias. Os hooks de commit e push só agem neste repo.

## Fluxo de publicação

Vender o runtime, subir `version`, atualizar `docs/content/<nome>.json` e o manifesto, `node docs/build.mjs`, `gate mark <nome>`, `gate check`, commit. Trabalho em `develop`; `main` só recebe fast-forward da `develop` com gate e testes verdes. Tag só com a `main` em checkout. O detalhe está no AGENTS §7.

## Integridade do bootstrap

Cada plugin que baixa o motor do canvas-sync leva um `sync.pin.json` com o sha256 do `plugins/canvas-sync/sync.mjs`. O boot só executa um motor que bata com o pin e, se não bater, recusa e avisa na timeline. `tools/sync-boot.mjs --fix` regera os pins e o `gate check` recusa pin ausente ou velho. Boots próprios (`mcp-bridge`, `visual-explainer`, `copilot-memory`, `modo-auto`) estão em `PROPRIOS`; `copilot-memory` e `modo-auto` também carregam o pin.

## Problemas conhecidos

- O `visual-explainer` tem `description` com 758 caracteres (limite 1024; o gate avisa acima de 600).
- Remendos locais no `modo-auto` vendado, que a origem (parada) precisa carregar, senão o próximo sync os desfaz: o `selftest/memory-validator-smoke.mjs` usa um diretório temporário em vez de um caminho de usuário literal, e o `boot.mjs` verifica o pin.
- O boot do `modo-auto` foi adaptado aqui para verificar o pin; a origem está parada e um novo sync dela o sobrescreve.
- O `copilot plugin update` pela CLI fica com a lista de plugins registrados antiga até a próxima release de cada plugin.
