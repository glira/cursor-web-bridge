// Browser check of the AskQuestion card: draft saved in localStorage, restored on reload,
// confirmed choice stored, old entries pruned. Runs the real public/chat.js functions in jsdom-free node vm
// with a minimal DOM stub (no network).
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import vm from "node:vm";

const src = readFileSync(new URL("../public/chat.js", import.meta.url), "utf8");

// Extract only the decision-store + question-card section (self-contained functions).
const start = src.indexOf("// ---- Agent questions (daemon backend)");
const end = src.indexOf("function renderDecision(decision)");
assert.ok(start > 0 && end > start, "decision section not found");
const section = src.slice(start, end);

class El {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this.listeners = {};
    this.classList = { add() {}, remove() {} };
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.textContent = "";
  }
  appendChild(c) {
    this.children.push(c);
    return c;
  }
  append(...cs) {
    cs.forEach((c) => this.children.push(c));
  }
  addEventListener(ev, fn) {
    (this.listeners[ev] ||= []).push(fn);
  }
  fire(ev) {
    (this.listeners[ev] || []).forEach((f) => f());
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (sel.includes("input[data-q]") && c.tagName === "input" && c.dataset.q) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  replaceChildren() {
    this.children = [];
  }
}
const store = new Map();
const fetchCalls = [];
const ctx = {
  currentRoom: "savio",
  decisionSubmitting: false,
  decisionStatus: new El("p"),
  decisionOptions: new El("div"),
  decisionPrompt: new El("p"),
  document: { createElement: (t) => new El(t) },
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    key: (i) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  },
  t: (k) => k,
  roomQuery: () => "room=savio",
  location: { href: "" },
  fetch: async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, label: "Verde" }) };
  },
  Date,
  JSON,
  Array,
};
vm.createContext(ctx);
vm.runInContext(section + "\nthis.__api = { renderQuestionDecision, pruneDecisionStore, readDecisionStore, writeDecisionStore };", ctx);

const decision = {
  kind: "question",
  interactionId: "i1",
  prompt: "Cor?",
  options: [],
  questions: [
    { id: "cor", prompt: "Cor?", allowMultiple: false, options: [{ id: "azul", label: "Azul" }, { id: "verde", label: "Verde" }] },
  ],
};

const inputsOf = () => ctx.decisionOptions.querySelectorAll("input[data-q]");
const buttonsOf = () => {
  const actions = ctx.decisionOptions.children.find((c) => c.children.some((x) => x.tagName === "button"));
  return { confirm: actions.children[0], skip: actions.children[1] };
};

// 1) first render: nothing selected, Confirm disabled
ctx.__api.renderQuestionDecision(decision);
assert.equal(inputsOf().length, 2);
assert.equal(buttonsOf().confirm.disabled, true);

// 2) choosing saves a draft in localStorage and enables Confirm
const verde = inputsOf().find((i) => i.dataset.o === "verde");
verde.checked = true;
verde.fire("change");
assert.deepEqual(JSON.parse(store.get("bridgeDecision:savio:i1")).draft, { cor: ["verde"] });
assert.equal(buttonsOf().confirm.disabled, false);
console.log("ok 1-2 draft saved");

// 3) reload (fresh render) restores the selection
ctx.decisionOptions.children = [];
ctx.__api.renderQuestionDecision(decision);
assert.equal(inputsOf().find((i) => i.dataset.o === "verde").checked, true);
assert.equal(buttonsOf().confirm.disabled, false);
console.log("ok 3 draft restored after reload");

// 4) Confirm posts the answers and stores the confirmed choice
buttonsOf().confirm.fire("click");
await new Promise((r) => setTimeout(r, 20));
assert.deepEqual(fetchCalls[0].body, { answers: [{ questionId: "cor", optionIds: ["verde"] }] });
const saved = JSON.parse(store.get("bridgeDecision:savio:i1"));
assert.equal(saved.confirmed.labels, "Verde");
assert.equal(saved.draft, undefined);
console.log("ok 4 confirmed choice saved");

// 5) Skip posts { skip: true } and does not store a confirmed choice
store.clear();
ctx.decisionOptions.children = [];
ctx.decisionSubmitting = false;
ctx.__api.renderQuestionDecision({ ...decision, interactionId: "i2" });
buttonsOf().skip.fire("click");
await new Promise((r) => setTimeout(r, 20));
assert.deepEqual(fetchCalls[1].body, { skip: true });
assert.equal(store.get("bridgeDecision:savio:i2"), undefined);
console.log("ok 5 skip");

// 6) prune: entries older than 7 days and malformed ones are removed; fresh and other keys stay
store.clear();
store.set("bridgeDecision:savio:old", JSON.stringify({ updatedAt: Date.now() - 8 * 24 * 3600 * 1000 }));
store.set("bridgeDecision:savio:fresh", JSON.stringify({ updatedAt: Date.now() - 3600 * 1000 }));
store.set("bridgeDecision:savio:bad", "{not json");
store.set("bridgeRoom", "savio");
ctx.__api.pruneDecisionStore();
assert.equal(store.has("bridgeDecision:savio:old"), false);
assert.equal(store.has("bridgeDecision:savio:bad"), false);
assert.equal(store.has("bridgeDecision:savio:fresh"), true);
assert.equal(store.has("bridgeRoom"), true);
console.log("ok 6 prune");

// 7) a draft pointing at an option the question no longer has is dropped
store.clear();
store.set("bridgeDecision:savio:i3", JSON.stringify({ draft: { cor: ["roxo"] }, updatedAt: Date.now() }));
ctx.decisionOptions.children = [];
ctx.__api.renderQuestionDecision({ ...decision, interactionId: "i3" });
assert.equal(inputsOf().some((i) => i.checked), false);
assert.equal(buttonsOf().confirm.disabled, true);
console.log("ok 7 stale draft ignored");

console.log("UI OK");
