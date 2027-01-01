#!/usr/bin/env node
/**
 * Matriz de rotas do cliproxy: testa todas as rotas candidatas com um chat
 * curto e classifica o resultado (viva / sem credito / cota / credencial /
 * alias errado). Nao passa pelo bridge.
 *
 * Uso:
 *   BASE_URL=https://cliproxy.agenteconecta.store/v1 API_KEY=... node scripts/e2e/route-matrix.mjs
 *   LABEL=cloud-8317 BASE_URL=http://127.0.0.1:8317/v1 API_KEY=... node scripts/e2e/route-matrix.mjs
 *
 * Saida: tabela no stdout e JSON em /tmp/route-matrix-<LABEL>.json
 */
import { writeFileSync } from "node:fs";

const BASE = (process.env.BASE_URL || "https://cliproxy.agenteconecta.store/v1").replace(/\/$/, "");
const KEY = process.env.API_KEY || "";
const LABEL = process.env.LABEL || "local";
const TIMEOUT = Number(process.env.TIMEOUT_MS || 90000);

const BLOCKS = {
  deepseek: [
    "amr2/deepseek-v4.1-flash",
    "mix/deepseek-flash",
    "chutes/deepseek-v4.1-flash",
    "cc/deepseek-flash",
    "cc2/deepseek-flash",
    "openrouter/deepseek-flash",
    "deploy/deepseek-flash",
    "antseed/deepseek-flash",
  ],
  grok: [
    "cursor/grok-4.7",
    "cursor/grok-4.7-low",
    "cursor/grok-4.7-medium",
    "cursor/grok-4.7-high",
    "grok-4.7-low",
    "grok-4.7-medium",
    "cc/grok-4.7",
    "cc2/grok-4.7",
  ],
  muse: ["amr2/muse-ember-1.1", "mix/muse-ember", "cc/muse-ember-1.1", "cursor/muse-ember-1.1"],
  claude: [
    "anthropic/claude-opus-5-5",
    "anthropic1/claude-opus-5-5",
    "anthropic2/claude-opus-5-5",
    "anthropic/claude-haiku-5-5",
  ],
  outros: ["cursor/composer-2.5", "cursor/auto", "codex/gpt-5.6-terra", "mix/grok-4.7"],
};

function verdict(status, body) {
  if (status === 200) return "viva";
  const b = String(body || "").toLowerCase();
  if (b.includes("insufficient_credits") || b.includes("insufficient credits") || status === 402)
    return "sem crédito";
  if (status === 429 || b.includes("usage limit") || b.includes("quota")) return "cota";
  if (status === 401 || b.includes("invalid api key") || b.includes("unauthorized")) return "credencial/api-key";
  if (status === 503 || b.includes("auth_unavailable") || b.includes("no auth available")) return "credencial";
  if (status === 404 || b.includes("model_not_found") || b.includes("unknown provider")) return "alias errado";
  if (status === 0) return "timeout/rede";
  return "erro";
}

async function probe(model) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
  const t0 = Date.now();
  let ttft = null;
  try {
    const res = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${KEY}`,
        "Content-Type": "application/json",
        "User-Agent": "curl/8.5.0",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "responda apenas: ok" }],
        max_tokens: 20,
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: ctrl.signal,
    });
    const status = res.status;
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { model, status, verdict: verdict(status, body), error: body.slice(0, 160), total: Date.now() - t0 };
    }
    let usage = null;
    let text = "";
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
          const d = JSON.parse(payload);
          if (d.usage) usage = d.usage;
          for (const ch of d.choices || []) {
            const delta = ch.delta?.content;
            if (delta) {
              if (ttft === null) ttft = Date.now() - t0;
              text += delta;
            }
          }
        } catch {
          /* linha parcial ou heartbeat */
        }
      }
    }
    const det = usage?.completion_tokens_details || {};
    return {
      model,
      status,
      verdict: verdict(status, ""),
      total: Date.now() - t0,
      ttft,
      prompt_tokens: usage?.prompt_tokens ?? null,
      completion_tokens: usage?.completion_tokens ?? null,
      reasoning_tokens: det.reasoning_tokens ?? null,
      text: text.slice(0, 40),
    };
  } catch (e) {
    return {
      model,
      status: 0,
      verdict: "timeout/rede",
      error: String(e?.message || e).slice(0, 120),
      total: Date.now() - t0,
    };
  } finally {
    clearTimeout(timer);
  }
}

const rows = [];
for (const [block, models] of Object.entries(BLOCKS)) {
  for (const model of models) {
    const r = await probe(model);
    rows.push({ block, ...r });
    const ms = r.ttft ? `ttft=${(r.ttft / 1000).toFixed(1)}s` : "";
    const tok = r.completion_tokens != null ? `out=${r.completion_tokens}${r.reasoning_tokens != null ? ` reas=${r.reasoning_tokens}` : ""}` : "";
    console.log(
      `${block.padEnd(8)} ${model.padEnd(30)} ${String(r.status).padEnd(4)} ${r.verdict.padEnd(16)} ${(r.total / 1000).toFixed(1)}s ${ms} ${tok} ${r.error || ""}`,
    );
  }
}

const out = `/tmp/route-matrix-${LABEL}.json`;
writeFileSync(out, JSON.stringify({ base: BASE, label: LABEL, at: new Date().toISOString(), rows }, null, 2));
const vivos = rows.filter((r) => r.verdict === "viva").length;
console.log(`\nresumo: ${vivos}/${rows.length} vivas — ${out}`);
