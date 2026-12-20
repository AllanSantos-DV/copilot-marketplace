# Evidência de hardware ausente: voice-chat 2.3.21 (2026-12-19)

Resumo da prova completa em `2026-12-19-voice-chat-hardware-ausente.md`, no formato que o gate de release pede. O plugin vendado (`plugins/voice-chat`) não foi editado.

## O que rodou

- `voice_worker.py` real, falando stdin/stdout como o Node, contra um daemon stub.
- `extension.mjs` e `voice-worker.mjs` reais, numa cópia do plugin com um shim do SDK do Copilot (só a sessão é falsa).
- `vox_sdk.py` e `vox_capture_adapter.py` reais, 30 tentativas de abertura de captura.

## Isolamento da máquina

- Perfil sintético criado do zero em pasta temporária: `USERPROFILE`, `HOME`, `APPDATA`, `LOCALAPPDATA`, `TEMP` e `TMP` apontam para dentro dela, e a pasta é apagada no fim.
- `PATH` só com `System32`: sem `vox`, sem Python, sem ffmpeg, sem CUDA toolkit.
- Daemon stub em pipe nomeado `vcproof-*`, sem áudio e sem GPU. O pipe real do motor nunca foi aberto (existe 1 vez antes e depois, e pipes `vcproof*` 0 vezes).
- Sem áudio tocado, sem janelas, nenhum processo encerrado por nome de imagem.
- Arquivos reais de configuração do dono (settings, python-path, update-state, config) idênticos por hash antes e depois; `plugins/` sem diff.

## Como cada recurso foi escondido

| Recurso | Como |
|---|---|
| GPU | `CUDA_VISIBLE_DEVICES=-1`; o stub responde `provider: "cpu"` |
| Microfone | o stub devolve `devices -> input: []` e `capture_open -> ok:false, mic_open_failed` |
| Biblioteca de áudio | shim de `sounddevice` que lança `ImportError("PortAudio library not found")` |
| Binário do motor | `VOX_CLI` apontando para caminho inexistente e `PATH` sem `vox`; `VOX_REGISTRY_MANIFEST` inalcançável |
| pip | `PIP_NO_INDEX=1` |
| Python | variável de ambiente não basta nesta máquina (launcher via registro e varredura de pastas); usei uma cópia com a descoberta de Python trocada por um shim |

## Resultado

Em todos os cenários o plugin terminou limitado, com aviso visível e log, sem crash, sem travar e sem carregamento infinito.

| Cenário | Aviso mostrado ao usuário |
|---|---|
| Motor ausente | "Motor de voz indisponível: falha ao subir o motor: motor de voz não instalado (executável 'vox' não encontrado)"; 12 tentativas com backoff, o worker segue respondendo |
| Motor incompatível | "schema do motor incompatível: 9.0 — este plugin fala a versão 1.x" |
| Daemon fora do ar | erro fatal em cerca de 6 s, sem crash |
| Python ausente | "Não foi possível iniciar o Python do motor de voz. Instale o Python 3 e reabra o painel." (cerca de 26 s) |
| Dependências pip bloqueadas | "Não consegui instalar as dependências ... Rode manualmente: python -m pip install ..." |
| Sem microfone e sem GPU | worker pronto em `cpu` em 0,3 s; a pílula de microfone sem sinal aparece depois da primeira gravação |

Linhas de log do fallback exercitado:
- `py: [worker] vox-engine pronto (v0.0.0-stub, model=stub, device=cpu)`
- `[motor] motor de voz não instalado — buscando o instalador assinado no engine-registry`
- `[motor] instalação automática indisponível: registry: fetch failed`
- `boot desistiu após várias tentativas; segue em erro`

## Lacunas que a prova achou (origem `copilot-voice`, aposentada pelo dono)

| # | Área | Lacuna | Estado |
|---|---|---|---|
| 1 | Interface | O aviso "sem microfone" do worker nunca chega à interface: `voice-worker.mjs` não trata o evento `mic`. | [x] decidido (origem copilot-voice aposentada pelo dono, sem correção) |
| 2 | Recuperação | Depois das 12 tentativas, o worker não se recupera sozinho quando o motor volta. | [x] decidido (origem copilot-voice aposentada pelo dono, sem correção) |
| 3 | Dependências | O worker exige pacotes Python que ele não usa (`sherpa_onnx`, `sounddevice`, `httpx`) e entra em laço de reinício se faltarem. | [x] decidido (origem copilot-voice aposentada pelo dono, sem correção) |
| 4 | Diagnóstico | A causa `mic_open_failed` é mascarada por `pipe_broken`. | [x] decidido (origem copilot-voice aposentada pelo dono, sem correção) |
| 5 | Aviso visível | GPU para CPU e saída de áudio ausente não têm aviso visível. | [x] decidido (origem copilot-voice aposentada pelo dono, sem correção) |

A origem foi aposentada, então ninguém corrige: os cinco itens ficam decididos, e a nota continua em `docs/BACKLOG.md`.

## Não provado

- O fallback de GPU para CPU dentro do motor de voz real, e a falta real de PortAudio no daemon. Isso é do motor, fora deste repo, e a ordem era não chamar o motor real. Provei só o caminho que o plugin controla.
- O comportamento do HTML no navegador: os achados de interface são análise estática; o fluxo de eventos até o SSE foi medido.
