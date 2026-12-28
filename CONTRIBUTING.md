# Contribuindo

O guia de publicação completo é o [AGENTS.md](AGENTS.md); o mapa do repositório está em [docs/STATE.md](docs/STATE.md).

## Antes de mexer

- `plugins/<nome>/` é vendado: corrija na origem do plugin e vende de novo.
- Bootstrap, motor e pins têm uma fonte (`plugins/canvas-sync/`): edite lá e rode `node tools/sync-boot.mjs --fix`.
- Os `.html` de `docs/` são gerados por `node docs/build.mjs`; não se editam à mão.

## Fluxo

1. Crie uma branch a partir da `develop`.
2. Escreva o teste que falha primeiro, depois a mudança.
3. `node --test tests/*.test.mjs` e `node docs/gate.mjs check` verdes.
4. Mudou algo em `plugins/<nome>/`: suba `version` no `plugin.json` e no manifesto, rode `node docs/build.mjs` e `node docs/gate.mjs mark <nome>`.
5. Mescle na `develop`. A `main` só recebe fast-forward da `develop`, com o gate limpo e os testes verdes, e é onde se publica e se cria tag.

## Backups no ambiente real

Backup de plugin ou de extensão vai para `~/.copilot/backups/<nome>-<data>` (o `canvas-sync` usa a subpasta `canvas-mirrors/`), nunca para dentro de `~/.copilot/installed-plugins/` ou `~/.copilot/extensions/`: tudo que está nessas duas pastas conta como origem instalada, para o app e para as guardas de inicialização.

## Commits

Conventional Commits, assunto numa linha, com escopo quando fizer sentido: `fix(gate): ...`. Sem trailer `Co-authored-by` e sem linha "Generated with": o hook global de `commit-msg` remove e o de `pre-push` recusa.

## Código e documentação

- Comentários mínimos, só onde algo é difícil de entender, e dizendo o porquê.
- Documente funções e módulos em JSDoc; sem tags de história, versão ou ticket em comentário.
- Documentação descreve o estado atual; decisões datadas ficam em `docs/research/`.
- Nada de telemetria: nenhum plugin coleta, conta ou reporta uso.
- Nome do mantenedor é público; e-mail, caminho local de usuário e nome de máquina não entram em nada publicado.
- Testes sem áudio e sem janela.

## Registro

Cada marco concluído ganha uma linha em [docs/MILESTONES.md](docs/MILESTONES.md).
