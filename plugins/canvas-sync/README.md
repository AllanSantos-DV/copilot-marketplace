# canvas-sync

Infra da vitrine. Faz a ponte entre **plugins do Copilot CLI** (instalados em
`~/.copilot/installed-plugins/`) e os **canvases do app** (carregados só de
`~/.copilot/extensions/`).

## Por quê

O app GUI descobre canvases apenas em `~/.copilot/extensions/`. Instalar um plugin
pelo marketplace cai em `installed-plugins/` e **não** roda como canvas. O `canvas-sync`
espelha automaticamente os plugins marcados como canvas (campo oficial `extensions` no
`plugin.json`) para `extensions/`.

## Como funciona

- Roda como **hook de `SessionStart`** (`node sync.mjs`).
- Lê `settings.json → enabledPlugins`, filtra os que têm o marcador `extensions`, e
  espelha `installed-plugins/<mp>/<plugin>/` → `extensions/<plugin>/`.
- **Idempotente** (stamp `.canvas-sync.json`). Uma pasta sem stamp com o nome do plugin é
  adotada, e o conteúdo anterior vai antes para `~/.copilot/backups/canvas-mirrors/`; se não puder ser movido
  (pasta em uso), ela fica como está e a sessão avisa. A atualização guarda no mesmo lugar o que foi alterado
  ou criado no espelho; se falhar no meio, o espelho volta como estava,
  e, se a volta também falhar, o aviso lista o que não voltou e onde está o conteúdo anterior. O motor não escreve através de link ou
  junction: avisa e deixa como está. Para manter uma cópia de desenvolvimento intocada, ponha nela `.canvas-sync-ignore`.
- **Retira o que espelhou**: plugin desativado ou removido perde o espelho carimbado. O intacto
  é apagado; o que foi alterado nele vai para `~/.copilot/backups/canvas-mirrors/`, com o motivo
  na sessão. Reativar traz o espelho de volta. Pasta sem stamp ou com `.canvas-sync-ignore` fica.
- Cada plugin da vitrine traz um `boot.mjs` que **baixa** o `canvas-sync` desta vitrine
  quando ele ainda não existe na máquina — então o usuário só escolhe o plugin.

> Após instalar/atualizar plugins, **reinicie o app** uma vez: o hook popula `extensions/`
> no início da sessão e o app descobre os canvases no próximo boot.
