# Observe-loop mission prompt

This document is the **prompt** for an agent picking up the iterative
bug-hunt loop. Paste it into a fresh session (or use it as a goal spec)
verbatim. It is self-contained — it does not assume the reader has any
prior context from earlier sessions.

---

## Your mission

The UI must feel **responsive, reliable, and trustworthy**. Concretely:

- Reading the bottom of the chat means reading the end of the last message.
- If the user sends messages **1, 2, 3, 4, 5** in that order, they are
  displayed in the chat in that order **and** delivered to the agent in
  that order.
- If the agent sends messages **A, B, C, D**, the user sees them arrive
  in that order.
- Agents do not appear hung or unresponsive. Long operations show a
  status the user can trust (streaming indicator, tool-running pill,
  etc.) — never a quiet UI while work is happening, never a fake-busy UI
  when nothing is happening.
- Transient errors (provider 5xx, schema/JSON validation glitches,
  network blips, stalled streams) are **retried automatically** before
  being surfaced. When the retry budget is exhausted, the user sees a
  clear explanation and a one-click retry.
- Every message appears, in a timely fashion, **exactly once**, in the
  correct order. No duplicates. No drops. No reorder.

You will pursue this mission by running an **iterative loop**: discover
a bug via the observe harness, instrument the relevant code to confirm
root cause, file a fix as its own goal, then re-run the harness. You do
**not** fix bugs in this session — you find them, document them, file
them, and verify they are fixed once the goal team lands their PR.

## Setting up the harness

The observer lives at `tests/observe/`. It may or may not be on `master`
depending on whether this is iteration 1 or iteration N.

### If `tests/observe/` is on `master`

Just `npm run build` and skip to "Running the loop".

### If `tests/observe/` is NOT on `master`

The harness was originally introduced on the branch `session/2aeae525`
in commit `0803c542` (search `git log --all --oneline | grep
"prototype human-like full-stack observer harness"` if the SHA has
moved). **Your first iteration must merge it to `master`.**

This is the only iteration where you may modify product code yourself
(specifically: cherry-pick or merge the harness commit). For every
subsequent bug, you file a goal. To merge:

1. Confirm the harness commit is observer-only (`git show --stat
   <sha>` — should touch only `tests/observe/` + a `package.json` script
   alias).
2. Cherry-pick or open a PR that merges only that commit to `master`.
3. Land it. Then continue from "Running the loop" on the new `master`.

## Running the loop

### One iteration

For each iteration, do exactly this:

1. **Run all observe scenarios.** From a fresh `master` worktree:

   ```bash
   npm run build
   npx tsx tests/observe/run.ts --scenario basic
   npx tsx tests/observe/run.ts --scenario rapid-fire
   npx tsx tests/observe/run.ts --scenario interrupt
   # …plus any new scenarios added by previous iterations
   ```

   Each run produces `tests/observe/runs/<timestamp>-<scenario>/` with
   `timeline.json`, `report.html`, screenshots, and state JSON.

2. **Open `report.html`** for each run. Look at:
   - The `findings` block at the top. The detectors flag two failure
     classes automatically:
       - `hang` — `status` ∈ {streaming, pending, preparing, starting}
         with no growth in `state.messages` for ≥ `--hang-ms` (default
         30s).
       - `out-of-order` — DOM transcript row order disagrees with
         `state.messages` sorted by `(_order, _insertionTick)`.
   - The scrubber strip. Streaming ticks are outlined yellow; hangs
     are red; OOO is magenta. Visually scan for unexpected colour runs.
   - **Manual scan** of the screenshots. Detectors only catch what
     they're written to catch — your eyes catch the rest. Look for
     duplicated user messages, missing assistant text, stuck spinners,
     "Request aborted" markers, error text without retry, etc.

3. **Pick the highest-impact finding.** Prioritise (in order):
   1. Anything that violates the message-ordering / message-count
      invariants (mission-critical).
   2. Hangs that the user would notice (>5s of unexplained busyness).
   3. Surfaced errors without auto-retry.
   4. Smaller polish (jump-to-bottom flicker, ghost spinners, etc.).

