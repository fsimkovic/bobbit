/**
 * Browser-side observer.
 *
 * Wraps a Playwright `Page` with:
 *   - `tick()`            — periodic 1 Hz capture (screenshot + DOM + state)
 *   - `beforeAction(name)`/`afterAction(name)` — pre/post action capture
 *
 * Everything is appended to a `Timeline` in-memory and to disk as it goes,
 * so a crash / hang still leaves a usable record.
 */

import { writeFile, mkdir } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Page } from "@playwright/test";
import type {
	Timeline,
	TickRecord,
	RunMeta,
	DomMessageRef,
	SessionState,
	ApiSessionSnapshot,
} from "./types.ts";

interface ObserverOpts {
	page: Page;
	outDir: string;
	tickMs: number;
	meta: RunMeta;
	/** Optional gateway URL + token. When set, the observer polls
	 *  `/api/sessions` every tick and captures status/error metadata for
	 *  every session in the gateway — not just the one the browser is on.
	 *  Required for delegate-storm scenarios. */
	gatewayUrl?: string;
	token?: string;
}

export class Observer {
	private page: Page;
	private outDir: string;
	private tickMs: number;
	private startWall: number;
	private timer: NodeJS.Timeout | null = null;
	private capturing = false;
	private seq = 0;
	private gatewayUrl?: string;
	private token?: string;
	timeline: Timeline;

	constructor(opts: ObserverOpts) {
		this.page = opts.page;
		this.outDir = opts.outDir;
		this.tickMs = opts.tickMs;
		this.startWall = Date.now();
		this.gatewayUrl = opts.gatewayUrl;
		this.token = opts.token;
		this.timeline = { meta: opts.meta, ticks: [], findings: [] };
	}

	async init(): Promise<void> {
		await mkdir(join(this.outDir, "screens"), { recursive: true });
		await mkdir(join(this.outDir, "state"), { recursive: true });
		await mkdir(join(this.outDir, "dom"), { recursive: true });
		await mkdir(join(this.outDir, "api"), { recursive: true });
	}

