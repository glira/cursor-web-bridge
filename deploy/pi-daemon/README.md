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

## Quedas do gateway (cliproxy)

Duas camadas, testadas com falha injetada (`scripts/e2e/`):

1. **Daemon**: cada `sendMessage` envia `turnOptions.enableAgentRetries=true` e
   `maxRetries=DAEMON_MODEL_RETRIES` (padrão 6). O daemon refaz a chamada ao
   modelo sozinho quando o stream cai (`decision=RETRY` no log). O patch
   `/*[CD2-PI-RETRY]*/` do `build-patch.py` liga o mesmo padrão no bundle, como
   reserva.
2. **Ponte**: se o turno ainda assim terminar com erro de conexão
   (`gateway unreachable`, `stream error`, `ECONNRESET`…), a ponte espera
   (5s, 15s, 30s) e manda na mesma sessão um pedido de continuação com o pedido
   original, até `DAEMON_RESUME_MAX` vezes (padrão 3). As ferramentas que já
   rodaram ficam na sessão e são aproveitadas. O painel mostra
   "Reconectando ao modelo" e o histórico guarda as retomadas.

Erros definitivos (modelo inexistente, pedido inválido) e "Parar" não são
retomados. Teste offline: `npx tsx scripts/test-daemon-resume.ts`.

## Rotas e teto de saída

`mix/deepseek-flash` corta toda resposta em 6000 tokens de saída (teto fixo do
cliproxy). Com contexto grande, o deepseek pode pensar mais que isso antes de
escrever, e o daemon falha com "cut off at the output limit twice". Por isso a
rota principal é `cc2/deepseek-flash` com `max_completion_tokens = 32000`
(medido: 32000 entregues por inteiro em cc2, chutes e cc).

Se uma rota bater no limite de saída ou ficar sem saldo, a ponte troca sozinha
para a próxima de `DAEMON_MODEL_FALLBACKS` (produção:
`deepseek-v41-chutes,deepseek-flash-cc,grok-low-cursor,grok-low`) e continua na
mesma sessão — sem precisar de ninguém online. Isso cobre erro de teto de
saída, `402`/payment required, sem crédito, cota/limite de uso e
`auth_unavailable`. Erro de rede/5xx transitório **não** troca de rota: retoma
na mesma até `DAEMON_RESUME_MAX`. As rotas Grok `low` são o último recurso
quando o DeepSeek acaba: limitam o raciocínio interno, mas via cliproxy não
devolvem `usage`, então o gasto delas não é mensurável por essa via. O painel
mostra "Modelo:" e as rotas tentadas nos detalhes da execução.
O catálogo de produção é `private-inference.example.toml` (o deploy copia).

## Permissões das sessões

A ponte envia, em cada turno, `approvalMode=UNRESTRICTED` e sandbox
`INSECURE_NONE` (igual ao motor SDK). O `cursorsandbox` falha no preflight
deste kernel, então o sandbox fica desligado.

## Trocar de modelo

Editar `private-inference.toml` (um `[model.<chave>]` por modelo) e
`DAEMON_MODEL=<chave>` no `.env` da ponte, depois reiniciar
`pi-daemon.service` e `cursor-web-bridge.service`.
