# Finding 003 — pi-mono upstream has already fixed the empty-turn / stalled-stream bugs

**Severity**: high — directly invalidates the framing of two open goals.
**Status**: open; recommend acting on it before more in-house work lands.

## Summary

We are pinned at `@mariozechner/pi-coding-agent ^0.67.5` (latest matching:
`0.67.5`). Upstream is at **0.73.1**, with a v0.74.0 dotnet-style
package-rename release that's just a repo move.

Between 0.67.5 and 0.73.1 Mario shipped **the exact bug fixes our
watchdog (#536) and silent-retry suppression (#539) were trying to work
around**. Notably:

| pi-mono version | Fix | Maps to our symptom |
|---|---|---|
| **0.71.0** | "Fixed Anthropic streams that end before `message_stop` to be treated as errors instead of successful partial responses" ([pi-mono#3936](https://github.com/badlogic/pi-mono/issues/3936)) | **The team-lead empty-content-turns bug from session `4c68e7a4`.** Three turns ending with `lastTurnErrored: false` and empty content = stream cut off pre-`message_stop`. 0.67.5 treats this as a successful turn; 0.71.0 treats it as a retryable error. |
| **0.70.3** | "Fixed long local-LLM SSE streams aborting at 5 minutes with `UND_ERR_BODY_TIMEOUT` by disabling undici `bodyTimeout`/`headersTimeout`" (#3715) | The "session wedged forever in streaming" symptom that motivated the watchdog #536. The undici body-timeout was a real source of silent cut-offs that surface as exactly the wedge our watchdog now papers over. |
| **0.70.0** | "Fixed auto-retry to treat Bedrock/Smithy HTTP/2 transport failures like `http2 request did not get a response` as transient errors" (#3594) | Adjacent — same family. |
| **0.68.1** | "Hardened Anthropic streaming against malformed tool-call JSON by owning SSE parsing with defensive JSON repair, replacing the deprecated `fine-grained-tool-streaming` beta header with per-tool `eager_input_streaming`" (#3175) | Maps to our `verification-harness.ts buildJsonRetryPrompt` workaround for `input_json_delta` accumulation glitches. |
| **0.67.67** | "Fixed auto-retry transient error detection to treat `Network connection lost.` as retryable" (#3317) | Same family as our `TRANSIENT_ERROR_PATTERNS`. |
| **0.66.0** | "Fixed auto-retry to treat stream failures like `request ended without sending any chunks` as transient errors" (#2892) | Same family. |

The cumulative effect: a substantial fraction of the "silent stall" /
"transient transport blip" / "malformed JSON from streaming" problems
that our recent in-house work has been chasing **already have upstream
fixes that we have not picked up**.

## Why we missed this

We pinned to `^0.67.5` in `package.json`. The caret matches `0.67.x`
only — it does not auto-bump to `0.68.0+`. Five subsequent minor
versions (0.68 through 0.73) have come and gone unconsumed. The
tilde/caret distinction is doing exactly what it's supposed to do; we
just never proactively bumped.

## Implications for the open goals

### Goal `19576524` — Harden Stream Watchdog Retries

Spec is technically correct (the `setTimeout(0)`-races-teardown bug is
real), but the *framing* changes if upstream fixes 0.71.0/0.70.3
substantially reduce the rate at which the watchdog fires. If the
watchdog rarely fires after the upgrade, the silent-retry-doesn't-retry
race is a much narrower issue. **Recommendation**: pause this goal
until we have measurements on the post-upgrade stall rate.

### "Generic tool-error retry" goal (filed earlier)

The motivation case (`ask_user_choices` with malformed `tab_label`) is
unaffected by the upgrade — that's bobbit-side validation. But our
plan to lift the verification-harness JSON-retry pattern was partly
motivated by the same Anthropic-streaming-emits-malformed-tool-JSON
bug that pi-mono 0.68.1 fixed upstream. **Recommendation**: re-scope
to focus only on bobbit-side validation errors (where the agent gets a
structured `{"error": …}` from our gateway), and drop the JSON-stream
glitch coverage that's now upstream's job.

### `rpcClient.reissue()` primitive proposal (the goal you were about
to file)

Still warranted independently — `prompt(lastPromptText)` echoing a
user message is an architectural quirk that exists in pi-coding-agent
0.73.1 too (verified by reading
`node_modules/@mariozechner/pi-coding-agent/dist/core/agent-session.d.ts`
in the upgraded version still exposes only `prompt()`). The user-echo
primitive flaw is not addressed upstream. **Keep this goal but rebase
it after the upgrade lands**, since the watchdog code that calls
`prompt()` may look quite different post-upgrade.

## Breaking-change exposure assessment

I read the CHANGELOG entries for every `Breaking Changes` section
between 0.68.0 and 0.74.0 and cross-referenced bobbit's import surface.

Bobbit's pi-mono surface area:

- `@mariozechner/pi-ai`: types (`Message`, `Model`, `ToolCall`,
  `ToolResultMessage`, `Usage`, `Context`); functions (`getModel`,
  `getProviders`, `getModels`, `streamSimple`, `complete`,
  `modelsAreEqual`); oauth re-export.
- `@mariozechner/pi-agent-core`: types only (`Agent`, `AgentEvent`,
  `AgentMessage`, `AgentState`, `AgentTool`, `ThinkingLevel`).
- `@mariozechner/pi-coding-agent`: **not directly imported.**
  Spawned as a subprocess CLI in RPC mode.

Breaking changes between 0.68.0 and 0.74.0, mapped:

| Change | Affects bobbit? |
|---|---|
| `createAgentSession({ tools })` now wants `string[]` | No — we don't call this. We spawn the CLI. |
| Removed cwd-bound `readTool` / `bashTool` / etc. exports | No — we don't import these. |
| `reasoningEffortMap` → `thinkingLevelMap` in `models.json` | No — `grep` confirms we don't reference either. |
| typebox 0.34 → 1.x migration | Possibly. We use `@sinclair/typebox ^0.34.41` directly for our own schemas (`tool-activation.ts`, `artifacts.ts`, `extract-document.ts`). Legacy extension loading still aliases the root package, but for our own use we'd just stay on 0.34 or migrate independently. **Not a blocker.** |
| `@sinclair/typebox/compiler` no longer shimmed | We don't import `/compiler`. Confirmed via grep. |
| Removed Google Gemini CLI / Antigravity providers | Not relevant — we use AI Gateway, not these direct providers. |
| Xiaomi provider rename | Not relevant. |
| OSC 9;4 progress disabled by default | Not relevant — we run `pi` in RPC mode, no terminal. |
| Session-replacement extension lifecycle changes | Not relevant — we don't write extensions. |

**Conclusion**: the upgrade is mechanically a `package.json` bump from
`^0.67.5` to `^0.73.1` (or a tilde `~0.73.1` to be conservative) plus
a fresh install. **No source changes required in bobbit.** Tests
should be re-run as a sanity check, particularly anything that
exercises real `pi` subprocess spawning.

## Recommended action

**File a goal** to upgrade the three pi-mono packages to 0.73.1 (skip
0.74.0 — that's just the package rename to `@earendil-works/*` which
hasn't been published yet at the time of writing this finding) and
verify that the empty-content-turn symptom from team-lead session
`4c68e7a4` no longer reproduces. The goal's done condition includes:

- `package.json` bump for `@mariozechner/pi-{ai,agent-core,coding-agent}`
  from `^0.67.5` to `^0.73.1`.
- `npm install`, `npm run check`, `npm run test:unit`, `npm run test:e2e`
  all pass without source changes.
- Manual smoke: spawn a real Anthropic session, run a long-thinking
  prompt (Opus + extended thinking), verify the
  empty-content-turn-with-`lastTurnErrored:false` symptom does not
  reproduce. (If it reproduces, file a separate finding — but expect
  pi-mono#3936 to have eliminated it.)
- Then **revisit** goals `19576524` and the tool-retry goal in light of
  whatever symptoms remain.

Also pause filing the `rpcClient.reissue()` primitive goal until
the upgrade lands — the surrounding code may look different.

## Caveats

- This finding is reached by reading pi-mono's CHANGELOG and our import
  surface, not by running the upgrade. The "no source changes
  required" claim is testable in 5 minutes by running the upgrade in a
  scratch worktree.
- Some of the listed fixes (e.g. #3936 Anthropic-stream-end-before-
  message_stop) close one window of "fake stalls" but **don't
  eliminate genuine upstream provider stalls**. The watchdog's
  fundamental rationale — providers do go silent — remains valid.
  Just less frequent if the upgrade lands.