	/** Poll the gateway for every session's status + error metadata.
	 *  Best-effort: returns undefined on any failure so a flaky API call
	 *  doesn't kill the observer loop. */
	private async pollApiSessions(): Promise<ApiSessionSnapshot[] | undefined> {
		if (!this.gatewayUrl || !this.token) return undefined;
		try {
			const headers = { Authorization: `Bearer ${this.token}` };
			const listRes = await fetch(`${this.gatewayUrl}/api/sessions`, { headers });
			if (!listRes.ok) return undefined;
			const body = (await listRes.json()) as { sessions?: Array<{ id: string }> };
			const ids = (body.sessions ?? []).map((s) => s.id).slice(0, 60);
			const out: ApiSessionSnapshot[] = [];
			// Fetch detail per session in parallel. The body of each /api/sessions/:id
			// already includes lastTurnErrored, consecutiveErrorTurns, etc.
			const details = await Promise.all(
				ids.map((id) =>
					fetch(`${this.gatewayUrl}/api/sessions/${id}`, { headers })
						.then((r) => (r.ok ? (r.json() as Promise<any>) : null))
						.catch(() => null),
				),
			);
			// Also fetch the in-flight tail (last 1 message) for each session so we
			// can spot empty-content terminal turns even when the browser is
			// pointed elsewhere.
			const tails = await Promise.all(
				ids.map((id) =>
					fetch(
						`${this.gatewayUrl}/api/sessions/${id}/transcript?offset=-1&verbose=true`,
						{ headers },
					)
						.then((r) => (r.ok ? (r.json() as Promise<any>) : null))
						.catch(() => null),
				),
			);
			for (let i = 0; i < ids.length; i++) {
				const d = details[i];
				if (!d) continue;
				const tail = tails[i];
				let lastAssistantSig: string | undefined;
				let lastAssistantEmpty: boolean | undefined;
				const tailMsgs: any[] = Array.isArray(tail?.messages) ? tail.messages : [];
				const lastAsst = [...tailMsgs].reverse().find((m) => m?.role === "assistant");
				if (lastAsst) {
					const content = lastAsst.content;
					if (Array.isArray(content)) {
						let hasMeaningful = false;
						let textChars = 0;
						for (const block of content) {
							if (!block || typeof block !== "object") continue;
							const t = (block as any).type;
							if (t === "text" && typeof (block as any).text === "string") {
								textChars += (block as any).text.length;
								if (textChars > 0) hasMeaningful = true;
							} else if (t === "tool_use" || t === "toolCall") {
								hasMeaningful = true;
							} else if (t === "thinking") {
								if (typeof (block as any).thinking === "string" && (block as any).thinking.length > 0) {
									hasMeaningful = true;
								}
								// thinking with empty body — redacted-thinking signature on
								// pi-coding-agent <0.71.0 stream-cut bug.
							}
						}
						lastAssistantEmpty = !hasMeaningful;
						lastAssistantSig = `chars=${textChars} blocks=${content.length} empty=${lastAssistantEmpty}`;
					} else if (typeof content === "string") {
						lastAssistantEmpty = content.length === 0;
						lastAssistantSig = `string len=${content.length}`;
					}
				}
				out.push({
					id: d.id,
					title: d.title,
					status: d.status,
					role: d.role,
					delegateOf: d.delegateOf ?? null,
					goalId: d.goalId ?? null,
					lastTurnErrored: d.lastTurnErrored,
					consecutiveErrorTurns: d.consecutiveErrorTurns,
					completedTurnCount: d.completedTurnCount,
					lastTurnErrorMessage: d.lastTurnErrorMessage,
					toolAutoRetries: d.toolAutoRetries,
					lastActivity: d.lastActivity,
					lastAssistantSig,
					lastAssistantEmpty,
				});
			}
			return out;
		} catch {
			return undefined;
		}
	}

	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			this.capture("tick").catch((err) => {
				// Don't kill the loop on transient errors — log & continue.
				// eslint-disable-next-line no-console
				console.warn("[observer] tick capture failed:", (err as Error).message);
			});
		}, this.tickMs);
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	async beforeAction(name: string): Promise<void> {
		await this.capture("before-action", name);
	}
	async afterAction(name: string): Promise<void> {
		await this.capture("after-action", name);
	}

	private async capture(kind: TickRecord["kind"], action?: string): Promise<void> {
		if (this.capturing) return; // skip overlapping ticks
		this.capturing = true;
		const idx = this.seq++;
		const t = Date.now() - this.startWall;
		const stem = `${String(idx).padStart(5, "0")}-${kind}${action ? "-" + sanitize(action) : ""}`;
		const screenRel = join("screens", `${stem}.jpg`);
		const stateRel = join("state", `${stem}.json`);
		const domRel = join("dom", `${stem}.json`);

		const apiRel = join("api", `${stem}.json`);
		try {
			// Screenshot first — captures the actual visual state at this instant.
			await this.page
				.screenshot({
					path: join(this.outDir, screenRel),
					type: "jpeg",
					quality: 60,
					fullPage: false,
				})
				.catch(() => undefined);

			// Pull DOM transcript order + bobbitState in one round-trip, plus
			// poll the gateway for cross-session metadata in parallel.
			const [probe, apiSessions] = await Promise.all([
				this.page.evaluate(() => probeBobbit()).catch((e) => ({
					error: String(e),
					dom: [] as DomMessageRef[],
					session: null as SessionState | null,
				})),
				this.pollApiSessions(),
			]);

			const tick: TickRecord = {
				t,
				wallMs: Date.now(),
				kind,
				action,
				screenshot: screenRel,
				stateSnapshot: stateRel,
				domSnapshot: domRel,
				session: probe.session ?? undefined,
				dom: probe.dom ?? [],
				apiSessions,
				notes: (probe as any).error ? [`probe error: ${(probe as any).error}`] : undefined,
			};

			this.timeline.ticks.push(tick);
			await writeFile(join(this.outDir, stateRel), JSON.stringify(probe.session ?? null, null, 2));
			await writeFile(join(this.outDir, domRel), JSON.stringify(probe.dom ?? [], null, 2));
			if (apiSessions !== undefined) {
				await writeFile(
					join(this.outDir, apiRel),
					JSON.stringify(apiSessions, null, 2),
				);
			}
			// Always re-write the timeline so a crash leaves the latest version.
			await writeFile(
				join(this.outDir, "timeline.json"),
				JSON.stringify(this.timeline, null, 2),
			);
		} finally {
			this.capturing = false;
		}
	}

	relPath(p: string): string {
		return relative(this.outDir, p);
	}
}

