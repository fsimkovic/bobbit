/**
 * Persistent retry queue for KB capture jobs.
 *
 * When a goal completes we attempt to summarize and write to the fileshare
 * immediately. If anything fails (no `kb.path` configured, fileshare not
 * mounted, summarizer 5xx, etc.) we drop a JSON file under
 * `<stateDir>/kb-outbox/<goalId>.json` so the next completion (or server
 * startup) can retry. KB writes must never block goal completion.
 */

import fs from "node:fs";
import path from "node:path";

export interface OutboxEntry {
	goalId: string;
	/** Epoch ms when the entry was first enqueued. */
	enqueuedAt: number;
	/** Number of attempts so far. */
	attempts: number;
	/** Epoch ms of the last attempt, if any. */
	lastAttemptAt?: number;
	/** Last error message, if any (truncated). */
	lastError?: string;
}

const MAX_ATTEMPTS = 5;
const MAX_ERROR_LEN = 500;

export class KbOutbox {
	private readonly dir: string;

	constructor(stateDir: string) {
		this.dir = path.join(stateDir, "kb-outbox");
	}

	private ensureDir(): void {
		if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true });
	}

	private entryPath(goalId: string): string {
		// goalId is opaque but we coerce to a safe filename just in case.
		const safe = goalId.replace(/[^A-Za-z0-9._-]/g, "_");
		return path.join(this.dir, `${safe}.json`);
	}

	/** Add a goal to the outbox if it isn't already there. */
	enqueue(goalId: string): void {
		this.ensureDir();
		const p = this.entryPath(goalId);
		if (fs.existsSync(p)) return;
		const entry: OutboxEntry = { goalId, enqueuedAt: Date.now(), attempts: 0 };
		fs.writeFileSync(p, JSON.stringify(entry, null, 2), "utf-8");
	}

	/** Return all outstanding entries, oldest first. */
	list(): OutboxEntry[] {
		if (!fs.existsSync(this.dir)) return [];
		const out: OutboxEntry[] = [];
		for (const name of fs.readdirSync(this.dir)) {
			if (!name.endsWith(".json")) continue;
			try {
				const raw = fs.readFileSync(path.join(this.dir, name), "utf-8");
				const entry = JSON.parse(raw) as OutboxEntry;
				if (entry && typeof entry.goalId === "string") out.push(entry);
			} catch {
				// Skip malformed entries; they'll be inspectable on disk.
			}
		}
		out.sort((a, b) => a.enqueuedAt - b.enqueuedAt);
		return out;
	}

	/** Mark an entry done — removes the file. */
	markDone(goalId: string): void {
		const p = this.entryPath(goalId);
		if (fs.existsSync(p)) {
			try { fs.unlinkSync(p); } catch { /* swallow */ }
		}
	}

	/**
	 * Record a failed attempt. If we've hit MAX_ATTEMPTS, drop the entry
	 * to a sibling `.dead/` directory so it stays inspectable but no longer
	 * blocks the live queue.
	 */
	markFailed(goalId: string, error: unknown): void {
		this.ensureDir();
		const p = this.entryPath(goalId);
		let entry: OutboxEntry;
		try {
			entry = JSON.parse(fs.readFileSync(p, "utf-8")) as OutboxEntry;
		} catch {
			entry = { goalId, enqueuedAt: Date.now(), attempts: 0 };
		}
		entry.attempts += 1;
		entry.lastAttemptAt = Date.now();
		entry.lastError = String(error instanceof Error ? error.message : error).slice(0, MAX_ERROR_LEN);

		if (entry.attempts >= MAX_ATTEMPTS) {
			const deadDir = path.join(this.dir, ".dead");
			if (!fs.existsSync(deadDir)) fs.mkdirSync(deadDir, { recursive: true });
			try {
				fs.writeFileSync(path.join(deadDir, path.basename(p)), JSON.stringify(entry, null, 2), "utf-8");
				fs.unlinkSync(p);
			} catch {
				// Leave the live entry in place if we couldn't move it.
			}
			return;
		}

		fs.writeFileSync(p, JSON.stringify(entry, null, 2), "utf-8");
	}
}
