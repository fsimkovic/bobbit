/**
 * Shared types for the observe harness.
 */

export interface MessageToolBlock {
	type: "tool_use" | "tool_result" | string;
	tool_use_id?: string;
	tool_name?: string;
	isError?: boolean;
}

export interface MessageSnapshot {
	/** Position in state.messages after sort by (_order, _insertionTick). */
	stateIndex: number;
	role: string;
	_order: number;
	_insertionTick?: number;
	timestamp?: number;
	id?: string;
	/** Short fingerprint of content for cross-tick identity. */
	fingerprint: string;
	/** Tool-related blocks lifted from message.content (best-effort). */
	toolBlocks?: MessageToolBlock[];
}

export interface DomMessageRef {
	/** DOM source order (0 = first in transcript). */
	domIndex: number;
	tag: string; // user-message / assistant-message
	fingerprint: string;
}

export interface SessionState {
	id?: string;
	status?: string; // idle | streaming | preparing | error | …
	messages: MessageSnapshot[];
}

/**
 * Per-session API snapshot captured by the cross-session API poller.
 * Lets us spot bugs in delegate sessions even when the browser is on the
 * parent session — critical for delegate-storm scenarios where the
 * empty-turn / stalled-stream symptom often surfaces in a delegate, not
 * the session the user happens to be looking at.
 */
export interface ApiSessionSnapshot {
	id: string;
	title?: string;
	status?: string;
	role?: string;
	delegateOf?: string | null;
	goalId?: string | null;
	lastTurnErrored?: boolean;
	consecutiveErrorTurns?: number;
	completedTurnCount?: number;
	lastTurnErrorMessage?: string;
	toolAutoRetries?: { count: number; lastReason: string };
	lastActivity?: number;
	/** Tail signature of the last assistant message (best-effort). */
	lastAssistantSig?: string;
	/** True when the most recent assistant `message_end` had empty content
	 *  (no text, no tool_use, no thinking_text — only an empty thinking block
	 *  or nothing at all). The smoking-gun signal for the
	 *  Anthropic-stream-cut-pre-message_stop bug fixed in pi-mono v0.71.0. */
	lastAssistantEmpty?: boolean;
}

export interface TickRecord {
	t: number; // ms relative to run start
	wallMs: number;
	kind: "tick" | "before-action" | "after-action";
	action?: string;
	screenshot: string; // relative path
	domSnapshot: string; // relative path (json)
	stateSnapshot: string; // relative path (json)
	session?: SessionState;
	dom: DomMessageRef[];
	/** Cross-session API snapshot. Captures every session's status/error
	 *  state at this tick — covers delegates we are not looking at in the
	 *  browser. Optional because earlier scenarios run without it. */
	apiSessions?: ApiSessionSnapshot[];
	notes?: string[];
}

export interface RunMeta {
	startedAt: string;
	scenario: string;
	gatewayUrl: string;
	thresholds: { hangMs: number; tickMs: number };
	finishedAt?: string;
	exitReason?: string;
}

export interface Finding {
	kind:
		| "hang"
		| "out-of-order"
		| "visible-tool-error"
		| "empty-assistant-turn";
	atMs: number;
	tickIndex: number;
	detail: string;
	evidence?: Record<string, unknown>;
}

export interface Timeline {
	meta: RunMeta;
	ticks: TickRecord[];
	findings: Finding[];
}
