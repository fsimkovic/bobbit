/**
 * Human-like scenarios. Each scenario is a sequence of actions invoked
 * against a Page wrapped by an Observer. The Observer takes before/after
 * screenshots automatically — scenarios just call `act(name, fn)`.
 */
import type { Page } from "@playwright/test";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { Observer } from "./observer.ts";

export type ActFn = (name: string, fn: () => Promise<void>) => Promise<void>;

export interface ScenarioCtx {
	page: Page;
	observer: Observer;
	act: ActFn;
	gatewayUrl: string;
	token: string;
	/** Absolute path to the scratch project root (the gateway's `--cwd`).
	 *  Scenarios that need real source code to analyse populate this dir
	 *  before sending prompts. Set by `run.ts` when the gateway is spawned. */
	projectDir?: string;
	/** Absolute path to the bobbit checkout the harness runs from
	 *  (`PROJECT_ROOT` in `run.ts`). Scenarios pull source slices from here
	 *  to seed the scratch project. */
	sourceRoot?: string;
}

export interface Scenario {
	name: string;
	description: string;
	run: (ctx: ScenarioCtx) => Promise<void>;
}

async function openApp(page: Page, gatewayUrl: string, token: string): Promise<void> {
	await page.goto(`${gatewayUrl}/?token=${encodeURIComponent(token)}`);
	// Wait for sidebar to render.
	await page
		.locator("button")
		.filter({ hasText: /Settings/ })
		.first()
		.waitFor({ state: "visible", timeout: 30_000 });
}

async function newSession(page: Page): Promise<void> {
	await page.locator("button[title^='New session']").first().click();
	await page.locator("textarea").first().waitFor({ state: "visible", timeout: 30_000 });
}

async function sendPrompt(page: Page, text: string): Promise<void> {
	const ta = page.locator("textarea").first();
	await ta.fill(text);
	await ta.press("Enter");
}

/** Wait until session.status leaves streaming/pending OR until timeout. */
async function waitForIdle(page: Page, timeoutMs: number): Promise<"idle" | "timeout"> {
	const t0 = Date.now();
	while (Date.now() - t0 < timeoutMs) {
		const status = await page
			.evaluate(() => {
				const s = (window as any).bobbitState;
				return s?.status ?? s?.session?.status ?? null;
			})
			.catch(() => null);
		if (status && status !== "streaming" && status !== "pending" && status !== "preparing")
			return "idle";
		await page.waitForTimeout(500);
	}
	return "timeout";
}

const basic: Scenario = {
	name: "basic",
	description: "Open app, create session, send 3 prompts sequentially.",
	async run({ page, act, gatewayUrl, token }) {
		await act("open-app", () => openApp(page, gatewayUrl, token));
		await act("new-session", () => newSession(page));
		const prompts = [
			"Say hello, then run `pwd` using the bash tool.",
			"List the files in the current directory.",
			"Summarise what you just did in two short bullets.",
		];
		for (let i = 0; i < prompts.length; i++) {
			await act(`send-${i + 1}`, () => sendPrompt(page, prompts[i]));
			await act(`wait-idle-${i + 1}`, async () => {
				await waitForIdle(page, 180_000);
			});
		}
	},
};

const rapidFire: Scenario = {
	name: "rapid-fire",
	description: "Queue 4 prompts back-to-back; stresses message ordering.",
	async run({ page, act, gatewayUrl, token }) {
		await act("open-app", () => openApp(page, gatewayUrl, token));
		await act("new-session", () => newSession(page));
		const prompts = [
			"Print the literal string FIRST and stop.",
			"Print the literal string SECOND and stop.",
			"Print the literal string THIRD and stop.",
			"Print the literal string FOURTH and stop.",
		];
		for (let i = 0; i < prompts.length; i++) {
			await act(`queue-${i + 1}`, () => sendPrompt(page, prompts[i]));
			// short pause — humans type fast but not instant
			await page.waitForTimeout(800);
		}
		await act("drain", async () => {
			await waitForIdle(page, 240_000);
		});
	},
};

const interrupt: Scenario = {
	name: "interrupt",
	description: "Send a long task, abort mid-stream, then send another prompt.",
	async run({ page, act, gatewayUrl, token }) {
		await act("open-app", () => openApp(page, gatewayUrl, token));
		await act("new-session", () => newSession(page));
		await act("send-long", () =>
			sendPrompt(
				page,
				"Use the bash tool to run: sleep 30 && echo done. Wait for it to finish.",
			),
		);
		// Let it actually start.
		await page.waitForTimeout(5_000);
		await act("click-stop", async () => {
			const stop = page.locator('button[title="Stop streaming"]');
			if ((await stop.count()) > 0) await stop.first().click();
		});
		await act("wait-idle-after-stop", async () => {
			await waitForIdle(page, 30_000);
		});
		await act("send-followup", () => sendPrompt(page, "Confirm you stopped, in one line."));
		await act("wait-idle-final", async () => {
			await waitForIdle(page, 60_000);
		});
	},
};

