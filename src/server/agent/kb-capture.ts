/**
 * Knowledge-base capture orchestrator.
 *
 * Wired into `GoalStore` transitions: when a goal's state flips to
 * `"complete"`, `enqueueAndProcess(goalId)` is called fire-and-forget.
 * The orchestrator:
 *   1. Gathers every session linked to the goal (`goalId` or `teamGoalId`).
 *   2. Reads each session's `.jsonl` transcript.
 *   3. Pre-scrubs the bundle through `kb-redactor`.
 *   4. Calls the summarizer to produce structured markdown.
 *   5. Writes the markdown to `<kb.path>/<user-slug>/<YYYY-MM>/<goal-slug>__<goalId8>.md`.
 *
 * Any failure (no `kb.path`, fileshare unmounted, summarizer down, IO error)
 * is captured by the outbox for retry on the next completion or restart.
 * Goal completion is never blocked by KB capture.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { GoalStore, PersistedGoal } from "./goal-store.js";
import type { SessionStore, PersistedSession } from "./session-store.js";
import { redact } from "./kb-redactor.js";
import type { GoalSummaryInput } from "./kb-summarizer.js";
import { KbOutbox } from "./kb-outbox.js";
import { getKbConfig, type KbConfig } from "../bobbit-dir.js";

export type SummarizeFn = (input: GoalSummaryInput) => Promise<string | null>;

export interface KbCaptureOptions {
	goalStore: GoalStore;
	sessionStore: SessionStore;
	outbox: KbOutbox;
	/** Override the config lookup (testing). Defaults to `getKbConfig()`. */
	resolveConfig?: () => KbConfig | null;
	/** Override the summarizer (testing). Defaults to the real API-backed one. */
	summarize?: SummarizeFn;
	/** Override the user slug (testing). Defaults to git user.email. */
	resolveUserSlug?: () => string;
	/** Override the clock (testing). */
	now?: () => Date;
}

/** Cap on per-session transcript bytes read into memory. */
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;

export class KbCapture {
	private readonly opts: Required<Omit<KbCaptureOptions, "resolveConfig" | "summarize" | "resolveUserSlug" | "now">> &
		Pick<KbCaptureOptions, "resolveConfig" | "summarize" | "resolveUserSlug" | "now">;

	constructor(options: KbCaptureOptions) {
		this.opts = {
			goalStore: options.goalStore,
			sessionStore: options.sessionStore,
			outbox: options.outbox,
			resolveConfig: options.resolveConfig,
			summarize: options.summarize,
			resolveUserSlug: options.resolveUserSlug,
			now: options.now,
		};
	}

	private config(): KbConfig | null {
		return (this.opts.resolveConfig ?? getKbConfig)();
	}

	private summarize(): SummarizeFn {
		return this.opts.summarize ?? lazyDefaultSummarize;
	}

	private userSlug(): string {
		return (this.opts.resolveUserSlug ?? defaultResolveUserSlug)();
	}

	private clock(): Date {
		return (this.opts.now ?? (() => new Date()))();
	}

	/**
	 * Fire-and-forget entry point. Never throws.
	 * Caller pattern: `void kbCapture.enqueueAndProcess(goalId);`
	 */
	async enqueueAndProcess(goalId: string): Promise<void> {
		try {
			const cfg = this.config();
			if (!cfg || !cfg.enabled) return;
			await this.processGoal(goalId, cfg);
		} catch (err) {
			console.error(`[kb-capture] Unexpected error for goal ${goalId}:`, err);
			try { this.opts.outbox.markFailed(goalId, err); } catch { /* swallow */ }
		}
	}

	/**
	 * Drain the outbox — called on startup and after each successful capture.
	 * Never throws. Processes entries serially; failures stay queued.
	 */
	async drainOutbox(): Promise<void> {
		const cfg = this.config();
		if (!cfg || !cfg.enabled) return;
		for (const entry of this.opts.outbox.list()) {
			try {
				await this.processGoal(entry.goalId, cfg);
			} catch (err) {
				console.error(`[kb-capture] Drain failed for goal ${entry.goalId}:`, err);
			}
		}
	}

