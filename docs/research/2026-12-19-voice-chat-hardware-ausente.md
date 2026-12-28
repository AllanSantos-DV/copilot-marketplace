# voice-chat 2.3.21 sem hardware: prova em isolamento

Data: 2026-12-19. Alvo: `plugins/voice-chat` (vendado, não editado). Nada sob `plugins/` foi alterado; as correções abaixo são para a **origem** (`copilot-voice`).

## Veredito curto

A regra tem três partes (sondar no início; degradar com log E aviso visível; nunca travar). O plugin cumpre a terceira (tudo terminou limitado, sem crash nem spinner eterno) e cumpre bem a segunda para **motor ausente / incompatível / Python ausente / dependências pip ausentes**. Falha a segunda em **microfone ausente, GPU ausente e saída de áudio ausente** (sem aviso visível ao iniciar) e há **dois defeitos de recuperação** (D2, D3). Seis defeitos (D1 a D6) com arquivo:linha e correção; três observações (D7 a D9).

Arquitetura que condiciona tudo: o worker Python é um cliente fino. Microfone, STT, TTS e GPU são do **daemon vox-engine** (`voice_worker.py:93` "sem fallback local"); o worker só enumera dispositivos pelo `vox.devices()` e lê `provider` do `info`. A fallback CPU/GPU é do motor, fora deste repositório, e **não foi exercida aqui** (ver "Não provado").

## Método e isolamento

Tudo rodou com ambiente **sintético** (não herdado), em `%TEMP%\vcproof-home` (criado do zero, apagado no fim). Scripts em `%TEMP%\vcproof\` (fora do projeto).

| Recurso escondido | Como |
|---|---|
| Perfil do usuário | filho com `USERPROFILE`, `HOME`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP` = pastas dentro de `vcproof-home`. Data dir do plugin caiu em `vcproof-home\.copilot\voice-chat-data` (confirmado) |
| GPU | `CUDA_VISIBLE_DEVICES=-1`; stub do daemon responde `provider:"cpu"`. O plugin não lê essa variável (nenhum `CUDA` no código), então a prova de GPU é só o caminho `provider` |
| Dispositivo de entrada | daemon stub (pipe `\\.\pipe\vcproof-*`, ctypes, sem áudio) com `devices -> input:[]` e `capture_open -> ok:false, code mic_open_failed` |
| Biblioteca de áudio Python | `PYTHONPATH` com `pyshim/sounddevice.py` que faz `raise ImportError("PortAudio library not found")`, mais `numpy`, `sherpa_onnx`, `httpx` vazios (para o `find_spec` passar). Sem o shim, `APPDATA` isolado já esconde o `sounddevice` (estava no user-site): `ModuleNotFoundError` |
| pip | `PIP_NO_INDEX=1` (nenhuma instalação de rede possível) |
| Binário `vox` | `VOX_CLI` = caminho inexistente e `PATH` = só `System32` (sem `vox`, sem python, sem ffmpeg, sem CUDA toolkit). Cenários com CLI "presente": `VOX_CLI` = stub `.cmd` que devolve o envelope JSON (`ok` / `error` / `schema_version 9.0`) |
| Instalador do motor (rede) | `VOX_REGISTRY_MANIFEST=http://127.0.0.1:9/manifest.json` (inalcançável) |
| Python ausente | env **não basta** nesta máquina: com `PATH=System32` e perfil isolado, `buildPythonCandidates()` ainda devolve 8 candidatos (py launcher via registro HKLM, varredura de `C:\Python*`, `C:\WINDOWS\py.exe`). Então usei uma **cópia** do plugin com `voice-python.mjs` trocado por um shim que devolve só caminhos inexistentes |
| Host Copilot | cópia do plugin com `node_modules/@github/copilot-sdk/extension.mjs` shim (`joinSession` devolve sessão fake). `extension.mjs` e `voice-worker.mjs` REAIS rodaram nessa cópia; `VOICE_UPDATE_DISABLED=1` |
| Pipe real `\\.\pipe\vox` | nunca usado: `VOX_PIPE` sempre `vcproof-*`; o stub recusa pipe fora desse prefixo. Antes/depois: pipe `vox` existe 1x, pipes `vcproof*` 0x |

Sem áudio tocado, sem janelas, sem chamada ao Vox/engine reais, nenhum processo morto por nome de imagem (só PIDs filhos do próprio runner; checado: nenhum processo `vcproof` sobrou).

Camadas rodadas: (A) `voice_worker.py` real, falando stdin/stdout como o Node, contra o stub; (B) `extension.mjs` + `voice-worker.mjs` reais (cópia + shim do SDK) capturando o `broadcast` SSE e o `debug.log`; (C) `vox_sdk.py` + `vox_capture_adapter.py` reais, 30 tentativas.