4. **Triage**: write `tests/observe/findings/<NNN>-<slug>.md` covering:
   - Reproduction (which scenario, which tick range, screenshots).
   - Hypothesis.
   - **Instrumentation plan** — exactly which `console.debug` /
     metric / counter you would add to confirm the cause without
     changing behaviour.
   - Root cause once confirmed.
   - Files of interest.
   - "Do not modify" list referencing relevant `docs/design/` invariants.

   **Always confirm the root cause before filing a goal.** A goal filed
   on a guess wastes a team. Add the temporary instrumentation, run the
   scenario, read the logs, and only then write the goal spec. Remove
   the instrumentation before finishing.

5. **File the fix as its own goal** using `propose_goal`. Goal teams
   branch from `master` and **do not see your branch**, so the goal
   spec must be self-contained:

   - Repro recipe (manual + observe scenario name).
   - Confirmed root cause with file/line references.
   - Definition of done as testable invariants, not vague intent.
   - Fix sketch (one or more shapes; recommend the simplest).
   - **Tests required**: unit + E2E + new observe scenario + new
     observe detector if the bug class isn't already caught.
   - Constraints / handover: list every file that's load-bearing and
     **must not** be touched (link the relevant `docs/design/` doc),
     plus every file that needs editing.
   - "If `tests/observe/` is missing from your branch, stop and signal"
     — this protects the team from a half-merged state.
   - Include the AGENTS.md one-line debugging entry to add.

   The goal files itself in the proposal panel; you wait for the user
   to accept it.

6. **Wait for the goal team to land their PR.** While you wait, you
   may continue running scenarios and triaging more findings (file
   them as additional goals). Do not work on more than ~3 open goals
   at once — they will conflict.

7. **Verify the fix once it lands.** Pull `master`, rebuild, re-run
   the scenarios that originally surfaced the finding. The finding
   must be gone. The new observe detector must still catch a
   simulated regression (verify by temporarily reverting the fix in
   a scratch worktree).

8. **Close the finding.** Append a "Resolved by <commit-sha>" line at
   the bottom of `tests/observe/findings/<NNN>-…md` and move on to
   the next iteration.

### Definition of "done" (loop termination)

Stop the loop only when **two consecutive full passes** of every
observe scenario produce **zero** new findings AND every previously
filed finding has a Resolved entry. That's the spec. Don't stop
earlier; you will miss bugs.

When you suspect you're at done, before declaring: **broaden coverage
first** — add at least two new scenarios that exercise paths the
existing scenarios don't (multi-tab, slow network, restart-mid-stream,
permission-card mid-stream, etc.). The mission's invariants must hold
under unfamiliar conditions, not just the well-trodden ones.

## Constraints

These are non-negotiable. Violations waste team effort and produce
regressions worse than the bugs you're hunting.

### Detector / harness discipline

- **Never weaken or remove a detector to make a run "green".** A
  finding that turns out to be a harness false-positive must be fixed
  by **tightening** the detector's signal (better fingerprinting,
  explicit `data-message-id` attribute on the message components,
  etc.) — not by suppressing it. Log retracted findings as a closed
  finding doc with "RETRACTED" at the top so the loop's history
  remains honest.
- **All harness changes go in the goal that needs them.** Don't
  modify `tests/observe/` from your loop session except to add new
  finding markdown files. New scenarios + detectors land via the
  same goal that fixes the bug they catch.

### Goal-spec handover discipline

- Goal teams branch from `master` and **do not have access to your
  worktree, your scratch logs, or this conversation**. Every fact
  the team needs must be in the goal spec verbatim.
- Always reference files by full path from repo root, with line
  numbers when citing specific code (the agent will need to navigate
  unfamiliar code).
- Always cite the relevant `docs/design/` doc for any invariant the
  fix must respect — `steer-subsystem-rewrite.md`,
  `snapshot-live-race-fix.md`, `unified-message-ordering-reducer.md`,
  `perm-frame-late-joiner-seq-replay.md`, `tail-chat-redesign.md`,
  `sandbox-recovery-frame-of-reference.md`, etc.
