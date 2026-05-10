# Finding 002 — Bisect verdict: did post-0.8.0 changes cause the stalls we now see?

**Severity**: meta — this finding is the verdict on a regression hypothesis,
not a bug itself. Resulting actions are listed at the bottom.
**Status**: closed (verdict reached via static analysis; runtime bisect
would require sustained provider-stall reproduction the user does not have
patience to wait for in a single session).

## The hypothesis under test

User concern: *"we didn't see these errors at the point of last publishing
0.8.0, so this could be a regression since then that we are just adding
more complexity to hide it. A lot of changes since 0.8.0."*

If true, the corollary is that PR #536 (LLM Stream Watchdog) and PR #539
(silent-retry visible-noise suppression) are papering over a regression
that lives elsewhere. We would be stacking suppression flags on a symptom
whose actual cause is upstream of the watchdog.

## Method

A full runtime bisect against an unreliable provider would require many
hours of repro time — not feasible in one session. Instead, two passes:

1. **Static analysis** of every post-0.8.0 commit touching
   `src/server/agent/`, `src/server/ws/`, `src/server/rpc/` — 30
   commits — focusing on whether any could:
   - introduce a code path that produces a "fake stall" (gateway thinks
     agent is silent when it is not), or
   - alter the conditions under which the agent process itself goes
     silent on its JSONL channel.
2. **Behavioural delta** of the watchdog's input requirements between
   0.8.0 and master.

## Findings

### 1. The watchdog's input requirements are unchanged from 0.8.0

The watchdog (`src/server/agent/stream-watchdog.ts`) fires when:
- `awaitingLlmFrame === true` (i.e. between `agent_start` /
  `tool_execution_end` and the next `tool_execution_start` /
  `agent_end`), AND
- `Date.now() - lastLlmFrameAt >= timeoutMs` (default 30 s).

`lastLlmFrameAt` advances on `agent_start`, `message_update`,
`message_end`, and `tool_execution_end`. These are all events sourced
from the agent process's JSONL output, parsed by the RPC bridge.

`@mariozechner/pi-coding-agent` is pinned at `^0.67.5` in both
`5101c586:package.json` (0.8.0) and `origin/master:package.json` —
verbatim, no version drift. The bridge module itself
(`src/server/agent/rpc-bridge.ts`) has exactly **one** post-0.8.0 commit
(`dc63a0ed`, "pin model+thinking at spawn") which adds
`initialModel`/`initialThinkingLevel` constructor options and changes no
parsing or event-emission logic.

**Conclusion**: the JSONL stream from agent to gateway, and our parsing
of it, is functionally identical to 0.8.0. The watchdog cannot be firing
on a "fake stall" introduced by us between then and now.

### 2. The agent process's tendency to go silent is unchanged from 0.8.0

The agent process's silence is governed by `pi-coding-agent`'s
`await reader.read()` loop on the model provider's streaming HTTP
response (recap in `docs/llm-stream-watchdog.md` "Motivation"). When
the upstream stream stalls, `read()` never resolves and never rejects.

Since `pi-coding-agent` and `pi-ai` are pinned at the same versions,
**the conditions under which the agent process itself stalls are
identical to 0.8.0**. Any change in observed stall rate is upstream of
our codebase: provider weather (Anthropic streaming reliability), TLS
keep-alive negotiation, or NAT keepalive death.

### 3. So why do we see more stalls now?

Three plausible non-regression explanations:

- **Provider weather.** Anthropic streaming reliability fluctuates week
  to week. The user's complaint coincided with a specific date window;
  this is observational, not load-bearing.
- **Workload shift.** Master ships multi-agent goal teams (team-lead
  Opus + reviewers + workers, all streaming concurrently). 0.8.0 also
  shipped goals, but the surface area of long-streaming Opus turns is
  larger now. Larger surface = more visible provider stalls.