Uma armadilha minha, corrigida: o 1º stub descartava o ack por não dar `FlushFileBuffers` antes do `DisconnectNamedPipe`, o que produzia um `pipe_broken` falso no baseline. Corrigido e re-rodado; os números abaixo são do stub corrigido.

## Resultados por cenário

### 1. Sem entrada de áudio + sem GPU (stub: `provider cpu`, 0 inputs, `mic_open_failed`)
- Worker: `ready device:"cpu"` em 0,3 s; `{"event":"mic","ok":false,"reason":"Nenhum microfone de entrada disponível."}` e `mics:[]` emitidos no boot (`voice_worker.py:1124-1126`, `1131-1137`). Não travou; `ping`, `tts` (WAV escrito, sem tocar) e `stop` responderam.
- Node (B): `worker ready device cpu`, `mics` vazio, **zero** broadcasts `type:"mic"` nos frames SSE capturados. O evento sumiu (D1).
- Primeiro aviso ao usuário só depois de gravar: transcript `note:"no_audio", micOk:false` leva o iframe a "Microfone sem sinal. Verifique se está conectado e ativado." (`iframe.html:1639`).
- Log: `debug.log`: `py: [worker] vox-engine pronto (v0.0.0-stub, model=stub, device=cpu)`. Aviso visível de CPU: nenhum (D5).
- Com `capture_open` recusado a mensagem chegou como `capture_lost / pipe_broken "conexão de captura caiu"`, mascarando `mic_open_failed` (D4).

### 2. Biblioteca de áudio Python não importável (shim `ImportError`)
`python -c "import sounddevice"` com o shim: `ImportError: PortAudio library not found (simulado por vcproof)`. O worker subiu normal e listou o microfone do stub: o worker não depende de `sounddevice` (nunca o importa no caminho vivo). Baseline com 1 entrada: `mic ok:true`, `recording` on/off, `transcript no_audio micOk:true`, `tts ok` com WAV gerado.

### 3. Binário `vox` ausente (`VOX_CLI` inexistente, `PATH` sem `vox`)
- Worker (A): em 0,19 s `error fatal:true`: `Motor de voz indisponível: falha ao subir o motor: motor de voz não instalado (executável 'vox' não encontrado) (tentativa 1)`; tentativas seguintes `...ainda indisponível...`; `tts` volta `ok:false` com a causa; `ping` responde. `start` devolve `capture_lost` com `cause:capture_unavailable` e a causa real.
- Node (B): `worker state:"error"` com o mesmo texto (banner no iframe, `iframe.html:1523-1540`). Log: `[motor] motor de voz não instalado — buscando o instalador assinado no engine-registry` e `[motor] instalação automática indisponível: registry: fetch failed`.
- Fallback exercitado: degradação sinalizada + retentativa (12 tentativas, backoff), não instala por conta própria sem assinatura/sha conferidos.

### 4. CLI incompatível (`schema_version 9.0`) e CLI que falha
Texto visível: `...falha ao subir o motor: schema do motor incompatível: 9.0 — este plugin fala a versão 1.x` e `...engine_start_failed: stub: nao consegui subir o motor (sem GPU/CUDA e sem driver de audio)`. Mesmo padrão: erro alto, worker vivo, sem hang.

### 5. Daemon fora do ar com CLI ok (pipe inexistente)
Erro fatal em 5,6 s (`...o pipe não aceitou conexão: não abriu o pipe de captura ...: erro Win32 2`), oscila entre `loading` e `error`, 12 tentativas e para. Sem crash.

### 6. Python ausente (cópia com shim de descoberta)
Linha do tempo no `broadcast`: `Iniciando motor de voz…` -> `Procurando o Python do motor de voz…` x3 (a cada 8 s) -> em 25,9 s `state:"error"`: **"Não foi possível iniciar o Python do motor de voz. Instale o Python 3 e reabra o painel."**. Log: `worker spawn error: spawn <caminho-inexistente>\python.exe ENOENT`, `retry python candidate ...`, `python discovery exhausted (...); retry #1 in 8s`. Limitado e visível.
Hipótese que testei e **refutei**: painel que conecta depois da desistência ficaria preso em "Iniciando motor de voz…". Conectei via HTTP real (`/events`) aos 33 s: `hello worker:"loading"` seguido, em 0,2 s, do `error` acima (a conexão dispara `ensureWorker`, `voice-net.mjs:263/437`). Sem spinner eterno.

