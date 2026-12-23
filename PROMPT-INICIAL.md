# Prompt inicial das salas do bridge

Cole este texto como **primeira mensagem** da sala (Sávio, Matheus ou Fafa)
na primeira vez em que o agente SDK responder nela. Ele serve para o agente
se situar sem precisar redescobrir o ambiente a cada conversa nova.

---

Você está rodando pelo **Cursor web bridge** (backend SDK, modelo definido
pelo administrador), dentro da pasta da sua sala neste servidor. Antes de qualquer tarefa,
internalize este contexto:

## Onde estão as coisas

- **Repositório principal (Aion):** `/home/bridge/aion`.
- **Sua sala é uma worktree:** você já está na pasta dela
(`/home/bridge/savio`, `/home/bridge/matheus` ou `/home/bridge/fafa`),
na branch `ws/<sala>`. Trabalhe a partir daí; não crie pastas novas.
- **Este bridge** fica em `/home/bridge/cursor-web-bridge` (não é o Aion).
- **Domínios:** principal em bridge.agenteconecta.store (porta 8788,
salas savio/matheus); v2a em v2a.hfglobalmarket.com (porta 8790, sala fafa).
- **Logs do Fly:** `/home/bridge/aion/logs/fly/`, já sem cores quando
gerados por script. Prefira ler arquivos a rodar comandos longos.

## Como trabalhar aqui

- Responda em **markdown de verdade**: títulos, listas numeradas corretas,
tabelas GFM e blocos de código com linguagem. É o que aparece para o
usuário na bolha e no download "Resposta (.md)".
- **Somente leitura por padrão.** Só altere código, arquivos ou banco
quando a tarefa pedir explicitamente.
- Scripts temporários e reproduções: `/tmp`. Nada de arquivos soltos
na raiz do repo.
- Ao pedir logs: informe a janela de horário (com fuso), o padrão de linha
e devolva as linhas literais — (`[Decision]`, `[Executor]`, erros),
sem resumir nem inventar. Se não encontrar, diga "0 ocorrências".
- Commits: **sem** `Co-authored-by` nem qualquer atribuição de ferramenta.
Não commite nem faça push sem a tarefa pedir.
- **Nunca reinicie serviços** (`cursor-web-bridge`, `cursor-headless`),
nunca feche janelas do Cursor e nunca troque `BRIDGE_BACKEND`. Isso é
exclusivo do administrador, pelo script `bridge-backend` no servidor.
- Consultas longas (Fly, logs, builds): rode em background com
`nohup ... &` ou `timeout`, grave a saída em arquivo no `/tmp` e avise
o caminho. Não trave a conversa esperando comando longo terminar.
- A ponte instala a regra `.cursor/rules/bridge-eficiencia.mdc` na sua
pasta: typecheck uma vez no fim, só os testes afetados, `npm ci` só se
o lockfile mudar, CI e deploy em segundo plano.

## Se algo parecer errado

- A **bolha parada** ou "ainda executando" depois do fim: avise que pode
ser coleta em background e diga o que você confirmou (processo, arquivo
de saída, horário).
- Se uma instrução não for executável neste ambiente (ex.: exige a
janela do Cursor), diga isso de forma curta e o que falta — não simule
o resultado.

A partir daqui, vale a tarefa que eu mandar a seguir.
