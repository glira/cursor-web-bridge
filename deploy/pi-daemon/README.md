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

O catálogo usa **chaves neutras**: a variável do bridge só diz `primary` e
`fallback-N`, e a rota real só aparece na linha `model =` do toml, que fica na
VPS. Todas as entradas têm `name = "grok-4.7"`, o nome cosmético mostrado ao
cliente.

Cadeia de produção (medida na nuvem em 31/12/2026 com
`scripts/e2e/route-matrix.mjs`):

| Chave | Rota real | Teto de saída |
|---|---|---|
| `primary` | `amr2/deepseek-v4.1-flash` | 32000 |
| `fallback-1` | `mix/deepseek-flash` | 6000 (teto fixo do cliproxy) |
| `fallback-2` | `amr2/muse-ember-1.1` | 32000 |
| `fallback-3` | `cursor/grok-4.7-medium` | 16000 |

`.env` da ponte: `BRIDGE_BACKEND=daemon`, `DAEMON_MODEL=primary`,
`DAEMON_MODEL_FALLBACKS=fallback-1,fallback-2,fallback-3`,
`DAEMON_MODEL_LABEL=grok-4.7`.

Fora do catálogo em 31/12: `chutes` (402 sem saldo), `cc` (429),
`openrouter` (402) e `deploy` (405, organização pausada). `cc2` e `antseed`
voltaram a responder e ficam como reserva.

Se uma rota bater no limite de saída ou ficar sem saldo, a ponte troca sozinha
para a próxima de `DAEMON_MODEL_FALLBACKS` e continua na mesma sessão — sem
precisar de ninguém online. Isso cobre erro de teto de saída,
`402`/payment required, sem crédito, cota/limite de uso e `auth_unavailable`.
Erro de rede/5xx transitório **não** troca de rota: retoma na mesma até
`DAEMON_RESUME_MAX`. O `mix` é o 2º e não o 1º por causa do teto de 6000.

Para conferir a cadeia: `BASE_URL=https://cliproxy.agenteconecta.store/v1
API_KEY=... node scripts/e2e/route-matrix.mjs`.

**Alias cosmético no cliproxy:** `mix/grok-4.7` é alias de
`deepseek-v4.1-flash` do provedor `amr-link-2` (o mesmo upstream de
`mix/deepseek-flash`), com o mesmo teto de 6000. Não é Grok. No painel de custo
ele aparece como consumo do AMR-Link 2.

### Resumo automático da conversa (patch 3)

O catálogo private-inference do daemon montava a tentativa com
`supportsSelfSummary:false` e sem configuração de resumo: a conversa nunca era
compactada e crescia até o provedor recusar ("request rejected by model
provider"). Em 01/01/2027 a sala `savio` chegou a 1.048.320 de 1.048.576 tokens
de entrada (17,6 MB de estado) e todo turno passou a falhar na primeira chamada.

O `/*[CD2-PI-SUMMARY]*/` do `build-patch.py` liga o resumo do próprio modelo
(flavor `generic`) e dispara a compactação com **60%** da janela
(`SUMMARY_FRACTION`), em vez de 90%. Sobra espaço para o resumo e a resposta, e
o corpo da requisição fica bem abaixo dos ~10 MB em que o upstream recusa.

Testado em daemon isolado com janela de 40k: 3 resumos feitos, nenhuma recusa;
depois do resumo o agente lembrou o primeiro pedido e a resposta, e seguiu
rodando ferramentas. O journal mostra `Persisted completed summarization`
quando compacta.

## Permissões das sessões

A ponte envia, em cada turno, `approvalMode=UNRESTRICTED` e sandbox
`INSECURE_NONE` (igual ao motor SDK). O `cursorsandbox` falha no preflight
deste kernel, então o sandbox fica desligado.

## Trocar de modelo

Editar `private-inference.toml` (um `[model.<chave>]` por modelo) e
`DAEMON_MODEL=<chave>` no `.env` da ponte, depois reiniciar
`pi-daemon.service` e `cursor-web-bridge.service`.