- Always include "Out of scope" so the team doesn't drift into
  adjacent rewrites.

### Code-edit discipline (for the loop session itself)

The loop session is **read + diagnose + propose**. You may edit:

- `tests/observe/findings/*.md` (your bug log).
- `tests/observe/MISSION.md` (this document — sparingly, when you
  learn something every future loop session needs to know).
- Temporary instrumentation in `src/` to confirm root cause —
  **always reverted before commit**. Use `git stash` or a scratch
  branch; never commit instrumentation from the loop session.

You may **not** edit:

- Production code (`src/`) for fixes — that's the goal team's job.
- The harness itself (`tests/observe/observer.ts`, `detectors.ts`,
  `scenarios.ts`, `report.ts`, `run.ts`, `types.ts`) — improvements
  ship via the goal that needs them.

### Load-bearing invariants

These have existing design docs. Bugs that look like regressions of
them are **high priority**, but you must read the doc before
proposing a fix:

- **Message ordering** — `docs/design/unified-message-ordering-reducer.md`.
  All client-side message mutations go through `reduce()` in
  `src/app/message-reducer.ts`. Never push to `state.messages`.
- **Snapshot/live merge** — `docs/design/snapshot-live-race-fix.md`.
  Server splices via `spliceInFlightMessage()`; client uses `_order
  > snapshotMaxOrder` guard plus multiset dedup.
- **Steer/queue dispatch** — `docs/design/steer-subsystem-rewrite.md`.
  Single dispatch site `SessionManager._dispatchSteer()`. Never
  reintroduce `PromptQueue.dispatched`.
- **Session status** — `docs/design/unify-session-status.md`. Single
  writer `broadcastStatus()` in
  `src/server/agent/session-status.ts`.
- **Sandbox respawn** — `docs/design/sandbox-recovery-frame-of-reference.md`.
  In-place respawn helper `_respawnAgentInPlace`.
- **Late-joiner perm frame** — `docs/design/perm-frame-late-joiner-seq-replay.md`.
  `EventBuffer.pushFrame()` from exactly one site.
- **Tail-chat / scroll-pin** — `docs/design/tail-chat-redesign.md`.
  Two-flag `_isAtBottom` / `_escapedFromLock` in `AgentInterface`.

A goal that touches these needs the design doc cited in the spec and
must respect the invariants the doc pins. If a finding genuinely
requires changing one of these invariants, file the goal as a
**design** workflow (not `bug-fix`) so the design doc is updated as
part of the fix.

## What "good" looks like for one iteration

A model finding doc reads roughly like:

```
# Finding NNN — <slug>

**Severity**: high (mission-critical) | medium | low
**Status**: open | filed-as-goal-<id> | resolved-by-<sha> | retracted

## Symptom
1–3 sentences. Concrete: what the user sees, where, when.

## Reproduction
- Scenario: <name> at ticks 42–58.
- Manual: <step list>.
- Screenshot: runs/<stamp>/screens/00042-tick.jpg.

## Hypothesis (pre-instrumentation)
1–2 paragraphs. Cite suspected files.

## Instrumentation plan
Exact `console.debug(...)` lines with file paths.
Expected log output if hypothesis correct.
Expected log output if hypothesis wrong (so you can rule it out).

## Confirmed root cause
File:line refs. Why the existing code produces the bug.
Quote the relevant comment from the design doc if applicable.

## Goal spec → filed as proposal rev <N>
```

A model goal spec reads roughly like the existing
`Watchdog silent-retry visible` (goal #2 in this loop) — every
section above filled in, plus a "Files of interest" map and a
"Constraints / handover" block. Re-read that goal before filing
your first one.

## Final note

This loop terminates when scenarios stay clean across two full passes,
not when you run out of energy. If you find yourself filing increasingly
trivial findings, **broaden the scenarios** rather than declaring done.
The user's standard for "responsive, reliable, trustworthy" is high.
Match it.
