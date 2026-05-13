/**
 * Regex-based secret/sensitive-info scrubber for KB capture.
 *
 * Runs over raw transcript content before it is handed to the summarization
 * sub-agent. Catches high-confidence patterns deterministically so a downstream
 * model never sees them. The sub-agent is still instructed to elide anything
 * else that looks sensitive — this is the belt to its braces.
 */

export type RedactionKind =
	| "aws-key"
	| "aws-secret"
	| "github-token"
	| "slack-token"
	| "google-api-key"
	| "stripe-key"
	| "openai-key"
	| "anthropic-key"
	| "jwt"
	| "bearer"
	| "pem"
	| "env-secret"
	| "url-credentials";

interface Pattern {
	kind: RedactionKind;
	re: RegExp;
	/** Optional replace function for partial matches (e.g. only mask the value, not the key). */
	replace?: (match: string, ...groups: string[]) => string;
}

const PLACEHOLDER = (kind: RedactionKind) => `[REDACTED:${kind}]`;

const PATTERNS: Pattern[] = [
	{ kind: "aws-key", re: /\bAKIA[0-9A-Z]{16}\b/g },
	{ kind: "aws-secret", re: /\baws_secret_access_key\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})["']?/gi,
		replace: (_m, _val) => `aws_secret_access_key=${PLACEHOLDER("aws-secret")}` },
	{ kind: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g },
	{ kind: "slack-token", re: /\bxox[abporsu]-[A-Za-z0-9-]{10,}\b/g },
	{ kind: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
	{ kind: "stripe-key", re: /\b(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{24,}\b/g },
	{ kind: "openai-key", re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
	{ kind: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
	{ kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
	// "Authorization: Bearer <token>" headers (also matches JSON-quoted forms like
	// `"Authorization": "Bearer …"`). Masks the token only; preserves the prefix.
	{ kind: "bearer",
		re: /(["']?[Aa]uthorization["']?\s*[:=]\s*["']?Bearer\s+)([A-Za-z0-9._~+/-]{16,}=*)/g,
		replace: (_m, prefix) => `${prefix}${PLACEHOLDER("bearer")}` },
	// Whole PEM-style key blocks.
	{ kind: "pem", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g },
	// .env-style assignments: KEY=value where KEY ends in SECRET/KEY/TOKEN/PASSWORD/PASSWD/PWD.
	// Capture group 1 = key portion (preserved), group 2 = value (replaced).
	{ kind: "env-secret",
		re: /\b([A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*\s*[:=]\s*)["']?([^\s"'\n,;<>{}()]{4,})["']?/g,
		replace: (_m, key) => `${key}${PLACEHOLDER("env-secret")}` },
	// URLs with embedded basic-auth: scheme://user:pass@host
	{ kind: "url-credentials",
		re: /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:/@]+):([^\s/@]+)@/gi,
		replace: (_m, scheme, user) => `${scheme}${user}:${PLACEHOLDER("url-credentials")}@` },
];

export interface RedactionResult {
	text: string;
	counts: Partial<Record<RedactionKind, number>>;
}

/**
 * Scrub `input`, replacing each matched secret with a placeholder.
 * Returns the scrubbed text plus per-kind hit counts (useful for logging).
 */
export function redact(input: string): RedactionResult {
	const counts: Partial<Record<RedactionKind, number>> = {};
	let text = input;
	for (const p of PATTERNS) {
		text = text.replace(p.re, (...args: any[]) => {
			counts[p.kind] = (counts[p.kind] ?? 0) + 1;
			if (p.replace) {
				const match = args[0] as string;
				const groups = args.slice(1, -2) as string[];
				return p.replace(match, ...groups);
			}
			return PLACEHOLDER(p.kind);
		});
	}
	return { text, counts };
}