	private async processGoal(goalId: string, cfg: KbConfig): Promise<void> {
		const goal = this.opts.goalStore.get(goalId);
		if (!goal) {
			// Goal disappeared (archived hard-deleted, etc.); clear the outbox entry.
			this.opts.outbox.markDone(goalId);
			return;
		}
		if (goal.state !== "complete") {
			// State has moved on (e.g. reopened); nothing to capture.
			this.opts.outbox.markDone(goalId);
			return;
		}

		// Mark in the outbox up-front; if everything succeeds we'll markDone at the end.
		this.opts.outbox.enqueue(goalId);

		const sessions = this.linkedSessions(goalId);
		const bundle = this.buildTranscriptBundle(goal, sessions);
		const { text: redacted, counts } = redact(bundle);
		const totalHits = Object.values(counts).reduce((a, b) => a + (b ?? 0), 0);
		if (totalHits > 0) {
			console.log(`[kb-capture] Goal ${goalId}: redacted ${totalHits} secret-shaped match(es) before summarization`);
		}

		const markdown = await this.summarize()({
			goalId: goal.id,
			goalTitle: goal.title,
			goalSpec: goal.spec ?? "",
			redactedTranscripts: redacted,
		});

		if (!markdown) {
			this.opts.outbox.markFailed(goalId, new Error("Summarizer returned no content"));
			return;
		}

		const outputPath = this.buildOutputPath(cfg.path, goal);
		try {
			writeAtomic(outputPath, markdown);
		} catch (err) {
			this.opts.outbox.markFailed(goalId, err);
			return;
		}

		this.opts.outbox.markDone(goalId);
		console.log(`[kb-capture] Wrote KB summary for goal ${goalId} → ${outputPath}`);
	}

	private linkedSessions(goalId: string): PersistedSession[] {
		return this.opts.sessionStore.getAll().filter(
			(s) => s.goalId === goalId || s.teamGoalId === goalId,
		);
	}

	private buildTranscriptBundle(goal: PersistedGoal, sessions: PersistedSession[]): string {
		const parts: string[] = [];
		parts.push(`# Goal: ${goal.title}`);
		parts.push(`Goal ID: ${goal.id}`);
		if (goal.team) parts.push("Mode: team");
		parts.push(`Session count: ${sessions.length}`);
		parts.push("");

		for (const s of sessions) {
			parts.push(`## Session ${s.id}${s.role ? ` (${s.role})` : ""}`);
			if (!s.agentSessionFile) {
				parts.push("(no transcript file recorded)");
				parts.push("");
				continue;
			}
			let raw: string;
			try {
				raw = readBounded(s.agentSessionFile, MAX_TRANSCRIPT_BYTES);
			} catch (err) {
				parts.push(`(failed to read transcript: ${err instanceof Error ? err.message : String(err)})`);
				parts.push("");
				continue;
			}
			parts.push(raw);
			parts.push("");
		}
		return parts.join("\n");
	}

	private buildOutputPath(kbPath: string, goal: PersistedGoal): string {
		const user = sanitizeSlug(this.userSlug() || "unknown-user");
		const date = this.clock();
		const yyyymm = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
		const goalSlug = slugify(goal.title);
		const goalId8 = goal.id.slice(0, 8);
		const file = `${goalSlug}__${goalId8}.md`;
		return path.join(kbPath, user, yyyymm, file);
	}
}

// Lazy import keeps the auth/oauth chain off the unit-test load path.
const lazyDefaultSummarize: SummarizeFn = async (input) => {
	const mod = await import("./kb-summarizer.js");
	return mod.summarizeGoal(input);
};

// ── Helpers ───────────────────────────────────────────────────────────────

function readBounded(file: string, maxBytes: number): string {
	const stat = fs.statSync(file);
	if (stat.size <= maxBytes) return fs.readFileSync(file, "utf-8");
	// Read the head + tail to preserve start-of-conversation and final outcomes.
	const fd = fs.openSync(file, "r");
	try {
		const headLen = Math.floor(maxBytes * 0.6);
		const tailLen = maxBytes - headLen;
		const head = Buffer.alloc(headLen);
		const tail = Buffer.alloc(tailLen);
		fs.readSync(fd, head, 0, headLen, 0);
		fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);
		return `${head.toString("utf-8")}\n…[transcript trimmed]…\n${tail.toString("utf-8")}`;
	} finally {
		fs.closeSync(fd);
	}
}

function writeAtomic(target: string, content: string): void {
	const dir = path.dirname(target);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
	fs.writeFileSync(tmp, content, "utf-8");
	fs.renameSync(tmp, target);
}

let _userSlugCache: string | undefined;
function defaultResolveUserSlug(): string {
	if (_userSlugCache !== undefined) return _userSlugCache;
	let email = "";
	try {
		email = execFileSync("git", ["config", "--global", "user.email"], {
			encoding: "utf-8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch { /* git missing or no global config */ }
	_userSlugCache = email ? sanitizeSlug(email) : "";
	return _userSlugCache;
}

export function sanitizeSlug(s: string): string {
	return s
		.toLowerCase()
		.replace(/@/g, "_")
		.replace(/[^a-z0-9._-]+/g, "_")
		.replace(/^[._-]+|[._-]+$/g, "")
		.slice(0, 80) || "unknown";
}

export function slugify(title: string): string {
	return title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60) || "untitled";
}
