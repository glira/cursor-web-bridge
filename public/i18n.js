const dictionaries = {
  en: {
    "login.title": "Cursor Bridge — Login",
    "login.lead": "Sign in with the username and password an admin created for you.",
    "login.username": "Username",
    "login.name": "Your name",
    "login.namePlaceholder": "e.g. Ana",
    "login.password": "Password",
    "login.submit": "Enter room",
    "login.failed": "Login failed",
    "chat.title": "Cursor Bridge — Room",
    "chat.sharedRoom": "Shared room",
    "chat.meRoom": "{name} · shared room",
    "chat.presenceTitle": "Who is online",
    "chat.logout": "Log out",
    "chat.liveAria": "Live audio and video",
    "chat.liveHint": "Audio and video in the room — no Google Meet.",
    "chat.liveJoin": "Join live",
    "chat.liveLeave": "Leave",
    "chat.agentActivity": "Agent activity",
    "console.title": "Console",
    "console.downloadLog": "Full output (.log)",
    "console.downloadAnswer": "Answer (.md)",
    "console.downloadLogDetail": "Detailed log (.log)",
    "console.capturing": "capturing…",
    "console.answerNow": "Current reply",
    "console.close": "Close",
    "console.copy": "Copy",
    "console.copied": "Copied!",
    "chat.composerPlaceholder":
      "Write a message… (Shift+Enter for a new line). Typing is mirrored live in the room.",
    "chat.attach": "Attach",
    "chat.publish": "Publish",
    "chat.release": "Release",
    "chat.releaseFailed": "Could not release the console. Try again.",
    "chat.publishing": "Publishing…",
    "chat.publishNeedMessage": "Write the commit message before publishing.",
    "chat.send": "Send",
    "live.micOn": "Mic on",
    "live.micOff": "Mic off",
    "live.camOn": "Cam on",
    "live.camOff": "Cam off",
    "live.onlyYou": "Only you in live.",
    "live.nobody": "Nobody in live yet.",
    "live.with": "In live: {names}",
    "live.joinFailed": "Could not join live",
    "live.failed": "Failed",
    "live.askingMedia": "Asking for camera/mic…",
    "live.inLive": "In live",
    "live.you": "{name} (you)",
    "live.youFallback": "You",
    "meta.user": "User",
    "meta.agent": "Agent",
    "meta.by": "by {name}",
    "meta.started": "started {time}",
    "meta.awaiting": "waiting for the final reply…",
    "meta.running": "running…",
    "meta.timeout": "timeout (partial — it may still be running in Cursor)",
    "dl.file": "Download {name}",
    "dl.dir": "Download {name}.zip",
    "ui.turn": "Turn {duration}",
    "ui.replyingBy": "Replying… ({name})",
    "ui.replying": "Replying…",
    "ui.cursorWorking": "Cursor is still working on the previous task…",
    "ui.offline": "offline",
    "ui.online": "online: {names}",
    "ui.typing": "{name} is typing…",
    "ui.emptyRoom": "Shared room is ready. Typing, activity, and downloads stay in the chat.",
    "ui.roomError": "Room error",
    "ui.sendFailed": "Could not send",
    "clear.button": "Clear history",
    "clear.title": "Clear room history?",
    "clear.body":
      "This only clears the Bridge room transcript and its download links. The chat in Cursor is not deleted.",
    "clear.cancel": "Cancel",
    "clear.confirm": "Clear history",
    "clear.done": "{name} cleared the room history.",
    "clear.failed": "Could not clear history",
    "delete.button": "Delete",
    "delete.title": "Delete this message?",
    "delete.body":
      "This removes the message from the Bridge room only. The chat in Cursor is not deleted.",
    "delete.cancel": "Cancel",
    "delete.confirm": "Delete",
    "delete.failed": "Could not delete the message",
    "delete.done": "{name} deleted a message.",
    "copy.button": "Copy",
    "copy.done": "Copied",
    "copy.failed": "Could not copy",
    "decision.approvalTitle": "Cursor needs approval",
    "decision.questionTitle": "The agent has a question",
    "decision.waiting": "Waiting for someone in the room to choose.",
    "decision.resolvedBy": "{name} chose “{choice}”.",
    "decision.dismissed": "Resolved in Cursor.",
    "decision.failed": "Could not apply the choice in Cursor.",
    "history.loading": "Loading older…",
    "history.olderHint": "Scroll up for older messages",
    "admin.open": "Admin",
    "admin.title": "Users and tabs",
    "admin.users": "Users",
    "admin.tabs": "Tabs",
    "admin.displayName": "Display name",
    "admin.password": "Password",
    "admin.member": "Member",
    "admin.admin": "Admin",
    "admin.addUser": "Add user",
    "admin.tabName": "Tab name",
    "admin.sharedDeps": "Share dependencies with the general tab",
    "admin.addTab": "Create tab",
    "admin.close": "Close",
    "admin.creating": "creating",
    "admin.tabFailed": "This tab failed to open",
    "admin.failed": "Could not save",
    "admin.capacity": "Memory {mem} MB free, disk {disk} MB free, swap {swap} MB. Own dependencies: {own}. Shared dependencies: {shared}.",
  },
  pt: {
    "login.title": "Cursor Bridge — Login",
    "login.lead": "Entre com o usuário e a senha que um admin criou para você.",
    "login.username": "Usuário",
    "login.name": "Seu nome",
    "login.namePlaceholder": "Ex.: Ana",
    "login.password": "Senha",
    "login.submit": "Entrar na sala",
    "login.failed": "Falha no login",
    "chat.title": "Cursor Bridge — Sala",
    "chat.sharedRoom": "Sala compartilhada",
    "chat.meRoom": "{name} · sala compartilhada",
    "chat.presenceTitle": "Quem está online",
    "chat.logout": "Sair",
    "chat.liveAria": "Live áudio e vídeo",
    "chat.liveHint": "Áudio e vídeo na sala — sem Google Meet.",
    "chat.liveJoin": "Entrar no live",
    "chat.liveLeave": "Sair",
    "chat.agentActivity": "Atividade do agente",
    "console.title": "Console",
    "console.downloadLog": "Saída completa (.log)",
    "console.downloadAnswer": "Resposta (.md)",
    "console.downloadLogDetail": "Log detalhado (.log)",
    "console.capturing": "capturando…",
    "console.answerNow": "Resposta atual",
    "console.close": "Fechar",
    "console.copy": "Copiar",
    "console.copied": "Copiado!",
    "chat.composerPlaceholder":
      "Escreva sua mensagem… (Shift+Enter para nova linha). Digitação espelhada ao vivo na sala.",
    "chat.attach": "Anexar",
    "chat.publish": "Publicar",
    "chat.release": "Liberar",
    "chat.releaseFailed": "Não deu para liberar o console. Tente de novo.",
    "chat.publishing": "Publicando…",
    "chat.publishNeedMessage": "Escreva a mensagem do commit antes de publicar.",
    "chat.send": "Enviar",
    "live.micOn": "Mic on",
    "live.micOff": "Mic off",
    "live.camOn": "Câm on",
    "live.camOff": "Câm off",
    "live.onlyYou": "Só você no live.",
    "live.nobody": "Ninguém no live ainda.",
    "live.with": "No live: {names}",
    "live.joinFailed": "Falha ao entrar no live",
    "live.failed": "Falhou",
    "live.askingMedia": "Pedindo câmera/mic…",
    "live.inLive": "No live",
    "live.you": "{name} (você)",
    "live.youFallback": "Você",
    "meta.user": "Usuário",
    "meta.agent": "Agente",
    "meta.by": "por {name}",
    "meta.started": "iniciado {time}",
    "meta.awaiting": "aguardando resposta final…",
    "meta.running": "em execução…",
    "meta.timeout": "timeout (parcial — ainda pode estar rodando no Cursor)",
    "dl.file": "Baixar {name}",
    "dl.dir": "Baixar {name}.zip",
    "ui.turn": "Turno {duration}",
    "ui.replyingBy": "Respondendo… ({name})",
    "ui.replying": "Respondendo…",
    "ui.cursorWorking": "O Cursor ainda está executando a tarefa anterior…",
    "ui.offline": "offline",
    "ui.online": "online: {names}",
    "ui.typing": "{name} está digitando…",
    "ui.emptyRoom": "Sala compartilhada pronta. Digitação, atividade e downloads no fluxo do chat.",
    "ui.roomError": "Erro na sala",
    "ui.sendFailed": "Falha ao enviar",
    "clear.button": "Limpar histórico",
    "clear.title": "Limpar o histórico da sala?",
    "clear.body":
      "Isso apaga só o transcript da sala do Bridge e os links de download. O chat do Cursor não é apagado.",
    "clear.cancel": "Cancelar",
    "clear.confirm": "Limpar histórico",
    "clear.done": "{name} limpou o histórico da sala.",
    "clear.failed": "Não foi possível limpar o histórico",
    "delete.button": "Excluir",
    "delete.title": "Apagar esta mensagem?",
    "delete.body":
      "Isso remove a mensagem só da sala do Bridge. O chat do Cursor não é apagado.",
    "delete.cancel": "Cancelar",
    "delete.confirm": "Excluir",
    "delete.failed": "Não foi possível apagar a mensagem",
    "delete.done": "{name} apagou uma mensagem.",
    "copy.button": "Copiar",
    "copy.done": "Copiado",
    "copy.failed": "Não foi possível copiar",
    "decision.approvalTitle": "O Cursor precisa de aprovação",
    "decision.questionTitle": "O agente tem uma pergunta",
    "decision.waiting": "Esperando alguém da sala escolher.",
    "decision.resolvedBy": "{name} escolheu “{choice}”.",
    "decision.dismissed": "Resolvido no Cursor.",
    "decision.failed": "Não foi possível aplicar a escolha no Cursor.",
    "history.loading": "Carregando anteriores…",
    "history.olderHint": "Role para cima para ver mensagens anteriores",
    "admin.open": "Admin",
    "admin.title": "Usuários e abas",
    "admin.users": "Usuários",
    "admin.tabs": "Abas",
    "admin.displayName": "Nome de exibição",
    "admin.password": "Senha",
    "admin.member": "Membro",
    "admin.admin": "Admin",
    "admin.addUser": "Adicionar usuário",
    "admin.tabName": "Nome da aba",
    "admin.sharedDeps": "Compartilhar dependências com a aba Geral",
    "admin.addTab": "Criar aba",
    "admin.close": "Fechar",
    "admin.creating": "criando",
    "admin.tabFailed": "Essa aba não abriu",
    "admin.failed": "Não foi possível salvar",
    "admin.capacity": "Memória livre {mem} MB, disco livre {disk} MB, swap {swap} MB. Dependências próprias: {own}. Compartilhadas: {shared}.",
  },
};

