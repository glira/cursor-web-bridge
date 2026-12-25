# Motor `daemon` (inferência privada via cliproxy)

`BRIDGE_BACKEND=daemon` faz a ponte falar com o agent-host daemon do Cursor
3.35.4, que roda sem janela e manda as chamadas de modelo para um gateway
OpenAI-compatível (o cliproxy). Nenhuma chamada vai para a Cursor.

## Arquivos no servidor (`/home/bridge/pi-daemon/`)

| Arquivo | O que é |
|---|---|
| `bin/daemon.cjs` | Daemon do cursor-2m com o patch de admissão local |
| `bin/node_modules/` | Módulos nativos (tree-sitter) que o daemon carrega |
| `bin/daemon-client.cjs` | Cliente gerado do próprio daemon (`scripts/make-daemon-client.mjs`) |
| `private-inference.toml` | Catálogo de modelos e o endpoint do cliproxy |
| `.env` | `CLIPROXY_API_KEY` (permissão 600) |
| `start.sh` | Inicia o daemon com as flags e variáveis certas |

## Patch aplicado no daemon

`build-patch.py` troca a admissão de uso da Cursor (que exige conta logada e
`AdmitRun` em `api2.cursor.sh`) por uma admissão local que:

- devolve um id de uso sintético e não reporta uso;
- resolve os metadados de prompt com a tabela embutida do próprio daemon
  (`createPinnedRunReadyMetadata`), a mesma fonte do backend local do app.

O marcador `/*[CD2-PI-LOCAL]*/` identifica o trecho. Para refazer a partir do
original: `python3 build-patch.py <daemon original> bin/daemon.cjs`.

## Permissões das sessões

A ponte envia, em cada turno, `approvalMode=UNRESTRICTED` e sandbox
`INSECURE_NONE` (igual ao motor SDK). O `cursorsandbox` falha no preflight
deste kernel, então o sandbox fica desligado.

## Trocar de modelo

Editar `private-inference.toml` (um `[model.<chave>]` por modelo) e
`DAEMON_MODEL=<chave>` no `.env` da ponte, depois reiniciar
`pi-daemon.service` e `cursor-web-bridge.service`.
