# Nome do dono como autor na vitrine (2026-12-19)

Regra do dono: o nome é público e fica como autor, publicador e crédito; e-mail, caminho local de usuário, nome de máquina e handle não publicado nunca vão a nada publicado. Substitui a neutralização de 2026-11-10 (`2026-11-10-action-bridge-neutral-author.md`), que trocou o nome por "o mantenedor".

## Medição (leitura dos `plugin.json` das origens)

| Plugin | `plugin.json` da origem | Aqui |
|---|---|---|
| canvas-sync | vive neste repo | nome restaurado |
| session-unloader | nome | nome restaurado no vendado |
| copilot-memory, copilot-mobile, copilot-remote, modo-auto | nome | já trazem o nome |
| action-bridge | produto "Action" | mantido: nome do produto |
| voice-chat | neutro ("o mantenedor") em `copilot-voice/plugin/plugin.json` | neutro até a origem mudar |
| mcp-bridge, visual-explainer | neutro no vendado; origem não confirmada | neutro até a origem mudar |

## O que mudou aqui

- `marketplace.json`: `owner` e `author` de cada entrada com o nome (action-bridge segue "Action").
- `docs/build.mjs`: rodapé "Feito por Allan Santos".
- `AGENTS.md`: exemplos e regra do `author.name`.
- `tests/owner-identity.test.mjs`: falha se redação neutra trocar o nome no manifesto, nos `plugin.json` ou nas páginas geradas, e se aparecer e-mail ou caminho local de usuário. `NEUTRAL_AT_ORIGIN` lista os três plugins cuja origem ainda precisa mudar e acusa quando um deles já traz o nome.

## Remendo no modo-auto vendado

`plugins/modo-auto/selftest/memory-validator-smoke.mjs` trazia um caminho de usuário literal numa fixture do teste do piso anti-caminho. O vendado agora usa `join(tmpdir(), "proj", ".copilot")`, resolvido em tempo de execução; o smoke segue em 57/57. A origem do modo-auto precisa da mesma troca, senão o próximo sync reintroduz o caminho.
