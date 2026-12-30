import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { CodexConnectors } from "../src/connectors.ts";
import { ComputerBridge } from "../src/computer-bridge.ts";

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(condition: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

function cleanupPids(pids: Array<number | undefined>): void {
	for (const pid of pids) {
		if (pid && isRunning(pid)) {
			try { process.kill(pid, "SIGKILL"); } catch {}
		}
	}
}

function makeFakeCodex(dir: string, { stallOn = "", stubborn = false } = {}) {
	const script = join(dir, "fake-codex.mjs");
	const pidFile = join(dir, "pids.json");
	writeFileSync(script, `#!${process.execPath}
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const stubborn = ${JSON.stringify(stubborn)};
const stallOn = ${JSON.stringify(stallOn)};
if (stubborn) {
	process.on("SIGTERM", () => {});
}
const grandchild = spawn(process.execPath, ["-e", stubborn
	? "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"
	: "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); setInterval(() => {}, 60000);"
], { stdio: [stubborn ? "ignore" : "inherit", "ignore", "ignore"] });

writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.id === undefined) return;
	if (stallOn && msg.method === stallOn) return;
	if (msg.method === "initialize") send({ id: msg.id, result: {} });
	else if (msg.method === "config/read") send({ id: msg.id, result: { config: { mcp_servers: {} } } });
	else if (msg.method === "thread/start") send({ id: msg.id, result: { thread: { id: "thread-1" } } });
	else if (msg.method === "app/installed") send({ id: msg.id, result: { apps: [] } });
	else if (msg.method === "mcpServerStatus/list") send({ id: msg.id, result: { data: [], nextCursor: null } });
	else send({ id: msg.id, result: {} });
});
if (stubborn) {
	setInterval(() => {}, 60000);
} else {
	rl.on("close", () => {
		grandchild.kill("SIGTERM");
		process.exit(0);
	});
}
`);
	chmodSync(script, 0o755);
	return { script, pidFile };
}

test("CodexConnectors.close aborts in-flight startup and kills child tree immediately", { timeout: 15_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-codex-inflight-"));
	const { script, pidFile } = makeFakeCodex(dir, { stallOn: "thread/start" });
	const service = new CodexConnectors({ command: script, discoveryTimeoutMs: 60_000 });
	let pids: { child?: number; grandchild?: number } = {};
	t.after(() => {
		cleanupPids([pids.child, pids.grandchild]);
		rmSync(dir, { recursive: true, force: true });
	});

	const pending = service.connectors();
	await waitFor(() => existsSync(pidFile), 5_000, "in-flight app-server start");
	pids = JSON.parse(readFileSync(pidFile, "utf8")) as { child: number; grandchild: number };
	assert.ok(pids.child && pids.grandchild && isRunning(pids.child) && isRunning(pids.grandchild));

	const startedAt = Date.now();
	await Promise.all([
		service.close(),
		assert.rejects(pending, /aborted|exited/),
	]);
	assert.ok(Date.now() - startedAt < 5_000, "close() should not wait for discoveryTimeoutMs");
	await waitFor(() => !isRunning(pids.child!) && !isRunning(pids.grandchild!), 5_000, "child tree exit");
});

test("CodexConnectors.close escalates to process-group SIGKILL for stubborn child and grandchild", { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-codex-stubborn-"));
	const { script, pidFile } = makeFakeCodex(dir, { stubborn: true });
	const service = new CodexConnectors({ command: script });
	let pids: { child?: number; grandchild?: number } = {};
	t.after(() => {
		cleanupPids([pids.child, pids.grandchild]);
		rmSync(dir, { recursive: true, force: true });
	});

	await service.connectors();
	pids = JSON.parse(readFileSync(pidFile, "utf8")) as { child: number; grandchild: number };
	assert.ok(pids.child && pids.grandchild && isRunning(pids.child) && isRunning(pids.grandchild));

	await service.close();
	await waitFor(() => !isRunning(pids.child!) && !isRunning(pids.grandchild!), 5_000, "stubborn child tree SIGKILL");
});

test("ComputerBridge.close escalates to process-group SIGKILL for stubborn child and grandchild", { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-computer-stubborn-"));
	const pidFile = join(dir, "pids.json");
	const script = join(dir, "stubborn-mcp.mjs");
	writeFileSync(script, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

process.on("SIGTERM", () => {});
const grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
});
setInterval(() => {}, 60000);
`);
	let pids: { child?: number; grandchild?: number } = {};
	t.after(() => {
		cleanupPids([pids.child, pids.grandchild]);
		rmSync(dir, { recursive: true, force: true });
	});

	const bridge = await ComputerBridge.start(process.execPath, [script], process.env, async () => ({ action: "cancel" }));
	await waitFor(() => existsSync(pidFile), 5_000, "computer bridge start");
	pids = JSON.parse(readFileSync(pidFile, "utf8")) as { child: number; grandchild: number };
	assert.ok(pids.child && pids.grandchild && isRunning(pids.child) && isRunning(pids.grandchild));

	await Promise.all([bridge.close(), bridge.close()]);
	await waitFor(() => !isRunning(pids.child!) && !isRunning(pids.grandchild!), 5_000, "stubborn computer bridge tree SIGKILL");
});

test("AppServerClient cleans up its child process group on synchronous parent process.exit", { skip: process.platform === "win32", timeout: 15_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-codex-parent-exit-"));
	const { script, pidFile } = makeFakeCodex(dir);
	const appServerUrl = new URL("../src/app-server.ts", import.meta.url).href;
	let pids: { child?: number; grandchild?: number } = {};
	t.after(() => {
		cleanupPids([pids.child, pids.grandchild]);
		rmSync(dir, { recursive: true, force: true });
	});

	const host = spawn(process.execPath, [
		"--input-type=module",
		"-e",
		`import { AppServerClient } from ${JSON.stringify(appServerUrl)};
		const client = await AppServerClient.start({ command: ${JSON.stringify(script)} });
		if (!client.pid) process.exit(2);
		process.exit(0);`,
	], { cwd: resolve("."), stdio: "pipe" });
	const [code] = await once(host, "exit");
	assert.equal(code, 0);
	assert.ok(existsSync(pidFile), "fake codex should have started");
	pids = JSON.parse(readFileSync(pidFile, "utf8")) as { child: number; grandchild: number };
	await waitFor(() => !isRunning(pids.child!) && !isRunning(pids.grandchild!), 5_000, "child tree cleanup on parent exit");
});
