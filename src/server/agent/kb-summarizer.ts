/**
 * One-shot Claude summarization for KB capture.
 *
 * Mirrors the auth + API pattern used by `title-generator.ts`. Given a
 * redacted transcript bundle + goal metadata, asks Claude to produce a
 * structured markdown summary suitable for a team knowledge base. Also
 * instructs the model to elide anything that still looks sensitive after
 * the regex pre-pass — belt-and-braces redaction.
 */

import { existsSync, readFileSync } from "node:fs";
import { refreshOAuthToken } from "../auth/oauth.js";
import { globalAuthPath } from "../bobbit-dir.js";

const DEFAULT_SUMMARY_MODEL = "claude-sonnet-4-6";
const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";

export interface GoalSummaryInput {
	goalId: string;
	goalTitle: string;
	goalSpec: string;
	/** Transcript content already passed through kb-redactor. */
	redactedTranscripts: string;
	/** Optional: model override. Falls back to DEFAULT_SUMMARY_MODEL. */
	model?: string;
}

interface AuthCredentials {
	type: string;
	access: string;
	refresh?: string;
	expires?: number;
}

function loadAuth(): AuthCredentials | null {
	const authPath = globalAuthPath();
	if (!existsSync(authPath)) return null;
	try {
		const data = JSON.parse(readFileSync(authPath, "utf-8"));
		const cred = data.anthropic;
		if (!cred) return null;
		if (cred.type === "oauth" && cred.access) return cred;
		if (cred.type === "api-key" && cred.key) return { type: "api-key", access: cred.key };
		return null;
	} catch {
		return null;
	}
}

const SUMMARY_SYSTEM = `You are summarizing a completed engineering goal for a shared team knowledge base.

Produce a markdown document with these sections, in this order:

# <Goal Title>

**Outcome:** one sentence.

## Problem
What was being solved and why. 2–4 sentences.

## Approach
The strategy and the key decisions taken. Use a short bulleted list.

## Files touched
Bulleted list of file paths the goal modified. Omit the section if unknown.

## Pitfalls / dead ends
Things that did not work and why, so future readers can avoid them. Omit if none.

## Tags
A single line of 3–8 lower-kebab-case tags, comma-separated, suitable for search
(e.g. "auth, oauth-refresh, redis-cache, race-condition").

Hard constraints:
- Reply with the markdown only. No preamble. No code fences around the whole doc.
- If you encounter anything that looks like a secret, password, API key, customer
  identifier, internal hostname, or personally identifying information that
  survived the upstream scrub, replace it inline with [REDACTED].
- Do not invent details. If something is unknown, omit it rather than guessing.`;

/** Truncate input to keep us well within model context. */
function clip(s: string, maxChars: number): string {
	if (s.length <= maxChars) return s;
	const head = s.slice(0, Math.floor(maxChars * 0.7));
	const tail = s.slice(s.length - Math.floor(maxChars * 0.3));
	return `${head}\n\n…[transcript trimmed for length]…\n\n${tail}`;
}

/**
 * Run the one-shot summarization. Returns markdown text on success, null on
 * any failure (no auth, network error, bad response, etc.). Errors are
 * logged but never thrown — KB capture must never block goal completion.
 */
export async function summarizeGoal(input: GoalSummaryInput): Promise<string | null> {
	let auth = loadAuth();
	if (!auth) {
		console.warn("[kb-summarizer] No Anthropic credentials found; skipping summary");
		return null;
	}

	if (auth.type === "oauth" && auth.expires && Date.now() > auth.expires) {
		const newToken = await refreshOAuthToken();
		if (newToken) {
			auth = { ...auth, access: newToken };
		} else {
			console.error("[kb-summarizer] Token expired and refresh failed");
			return null;
		}
	}

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"anthropic-version": "2023-06-01",
	};
	if (auth.type === "oauth") {
		headers["Authorization"] = `Bearer ${auth.access}`;
		headers["anthropic-beta"] = "claude-code-20250219,oauth-2025-04-20";
	} else {
		headers["x-api-key"] = auth.access;
	}

	const systemText = auth.type === "oauth"
		? `You are Claude Code, Anthropic's official CLI for Claude. ${SUMMARY_SYSTEM}`
		: SUMMARY_SYSTEM;

	// Cap user content to keep one summary call cheap and predictable.
	const userContent =
		`Goal title:\n${input.goalTitle}\n\n` +
		`Goal spec:\n---\n${clip(input.goalSpec, 8_000)}\n---\n\n` +
		`Session transcripts (redacted):\n---\n${clip(input.redactedTranscripts, 120_000)}\n---\n\n` +
		`Produce the markdown summary now.`;

	const body: Record<string, unknown> = {
		model: input.model ?? DEFAULT_SUMMARY_MODEL,
		max_tokens: 2_500,
		system: auth.type === "oauth"
			? [{ type: "text", text: systemText }]
			: systemText,
		messages: [{ role: "user", content: userContent }],
	};

	try {
		let response = await fetch(ANTHROPIC_API_URL, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		});

		if (!response.ok && (response.status === 401 || response.status === 403) && auth.type === "oauth") {
			const newToken = await refreshOAuthToken();
			if (newToken) {
				headers["Authorization"] = `Bearer ${newToken}`;
				response = await fetch(ANTHROPIC_API_URL, { method: "POST", headers, body: JSON.stringify(body) });
			}
		}

		if (!response.ok) {
			const errText = await response.text();
			console.error(`[kb-summarizer] API error ${response.status}: ${errText.slice(0, 400)}`);
			return null;
		}

		const data = await response.json() as { content?: Array<{ type: string; text?: string }> };
		const text = (data.content ?? [])
			.filter((c) => c.type === "text")
			.map((c) => c.text ?? "")
			.join("")
			.trim();

		return text || null;
	} catch (err) {
		console.error("[kb-summarizer] Request failed:", err);
		return null;
	}
}
