# Backlog — copilot-marketplace

- [x] **Gate não detecta vitrine velha.** `docs/gate.mjs check` agora confere que o card do
  `docs/index.html` e a linha da tabela do README mostram a versão e a description do manifesto
  (além de `docs/p/<nome>/`). Só versão/description são comparadas: o HTML inteiro varia por fim de
  linha no Windows. Teste: `tests/gate-showcase.test.mjs`.
- [x] **Gate compara manifesto e `plugin.json`** (name, version, description) no `check` e no
  `prepush`. Divergência conhecida fica em `KNOWN_MANIFEST_DIVERGENCES`, com o motivo; o gate pede
  para tirá-la quando some. Teste: `tests/gate-contract.test.mjs`.
- [x] **Gate recusa `hooks` apontando para arquivo inexistente.** O campo ficou para trás quando os
  hooks passaram ao neural-link; os plugins de outros repos estão em `KNOWN_DANGLING_HOOKS` até a
  origem tirar o campo. Teste: `tests/gate-contract.test.mjs`.
- [x] **Gate exige versão maior** quando `plugins/<nome>/` muda no push. Teste:
  `tests/gate-contract.test.mjs`.
- [x] **`tools/sync-boot.mjs` confere o motor (`sync.mjs`) do mcp-bridge** contra o do canvas-sync;
  as duas cópias têm de ser idênticas. Teste: `tests/sync-boot.test.mjs`.
- [x] **`docs/build.mjs` emite `docs/catalog.json`** e o `check` recusa catálogo com versão velha.
  Teste: `tests/catalog.test.mjs`.

- [x] **Filtro por nome, categoria e palavra-chave na vitrine** (`docs/assets/app.js` + `data-*` no `card()`): camada
  opcional por cima da grade, que continua completa sem JS. Teste: `tests/vitrine-filtro.test.mjs`.

- [x] **Plugin desativado continua com o canvas carregado.** Decidido (Jarvis, 28/12): é defeito, não
  preferência. O `canvas-sync` 0.7.0 retira o espelho que ele mesmo carimbou quando o plugin é
  desativado ou removido; o alterado vai para `~/.copilot/backups/canvas-mirrors/`. Teste:
  `tests/canvas-sync-retire.test.mjs`. Evidência em `docs/research/2026-12-28-backups-e-espelho-de-extensoes.md`.
- [x] **README, página e AGENTS §4.3 descrevem a adoção de pasta sem stamp** (opt-out:
  `.canvas-sync-ignore`), como o motor faz.

- [x] **Adoção e atualização de espelho apagavam conteúdo do usuário sem backup.** Na adoção, a pasta sem
  carimbo vai para `backups/canvas-mirrors/` antes de o espelho entrar, e fica como está se não puder ser
  movida. Na atualização, o que foi alterado ou criado no espelho é copiado para lá antes; se a cópia falhar,
  o espelho não é atualizado, e uma falha no meio devolve tudo ao lugar (o que não voltar é nomeado no aviso). Link ou junction não é atravessado.
  A sessão avisa em todos os casos, inclusive o de uma passada interrompida. Teste:
  `tests/canvas-sync-backup.test.mjs`.

## Próxima versão (decidido)

**Listar e restaurar os backups do canvas-sync** (decidido em 28/12; aditivo, fica fora da versão 0.7.0).
Hoje o conteúdo guardado fica em `~/.copilot/backups/canvas-mirrors/<plugin>-<data>-<pid>/` e a sessão mostra
o caminho uma vez; quem quer de volta copia os arquivos à mão. A versão seguinte lista os backups, com um
manifesto do que cada um guarda, e restaura um deles sem sobrescrever o que já está no destino.

## Fora deste repositório

`modo-auto`, `boot.mjs` (`pruneMirror`): a cada sessão apaga sem backup o que está fora da lista de runtime em
`extensions/modo-auto`, sem olhar carimbo, `.canvas-sync-ignore` nem link. Um clone ligado ali por junction perde
`.git` e testes (reproduzido em HOME temporário). Correção na origem.

Sem backup também: os instaladores de agente (`modo-auto`, `src/adapters/agentInstall/installAgents.mjs`; e
`visual-explainer`, `boot.mjs`, `installAgent`) sobrescrevem o agente que o usuário editou; a troca do motor em
`modo-auto`, `embed-house/provision.mjs`, apaga a pasta atual antes de renomear a nova; e a poda do
`copilot-mobile`, `bootstrap.mjs`, apaga quando não consegue mover para a quarentena.

`copilot-voice/publish.ps1` não roda `docs/build.mjs` antes do `gate mark` (linha ~123). A correção
é no repo `copilot-voice`; repassada ao orquestrador. Com o `check` acima, rodá-lo antes do push pega a vitrine velha; o `pre-push` confere só o marcador.

O campo `hooks` morto sai do `plugin.json` na origem de action-bridge (Action), copilot-mobile,
session-unloader e visual-explainer; depois, a entrada correspondente sai de `KNOWN_DANGLING_HOOKS`.
A description do `plugin.json` do copilot-mobile precisa bater com a do manifesto.

O copilot-memory ganha uma versão nova no repo de origem (lacunas técnicas apontadas em
`docs/research/2026-12-19-copilot-memory-familia-boss.md`). Esta vitrine vende essa versão só depois
do release da origem: vender, subir `version`, atualizar a página, `node docs/build.mjs`, `gate mark`.

O motor 0.7.0 e o `sync.pin.json` novo entram também na origem de action-bridge, copilot-memory,
copilot-mobile, copilot-remote, mcp-bridge, modo-auto e session-unloader; vender de uma origem sem
eles faz o `gate check` acusar pin divergente.

`voice-chat` (origem `copilot-voice`), achados da prova de hardware ausente
(`docs/research/2026-12-19-voice-chat-hardware-ausente.md`): D1 `voice-worker.mjs` sem `case "mic"` (aviso de microfone nunca chega à UI);
D2 `voice_worker.py:1118` não se recupera depois das 12 tentativas; D3 `voice_worker.py:89-94` exige módulos que o worker não usa;
D4 `vox_sdk.py:651-690` mascara `mic_open_failed` como `pipe_broken`. A origem `copilot-voice` foi aposentada pelo dono: os itens estão decididos, sem correção (`docs/research/2026-12-19-evidencia-hardware-ausente.md`).
**Decidido (Jarvis, 28/12):** defeito antigo da origem copilot-voice, aposentada; não muda nesta versão.

`modo-auto` e `session-unloader`: o smoke sem caminho de usuário literal (`memory-validator-smoke.mjs`) e o autor restaurado no `plugin.json` foram aplicados aqui, no vendado, por pedido do orquestrador. A origem de cada um precisa da mesma mudança; sem ela, a próxima vendoring desfaz. `tests/owner-identity.test.mjs` pega o caminho literal em `selftest/`.
