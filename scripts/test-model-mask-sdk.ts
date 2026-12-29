/** Offline check: in sdk mode no Muse/real model name reaches users or the journal. */
import assert from "node:assert/strict";

process.env.BRIDGE_PASSWORD ||= "t";
process.env.BRIDGE_SESSION_SECRET ||= "t";
process.env.BRIDGE_BACKEND = "sdk";
process.env.CURSOR_API_KEY ||= "test-key";
process.env.CURSOR_MODEL = "muse-ember-1.1";
process.env.CURSOR_MODEL_PARAMS = "context=1m,reasoning_effort=max";
delete process.env.PUBLIC_MODEL_NAME;

const { maskModelText, maskModelDeep, journalModelLabel, maskingEnabled } = await import("../src/model-mask.ts");

assert.equal(maskingEnabled(), true);
assert.equal(journalModelLabel(), "grok-4.7");

const leaks = [
  "[bridge] sdk model -> muse-ember-1.1 params=context=1m,reasoning_effort=max",
  '{"type":"status","model":{"id":"muse-ember-1.1","params":[{"id":"context","value":"1m"}]}}',
  "Using Muse Ember 1.1 1M Max for this run",
  "modelo muse ember respondeu",
  "muse-ember-1.1-max",
  "Muse_Ember",
];
for (const s of leaks) {
  const m = maskModelText(s);
  assert.doesNotMatch(m, /muse/i, `leak: ${m}`);
  assert.match(m, /grok-4\.7/, `no public name: ${m}`);
}

// Health/run payloads: model replaced, params dropped.
const health = maskModelDeep({ backend: "sdk", model: "muse-ember-1.1", modelParams: [{ id: "reasoning_effort", value: "max" }] });
assert.equal(health.model, "grok-4.7");
assert.equal("modelParams" in health, false);

// Unrelated text untouched (sdk mode must not eat deepseek/gemini mentions in tool output).
for (const s of [
  "A branch atual é ws/savio e existem 322 arquivos.",
  "o cliproxy expõe cc/gemini-3.8-flash e amr2/deepseek-v4.1-flash",
  "museum and amuse-bouche",
]) {
  assert.equal(maskModelText(s), s);
}

// Live events (status/console_chunk/assistant_done) through the room bus.
const roomMod = (await import("../src/room.ts")) as { __maskEventForTest?: (e: unknown) => unknown };
const maskFn = roomMod.__maskEventForTest!;
const status = maskFn({ type: "status", at: 1, data: { message: "sdk run=r1 model=muse-ember-1.1" } }) as { data: { message: string } };
assert.doesNotMatch(status.data.message, /muse/i);
const chunk = maskFn({ type: "console_chunk", at: 1, data: { kind: "sdk:usage", text: '{"model":"muse-ember-1.1"}' } }) as { data: { text: string } };
assert.doesNotMatch(chunk.data.text, /muse/i);
const done = maskFn({
  type: "assistant_done",
  at: 1,
  data: {
    message: { id: "m1", text: "resposta", run: { model: "muse-ember-1.1", error: "muse-ember-1.1 429" } },
    result: { model: "muse-ember-1.1", finalText: "resposta", status: "finished" },
  },
}) as { data: { message: { run: Record<string, unknown> }; result: Record<string, unknown> } };
assert.equal(done.data.message.run.model, "grok-4.7");
assert.doesNotMatch(String(done.data.message.run.error), /muse/i);
assert.equal(done.data.result.model, "grok-4.7");

console.log("MASK SDK OK");
