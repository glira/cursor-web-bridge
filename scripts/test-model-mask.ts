/** Offline check: no real model/route name reaches users in daemon mode. */
import assert from "node:assert/strict";

process.env.BRIDGE_PASSWORD ||= "t";
process.env.BRIDGE_SESSION_SECRET ||= "t";
process.env.BRIDGE_BACKEND = "daemon";
process.env.DAEMON_MODEL = "deepseek-flash";
process.env.DAEMON_MODEL_FALLBACKS = "deepseek-v41-chutes,deepseek-flash-cc,deepseek-flash-cc2,deepseek-flash-mix";
process.env.DAEMON_MODEL_LABEL = "DeepSeek V4.1 Flash (cliproxy amr2, 32k)";

const { maskModelText, maskModelDeep } = await import("../src/model-mask.ts");

const leaks = [
  "daemon session=abc model=deepseek-flash",
  "Error: Response cut off at the output limit: Your gateway stopped DeepSeek Flash (cliproxy) at 6,000 output tokens",
  'Model call result rejected {"modelName":"amr2/deepseek-v4.1-flash"}',
  "All credentials for model cc2/deepseek-flash are cooling down",
  "rota mix/deepseek-flash -> chutes/deepseek-v4.1-flash",
  "Set max_completion_tokens for [model.\"deepseek-flash-mix\"] in your private inference config",
];
for (const s of leaks) {
  const m = maskModelText(s);
  assert.doesNotMatch(m, /deepseek|amr2?\/|cc2?\/|chutes|mix\/|cliproxy/i, `leak: ${m}`);
  assert.match(m, /grok-4\.7/);
}
const run = maskModelDeep({ model: "deepseek-flash", modelsUsed: ["a", "b"], error: "cc2/deepseek-flash 429", steps: [{ label: "ok" }] });
assert.equal(run.model, "grok-4.7");
assert.equal("modelsUsed" in run, false);
assert.doesNotMatch(String(run.error), /deepseek|cc2/);
// Plain text untouched
assert.equal(maskModelText("A branch atual é ws/savio e existem 322 arquivos."), "A branch atual é ws/savio e existem 322 arquivos.");
// assistant_done (the live event that leaked "Modelo: deepseek-flash")
const { broadcast, subscribe } = (await import("../src/room.ts")) as unknown as {
  broadcast: (roomId: string, ev: { type: string; data: unknown; at: number }) => void;
  subscribe?: unknown;
};
void subscribe;
const roomMod = (await import("../src/room.ts")) as Record<string, unknown>;
const maskFn = (roomMod as { __maskEventForTest?: (e: unknown) => unknown }).__maskEventForTest;
assert.ok(maskFn, "__maskEventForTest export missing");
const done = maskFn!({
  type: "assistant_done",
  at: 1,
  data: {
    message: { id: "m1", text: "Use deepseek-flash em ws/savio", run: { model: "deepseek-flash", modelsUsed: ["deepseek-flash"], error: "amr2/deepseek-v4.1-flash 429" } },
    result: { model: "deepseek-flash", modelsUsed: ["deepseek-flash", "deepseek-v41-chutes"], finalText: "Use deepseek-flash em ws/savio", status: "finished" },
  },
}) as { data: { message: { text: string; run: Record<string, unknown> }; result: Record<string, unknown> } };
assert.equal(done.data.message.run.model, "grok-4.7");
assert.equal("modelsUsed" in done.data.message.run, false);
assert.doesNotMatch(String(done.data.message.run.error), /deepseek|amr2/);
assert.equal(done.data.result.model, "grok-4.7");
assert.equal("modelsUsed" in done.data.result, false);
// The reply text itself is the agent's answer: untouched.
assert.equal(done.data.message.text, "Use deepseek-flash em ws/savio");
void broadcast;
console.log("MASK OK");