function sanitize(s: string): string {
	return s.replace(/[^a-z0-9_-]+/gi, "_").slice(0, 40);
}

/* ------------------------------------------------------------------ */
/* In-page probe — must be self-contained (Playwright stringifies it). */
/* ------------------------------------------------------------------ */

declare global {
	interface Window {
		bobbitState?: any;
	}
	function probeBobbit(): { dom: DomMessageRef[]; session: SessionState | null };
}

// Inject the probe by evaluating its source as a string. We attach it once
// per page in run.ts via addInitScript().
export const PROBE_SOURCE = `
(function () {
	function fingerprint(text) {
		text = (text || "").trim().slice(0, 200);
		var h = 0;
		for (var i = 0; i < text.length; i++) {
			h = ((h << 5) - h + text.charCodeAt(i)) | 0;
		}
		return text.slice(0, 40).replace(/\\s+/g, " ") + "#" + (h >>> 0).toString(16);
	}
	function readDom() {
		var nodes = document.querySelectorAll("user-message, assistant-message, [data-msg-role]");
		var out = [];
		for (var i = 0; i < nodes.length; i++) {
			var el = nodes[i];
			var tag = el.tagName.toLowerCase();
			out.push({
				domIndex: i,
				tag: tag,
				fingerprint: fingerprint(el.textContent || ""),
			});
		}
		return out;
	}
	function readState() {
		var s = window.bobbitState;
		if (!s) return null;
		var msgs = Array.isArray(s.messages) ? s.messages.slice() : [];
		// Sort by (_order, _insertionTick) — same order the renderer trusts.
		msgs.sort(function (a, b) {
			var ao = a && a._order != null ? a._order : 0;
			var bo = b && b._order != null ? b._order : 0;
			if (ao !== bo) return ao - bo;
			var at = a && a._insertionTick != null ? a._insertionTick : 0;
			var bt = b && b._insertionTick != null ? b._insertionTick : 0;
			return at - bt;
		});
		var compact = msgs.map(function (m, i) {
			var content = "";
			var toolBlocks = [];
			if (typeof m.content === "string") content = m.content;
			else if (Array.isArray(m.content)) {
				for (var j = 0; j < m.content.length; j++) {
					var c = m.content[j];
					if (!c || typeof c !== "object") continue;
					if (typeof c.text === "string") content += c.text;
					if (c.type === "tool_use" || c.type === "tool_result") {
						toolBlocks.push({
							type: c.type,
							tool_use_id: c.tool_use_id || c.id || c.toolCallId,
							tool_name: c.name || c.tool_name || c.toolName,
							isError: c.is_error === true || c.isError === true,
						});
					}
				}
			}
			return {
				stateIndex: i,
				role: m.role || "?",
				_order: m._order != null ? m._order : -1,
				_insertionTick: m._insertionTick,
				timestamp: m.timestamp,
				id: m.id,
				fingerprint: fingerprint(content),
				toolBlocks: toolBlocks.length ? toolBlocks : undefined,
			};
		});
		return {
			id: s.sessionId || (s.session && s.session.id) || undefined,
			status: s.status || (s.session && s.session.status) || undefined,
			messages: compact,
		};
	}
	window.probeBobbit = function () {
		try { return { dom: readDom(), session: readState() }; }
		catch (e) { return { dom: [], session: null, error: String(e) }; }
	};
})();
`;
