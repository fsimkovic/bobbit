import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GoalStore, type PersistedGoal } from "../src/server/agent/goal-store.ts";
import { SessionStore, type PersistedSession } from "../src/server/agent/session-store.ts";
import { KbOutbox } from "../src/server/agent/kb-outbox.ts";
import { KbCapture, sanitizeSlug, slugify } from "../src/server/agent/kb-capture.ts";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface Harness {
	stateDir: string;
	kbDir: string;
	goalStore: GoalStore;
	sessionStore: SessionStore;
	outbox: KbOutbox;
	cleanup: () => void;
}

function setup(): Harness {
	const stateDir = makeTempDir("bobbit-kb-state-");
	const kbDir = makeTempDir("bobbit-kb-share-");
	const goalStore = new GoalStore(stateDir);
	const sessionStore = new SessionStore(stateDir);
	const outbox = new KbOutbox(stateDir);
	return {
		stateDir, kbDir, goalStore, sessionStore, outbox,
		cleanup: () => {
			fs.rmSync(stateDir, { recursive: true, force: true });
			fs.rmSync(kbDir, { recursive: true, force: true });
		},
	};
}

function makeGoal(overrides: Partial<PersistedGoal> = {}): PersistedGoal {
	return {
		id: "goal-abc12345-def0",
		title: "Fix login redirect bug",
		cwd: "/tmp",
		state: "complete",
		spec: "The login form redirects to / instead of the original page.",
		createdAt: 1_000,
		updatedAt: 2_000,
		...overrides,
	};
}

function makeSession(stateDir: string, overrides: Partial<PersistedSession>): PersistedSession {
	const transcriptPath = path.join(stateDir, `transcript-${overrides.id}.jsonl`);
	fs.writeFileSync(transcriptPath, `{"role":"user","text":"original prompt"}\n{"role":"assistant","text":"hello world"}\n`);
	return {
		id: overrides.id ?? "sess-1",
		title: "x",
		cwd: "/tmp",
		agentSessionFile: transcriptPath,
		createdAt: 0,
		lastActivity: 0,
		...overrides,
	};
}

