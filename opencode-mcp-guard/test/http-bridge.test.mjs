import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "../node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GUARD_DIR = path.resolve(__dirname, "..");
const EXPECTED_AGENT = path.join(GUARD_DIR, "expected-claw.json");
const SUPER_GATEWAY = path.join(GUARD_DIR, "node_modules/supergateway/dist/index.js");
const SUPER_GATEWAY_CONFIG = path.join(GUARD_DIR, "supergateway.json");
const BASE_URL = process.env.OPENCODE_GUARD_TEST_URL || "http://127.0.0.1:4096";
const PROJECT = process.env.OPENCODE_GUARD_TEST_PROJECT || "/home/yohlime/workdir/claw-synthetic-test";
const PASSWORD = resolvePassword();

function resolvePassword() {
  if (process.env.OPENCODE_SERVER_PASSWORD) return process.env.OPENCODE_SERVER_PASSWORD;
  const envFile = process.env.OPENCODE_TEST_PASSWORD_FILE || path.resolve(GUARD_DIR, "../opencode/.env");
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    if (!line || line.trim().startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    if (key !== "OPENCODE_PASSWORD") continue;
    let value = line.slice(idx + 1).trim();
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) value = value.slice(1, -1);
    return value;
  }
  throw new Error("OPENCODE_PASSWORD not found");
}

const BASIC_AUTH = "Basic " + Buffer.from(`opencode:${PASSWORD}`, "utf8").toString("base64");

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForExit(child, timeoutMs = 3000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    sleep(timeoutMs),
  ]);
}

