#!/usr/bin/env python3
"""Build the patched PI daemon from the pristine bundle.

Replaces the Cursor-backed usage admission (needs a signed-in identity and an
AdmitRun on api2.cursor.sh) with a local admission that:
  - returns a synthetic usage id,
  - drops usage reports (no outbox), and
  - resolves prompt metadata offline from the bundle's own pinned table
    (createPinnedRunReadyMetadata), the same source the in-app local backend
    uses. Unknown models get the "unclassified" profile (vendor unknown,
    prompt version latest), which the local loop can build prompts for.

usage: build-patch.py <pristine daemon.cjs> <out daemon.cjs>
"""
import sys

src_path, out_path = sys.argv[1], sys.argv[2]
s = open(src_path, encoding="utf-8").read()

CALL = "createPrivateInferenceAgentClient({sessionProvider,catalog"
i = s.index(CALL)
k = s.index("(", i)
depth = 0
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
if s.count(CALL) != 1 or "createPrivateInferenceUsageAdmission" not in call:
    sys.exit("[error] anchor mismatch")

cut = call.index("resolveWebSearchFilters:")
prefix = call[:cut]
LOCAL = (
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
out = s[:i] + prefix + LOCAL + "})/*[CD2-PI-LOCAL]*/" + s[end + 1 :]
open(out_path, "w", encoding="utf-8").write(out)
print("built", out_path)
