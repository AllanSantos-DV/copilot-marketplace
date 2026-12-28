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

Quando um espelho sai:

- Vitrine: chave em `false` no `settings.json` (é como o CLI grava o desativado), ou chave ausente junto com a
  pasta do plugin sumida. Chave ausente com a pasta presente não retira.
- Instalação direta: `enabled: false` no `config.json`, ou sem registro nele e sem pasta. Sem `config.json`
  legível nada é retirado.
- Retirada que falha deixa o espelho e escreve a linha visível; a passada seguinte tenta de novo.

## Nenhum conteúdo do usuário é apagado

- Adoção: a pasta sem carimbo vai inteira, por `rename`, para `backups/canvas-mirrors/`; o espelho é montado
  fora de `extensions/` e entra pronto.
- Atualização: cada arquivo que sai do espelho é movido antes de ser olhado e só é apagado se era o que o
  `canvas-sync` gravou. Uma falha no meio devolve tudo ao lugar; o que não voltar é nomeado no aviso, com a
  pasta onde está o conteúdo anterior.
- Link ou junction dentro do espelho, ou no lugar dele, não é atravessado: fica como está e a sessão avisa.
- Uma trava por espelho impede dois boots de mexer nele ao mesmo tempo. Uma passada morta no meio deixa uma
  marca, e a seguinte diz onde o conteúdo ficou.
- Carimbo anterior à 0.7.0 não lista os arquivos: na primeira atualização, o que mudou vai para backups e o
  aviso diz que não dá para saber o que o usuário alterou.

## Revisão do commit que move, reverte e remove

Uma rodada, somente leitura, sobre `552c49a..e3e2de7`, com reprodução em HOME temporário. Cada correção tem teste
em `tests/canvas-sync-backup.test.mjs` que falhou antes dela.

| Achado | Perde dado | Disposição |
|---|---|---|
| Revert que falha ainda dizia "ficou como estava"; cópia pela metade ficava no espelho | não | corrigido, na atualização e na adoção |
| Falha ao soltar a trava virava falha de atualização | não | corrigido |
| `extensions` do manifesto podia apontar para `extensions/` ou para o HOME | não | corrigido: `./` é a pasta do plugin, caminho para fora dela é recusado |
| `canvas-sync/staging` ligado: a limpeza e a cópia apagavam pastas de fora | sim | corrigido: o motor não escreve nem apaga através dele |
| O mesmo com `canvas-sync` ou `canvas-sync/locks` ligado (conferência da correção acima) | sim | corrigido: com qualquer das três ligada, o motor não limpa, não trava e não espelha, e a sessão avisa |
| Falha ao preparar `extensions/` depois de mover a pasta a deixava em backups | não | corrigido: a pasta é devolvida |
| A passada apagava a trava que já era de outro processo | não | corrigido |
| Carimbo que subiu depois do planejamento era rebaixado | não | corrigido: a guarda é refeita sob a trava |
| Marca vazia (queda de energia) nunca era anunciada | não | corrigido |
| Dois processos roubam a mesma trava vencida ao mesmo tempo | não demonstrado | não entra nesta versão: exige trava vencida e dois boots no mesmo instante, a movimentação é por `rename` com pasta de backup por processo, e o sistema de arquivos não oferece troca condicional para fechar a janela |

Aceito: um link criado entre a conferência e a escrita passa; exige outro processo local agindo nesse instante.

Não medido: durabilidade em queda de energia (sem `fsync`), links simbólicos e pontos de montagem, troca de volume.

## Escrita concorrente durante a atualização

Sem teste determinístico. Pelo código:

- Arquivo recriado no caminho entre a saída do anterior e a cópia: a cópia falha (`COPYFILE_EXCL`), o arquivo novo
  fica no espelho, o anterior fica em `backups/canvas-mirrors/<plugin>-<data>-<pid>/` e o aviso nomeia os dois.
- Gravado depois da cópia: fica no espelho, e a atualização seguinte o guarda por diferir da origem.
- Programa que mantém o arquivo aberto e grava depois que ele saiu do espelho: a escrita acompanha o arquivo até
  backups. Se cair entre a conferência do hash e a remoção do que era do `canvas-sync`, essa escrita se perde. É a
  janela de perda conhecida.

## Reativação e linha visível em perfil limpo

Perfil Copilot vazio em pasta temporária, marketplace descartável servido em `127.0.0.1` e sessões
`copilot -p` (CLI 1.0.129).

- Marketplace de pasta local é carregado ao vivo, sem cópia para `installed-plugins/`; o ensaio precisa de um
  remoto git.
- A saída do `-p` não traz os eventos de hook. O texto foi capturado por um hook que grava o stdout do
  `boot.mjs`.
- Plugin desligado não roda o próprio hook: sem o neural-link, a retirada depende do boot de outro plugin. O
  ensaio usou um segundo plugin descartável para isso.
- Desligado: `canvas-sync: espelho retirado de probe-canvas (plugin desativado), guardado em <backups>:
  nota2.txt criado no espelho. Reinicie o app para descarregar.`
- Religado: o espelho voltou, com `canvas-sync: 1 canvas novo/atualizado (probe-canvas). Reinicie o app para
  carregar.`

## O motor do mcp-bridge

O `mcp-bridge` roda o próprio `sync.mjs`. A cópia vendada aqui segue o `canvas-sync` (`tools/sync-boot.mjs`), mas a
publicação da origem (`mcp-bridge-copilot-extension`) copia `plugin/` inteiro por cima, e o `plugin/sync.mjs` de
lá é o 0.6.0. A origem precisa trocar esse arquivo antes de publicar a 0.2.12. Até lá, o motor antigo pode
regravar o espelho de uma instalação direta desativada.

## Sobra `voice-chat.bak-2.3.6`

Não está no `config.json` nem no `settings.json` e o `canvas-sync` não a processa (procura a pasta
`voice-chat` pelo nome). Tem dois `*.neural-link.json`. Fica onde está.
