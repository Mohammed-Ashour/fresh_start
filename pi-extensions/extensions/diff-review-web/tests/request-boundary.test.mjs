// Focused tests for the diff-review-web HTTP request boundary.
// Run: node --test pi-extensions/extensions/diff-review-web/tests/
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";

const spawnMock = mock.method(childProcess, "spawn", () => ({ unref() {} }));
after(() => spawnMock.mock.restore());

const packageDir = process.env.PI_PACKAGE_DIR ?? join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent");
const { createJiti } = createRequire(join(packageDir, "package.json"))("jiti");
const jiti = createJiti(import.meta.url, { moduleCache: false, alias: { "@earendil-works/pi-coding-agent": join(packageDir, "dist/index.js") } });

const root = realpathSync(mkdtempSync(join(tmpdir(), "diff-review-web-test-")));
const project = join(root, "project");
mkdirSync(project, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: project });
writeFileSync(join(project, "a.txt"), "line1\nline2\n");
execFileSync("git", ["add", "."], { cwd: project });
execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: project });
writeFileSync(join(project, "a.txt"), "line1\nline2 changed\n");

const DIFF_OUTPUT = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n line1\n-line2\n+line2 changed\n";

const cleanups = [];
after(() => {
	for (const fn of cleanups) fn();
	rmSync(root, { recursive: true, force: true });
});

async function load() {
	const handlers = {};
	const commands = {};
	let editorText = "";
	const pi = {
		on: (event, handler) => { handlers[event] = handler; },
		registerCommand: (name, options) => { commands[name] = options; },
		exec: async (cmd, args) => {
			if (cmd === "git" && args[0] === "rev-parse") return { stdout: "true\n", stderr: "", code: 0 };
			if (cmd === "git" && args[0] === "diff") return { stdout: DIFF_OUTPUT, stderr: "", code: 0 };
			return { stdout: "", stderr: "", code: 0 };
		},
	};
	const extension = (await jiti.import(fileURLToPath(new URL("../index.ts", import.meta.url)))).default;
	extension(pi);
	const ctx = {
		cwd: project,
		mode: "tui",
		sessionManager: { getSessionFile: () => "test-session" },
		ui: {
			notify: () => {},
			setEditorText: (text) => { editorText = text; },
		},
	};
	await handlers.session_start({}, ctx);
	cleanups.push(() => handlers.session_shutdown?.({}, ctx));
	return { commands, ctx, handlers, getEditorText: () => editorText };
}

async function startReviewServer() {
	const { commands, ctx, getEditorText } = await load();
	let notifiedUrl = "";
	ctx.ui.notify = (text) => { if (text.includes("http://127.0.0.1:")) notifiedUrl = text; };
	await commands["diff-review-web"].handler("", ctx);
	const match = notifiedUrl.match(/http:\/\/127\.0\.0\.1:(\d+)\/review\/([a-f0-9-]+)/);
	assert.ok(match, "expected a review URL in notifications, got: " + notifiedUrl);
	return { port: Number(match[1]), reviewId: match[2], getEditorText, ctx };
}

async function post(port, path, body, headers = {}) {
	const response = await fetch(`http://127.0.0.1:${port}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
	return { status: response.status, body: await response.text() };
}

test("POST with same-origin and valid body succeeds", async () => {
	const { port, reviewId, getEditorText } = await startReviewServer();
	const result = await post(port, `/api/review/${reviewId}/complete`, {
		comments: [{ filePath: "a.txt", blockHeader: "@@ -1,2 +1,2 @@", lineKind: "add", newLineNumber: 2, text: "looks good" }],
	}, { Origin: `http://127.0.0.1:${port}` });
	assert.equal(result.status, 200);
	assert.ok(getEditorText().includes("looks good"));
});

test("POST with cross-origin Origin is rejected", async () => {
	const { port, reviewId } = await startReviewServer();
	const result = await post(port, `/api/review/${reviewId}/complete`, { comments: [] }, { Origin: "https://evil.example.com" });
	assert.equal(result.status, 403);
});

test("POST with a different Origin scheme is rejected", async () => {
	const { port, reviewId } = await startReviewServer();
	const result = await post(port, `/api/review/${reviewId}/complete`, { comments: [] }, { Origin: `https://127.0.0.1:${port}` });
	assert.equal(result.status, 403);
});

test("POST with a non-loopback Host is rejected", async () => {
	const { port, reviewId } = await startReviewServer();
	const result = await post(port, `/api/review/${reviewId}/complete`, { comments: [] }, {
		Host: "evil.example.com", Origin: "http://evil.example.com",
	});
	assert.equal(result.status, 403);
});

test("POST with invalid JSON returns 400", async () => {
	const { port, reviewId } = await startReviewServer();
	const result = await post(port, `/api/review/${reviewId}/complete`, "not json{{{", { Origin: `http://127.0.0.1:${port}` });
	assert.equal(result.status, 400);
});

test("POST with missing comments array returns 400", async () => {
	const { port, reviewId } = await startReviewServer();
	const result = await post(port, `/api/review/${reviewId}/complete`, { wrong: true }, { Origin: `http://127.0.0.1:${port}` });
	assert.equal(result.status, 400);
});

test("POST with invalid comment entry returns 400", async () => {
	const { port, reviewId } = await startReviewServer();
	const result = await post(port, `/api/review/${reviewId}/complete`, {
		comments: [{ filePath: 123, text: "bad" }],
	}, { Origin: `http://127.0.0.1:${port}` });
	assert.equal(result.status, 400);
});

test("POST with oversized body returns 413", async () => {
	const { port, reviewId } = await startReviewServer();
	const bigBody = JSON.stringify({ comments: [{ filePath: "a.txt", blockHeader: "h", lineKind: "add", text: "x".repeat(2 * 1024 * 1024) }] });
	const result = await post(port, `/api/review/${reviewId}/complete`, bigBody, { Origin: `http://127.0.0.1:${port}` });
	assert.equal(result.status, 413);
});

test("POST to unknown review returns 404", async () => {
	const { port } = await startReviewServer();
	const result = await post(port, "/api/review/nonexistent/complete", { comments: [] }, { Origin: `http://127.0.0.1:${port}` });
	assert.equal(result.status, 404);
});