test("HTTP bridge keeps /mcp for Main, adds /research/mcp, and enforces per-path keys and scopes", async () => {
  const tmp = fs.mkdtempSync(path.join(process.env.OPENCODE_GUARD_TEST_TMP || "/home/yohlime/.cache/opencode", "guard-http-test-"));
  fs.chmodSync(tmp, 0o700);
  const mainKey = "guard-http-main-" + crypto.randomBytes(24).toString("hex");
  const researchKey = "guard-http-research-" + crypto.randomBytes(24).toString("hex");
  const mainKeyFile = path.join(tmp, "mcp-api-key-main");
  const researchKeyFile = path.join(tmp, "mcp-api-key-research");
  fs.writeFileSync(mainKeyFile, mainKey + "\n", { mode: 0o600 });
  fs.writeFileSync(researchKeyFile, researchKey + "\n", { mode: 0o600 });
  fs.chmodSync(mainKeyFile, 0o600);
  fs.chmodSync(researchKeyFile, 0o600);

  const config = {
    openCodeBaseUrl: BASE_URL,
    agent: "claw",
    providerID: "opencode-go",
    modelID: "deepseek-v4.1-flash",
    mcpVersion: "4.0.0",
    expectedAgentFile: EXPECTED_AGENT,
    stateFile: path.join(tmp, "state.json"),
    preflightTimeoutMs: 5000,
    callers: {
      main: {
        allowedProjects: [PROJECT],
        defaultProject: PROJECT,
        taskStore: path.join(tmp, "tasks"),
      },
      research: {
        allowedProjects: [PROJECT],
        defaultProject: PROJECT,
        taskStore: path.join(tmp, "tasks-research"),
      },
    },
  };
  const configPath = path.join(tmp, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);

  // Build the test gateway from the production multi-server config shape,
  // substituting only paths, keys and the loopback test port.
  const port = await freePort();
  const sgConfig = JSON.parse(fs.readFileSync(SUPER_GATEWAY_CONFIG, "utf8"));
  sgConfig.port = port;
  sgConfig.host = "127.0.0.1";
  sgConfig.logLevel = process.env.OPENCODE_GUARD_TEST_VERBOSE ? "info" : "none";
  assert.equal(sgConfig.mcpServers.main.path, "/");
  assert.equal(sgConfig.mcpServers.research.path, "/research");
  for (const [callerId, keyFile] of [["main", mainKeyFile], ["research", researchKeyFile]]) {
    const entry = sgConfig.mcpServers[callerId];
    entry.args = entry.args.map((arg) => (
      arg === "/opt/opencode-mcp-guard/config.json"
        ? configPath
        : arg.replaceAll("/opt/opencode-mcp-guard", GUARD_DIR)
    ));
    entry.apiKeyFile = keyFile;
  }
  const sgConfigPath = path.join(tmp, "supergateway.json");
  fs.writeFileSync(sgConfigPath, JSON.stringify(sgConfig, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(sgConfigPath, 0o600);

  let logs = "";
  const nodeBin = path.dirname(process.execPath);
  const gateway = spawn(process.execPath, [SUPER_GATEWAY, "--config", sgConfigPath], {
    cwd: GUARD_DIR,
    detached: true,
    env: {
      PATH: `${nodeBin}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
      HOME: process.env.HOME || "/home/node",
      LANG: process.env.LANG || "C.UTF-8",
      TMPDIR: process.env.TMPDIR || "/tmp",
      OPENCODE_SERVER_PASSWORD: PASSWORD,
      // Deliberately no caller identity in the gateway environment.
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  gateway.stdout.on("data", (d) => { logs += d.toString(); if (process.env.OPENCODE_GUARD_TEST_VERBOSE) process.stderr.write("[sg] " + d); });
  gateway.stderr.on("data", (d) => { logs += d.toString(); if (process.env.OPENCODE_GUARD_TEST_VERBOSE) process.stderr.write("[sg-err] " + d); });
  const clients = [];
  const createdSessions = new Set();

  async function connectClient(pathname, key) {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${pathname}`), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    const client = new Client({ name: `guard-http-${pathname}`, version: "1.0.0" });
    await client.connect(transport);
    clients.push({ client, transport });
    return client;
  }

  async function rawStatus(pathname, key) {
    return fetch(`http://127.0.0.1:${port}${pathname}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "http-auth-probe", version: "0" } },
      }),
    });
  }

  async function deleteSession(sid) {
    try {
      await fetch(`${BASE_URL}/api/session/${encodeURIComponent(sid)}`, {
        method: "DELETE",
        headers: { Authorization: BASIC_AUTH, "x-opencode-directory": PROJECT },
      });
    } catch { /* best effort */ }
  }

  async function callBlocked(client, name, args) {
    try {
      const r = await client.callTool({ name, arguments: args });
      return r.isError === true || !!r.error;
    } catch {
      return true;
    }
  }

  try {
    let health;
    for (let i = 0; i < 100; i++) {
      try {
        health = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (health.ok) break;
      } catch { /* retry */ }
      await sleep(150);
    }
    assert.ok(health?.ok, `healthz did not become ready\n${logs.slice(-2000)}`);
    assert.equal((await health.text()).trim(), "ok");

    // Credential/path matrix: each key works only on its own authenticated server entry.
    assert.equal((await rawStatus("/mcp")).status, 401);
    assert.equal((await rawStatus("/research/mcp")).status, 401);
    assert.equal((await rawStatus("/mcp", "wrong-key")).status, 401);
    assert.equal((await rawStatus("/research/mcp", "wrong-key")).status, 401);
    assert.equal((await rawStatus("/mcp", mainKey)).status, 200);
    assert.equal((await rawStatus("/research/mcp", mainKey)).status, 401);
    assert.equal((await rawStatus("/research/mcp", researchKey)).status, 200);
    assert.equal((await rawStatus("/mcp", researchKey)).status, 401);

    const [mainClient, researchClient] = await Promise.all([
      connectClient("/mcp", mainKey),
      connectClient("/research/mcp", researchKey),
    ]);
    for (const client of [mainClient, researchClient]) {
      const listed = await client.listTools();
      assert.equal(listed.tools.length, 14);
      assert.ok(listed.tools.every((x) => x.name.startsWith("opencode_")));
      assert.equal(listed.tools.find((x) => x.name === "opencode_session_permission"), undefined);
    }

    // Simultaneous stateful HTTP sessions create separate guard children that
    // share one locked v2 registry while owning distinct caller scopes.
    const [resMain, resResearch] = await Promise.all([
      mainClient.callTool({ name: "opencode_session_create", arguments: { title: "http bridge Main" } }),
      researchClient.callTool({ name: "opencode_session_create", arguments: { title: "http bridge Research" } }),
    ]);
    const sidMain = resMain.structuredContent?.sessionId;
    const sidResearch = resResearch.structuredContent?.sessionId;
    assert.ok(sidMain && sidResearch && sidMain !== sidResearch, `unexpected sessions: ${sidMain}, ${sidResearch}`);
    createdSessions.add(sidMain);
    createdSessions.add(sidResearch);

    const mainList = await mainClient.callTool({ name: "opencode_session_list", arguments: {} });
    const researchList = await researchClient.callTool({ name: "opencode_session_list", arguments: {} });
    assert.deepEqual((mainList.structuredContent?.data ?? []).map((s) => s.id).sort(), [sidMain]);
    assert.deepEqual((researchList.structuredContent?.data ?? []).map((s) => s.id).sort(), [sidResearch]);

    const state = JSON.parse(fs.readFileSync(path.join(tmp, "state.json"), "utf8"));
    assert.equal(state.version, 2);
    assert.ok(state.scopes.main.sessions[sidMain]);
    assert.equal(state.scopes.main.sessions[sidResearch], undefined);
    assert.ok(state.scopes.research.sessions[sidResearch]);
    assert.equal(state.scopes.research.sessions[sidMain], undefined);
    assert.ok(fs.statSync(path.join(tmp, "tasks")).isDirectory());
    assert.ok(fs.statSync(path.join(tmp, "tasks-research")).isDirectory());

    // Identity is fixed by the authenticated gateway entry, never tool arguments.
    assert.equal(
      await callBlocked(mainClient, "opencode_session_create", { title: "spoof", callerId: "research" }),
      true,
    );
    const stateAfterSpoof = JSON.parse(fs.readFileSync(path.join(tmp, "state.json"), "utf8"));
    assert.equal(Object.keys(stateAfterSpoof.scopes.research.sessions).length, 1);
    assert.equal(Object.keys(stateAfterSpoof.scopes.main.sessions).length, 1);

    // Cross-scope session operations reject generic ownership errors before OpenCode dispatch.
    assert.equal(await callBlocked(researchClient, "opencode_session_abort", { id: sidMain }), true);
    assert.equal(await callBlocked(mainClient, "opencode_session_abort", { id: sidResearch }), true);
    assert.equal(await callBlocked(researchClient, "opencode_reply", { sessionId: sidMain, prompt: "Nope" }), true);

    // Direct HTTP cannot reach hidden approval tools even if a raw MCP call is attempted.
    assert.equal(
      await callBlocked(mainClient, "opencode_session_permission", { id: sidMain, permissionID: "x", reply: "once" }),
      true,
    );
  } finally {
    for (const { client } of clients) {
      try { await client.close(); } catch { /* ignore */ }
    }
    for (const sid of createdSessions) await deleteSession(sid);
    try { process.kill(-gateway.pid, "SIGTERM"); } catch { /* ignore */ }
    await waitForExit(gateway, 1500);
    if (gateway.exitCode === null && gateway.signalCode === null) {
      try { process.kill(-gateway.pid, "SIGKILL"); } catch { /* ignore */ }
      await waitForExit(gateway, 1500);
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
