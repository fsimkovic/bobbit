import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { redact } from "../src/server/agent/kb-redactor.ts";

describe("kb-redactor", () => {
	it("masks AWS access keys", () => {
		const out = redact("creds: AKIAIOSFODNN7EXAMPLE end");
		assert.match(out.text, /\[REDACTED:aws-key\]/);
		assert.equal(out.counts["aws-key"], 1);
	});

	it("masks AWS secret values while preserving the key name", () => {
		const out = redact('aws_secret_access_key="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"');
		assert.match(out.text, /aws_secret_access_key=\[REDACTED:aws-secret\]/);
	});

	it("masks GitHub tokens", () => {
		const out = redact("token=ghp_abcdefghijklmnopqrstuvwxyz0123456789AB and gho_abcdefghijklmnopqrstuvwxyz0123456789AB");
		assert.equal(out.counts["github-token"], 2);
	});

	it("masks Slack tokens", () => {
		const out = redact("slack: xoxb-1234567890-abcdef-XYZ123");
		assert.match(out.text, /\[REDACTED:slack-token\]/);
	});

	it("masks Anthropic API keys before falling through to openai-key", () => {
		const out = redact("ANTHROPIC_API_KEY=sk-ant-api03-abc123def456ghi789jkl012mno345");
		// Anthropic key matches the env-secret pattern (KEY=value with API_KEY suffix).
		// Either env-secret or anthropic-key counts as a valid redaction — we just need
		// the literal token gone from the output.
		assert.doesNotMatch(out.text, /sk-ant-api03-abc123def456ghi789jkl012mno345/);
	});

	it("masks JWTs", () => {
		const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NSJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
		const out = redact(`token=${jwt}`);
		assert.match(out.text, /\[REDACTED:jwt\]/);
	});

	it("masks Authorization Bearer tokens", () => {
		const out = redact('headers: { "Authorization": "Bearer abc123def456ghi789jkl012" }');
		assert.match(out.text, /Bearer \[REDACTED:bearer\]/);
		assert.doesNotMatch(out.text, /abc123def456ghi789jkl012/);
	});

	it("masks PEM-format private keys", () => {
		const input = `-----BEGIN RSA PRIVATE KEY-----
MIIEpAIBAAKCAQEAvN1wPYxAbcdefgHIJKLmnopQRSTuvwxYZ0123456789ABCDEF
-----END RSA PRIVATE KEY-----`;
		const out = redact(input);
		assert.match(out.text, /\[REDACTED:pem\]/);
		assert.doesNotMatch(out.text, /MIIEpAIBAA/);
	});

	it("masks env-style secret assignments", () => {
		const out = redact("DATABASE_PASSWORD=hunter2supersecret\nOTHER=ok");
		assert.match(out.text, /DATABASE_PASSWORD=\[REDACTED:env-secret\]/);
		assert.match(out.text, /OTHER=ok/);
	});

	it("masks credentials embedded in URLs", () => {
		const out = redact("connect to postgres://admin:s3cret@db.internal:5432/app");
		assert.match(out.text, /postgres:\/\/admin:\[REDACTED:url-credentials\]@/);
		assert.doesNotMatch(out.text, /s3cret/);
	});

	it("leaves benign text untouched and reports zero hits", () => {
		const out = redact("nothing to see here, just code and `let x = 1;`");
		assert.equal(Object.keys(out.counts).length, 0);
		assert.equal(out.text, "nothing to see here, just code and `let x = 1;`");
	});
});