### 7. Dependências Python ausentes (sem shim, pip bloqueado)
`Instalando dependências de voz (primeira execução)...` -> heartbeat `... 2s, 4s, 6s...` -> `error`: **`Não consegui instalar as dependências (pip install (dependências de voz) falhou (codigo 1)). Rode manualmente: python -m pip install numpy sherpa-onnx sounddevice httpx`**, worker sai com código 1 e o Node reinicia (`Reiniciando motor de voz…`); 3 ciclos em 40 s. O teto `crashCount>4` -> "O motor de voz falhou repetidamente. Verifique os logs da extensão." (`voice-worker.mjs:182-188`) está no código, mas **não chegou a ser alcançado** na janela de 40 s. O ponto é D3.

### 8. Motor volta depois da desistência (cenário `late_engine`, 85 s)
`_motor_boot` desistiu após 12 tentativas (~54 s, log `boot desistiu após várias tentativas; segue em erro`). Aos 65 s subi o stub + CLI ok. Aos 72-74 s: `tts ok:true` e `mics` com o microfone. **Nenhum `ready` foi emitido** (D2).

## Defeitos (para a origem `copilot-voice`)

**D1 (MAJOR) — aviso de "sem microfone" nunca chega à UI.** `voice-worker.mjs:323-471` (`onWorkerEvent`) não tem `case "mic"`; cai em `default` (`:467-470`). O worker emite `mic` em `voice_worker.py:205-207, 1125, 1135, 1209` e o iframe já trata em `iframe.html:1562-1575` (pílula "Sem microfone", botão desabilitado, banner). Hoje `micOk` fica `true` e a UI mostra "Pronto" sem microfone. Correção: em `voice-worker.mjs` adicionar `case "mic": broadcast({ type: "mic", ok: ev.ok, name: ev.name, reason: ev.reason }); break;`. Provado: zero frames `type:"mic"` no SSE.

**D2 (MAJOR) — sem auto-recuperação após a desistência do boot.** `voice_worker.py:1118-1120` (`if attempt >= 12: ... return`) encerra o `_motor_boot`; o único caminho que reemite `ready` é `_vox_recovered()` em `decode_seg` (`:1158`, só usado pelo `transcribe_file`). No Node, o erro fatal zera `workerReady` (`voice-worker.mjs:403`) e `synthViaWorker` recusa com "motor de voz não está pronto" (`:507`) enquanto não houver `ready`; `ensureWorker` é no-op com worker vivo (`:61`). Resultado: motor volta, mas a voz fica fora até reinício manual (dedução do código para o lado Node; o lado Python foi observado). Correção: após as 12 tentativas, continuar tentando em segundo plano com intervalo longo (ex.: 30 s) até conseguir, e chamar `_vox_recovered()`-equivalente (emitir `ready`) quando qualquer chamada ao motor tiver sucesso (`info`, `devices`, `synthesize`, `capture_open`).

**D3 (MAJOR p/ máquina sem hardware/wheels) — `_ensure_deps` exige pacotes que o worker fino não usa.** `voice_worker.py:89-94` exige `numpy`, `sherpa_onnx`, `sounddevice`, `httpx`; `:107-111` vira fatal + `SystemExit(1)`. Pelo código: `sherpa_onnx` nunca é importado; `sounddevice` só em `_reinit_portaudio` (`:326`, sem chamadores); `httpx` só em `_download_file` (`:592`, sem chamadores); `numpy` só lazy em `transcribe_file` (`:1241`). Numa máquina sem wheel/PortAudio utilizável o plugin entra em laço de reinício em vez de subir e deixar o motor trabalhar (a prova do cenário 2 mostra que o worker roda sem `sounddevice`). Correção: esvaziar `required` (ou deixar só `numpy` com instalação sob demanda no `transcribe_file`, devolvendo `ok:false` visível), apagar `_reinit_portaudio`, `_download_file`, `GH_BASE` (`:153`) e `requirements.txt`.

**D4 (MINOR/MAJOR) — a causa real de falha na abertura da captura é mascarada por `pipe_broken`.** `vox_sdk.py:651-664` (`_read_loop`) segue lendo após um ack `ok:false`; `:586-594` (`_teardown` no construtor) e o EOF fazem `_fail_closed_local` (`:687-690`) emitir `capture_error pipe_broken` ao `on_event` **antes** de o construtor levantar `CaptureError(mic_open_failed)`. Medido com `vox_sdk`/adapter reais contra o stub, 30 aberturas: `pipe_broken` em 30/30 quando o daemon fecha após o ack, 28/30 quando mantém aberto (2/30 `mic_open_failed`). O usuário vê "conexão de captura caiu" em vez de "nenhum dispositivo". Correção: em `vox_capture_adapter.py:55` (`_on_event`) descartar `capture_error` enquanto `self._handle is None` (o construtor vai levantar o erro tipado de qualquer jeito), e em `vox_sdk.py:661` fazer o `_read_loop` terminar (`return`) quando o ack vier com `ok:false`. Ressalva: o comportamento do daemon real nessa recusa não foi exercido.