const toolErrorRetry: Scenario = {
	name: "tool-error-retry",
	description:
		"Send a prompt that nudges the agent toward a multi-question " +
		"`ask_user_choices` call. Verifies the tool-retry-harness suppresses " +
		"visible errored tool_results — see docs/design/tool-retry-harness.md.",
	async run({ page, act, gatewayUrl, token }) {
		await act("open-app", () => openApp(page, gatewayUrl, token));
		await act("new-session", () => newSession(page));
		await act("send-multi-ask", () =>
			sendPrompt(
				page,
				"Use `ask_user_choices` to ask me TWO questions at once: " +
					"(1) 'Pick a colour' with options red, green, blue and " +
					"(2) 'Pick an animal' with options cat, dog. " +
					"Make sure each question has a tab_label.",
			),
		);
		await act("wait-idle", async () => {
			await waitForIdle(page, 180_000);
		});
	},
};

/**
 * Seed the scratch project with a substantial slice of real source so the
 * delegate-storm scenario has something meaningful to analyse. Copies
 * `<sourceRoot>/src/server/agent/` plus key design docs into the scratch
 * dir, then commits.
 *
 * No-op if `sourceRoot` is undefined (--no-spawn mode against an existing
 * gateway whose project already has source).
 */
function seedScratchProjectWithSource(projectDir: string, sourceRoot: string): void {
	const srcSrc = join(sourceRoot, "src", "server", "agent");
	const srcDocs = join(sourceRoot, "docs", "design");
	const dstSrc = join(projectDir, "src", "server", "agent");
	const dstDocs = join(projectDir, "docs", "design");
	if (!existsSync(srcSrc)) return;
	mkdirSync(join(projectDir, "src", "server"), { recursive: true });
	cpSync(srcSrc, dstSrc, { recursive: true });
	if (existsSync(srcDocs)) {
		mkdirSync(join(projectDir, "docs"), { recursive: true });
		cpSync(srcDocs, dstDocs, { recursive: true });
	}
	try {
		execFileSync("git", ["add", "."], { cwd: projectDir, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "seed: delegate-storm source slice"], {
			cwd: projectDir,
			stdio: "ignore",
		});
	} catch {
		/* best-effort — commit is just for clean git status, not required */
	}
}

/**
 * Delegate-storm: provoke the streaming-bug pattern the user observed in
 * production by fanning out many parallel delegate analyses across a real
 * source tree. Each delegate runs Opus + extended thinking + many tool
 * calls (read, ls, grep). The parent session then waits for all delegates
 * and summarises — the summary turn is the highest-probability moment
 * for an Anthropic stream to cut before `message_stop`.
 *
 * The new `detectEmptyAssistantTurns` detector (in `detectors.ts`) walks
 * every session's API snapshot per tick — not just the parent the browser
 * is on — so a bug surfacing in any delegate is caught.
 */
const delegateStorm: Scenario = {
	name: "delegate-storm",
	description:
		"Fan out 6 parallel delegate analyses of real source files. " +
		"High streaming pressure to provoke pi-coding-agent <0.71.0 " +
		"empty-content-turn bug (#3936).",
	async run({ page, act, gatewayUrl, token, projectDir, sourceRoot }) {
		if (projectDir && sourceRoot) {
			await act("seed-source", async () => {
				seedScratchProjectWithSource(projectDir, sourceRoot);
			});
		}
		await act("open-app", () => openApp(page, gatewayUrl, token));
		await act("new-session", () => newSession(page));
		const targets = [
			"src/server/agent/session-manager.ts",
			"src/server/agent/stream-watchdog.ts",
			"src/server/agent/tool-retry-harness.ts",
			"src/server/agent/verification-harness.ts",
			"src/server/agent/team-manager.ts",
			"src/server/agent/event-buffer.ts",
		];
		const targetsList = targets.map((t) => `  - ${t}`).join("\n");
		const prompt =
			"You are coordinating a code-base review. Use the `delegate` tool to " +
			`spawn ${targets.length} delegate analyses IN PARALLEL (single tool batch \u2014 ` +
			"do NOT wait for one to finish before starting the next). Each delegate " +
			"reads ONE of the following files end-to-end and produces a 200-word " +
			"summary covering: purpose, key invariants, suspected fragile points, " +
			"interactions with other modules.\n\n" +
			targetsList +
			"\n\n" +
			"After every delegate has returned its summary, write a final " +
			"consolidated review (300\u2013500 words) that identifies the THREE highest-risk " +
			"interactions across these modules and what would be required to make them " +
			"safer. Be thorough \u2014 quality matters.";
		await act("send-storm", () => sendPrompt(page, prompt));
		// Allow up to 10 minutes for the parallel storm + final summary. The
		// observe loop ticks every second throughout, capturing every session's
		// status via the cross-session API poller.
		await act("wait-storm-idle", async () => {
			await waitForIdle(page, 600_000);
		});
	},
};

export const SCENARIOS: Record<string, Scenario> = {
	basic,
	"rapid-fire": rapidFire,
	interrupt,
	"tool-error-retry": toolErrorRetry,
	"delegate-storm": delegateStorm,
};
