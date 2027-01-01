#!/usr/bin/env python3
"""Build the patched PI daemon from the pristine (or already patched) bundle.

Patch 1 [CD2-PI-LOCAL]: replaces the Cursor-backed usage admission (needs a
signed-in identity and an AdmitRun on api2.cursor.sh) with a local admission
that:
  - returns a synthetic usage id,
  - drops usage reports (no outbox), and
  - resolves prompt metadata offline from the bundle's own pinned table
    (createPinnedRunReadyMetadata), the same source the in-app local backend
    uses. Unknown models get the "unclassified" profile (vendor unknown,
    prompt version latest), which the local loop can build prompts for.

Patch 2 [CD2-PI-RETRY]: the local loop hardcodes enableAgentRetries:()=>false,
so a transient gateway failure (e.g. "stream error ... INTERNAL_ERROR") ends
the turn with retryStopReason=retries_disabled. Turning it on lets the
daemon's own retry policy (caps, backoff, retries-without-progress limit)
resume the model call.

Patch 3 [CD2-PI-SUMMARY]: the private-inference session factory builds its
attempt with supportsSelfSummary:false and no summarization config, so a long
conversation is never compacted. It grows until the provider rejects the
request ("request rejected by model provider" at ~1.048M of 1.048M tokens).
Turning supportsSelfSummary on gives the local loop a self-summarizer (the
main model summarizes the conversation, generic flavor) that the orchestrator
triggers at a fraction of the context window. The fraction is also lowered
from 0.9 to SUMMARY_FRACTION so there is room for the summary itself and for
the reply, and so the request body stays well below the ~10 MB where the
cliproxy upstreams start rejecting.

All patches are idempotent: running on an already patched bundle is a no-op
for the parts already applied.

usage: build-patch.py <source daemon.cjs> <out daemon.cjs>
"""
import sys

LOCAL_MARK = "/*[CD2-PI-LOCAL]*/"
RETRY_MARK = "/*[CD2-PI-RETRY]*/"
SUMMARY_MARK = "/*[CD2-PI-SUMMARY]*/"
# Fraction of the context window at which the conversation is summarized.
SUMMARY_FRACTION = ".6"


def patch_admission(s: str) -> str:
    if LOCAL_MARK in s:
        print("admission: already patched")
        return s
    call_anchor = "createPrivateInferenceAgentClient({sessionProvider,catalog"
    if s.count(call_anchor) != 1:
        sys.exit("[error] admission anchor count != 1")
    i = s.index(call_anchor)
    k = s.index("(", i)
    depth = 0
    end = -1
    for p in range(k, len(s)):
        c = s[p]
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                end = p
                break
    call = s[i : end + 1]
    if end < 0 or "createPrivateInferenceUsageAdmission" not in call:
        sys.exit("[error] admission anchor mismatch")
    cut = call.index("resolveWebSearchFilters:")
    prefix = call[:cut]
    local = (
        "resolveWebSearchFilters:input2.resolveWebSearchFilters,"
        "...{usageAdmission:(()=>{let pinned=createPinnedRunReadyMetadata();"
        "return async request4=>{request4.signal.throwIfAborted();"
        "let wire=pinned.promptModelMetadata(new AdmitRunRequest({"
        "modelName:request4.modelId,"
        "...request4.promptModel===void 0?{}:{promptModelName:request4.promptModel.modelId}}));"
        "return{onUsage:()=>{},finish:()=>{},"
        "resolvedModelMetadata:resolvedModelMetadataFromWire(wire,"
        "request4.promptModel?.modelId??request4.modelId),"
        "nonFileRules:void 0}}})()}"
    )
    print("admission: patched")
    return s[:i] + prefix + local + "})" + LOCAL_MARK + s[end + 1 :]


def patch_retries(s: str) -> str:
    if RETRY_MARK in s:
        print("retries: already patched")
        return s
    anchor = "enableAgentRetries:()=>false,"
    if s.count(anchor) != 1:
        sys.exit(f"[error] retry anchor count = {s.count(anchor)} (expected 1)")
    print("retries: patched")
    return s.replace(anchor, "enableAgentRetries:()=>true" + RETRY_MARK + ",")


def patch_summary(s: str) -> str:
    if SUMMARY_MARK in s:
        print("summary: already patched")
        return s
    edits = [
        # private-inference attempt: enable the local self-summarizer
        (
            "attempt:{resolvedModel:requestedModel,supportsSelfSummary:false,",
            "attempt:{resolvedModel:requestedModel,supportsSelfSummary:true" + SUMMARY_MARK + ",",
        ),
        # orchestrator trigger: fraction of the window
        ("windowFractions.push(.9)", "windowFractions.push(" + SUMMARY_FRACTION + ")"),
        # self-summary check uses the same fraction
        ("Math.floor(tokenDetails.maxTokens*.9)", "Math.floor(tokenDetails.maxTokens*" + SUMMARY_FRACTION + ")"),
    ]
    for old, new in edits:
        n = s.count(old)
        if n != 1:
            sys.exit(f"[error] summary anchor count = {n} (expected 1): {old}")
        s = s.replace(old, new)
    print(f"summary: patched (fraction {SUMMARY_FRACTION})")
    return s


def main() -> None:
    src_path, out_path = sys.argv[1], sys.argv[2]
    s = open(src_path, encoding="utf-8").read()
    s = patch_summary(patch_retries(patch_admission(s)))
    if LOCAL_MARK not in s or RETRY_MARK not in s or SUMMARY_MARK not in s:
        sys.exit("[error] markers missing after patch")
    open(out_path, "w", encoding="utf-8").write(s)
    print("built", out_path)


if __name__ == "__main__":
    main()