**D5 (MINOR) — GPU ausente / CPU é silencioso.** `voice-worker.mjs:330-333` repassa `device`; `extension.mjs:31` importa `lastDevice` sem usar; o iframe não lê `m.device`. Só há o log de debug. Correção: no `case "worker"` com `state==="ready"` (`iframe.html:1523`), se `/cpu/i.test(m.device)`, mostrar aviso discreto "Motor em CPU (sem GPU compatível): a transcrição pode demorar mais".

**D6 (MINOR) — saída de áudio ausente: sem sondagem e falha de `play()` engolida.** `iframe.html:780-782` (`p.catch(() => { playing = false; onPlaybackEnded(); })`), `:894`, `:948-950` não avisam. Não há verificação de saída no início. Correção: no `catch`, distinguir `NotAllowedError` (autoplay) de falha de dispositivo e chamar `showBanner("Não consegui tocar o áudio: verifique a saída de som.")`. Análise estática; não houve navegador.

**D7 (observação, estática + worker) — erro de captura deixa a UI em "gravando".** Sequência observada no worker: `recording:true` -> `error capture_lost` e nenhum `recording:false` até o `stop`. O iframe só mostra o banner (`iframe.html:1684-1685`). Correção sugerida: no `case "error"` com `code==="capture_lost"`, resetar `recording`, `phase` e o medidor como no `case "busy"` (`:1675-1683`).

**D8 (observação) — o laço de comandos do worker bloqueia enquanto o motor sobe.** `capture_open` chama `ensure(boot_timeout=60)` (`voice_worker.py:879`) na thread de comandos (`:1179`): com daemon fora, `start` segurou o worker por 13,4 s (4,52 -> 17,87 s) e `stop`/`tts`/`ping` ficaram na fila. A UI tem o backstop de 4 s (`iframe.html:459-466`). Sugestão: abrir a captura fora da thread de comandos.

**D9 (observação) — `detect_mic` confunde "motor fora" com "sem microfone".** `voice_worker.py:733-741` devolve "Nenhum microfone de entrada disponível." quando `VOX.devices()` volta vazio por falha do motor (cenários 3-5). Hoje mascarado pelo D1; ao corrigir D1, separar as duas causas.

## Não provado (limites honestos)
- Fallback GPU -> CPU **dentro do vox-engine** real e ausência real de PortAudio no daemon: exigiria rodar o motor (fora do escopo; ordem era não chamar o Vox real). Aqui só o caminho que o plugin controla (`provider` do `info`).
- Comportamento do iframe em navegador (D5, D6, D7 são análise estática do HTML; o fluxo de eventos até o SSE é medido).
- Resposta do daemon real a `capture_open` recusado (D4 usa wire do SDK com stub).
- Instalação do motor pela rede (bloqueada de propósito) e `crashCount>4` do Node (não alcançado em 40 s).
- O plugin vendado não traz suíte de testes; nada a rodar.

## Integridade
Antes/depois (tamanho, mtime, sha256) de `.copilot\voice-chat-data\{settings,python-path,update-state}.json`, `.copilot\config.json`, `.copilot\settings.json`, `AppData\Local\vox-engine\cli.json`, `.copilot\vox\mic.lock` (ausente): idêntico. `git status` do repositório limpo antes deste arquivo; `plugins/` sem diff. `vcproof-home` apagado ao final; scripts de reprodução ficam em `%TEMP%\vcproof\` (`run_worker.py`, `run_node.py`, `stub_vox_daemon.py`, `race_trials.py`, `late_join.mjs`).

## Repetição do caminho de captura em 2026-12-28

Mesma versão (2.3.21), mesmo método, perfil temporário vazio e daemon substituto que responde `devices` com
`input: []`; `sounddevice` não importável. Desta vez o painel foi aberto num Edge headless mudo e o botão foi
segurado duas vezes. Sem crash, sem espera sem fim: o worker respondeu `ping` depois da falha e cada tentativa voltou
a "Pronto" ao soltar.

| Captura no motor substituto | O que o painel mostra |
|---|---|
| recusa (`mic_open_failed`) | "Pronto", botão ativo; ao segurar, banner `conexão de captura caiu`, dica "Não captei sua voz. Fale mais perto do microfone." e "(sem áudio do microfone)" |
| aceita e não entrega som | "Pronto", botão ativo, sem banner; dica "Não captei sua voz. Fale mais perto do microfone." |

O worker diz o que falta, `{"event": "mic", "ok": false, "name": "", "reason": "Nenhum microfone de entrada
disponível."}`, e o painel não mostra (D1). Na recusa, o log da extensão traz
`worker/capture error: code=capture_lost fatal=false msg=conexão de captura caiu` (D4). D1 e D4 continuam no código
vendado. Não exercitado: a resposta do vox-engine real sem dispositivo.