- **Visibility shift, not rate shift.** This is the strongest
  hypothesis:
    - In 0.8.0, an upstream stall produced a session wedged forever in
      `status: "streaming"`. The user pressed Stop or restarted the
      agent. *No visible error frame, no visible retry.* The session
      just appeared "slow" or "frozen" until manual intervention.
    - On master, #536 makes the stall recoverable but loud: three
      attempts, three "Request aborted" rows (now suppressed by #539),
      duplicate user-message echoes (also now suppressed by #539), and
      a final surfaced stalled-stream message.
    - Same underlying provider stall rate; **vastly more visible**.
      The user reasonably interprets new visibility as new occurrence
      and asks "did we regress?" — which is the right instinct but the
      wrong conclusion.

### 4. What IS a regression introduced by post-0.8.0 changes

Two concrete bugs that did not exist in 0.8.0:

#### 4a. Watchdog silent-retry race (#536)

`stream-watchdog.ts handleStreamStall()` calls
`await session.rpcClient.abort()` and then schedules
`session.rpcClient.prompt(lastPromptText)` via `setTimeout(0)`.
The `setTimeout(0)` tick runs while the SDK is still mid-abort-teardown,
so `prompt()` either rejects or is silently no-op'd onto the
`_steeringMessages` queue without producing frames. The retry never
reaches the model. After three attempts the surfaced-stall path fires —
having performed zero actual retries.

This regression is currently the subject of in-flight goal #19576524
*"Harden Stream Watchdog Retries"*. The goal's spec correctly diagnoses
the race; the team-lead session (`4c68e7a4-9401-…`) stalled before
making progress, possibly hitting this very bug while attempting to fix
it.

#### 4b. Visible duplicate-echo on retry (introduced by #536, hidden by #539)

`rpcClient.prompt(lastPromptText)` causes the agent SDK to emit a fresh
user-message echo into the transcript. 0.8.0 had this same flaw, but
only the narrow `maybeAutoRetryTransient` path called it (fires only on
`stopReason: "error"` matching transient regex patterns — rare in
practice). #536 added a much wider trigger: any 30 s of stream silence.
That made the latent flaw routinely observable.

#539 fixed the **visible** symptom (broadcast suppression) without
fixing the **primitive** (`prompt()` echoes a user message). The
suppression is brittle by design: it relies on a one-shot flag matching
"the very next user `message_end` is the silent retry's echo." If
anything else races into that slot — a real user prompt, a steer, a
queued message draining — the suppression eats the wrong frame.

`maybeAutoRetryTransient` still has this bug **today on master, with
no echo suppression**: a transient-error retry will produce a duplicate
user-message echo. Because the trigger is rare, no one has noticed
recently, but the bug is identical in shape.

## Verdict

> **The user's regression instinct is correct, but not for the cause they
> suspected.**
>
> Post-0.8.0 changes did not make stalls happen more often. They did
> introduce two new bugs **in our handling of stalls** (4a and 4b above),
> and #539 piles complexity (broadcast-suppression flags) on top of the
> wrong layer to hide the visible noise.
>
> The right move is **not** to add more suppression, and **not** to roll
> back to 0.8.0 (which had its own latent flaw plus would expose users
> to forever-wedged streaming sessions). The right move is to fix the
> primitive: silent retries should not echo a user message. With that
> fix, every `suppressNext*` flag added by #539 becomes deletable.

## Actions arising

1. **Goal #19576524 (in flight)** continues — its spec for the
   `setTimeout(0)` race is correct and addresses regression 4a.
2. **New goal needed**: introduce a `rpcClient.reissue()` (or
   equivalent) primitive that re-runs the last prompt without producing
   a user-message echo. Both `maybeAutoRetryTransient` and the watchdog
   silent-retry use it. Once landed, the `suppressNextUserEcho` flag
   from #539 can be removed and the watchdog's suppression logic
   simplifies considerably. **This is the principled fix the user is
   asking for** when they say "stop adding complexity to hide the
   regression."
3. **No 0.8.0 rollback.** The static analysis confirms 0.8.0 had its
   own latent issues; we'd lose all post-0.8.0 work for negligible
   gain.
4. **Defer goal #1 (Generic tool-error retry)** until #19576524 +
   the new `reissue()` primitive land. The current spec for #1 builds
   on the existing retry primitive; if we change the primitive, #1's
   approach changes.

## Caveats

- This verdict is reached by static analysis. A definitive answer
  requires running 0.8.0 against the same provider conditions and
  measuring stall frequency, which is hours of wall-clock time. The
  static answer is "no plausible mechanism for a regression to make
  stalls more frequent"; the only way it could be wrong is if a
  non-obvious indirect path exists (e.g. an env var change shifted
  HTTP keep-alive timing in a way that reaches the SDK). Considered
  unlikely.
- The "visibility shift, not rate shift" hypothesis predicts: 0.8.0
  users had silently wedged sessions they didn't report. If the user
  has telemetry/logs from 0.8.0 production, a count of
  "sessions stuck in streaming for >5 min" before vs after #536 would
  validate or falsify this. Out of scope here.
