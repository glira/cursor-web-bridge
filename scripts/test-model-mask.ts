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
console.log("MASK OK");