function detectLocale() {
  const langs = navigator.languages?.length
    ? navigator.languages
    : [navigator.language || "en"];
  for (const lang of langs) {
    const base = String(lang || "").toLowerCase().split("-")[0];
    if (base === "pt") return "pt";
    if (base === "en") return "en";
  }
  return "en";
}

export const locale = detectLocale();

export function t(key, vars = {}) {
  const dict = dictionaries[locale] || dictionaries.en;
  let text = dict[key] || dictionaries.en[key] || "";
  if (!text) return key;
  for (const [name, value] of Object.entries(vars)) {
    text = text.replaceAll(`{${name}}`, value);
  }
  return text;
}

export function applyI18n(root = document) {
  document.documentElement.lang = locale === "pt" ? "pt-BR" : "en";
  root.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    const translated = t(key);
    if (translated && translated !== key) el.textContent = translated;
  });
  root.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    el.setAttribute("placeholder", t(el.getAttribute("data-i18n-placeholder")));
  });
  root.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.setAttribute("title", t(el.getAttribute("data-i18n-title")));
  });
  root.querySelectorAll("[data-i18n-aria]").forEach((el) => {
    el.setAttribute("aria-label", t(el.getAttribute("data-i18n-aria")));
  });
  const titleEl = document.querySelector("title[data-i18n]");
  if (titleEl) document.title = t(titleEl.getAttribute("data-i18n"));
}