describe("kb-capture", () => {
	let h: Harness;
	beforeEach(() => { h = setup(); });
	afterEach(() => h.cleanup());

	it("writes a summary file at <kb>/<user>/<YYYY-MM>/<slug>__<id8>.md", async () => {
		const goal = makeGoal();
		h.goalStore.put(goal);
		const sess = makeSession(h.stateDir, { id: "s1", goalId: goal.id });
		h.sessionStore.put(sess);

		const capture = new KbCapture({
			goalStore: h.goalStore,
			sessionStore: h.sessionStore,
			outbox: h.outbox,
			resolveConfig: () => ({ path: h.kbDir, enabled: true }),
			summarize: async () => "# Summary\n\nAll good.\n",
			resolveUserSlug: () => "felix.simkovic_gresearch.co.uk",
			now: () => new Date(2026, 4, 13), // 2026-05
		});

		await capture.enqueueAndProcess(goal.id);

		const expected = path.join(
			h.kbDir,
			"felix.simkovic_gresearch.co.uk",
			"2026-05",
			"fix-login-redirect-bug__goal-abc.md",
		);
		assert.ok(fs.existsSync(expected), `expected file at ${expected}`);
		assert.equal(fs.readFileSync(expected, "utf-8"), "# Summary\n\nAll good.\n");
		assert.equal(h.outbox.list().length, 0, "outbox should be empty after success");
	});

	it("no-op when KB is disabled", async () => {
		const goal = makeGoal();
		h.goalStore.put(goal);
		const capture = new KbCapture({
			goalStore: h.goalStore, sessionStore: h.sessionStore, outbox: h.outbox,
			resolveConfig: () => ({ path: h.kbDir, enabled: false }),
			summarize: async () => { throw new Error("should not be called"); },
		});
		await capture.enqueueAndProcess(goal.id);
		assert.equal(fs.readdirSync(h.kbDir).length, 0);
		assert.equal(h.outbox.list().length, 0);
	});

	it("no-op when no KB config is set", async () => {
		const goal = makeGoal();
		h.goalStore.put(goal);
		const capture = new KbCapture({
			goalStore: h.goalStore, sessionStore: h.sessionStore, outbox: h.outbox,
			resolveConfig: () => null,
			summarize: async () => { throw new Error("should not be called"); },
		});
		await capture.enqueueAndProcess(goal.id);
		assert.equal(h.outbox.list().length, 0);
	});

	it("enqueues to outbox when summarizer returns null", async () => {
		const goal = makeGoal();
		h.goalStore.put(goal);
		const capture = new KbCapture({
			goalStore: h.goalStore, sessionStore: h.sessionStore, outbox: h.outbox,
			resolveConfig: () => ({ path: h.kbDir, enabled: true }),
			summarize: async () => null,
			resolveUserSlug: () => "u",
		});
		await capture.enqueueAndProcess(goal.id);
		const entries = h.outbox.list();
		assert.equal(entries.length, 1);
		assert.equal(entries[0].goalId, goal.id);
		assert.equal(entries[0].attempts, 1);
		assert.match(entries[0].lastError ?? "", /no content/i);
	});

	it("drains outbox: retries succeed and clear the entry", async () => {
		const goal = makeGoal();
		h.goalStore.put(goal);
		h.outbox.enqueue(goal.id); // pretend a previous run failed

		const capture = new KbCapture({
			goalStore: h.goalStore, sessionStore: h.sessionStore, outbox: h.outbox,
			resolveConfig: () => ({ path: h.kbDir, enabled: true }),
			summarize: async () => "# Recovered\n",
			resolveUserSlug: () => "u",
			now: () => new Date(2026, 4, 13),
		});

		await capture.drainOutbox();
		assert.equal(h.outbox.list().length, 0);
		const writtenFiles = walk(h.kbDir);
		assert.equal(writtenFiles.length, 1, "exactly one summary file should exist");
	});

	it("clears outbox entry if goal is no longer 'complete'", async () => {
		const goal = makeGoal({ state: "in-progress" });
		h.goalStore.put(goal);
		h.outbox.enqueue(goal.id);

		const capture = new KbCapture({
			goalStore: h.goalStore, sessionStore: h.sessionStore, outbox: h.outbox,
			resolveConfig: () => ({ path: h.kbDir, enabled: true }),
			summarize: async () => "should not be called",
		});

		await capture.drainOutbox();
		assert.equal(h.outbox.list().length, 0);
	});

	it("passes session transcripts (redacted) into the summarizer", async () => {
		const goal = makeGoal();
		h.goalStore.put(goal);
		const sess = makeSession(h.stateDir, { id: "s1", goalId: goal.id });
		// Plant a secret in the transcript that must be scrubbed before summarizer sees it.
		fs.writeFileSync(sess.agentSessionFile, `Authorization: Bearer abc123def456ghi789jkl012\n`);
		h.sessionStore.put(sess);

		let seenTranscripts = "";
		const capture = new KbCapture({
			goalStore: h.goalStore, sessionStore: h.sessionStore, outbox: h.outbox,
			resolveConfig: () => ({ path: h.kbDir, enabled: true }),
			summarize: async (input) => { seenTranscripts = input.redactedTranscripts; return "# ok\n"; },
			resolveUserSlug: () => "u",
		});

		await capture.enqueueAndProcess(goal.id);
		assert.match(seenTranscripts, /\[REDACTED:bearer\]/);
		assert.doesNotMatch(seenTranscripts, /abc123def456ghi789jkl012/);
	});
});

describe("kb-capture helpers", () => {
	it("sanitizeSlug normalizes emails", () => {
		assert.equal(sanitizeSlug("felix.simkovic@gresearch.co.uk"), "felix.simkovic_gresearch.co.uk");
		assert.equal(sanitizeSlug(""), "unknown");
		assert.equal(sanitizeSlug("---"), "unknown");
	});

	it("slugify produces filename-safe goal slugs", () => {
		assert.equal(slugify("Fix the @auth/login flow!"), "fix-the-auth-login-flow");
		assert.equal(slugify(""), "untitled");
	});
});

function walk(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(p));
		else out.push(p);
	}
	return out;
}
