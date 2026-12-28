#!/usr/bin/env node
/**
 * Deterministic stdio guard for opencode-mcp@4.0.0.
 *
 * This is a transparent MCP JSON-RPC proxy. It does not implement coding tools;
 * it launches the pinned opencode-mcp package from its local node_modules and
 * enforces agent, project, session, model, approval-tool, resource/prompt and
 * failure-closed ownership rules around every tool call.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import readline from "node:readline";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

process.umask(0o077);

const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const ALLOWED_TOOLS = Object.freeze([
  "opencode_session_create",
  "opencode_session_list",
  "opencode_session_abort",
  "opencode_ask",
  "opencode_reply",
  "opencode_run",
  "opencode_fire",
  "opencode_check",
  "opencode_wait",
  "opencode_conversation",
  "opencode_review_changes",
  "opencode_job_get",
  "opencode_job_list",
  "opencode_job_cancel",
]);
const ALLOWED_TOOL_SET = new Set(ALLOWED_TOOLS);

// Exact argument surface of opencode-mcp@4.0.0 for the allowed tools.
const TOOL_ARG_KEYS = Object.freeze({
  opencode_ask: ["prompt", "title", "providerID", "modelID", "variant", "agent", "directory"],
  opencode_reply: ["sessionId", "prompt", "providerID", "modelID", "variant", "agent", "directory"],
  opencode_run: ["prompt", "sessionId", "title", "providerID", "modelID", "variant", "agent", "maxDurationSeconds", "directory"],
  opencode_fire: ["prompt", "sessionId", "title", "providerID", "modelID", "variant", "agent", "directory"],
  opencode_check: ["sessionId", "jobId", "messageId", "detailed", "directory"],
  opencode_wait: ["sessionId", "jobId", "messageId", "timeoutSeconds", "pollIntervalMs", "directory"],
  opencode_session_create: ["parentID", "title", "agent", "providerID", "modelID", "directory"],
  opencode_session_list: ["directory"],
  opencode_session_abort: ["id", "resume", "directory"],
  opencode_conversation: ["sessionId", "limit", "directory"],
  opencode_review_changes: ["sessionId", "messageID", "directory"],
  opencode_job_get: ["jobId"],
  opencode_job_list: ["limit"],
  opencode_job_cancel: ["jobId"],
});

const HIDDEN_SCHEMA_ARGS = Object.freeze([
  "agent",
  "providerID",
  "modelID",
  "variant",
  "parentID",
]);

const SESSION_CREATING_TOOLS = new Set([
  "opencode_session_create",
  "opencode_ask",
  "opencode_run",
  "opencode_fire",
]);
const PROMPT_TOOLS = new Set([
  "opencode_ask",
  "opencode_reply",
  "opencode_run",
  "opencode_fire",
]);
const SESSION_BOUND_TOOLS = new Set([
  "opencode_reply",
  "opencode_conversation",
  "opencode_review_changes",
  "opencode_session_abort",
]);

class GuardError extends Error {
  constructor(message, rpcCode = -32001, fatal = false) {
    super(message);
    this.name = "GuardError";
    this.rpcCode = rpcCode;
    this.fatal = fatal;
  }
}

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertProtectedFile(file, label, { privateFile = false } = {}) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    throw new GuardError(`Guard ${label} is missing`, -32003, true);
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new GuardError(`Guard ${label} must be a regular non-symlink file`, -32003, true);
  }
  if ((st.mode & 0o022) !== 0) {
    throw new GuardError(`Guard ${label} is writable by group/other`, -32003, true);
  }
  if (privateFile) {
    if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
      throw new GuardError(`Guard ${label} must be private to the guard user`, -32003, true);
    }
    if (st.nlink !== 1) {
      throw new GuardError(`Guard ${label} must not have hard links`, -32003, true);
    }
  }
}

function readJsonFile(file, label, opts = {}) {
  assertProtectedFile(file, label, opts);
  let text;
  try {
    const st = fs.statSync(file);
    if (st.size > 5 * 1024 * 1024) throw new Error("too large");
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new GuardError(`Guard ${label} could not be read`, -32003, true);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new GuardError(`Guard ${label} is not valid JSON`, -32003, true);
  }
}

function isNormalizedAbsoluteProject(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return false;
  if (/[\0\r\n]/.test(value) || value.includes("\\")) return false;
  if (!path.posix.isAbsolute(value)) return false;
  if (path.posix.normalize(value) !== value) return false;
  if (value === "/" || /(^|\/)\.\.(\/|$)/.test(value)) return false;
  return true;
}

function isWithin(child, parent) {
  const rel = path.posix.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.posix.isAbsolute(rel));
}

const ALLOWED_CONFIG_KEYS = new Set([
  "openCodeBaseUrl", "agent", "providerID", "modelID", "mcpVersion",
  "expectedAgentFile", "stateFile", "preflightTimeoutMs", "callers",
]);
const ALLOWED_CALLER_KEYS = new Set(["allowedProjects", "defaultProject", "taskStore"]);
const CALLER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FORBIDDEN_IDENTITY_ARGS = new Set(["caller", "callerId", "scope", "credential", "credentialId", "identity"]);
// Project-local OpenCode configuration and plugin roots are never allowed in an approved project.
const FORBIDDEN_PROJECT_NAMES = new Set([".opencode", ".claude", ".agents", "opencode.json", "opencode.jsonc"]);

function loadConfig(configPath, callerId) {
  const cfg = readJsonFile(configPath, "config");
  if (!isPlainObject(cfg)) throw new GuardError("Guard config must be an object", -32003, true);
  for (const key of Object.keys(cfg)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) throw new GuardError(`Guard config has unknown key ${key}`, -32003, true);
  }
  const url = new URL(cfg.openCodeBaseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new GuardError("Guard config openCodeBaseUrl is invalid", -32003, true);
  }
  const baseUrl = String(cfg.openCodeBaseUrl).replace(/\/+$/, "");
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new GuardError("Guard config openCodeBaseUrl must not include a path", -32003, true);
  }
  for (const key of ["agent", "providerID", "modelID", "mcpVersion"]) {
    if (typeof cfg[key] !== "string" || !cfg[key]) {
      throw new GuardError(`Guard config ${key} is required`, -32003, true);
    }
  }
  if (cfg.mcpVersion !== "4.0.0") {
    throw new GuardError("Guard config mcpVersion must be pinned to 4.0.0", -32003, true);
  }
  if (!Number.isInteger(cfg.preflightTimeoutMs) || cfg.preflightTimeoutMs < 100 || cfg.preflightTimeoutMs > 60000) {
    if (cfg.preflightTimeoutMs !== undefined) {
      throw new GuardError("Guard config preflightTimeoutMs is invalid", -32003, true);
    }
  }
  if (typeof cfg.expectedAgentFile !== "string" || !cfg.expectedAgentFile) {
    throw new GuardError("Guard config expectedAgentFile is required", -32003, true);
  }
  if (!isNormalizedAbsoluteProject(cfg.stateFile)) {
    throw new GuardError("Guard config stateFile must be an absolute normalized path", -32003, true);
  }
  if (!isPlainObject(cfg.callers) || Object.keys(cfg.callers).length === 0) {
    throw new GuardError("Guard config callers must be a non-empty object", -32003, true);
  }
  const callers = {};
  const taskStores = new Set();
  for (const [id, raw] of Object.entries(cfg.callers)) {
    if (!CALLER_ID_PATTERN.test(id)) throw new GuardError("Guard config has an invalid caller ID", -32003, true);
    if (!isPlainObject(raw)) throw new GuardError(`Guard caller ${id} policy must be an object`, -32003, true);
    for (const key of Object.keys(raw)) {
      if (!ALLOWED_CALLER_KEYS.has(key)) throw new GuardError(`Guard caller ${id} has unknown key ${key}`, -32003, true);
    }
    if (!Array.isArray(raw.allowedProjects) || raw.allowedProjects.length === 0) {
      throw new GuardError(`Guard caller ${id} allowedProjects must be a non-empty array`, -32003, true);
    }
    const allowedProjects = [];
    for (const project of raw.allowedProjects) {
      if (!isNormalizedAbsoluteProject(project)) {
        throw new GuardError(`Guard caller ${id} contains an invalid project path`, -32003, true);
      }
      if (!allowedProjects.includes(project)) allowedProjects.push(project);
    }
    let defaultProject = raw.defaultProject;
    if (defaultProject !== undefined && defaultProject !== null) {
      if (!allowedProjects.includes(defaultProject)) {
        throw new GuardError(`Guard caller ${id} defaultProject must be in allowedProjects`, -32003, true);
      }
    } else {
      defaultProject = undefined;
    }
    if (!isNormalizedAbsoluteProject(raw.taskStore)) {
      throw new GuardError(`Guard caller ${id} taskStore must be an absolute normalized path`, -32003, true);
    }
    if (allowedProjects.some((project) => isWithin(raw.taskStore, project))) {
      throw new GuardError(`Guard caller ${id} taskStore must not be inside an allowed project`, -32003, true);
    }
    if (isWithin(cfg.stateFile, raw.taskStore)) {
      throw new GuardError(`Guard caller ${id} taskStore must not contain the state file`, -32003, true);
    }
    if (taskStores.has(raw.taskStore)) {
      throw new GuardError("Guard caller taskStores must be distinct", -32003, true);
    }
    taskStores.add(raw.taskStore);
    callers[id] = { allowedProjects, defaultProject, taskStore: raw.taskStore };
  }
  if (Object.values(callers).some((policy) => policy.allowedProjects.some((project) => isWithin(cfg.stateFile, project)))) {
    throw new GuardError("Guard config stateFile must not be inside an allowed project", -32003, true);
  }
  if (typeof callerId !== "string" || !CALLER_ID_PATTERN.test(callerId) || !has(callers, callerId)) {
    throw new GuardError("Guard caller identity is missing or invalid", -32003, true);
  }
  const configDir = path.dirname(path.resolve(configPath));
  const expectedAgentPath = path.resolve(configDir, cfg.expectedAgentFile);
  return {
    rawPath: path.resolve(configPath),
    configDir,
    openCodeBaseUrl: baseUrl,
    callers,
    callerId,
    agent: cfg.agent,
    providerID: cfg.providerID,
    modelID: cfg.modelID,
    mcpVersion: cfg.mcpVersion,
    expectedAgentPath,
    stateFile: cfg.stateFile,
    preflightTimeoutMs: cfg.preflightTimeoutMs ?? 5000,
  };
}

function loadExpectedAgent(file, config) {
  const exp = readJsonFile(file, "expected agent");
  if (!isPlainObject(exp)) throw new GuardError("Expected agent file must be an object", -32003, true);
  if (exp.mode !== "primary") throw new GuardError("Expected agent mode must be primary", -32003, true);
  if (!isPlainObject(exp.model) || exp.model.providerID !== config.providerID || exp.model.id !== config.modelID) {
    throw new GuardError("Expected agent model does not match guard config", -32003, true);
  }
  if (typeof exp.system !== "string" || exp.system.length === 0) {
    throw new GuardError("Expected agent system prompt is missing", -32003, true);
  }
  if (!Array.isArray(exp.permissions) || exp.permissions.length === 0) {
    throw new GuardError("Expected agent permissions are missing", -32003, true);
  }
  for (const r of exp.permissions) {
    if (!isPlainObject(r) || typeof r.action !== "string" || typeof r.resource !== "string" || !["allow", "ask", "deny"].includes(r.effect)) {
      throw new GuardError("Expected agent permissions contain an invalid rule", -32003, true);
    }
  }
  return exp;
}

function ensurePrivateDir(dir, label) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (error) {
    if (error?.code !== "ENOENT") throw new GuardError(`Guard ${label} could not be inspected`, -32003, true);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      throw new GuardError(`Guard ${label} could not be created`, -32003, true);
    }
    st = fs.lstatSync(dir);
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new GuardError(`Guard ${label} must be a real directory`, -32003, true);
  }
  if (st.uid !== process.getuid()) {
    throw new GuardError(`Guard ${label} must be owned by the guard user`, -32003, true);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new GuardError(`Guard ${label} must not be accessible by group/other`, -32003, true);
  }
}

function validateScopeMaps(scope, allowedProjects, config) {
  if (!isPlainObject(scope.sessions) || !isPlainObject(scope.jobs)) {
    throw new GuardError("Guard state maps are invalid", -32003, true);
  }
  for (const [sid, entry] of Object.entries(scope.sessions)) {
    if (typeof sid !== "string" || sid.length === 0 || sid.length > 512) {
      throw new GuardError("Guard state contains an invalid session ID", -32003, true);
    }
    if (!isPlainObject(entry)) throw new GuardError("Guard state session entry is invalid", -32003, true);
    const entryKeys = Object.keys(entry).sort().join(",");
    if (entryKeys !== "agent,createdAt,directory,modelID,providerID") {
      throw new GuardError("Guard state session entry has invalid fields", -32003, true);
    }
    if (!allowedProjects.includes(entry.directory)) {
      throw new GuardError("Guard state references a non-approved project for its caller", -32003, true);
    }
    if (entry.agent !== config.agent || entry.providerID !== config.providerID || entry.modelID !== config.modelID) {
      throw new GuardError("Guard state session does not match configured agent/model", -32003, true);
    }
    if (typeof entry.createdAt !== "string" || !Number.isFinite(Date.parse(entry.createdAt))) {
      throw new GuardError("Guard state session timestamp is invalid", -32003, true);
    }
  }
  for (const [jobId, entry] of Object.entries(scope.jobs)) {
    if (typeof jobId !== "string" || jobId.length === 0 || jobId.length > 512) {
      throw new GuardError("Guard state contains an invalid job ID", -32003, true);
    }
    if (!isPlainObject(entry)) throw new GuardError("Guard state job entry is invalid", -32003, true);
    const entryKeys = Object.keys(entry).sort().join(",");
    if (entryKeys !== "createdAt,sessionId") {
      throw new GuardError("Guard state job entry has invalid fields", -32003, true);
    }
    if (typeof entry.sessionId !== "string" || !has(scope.sessions, entry.sessionId)) {
      throw new GuardError("Guard state job references an unowned session", -32003, true);
    }
    if (typeof entry.createdAt !== "string" || !Number.isFinite(Date.parse(entry.createdAt))) {
      throw new GuardError("Guard state job timestamp is invalid", -32003, true);
    }
  }
}

function validateV1StateObject(state, config) {
  if (!isPlainObject(state)) throw new GuardError("Guard state is not an object", -32003, true);
  const keys = Object.keys(state).sort().join(",");
  if (keys !== "jobs,sessions,version" || state.version !== 1) {
    throw new GuardError("Guard v1 state has invalid structure", -32003, true);
  }
  if (!has(config.callers, "main")) {
    throw new GuardError("Guard v1 state requires a configured main caller", -32003, true);
  }
  validateScopeMaps(state, config.callers.main.allowedProjects, config);
}

function validateStateObject(state, config) {
  if (!isPlainObject(state)) throw new GuardError("Guard state is not an object", -32003, true);
  const keys = Object.keys(state).sort().join(",");
  if (keys !== "scopes,version" || state.version !== 2) {
    throw new GuardError("Guard state has invalid structure or version", -32003, true);
  }
  if (!isPlainObject(state.scopes)) throw new GuardError("Guard state scopes map is invalid", -32003, true);
  const expectedCallers = Object.keys(config.callers).sort().join(",");
  const actualCallers = Object.keys(state.scopes).sort().join(",");
  if (actualCallers !== expectedCallers) {
    throw new GuardError("Guard state scopes do not match configured callers", -32003, true);
  }
  for (const [callerId, scope] of Object.entries(state.scopes)) {
    if (!isPlainObject(scope)) throw new GuardError(`Guard state scope ${callerId} is invalid`, -32003, true);
    const scopeKeys = Object.keys(scope).sort().join(",");
    if (scopeKeys !== "jobs,sessions") {
      throw new GuardError(`Guard state scope ${callerId} has invalid fields`, -32003, true);
    }
    validateScopeMaps(scope, config.callers[callerId].allowedProjects, config);
  }
}

function emptyStateForConfig(config) {
  const scopes = {};
  for (const callerId of Object.keys(config.callers).sort()) {
    scopes[callerId] = { sessions: {}, jobs: {} };
  }
  return { version: 2, scopes };
}

function migrateV1State(state, config) {
  validateV1StateObject(state, config);
  const migrated = emptyStateForConfig(config);
  migrated.scopes.main.sessions = structuredClone(state.sessions);
  migrated.scopes.main.jobs = structuredClone(state.jobs);
  validateStateObject(migrated, config);
  return migrated;
}

function readStateIfExists(config) {
  let st;
  try {
    st = fs.lstatSync(config.stateFile);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new GuardError("Guard state file could not be inspected", -32003, true);
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new GuardError("Guard state must be a regular non-symlink file", -32003, true);
  }
  if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0 || st.nlink !== 1) {
    throw new GuardError("Guard state file is not private", -32003, true);
  }
  if (st.size > 2 * 1024 * 1024) throw new GuardError("Guard state file is too large", -32003, true);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(config.stateFile, "utf8"));
  } catch {
    throw new GuardError("Guard state file is invalid JSON", -32003, true);
  }
  if (isPlainObject(parsed) && parsed.version === 1) {
    throw new GuardError("Guard v1 state requires migration during startup", -32003, true);
  }
  validateStateObject(parsed, config);
  return parsed;
}

function withStateLock(config, fn) {
  const lockPath = `${config.stateFile}.lock`;
  const deadline = Date.now() + 5000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, time: Date.now() }) + "\n");
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw new GuardError("Guard state lock could not be acquired", -32003, true);
      }
      let st;
      try {
        st = fs.lstatSync(lockPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new GuardError("Guard state lock is invalid", -32003, true);
      }
      if (Date.now() - st.mtimeMs > 15000) {
        try { fs.unlinkSync(lockPath); } catch { /* retry */ }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new GuardError("Guard state lock timeout", -32003, true);
      }
      Atomics.wait(sleeper, 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

function replaceStateContents(target, source) {
  target.version = source.version;
  target.scopes = structuredClone(source.scopes);
}

function loadState(config, expectedAgent) {
  const stateDir = path.dirname(config.stateFile);
  ensurePrivateDir(stateDir, "state directory");
  for (const [callerId, policy] of Object.entries(config.callers)) {
    ensurePrivateDir(policy.taskStore, `task store for ${callerId}`);
  }
  return withStateLock(config, () => {
    let st = null;
    try {
      st = fs.lstatSync(config.stateFile);
    } catch (error) {
      if (error?.code !== "ENOENT") throw new GuardError("Guard state file could not be inspected", -32003, true);
    }
    if (!st) {
      const state = emptyStateForConfig(config);
      validateStateObject(state, config);
      saveState(config, state, expectedAgent);
      return state;
    }
    let raw;
    try {
      raw = readStateRaw(config);
    } catch {
      throw new GuardError("Guard state file could not be read", -32003, true);
    }
    if (isPlainObject(raw) && raw.version === 1) {
      const migrated = migrateV1State(raw, config);
      saveState(config, migrated, expectedAgent);
      return migrated;
    }
    validateStateObject(raw, config);
    return raw;
  });
}

function readStateRaw(config) {
  const st = fs.lstatSync(config.stateFile);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error("state is not regular");
  if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0 || st.nlink !== 1) throw new Error("state is not private");
  if (st.size > 2 * 1024 * 1024) throw new Error("state is too large");
  return JSON.parse(fs.readFileSync(config.stateFile, "utf8"));
}

function saveState(config, state, expectedAgent) {
  validateStateObject(state, config);
  const dir = path.dirname(config.stateFile);
  const tmp = path.join(dir, `.state-${process.pid}-${crypto.randomBytes(8).toString("hex")}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(state, null, 2) + "\n");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, config.stateFile);
    const after = fs.lstatSync(config.stateFile);
    if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1 || (after.mode & 0o077) !== 0) {
      throw new Error("unsafe state after rename");
    }
  } catch {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new GuardError("Guard state persistence failed", -32003, true);
  }
}

function guardPackagePath() {
  return path.join(__dirname, "node_modules", "opencode-mcp");
}

function verifyRuntime(config) {
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
  if (!Number.isInteger(nodeMajor) || nodeMajor < 22) {
    throw new GuardError("Guard requires Node.js >=22", -32003, true);
  }
  const dirSt = fs.lstatSync(__dirname);
  if (!dirSt.isDirectory() || dirSt.isSymbolicLink() || (dirSt.mode & 0o022) !== 0) {
    throw new GuardError("Guard directory is not protected from group/other writes", -32003, true);
  }
  assertProtectedFile(__filename, "script");
  assertProtectedFile(path.join(__dirname, "package.json"), "package manifest");
  const childDir = guardPackagePath();
  const childEntry = path.join(childDir, "dist", "index.js");
  const childPkgPath = path.join(childDir, "package.json");
  assertProtectedFile(childEntry, "pinned opencode-mcp entry");
  assertProtectedFile(childPkgPath, "pinned opencode-mcp manifest");
  const childPkg = JSON.parse(fs.readFileSync(childPkgPath, "utf8"));
  if (childPkg.name !== "opencode-mcp" || childPkg.version !== config.mcpVersion) {
    throw new GuardError("Guard child package version mismatch", -32003, true);
  }
  return childEntry;
}

function formatSessionList(sessions) {
  if (!Array.isArray(sessions) || sessions.length === 0) return "No sessions found.";
  return sessions
    .map((s) => {
      const id = s?.id ?? "?";
      const title = s?.title ?? "(untitled)";
      const parentID = s?.parentID ? ` (child of ${s.parentID})` : "";
      const created = typeof s?.time?.created === "number" ? ` created ${new Date(s.time.created).toISOString()}` : "";
      const outcome = typeof s?.outcome === "string" ? ` [${s.outcome}]` : "";
      return `- ${title} [${id}]${parentID}${outcome}${created}`;
    })
    .join("\n");
}

function unwrapEnvelope(body) {
  if (isPlainObject(body) && has(body, "data")) {
    const keys = Object.keys(body);
    if (keys.every((k) => k === "data" || k === "location" || k === "cursor")) {
      return body.data;
    }
  }
  return body;
}

function stableJson(value) {
  return JSON.stringify(value);
}

function makeGuard(config, expectedAgent, state, password) {
  const basicAuth = "Basic " + Buffer.from(`opencode:${password}`, "utf8").toString("base64");
  const policy = config.callers[config.callerId];

  function activeScope() {
    const scope = state.scopes[config.callerId];
    if (!isPlainObject(scope) || !isPlainObject(scope.sessions) || !isPlainObject(scope.jobs)) {
      throw new GuardError("Guard: active caller scope is invalid", -32003, true);
    }
    return scope;
  }

  async function openCodeGet(pathname, directory) {
    const headers = { Accept: "application/json", Authorization: basicAuth };
    if (directory) headers["x-opencode-directory"] = directory;
    let res;
    try {
      res = await fetch(config.openCodeBaseUrl + pathname, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(config.preflightTimeoutMs),
      });
    } catch {
      throw new GuardError("OpenCode preflight request failed");
    }
    if (!res.ok) {
      throw new GuardError(`OpenCode preflight rejected the request (${res.status})`);
    }
    let body;
    try {
      body = await res.json();
    } catch {
      throw new GuardError("OpenCode preflight returned invalid JSON");
    }
    return unwrapEnvelope(body);
  }

  function assertProjectSymlinkFree(directory) {
    let rootStat;
    try {
      rootStat = fs.lstatSync(directory);
    } catch {
      throw new GuardError("Guard: approved project directory is not readable by the guard");
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new GuardError("Guard: approved project directory is not a real directory");
    }
    let real;
    try {
      real = fs.realpathSync(directory);
    } catch {
      throw new GuardError("Guard: approved project directory could not be resolved");
    }
    if (real !== directory) {
      throw new GuardError("Guard: approved project path is not canonical");
    }
    let budget = 100000;
    const stack = [directory];
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        throw new GuardError("Guard: approved project directory could not be scanned");
      }
      for (const entry of entries) {
        if (--budget < 0) {
          throw new GuardError("Guard: approved project contains too many files to validate");
        }
        const full = path.join(dir, entry.name);
        let st;
        try {
          st = fs.lstatSync(full);
        } catch {
          throw new GuardError("Guard: approved project entry could not be inspected");
        }
        if (st.isSymbolicLink()) {
          throw new GuardError("Guard: approved project contains a symbolic link");
        }
        if (FORBIDDEN_PROJECT_NAMES.has(entry.name)) {
          throw new GuardError("Guard: approved project contains project-local configuration or plugin paths");
        }
        if (st.isDirectory()) {
          stack.push(full);
        } else if (!st.isFile()) {
          throw new GuardError("Guard: approved project contains an unsupported special file");
        } else if (st.nlink !== 1) {
          throw new GuardError("Guard: approved project contains a hard link");
        }
      }
    }
  }

  async function assertNoSavedPermissions(directory) {
    const saved = await openCodeGet("/api/permission/saved", directory);
    if (!Array.isArray(saved)) {
      throw new GuardError("Guard: invalid saved permission response", -32003, true);
    }
    if (saved.length > 0) {
      throw new GuardError("Guard: project has saved permission approvals; clear them before continuing");
    }
  }

  async function validateEffectiveAgent(directory) {
    assertProjectSymlinkFree(directory);
    const agent = await openCodeGet(`/api/agent/${encodeURIComponent(config.agent)}`, directory);
    if (!isPlainObject(agent)) throw new GuardError("Guard: invalid effective agent response");
    if (agent.mode !== expectedAgent.mode) throw new GuardError("Guard: effective agent mode mismatch");
    if (!isPlainObject(agent.model) || agent.model.providerID !== config.providerID || agent.model.id !== config.modelID) {
      throw new GuardError("Guard: effective agent model mismatch");
    }
    if (agent.system !== expectedAgent.system) throw new GuardError("Guard: effective agent system mismatch");
    if (stableJson(agent.permissions) !== stableJson(expectedAgent.permissions)) {
      throw new GuardError("Guard: effective agent permissions differ from the protected baseline");
    }
    await assertNoSavedPermissions(directory);
    return agent;
  }

  async function validateSessionMetadata(sessionId, directory) {
    const session = await openCodeGet(`/api/session/${encodeURIComponent(sessionId)}`, directory);
    if (!isPlainObject(session) || session.id !== sessionId) throw new GuardError("Guard: invalid session metadata");
    if (session.agent !== config.agent) throw new GuardError("Guard: session agent is not claw");
    if (session.location?.directory !== directory) throw new GuardError("Guard: session location mismatch");
    if (!isPlainObject(session.model) || session.model.providerID !== config.providerID || session.model.id !== config.modelID) {
      throw new GuardError("Guard: session model mismatch");
    }
    if (session.parentID) throw new GuardError("Guard: child/parent sessions are not allowed");
    if (Array.isArray(session.permissions) && session.permissions.length > 0) {
      throw new GuardError("Guard: session has unexpected custom permissions");
    }
    return session;
  }

  function assertArgKeys(name, args) {
    const allowed = TOOL_ARG_KEYS[name];
    if (!Array.isArray(allowed)) throw new GuardError(`Guard: unknown tool ${name}`, -32601);
    for (const key of Object.keys(args)) {
      if (!allowed.includes(key)) throw new GuardError(`Guard: argument "${key}" is not permitted for ${name}`);
    }
  }

  function assertApprovedDirectory(value) {
    if (typeof value !== "string" || !value) throw new GuardError("Guard: an approved project directory is required");
    if (/[\0\r\n]/.test(value) || value.includes("\\") || !path.posix.isAbsolute(value) || path.posix.normalize(value) !== value) {
      throw new GuardError("Guard: project directory must be a normalized absolute POSIX path");
    }
    if (!policy.allowedProjects.includes(value)) throw new GuardError("Guard: project directory is not approved");
    return value;
  }

  function selectNewSessionDirectory(args) {
    if (args.directory !== undefined) return assertApprovedDirectory(args.directory);
    if (policy.defaultProject) return policy.defaultProject;
    throw new GuardError("Guard: approved project directory is required");
  }

  function enforceAgentArg(args) {
    if (args.agent !== undefined && args.agent !== config.agent) {
      throw new GuardError("Guard: only the claw agent is allowed");
    }
    args.agent = config.agent;
  }

  function enforceNewSessionModel(args) {
    if (args.variant !== undefined) throw new GuardError("Guard: model variants are not allowed");
    if (args.providerID !== undefined && args.providerID !== config.providerID) {
      throw new GuardError("Guard: provider override is not allowed");
    }
    if (args.modelID !== undefined && args.modelID !== config.modelID) {
      throw new GuardError("Guard: model override is not allowed");
    }
    args.providerID = config.providerID;
    args.modelID = config.modelID;
    delete args.variant;
  }

  function rejectModelArgs(args) {
    if (args.providerID !== undefined || args.modelID !== undefined || args.variant !== undefined) {
      throw new GuardError("Guard: model overrides are not allowed for existing sessions");
    }
  }

  function registeredSession(sid, label = "sessionId") {
    if (typeof sid !== "string" || !sid) throw new GuardError(`Guard: ${label} is required`);
    const scope = activeScope();
    if (!has(scope.sessions, sid)) throw new GuardError("Guard: session is not owned by this caller");
    return scope.sessions[sid];
  }

  function bindSessionDirectory(args, entry) {
    if (args.directory !== undefined && args.directory !== entry.directory) {
      throw new GuardError("Guard: directory does not match the owned session");
    }
    args.directory = entry.directory;
  }

  async function assertAllowedDirectoryStillValid(dir) {
    assertApprovedDirectory(dir);
  }

  function assertRegisteredJob(jobId) {
    if (typeof jobId !== "string" || !jobId) throw new GuardError("Guard: jobId is required");
    const scope = activeScope();
    if (!has(scope.jobs, jobId)) throw new GuardError("Guard: job is not owned by this caller");
    return scope.jobs[jobId];
  }

  function refreshState() {
    const disk = readStateIfExists(config);
    if (!disk) throw new GuardError("Guard state file disappeared", -32003, true);
    replaceStateContents(state, disk);
  }

  function mutateState(mutator) {
    return withStateLock(config, () => {
      const disk = readStateIfExists(config);
      if (!disk) throw new GuardError("Guard state file disappeared", -32003, true);
      const changed = mutator(disk);
      if (changed) saveState(config, disk, expectedAgent);
      replaceStateContents(state, disk);
      return changed;
    });
  }

  function addJobToState(target, jobId, sessionId) {
    if (typeof jobId !== "string" || !jobId) throw new GuardError("Guard: tool result did not include a jobId");
    const existing = target.jobs[jobId];
    if (existing) {
      if (existing.sessionId !== sessionId) throw new GuardError("Guard: job ownership conflict", -32003, true);
      return false;
    }
    target.jobs[jobId] = { sessionId, createdAt: new Date().toISOString() };
    return true;
  }

  function addSessionToState(target, sid, directory) {
    if (typeof sid !== "string" || !sid) throw new GuardError("Guard: tool result did not include a sessionId");
    const existing = target.sessions[sid];
    const expected = {
      directory,
      agent: config.agent,
      providerID: config.providerID,
      modelID: config.modelID,
    };
    if (existing) {
      if (
        existing.directory !== expected.directory ||
        existing.agent !== expected.agent ||
        existing.providerID !== expected.providerID ||
        existing.modelID !== expected.modelID
      ) {
        throw new GuardError("Guard: session ownership conflict", -32003, true);
      }
      return false;
    }
    target.sessions[sid] = { ...expected, createdAt: new Date().toISOString() };
    return true;
  }

  async function prepareToolCall(name, rawArgs) {
    if (!ALLOWED_TOOLS.includes(name)) {
      throw new GuardError(`Guard: tool "${name}" is not allowed`, -32601);
    }
    if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
      throw new GuardError("Guard: tool arguments must be an object", -32602);
    }
    refreshState();
    const args = structuredClone(rawArgs ?? {});
    for (const key of Object.keys(args)) {
      if (FORBIDDEN_IDENTITY_ARGS.has(key)) {
        throw new GuardError("Guard: caller identity must not be supplied in tool arguments");
      }
    }
    assertArgKeys(name, args);
    const meta = {
      kind: "tool",
      tool: name,
      isNewSession: false,
      targetSessionId: null,
      directory: null,
    };

    if (name === "opencode_session_create") {
      if (has(args, "parentID") && args.parentID !== undefined && args.parentID !== null) {
        throw new GuardError("Guard: parentID is not allowed");
      }
      delete args.parentID;
      const dir = selectNewSessionDirectory(args);
      enforceAgentArg(args);
      enforceNewSessionModel(args);
      args.directory = dir;
      await validateEffectiveAgent(dir);
      meta.isNewSession = true;
      meta.directory = dir;
      return { args, meta };
    }

    if (name === "opencode_ask") {
      const dir = selectNewSessionDirectory(args);
      enforceAgentArg(args);
      enforceNewSessionModel(args);
      args.directory = dir;
      await validateEffectiveAgent(dir);
      meta.isNewSession = true;
      meta.directory = dir;
      return { args, meta };
    }

    if (name === "opencode_run" || name === "opencode_fire") {
      if (has(args, "sessionId") && args.sessionId !== undefined && args.sessionId !== null && args.sessionId !== "") {
        if (typeof args.sessionId !== "string") throw new GuardError("Guard: sessionId must be a string");
        const entry = registeredSession(args.sessionId);
        await assertAllowedDirectoryStillValid(entry.directory);
        bindSessionDirectory(args, entry);
        rejectModelArgs(args);
        enforceAgentArg(args);
        await Promise.all([
          validateEffectiveAgent(entry.directory),
          validateSessionMetadata(args.sessionId, entry.directory),
        ]);
        meta.targetSessionId = args.sessionId;
        meta.directory = entry.directory;
        return { args, meta };
      }
      delete args.sessionId;
      const dir = selectNewSessionDirectory(args);
      enforceAgentArg(args);
      enforceNewSessionModel(args);
      args.directory = dir;
      await validateEffectiveAgent(dir);
      meta.isNewSession = true;
      meta.directory = dir;
      return { args, meta };
    }

    if (name === "opencode_reply") {
      if (typeof args.sessionId !== "string") throw new GuardError("Guard: sessionId is required");
      const entry = registeredSession(args.sessionId);
      await assertAllowedDirectoryStillValid(entry.directory);
      bindSessionDirectory(args, entry);
      rejectModelArgs(args);
      enforceAgentArg(args);
      await Promise.all([
        validateEffectiveAgent(entry.directory),
        validateSessionMetadata(args.sessionId, entry.directory),
      ]);
      meta.targetSessionId = args.sessionId;
      meta.directory = entry.directory;
      return { args, meta };
    }

    if (name === "opencode_session_abort") {
      if (typeof args.id !== "string") throw new GuardError("Guard: id is required");
      const entry = registeredSession(args.id, "id");
      await assertAllowedDirectoryStillValid(entry.directory);
      bindSessionDirectory(args, entry);
      if (args.resume !== undefined && args.resume !== "true" && args.resume !== "false") {
        throw new GuardError("Guard: resume must be the string \"true\" or \"false\"");
      }
      await validateSessionMetadata(args.id, entry.directory);
      meta.targetSessionId = args.id;
      meta.directory = entry.directory;
      return { args, meta };
    }

    if (name === "opencode_conversation" || name === "opencode_review_changes") {
      if (typeof args.sessionId !== "string") throw new GuardError("Guard: sessionId is required");
      const entry = registeredSession(args.sessionId);
      await assertAllowedDirectoryStillValid(entry.directory);
      bindSessionDirectory(args, entry);
      await validateSessionMetadata(args.sessionId, entry.directory);
      meta.targetSessionId = args.sessionId;
      meta.directory = entry.directory;
      return { args, meta };
    }

    if (name === "opencode_check" || name === "opencode_wait") {
      let jobEntry;
      if (args.jobId !== undefined) {
        jobEntry = assertRegisteredJob(args.jobId);
        if (args.sessionId !== undefined && args.sessionId !== jobEntry.sessionId) {
          throw new GuardError("Guard: sessionId does not match the owned job");
        }
      }
      const sid = args.sessionId ?? jobEntry?.sessionId;
      if (typeof sid !== "string" || !sid) throw new GuardError("Guard: sessionId or jobId is required");
      const entry = registeredSession(sid);
      if (jobEntry && jobEntry.sessionId !== sid) throw new GuardError("Guard: job/session mismatch");
      await assertAllowedDirectoryStillValid(entry.directory);
      bindSessionDirectory(args, entry);
      await validateSessionMetadata(sid, entry.directory);
      meta.targetSessionId = sid;
      meta.directory = entry.directory;
      return { args, meta };
    }

    if (name === "opencode_session_list") {
      if (args.directory !== undefined) {
        args.directory = assertApprovedDirectory(args.directory);
      } else if (policy.defaultProject) {
        args.directory = policy.defaultProject;
      } else {
        args.directory = policy.allowedProjects[0];
      }
      meta.kind = "session_list";
      meta.directory = args.directory;
      return { args, meta };
    }

    if (name === "opencode_job_get" || name === "opencode_job_cancel") {
      assertRegisteredJob(args.jobId);
      meta.kind = "job";
      return { args, meta };
    }

    if (name === "opencode_job_list") {
      meta.kind = "job_list";
      return { args, meta };
    }

    throw new GuardError(`Guard: tool "${name}" is not implemented`, -32601);
  }

  function filterTools(result) {
    if (!isPlainObject(result) || !Array.isArray(result.tools)) {
      throw new GuardError("Guard: invalid tools/list response", -32003, true);
    }
    const found = new Map();
    for (const tool of result.tools) {
      if (isPlainObject(tool) && ALLOWED_TOOL_SET.has(tool.name)) found.set(tool.name, structuredClone(tool));
    }
    for (const name of ALLOWED_TOOLS) {
      if (!found.has(name)) throw new GuardError(`Guard: required tool ${name} missing from catalog`, -32003, true);
    }
    const tools = [];
    for (const name of ALLOWED_TOOLS) {
      const tool = found.get(name);
      if (isPlainObject(tool.inputSchema)) {
        const schema = tool.inputSchema;
        if (isPlainObject(schema.properties)) {
          for (const hidden of HIDDEN_SCHEMA_ARGS) delete schema.properties[hidden];
          const dirProp = schema.properties.directory;
          if (dirProp && typeof dirProp === "object" && !Array.isArray(dirProp)) {
            schema.properties.directory = {
              ...dirProp,
              enum: [...policy.allowedProjects],
              description: "Approved project directory. Only guard-approved absolute paths are accepted.",
            };
          }
        }
        if (Array.isArray(schema.required)) {
          schema.required = schema.required.filter((r) => typeof r === "string" && schema.properties && has(schema.properties, r));
        }
        schema.additionalProperties = false;
      }
      tools.push(tool);
    }
    result.tools = tools;
    return result;
  }

  function sanitizeServerCapabilities(result) {
    if (!isPlainObject(result)) return result;
    if (isPlainObject(result.capabilities)) {
      delete result.capabilities.resources;
      delete result.capabilities.prompts;
      delete result.capabilities.tasks;
      if (isPlainObject(result.capabilities.extensions)) {
        for (const key of Object.keys(result.capabilities.extensions)) {
          if (key === TASKS_EXTENSION || key === "io.modelcontextprotocol/tasks") {
            delete result.capabilities.extensions[key];
          }
        }
        if (Object.keys(result.capabilities.extensions).length === 0) delete result.capabilities.extensions;
      }
    }
    if (typeof result.instructions === "string") {
      result.instructions =
        "Restricted OpenCode delegation through opencode-mcp-guard. " +
        `Only the claw agent and approved projects (${policy.allowedProjects.join(", ")}) are allowed. ` +
        "File edits and other asked actions require human approval through the OpenCode CLI using once or reject; " +
        "saved approvals are rejected. Tasks may pause with input_required. " +
        "Do not attempt shell, subagent, web, MCP, or external-directory access.";
    }
    return result;
  }

  async function handleToolResult(meta, result) {
    if (!isPlainObject(result)) {
      if (meta.tool === "opencode_session_list" || meta.tool === "opencode_job_list") {
        throw new GuardError("Guard: invalid tool result envelope", -32003, true);
      }
      return result;
    }
    const tool = meta.tool;
    const sc = result.structuredContent;
    if (tool === "opencode_session_list") {
      if (result.isError) return result;
      refreshState();
      if (!isPlainObject(sc) || !Array.isArray(sc.data)) {
        throw new GuardError("Guard: session list response was not a guarded list", -32003, true);
      }
      const scope = activeScope();
      const filtered = sc.data.filter((s) => isPlainObject(s) && typeof s.id === "string" && has(scope.sessions, s.id));
      const text = formatSessionList(filtered);
      result.content = [{ type: "text", text }];
      sc.data = filtered;
      sc.text = text;
      sc.isError = false;
      return result;
    }
    if (tool === "opencode_job_list") {
      if (result.isError) return result;
      refreshState();
      if (!isPlainObject(sc) || !Array.isArray(sc.data)) {
        throw new GuardError("Guard: job list response was not a guarded list", -32003, true);
      }
      const scope = activeScope();
      const filtered = sc.data.filter((j) => {
        if (!isPlainObject(j) || typeof j.jobId !== "string") return false;
        const owned = scope.jobs[j.jobId];
        if (!owned) return false;
        if (typeof j.sessionId === "string" && j.sessionId !== owned.sessionId) return false;
        return true;
      });
      const text = JSON.stringify(filtered, null, 2);
      result.content = [{ type: "text", text }];
      sc.data = filtered;
      sc.text = text;
      sc.isError = false;
      return result;
    }

    if (!SESSION_CREATING_TOOLS.has(tool) && !SESSION_BOUND_TOOLS.has(tool)) return result;

    // Session creation / prompt-bearing response processing.
    const sid = isPlainObject(sc) && typeof sc.sessionId === "string" && sc.sessionId ? sc.sessionId : undefined;

    if (meta.isNewSession) {
      if (!sid) {
        if (result.isError) return result;
        throw new GuardError(`Guard: ${tool} returned no guarded session ID`, -32003, true);
      }
      if (!policy.allowedProjects.includes(meta.directory)) {
        throw new GuardError("Guard: session directory is not approved", -32003, true);
      }
      if ((tool === "opencode_run" || tool === "opencode_fire") && !result.isError) {
        if (!isPlainObject(sc) || typeof sc.jobId !== "string" || !sc.jobId) {
          throw new GuardError("Guard: async result did not include an owned jobId", -32003, true);
        }
      }
      let valid = false;
      try {
        await validateSessionMetadata(sid, meta.directory);
        valid = true;
      } catch (error) {
        if (result.isError) return result;
        throw error instanceof GuardError ? error : new GuardError("Guard: created session failed metadata validation");
      }
      if (valid) {
        mutateState((disk) => {
          const scope = disk.scopes[config.callerId];
          let changed = addSessionToState(scope, sid, meta.directory);
          if (isPlainObject(sc) && typeof sc.jobId === "string" && sc.jobId) {
            changed = addJobToState(scope, sc.jobId, sid) || changed;
          }
          return changed;
        });
      }
      return result;
    }

    if (meta.targetSessionId) {
      if (sid !== undefined && sid !== meta.targetSessionId) {
        throw new GuardError("Guard: tool result session does not match the owned session");
      }
      if ((tool === "opencode_run" || tool === "opencode_fire") && !result.isError) {
        if (!isPlainObject(sc) || typeof sc.jobId !== "string" || !sc.jobId) {
          throw new GuardError("Guard: async result did not include an owned jobId", -32003, true);
        }
      }
      if (isPlainObject(sc) && typeof sc.jobId === "string" && sc.jobId) {
        mutateState((disk) => addJobToState(disk.scopes[config.callerId], sc.jobId, meta.targetSessionId));
      }
      return result;
    }
    return result;
  }

  function pendingResponse(meta, msg) {
    if (msg.error) return msg;
    if (meta.kind === "initialize" || meta.kind === "discover") {
      if (isPlainObject(msg.result)) sanitizeServerCapabilities(msg.result);
      return msg;
    }
    if (meta.kind === "list") {
      msg.result = filterTools(msg.result);
      return msg;
    }
    if (meta.kind === "tool" || meta.kind === "session_list" || meta.kind === "job" || meta.kind === "job_list") {
      return handleToolResult(meta, msg.result).then((result) => {
        msg.result = result;
        return msg;
      });
    }
    return msg;
  }

  return {
    config,
    prepareToolCall,
    pendingResponse,
  };
}

function parseConfigArg(argv) {
  let configPath = path.join(__dirname, "config.json");
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config") {
      if (!argv[i + 1]) throw new GuardError("--config requires a path", -32003, true);
      configPath = argv[++i];
    } else {
      throw new GuardError(`Unknown argument: ${argv[i]}`, -32003, true);
    }
  }
  return path.resolve(configPath);
}

function main() {
  const configPath = parseConfigArg(process.argv.slice(2));
  const callerId = process.env.OPENCODE_GUARD_CALLER_ID;
  const config = loadConfig(configPath, callerId);
  const expectedAgent = loadExpectedAgent(config.expectedAgentPath, config);
  const childEntry = verifyRuntime(config);
  const password = process.env.OPENCODE_SERVER_PASSWORD;
  if (typeof password !== "string" || password.length === 0) {
    throw new GuardError("OPENCODE_SERVER_PASSWORD must be supplied to the guard", -32003, true);
  }
  const state = loadState(config, expectedAgent);
  const guard = makeGuard(config, expectedAgent, state, password);

  const childEnv = {
    PATH: process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: process.env.HOME ?? "/home/node",
    LANG: process.env.LANG ?? "C.UTF-8",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    OPENCODE_BASE_URL: config.openCodeBaseUrl,
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_TOOL_PROFILE: "essential",
    OPENCODE_DEFAULT_PROVIDER: config.providerID,
    OPENCODE_DEFAULT_MODEL: config.modelID,
    OPENCODE_TASK_STORE: config.callers[config.callerId].taskStore,
    OPENCODE_AUTO_SERVE: "false",
  };

  const child = spawn(process.execPath, [childEntry], {
    cwd: __dirname,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let shuttingDown = false;
  let childExited = false;
  const pending = new Map();

  function sendToClient(message) {
    if (shuttingDown || !process.stdout.writable) return;
    try {
      process.stdout.write(JSON.stringify(message) + "\n");
    } catch {
      shutdown(1);
    }
  }

  function sendError(id, rpcCode, message) {
    if (id === undefined) return;
    sendToClient({ jsonrpc: "2.0", id, error: { code: rpcCode, message } });
  }

  function shutdown(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (!childExited) child.kill("SIGTERM");
    } catch { /* ignore */ }
    setTimeout(() => process.exit(code), 75);
  }

  function failPending(message) {
    for (const [key, meta] of pending) {
      sendError(meta.id, -32003, message);
      pending.delete(key);
    }
  }

  child.on("error", () => {
    failPending("Guard: opencode-mcp child failed to start");
    shutdown(1);
  });
  child.on("exit", (code, signal) => {
    childExited = true;
    if (!shuttingDown) {
      failPending("Guard: opencode-mcp child exited unexpectedly");
      process.stderr.write(`opencode-mcp-guard: child exited (${code ?? signal ?? "unknown"})\n`);
      shutdown(1);
    }
  });
  child.stderr.on("data", (chunk) => {
    if (!shuttingDown) process.stderr.write(chunk);
  });

  const childOut = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  childOut.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      failPending("Guard: opencode-mcp produced invalid JSON");
      shutdown(1);
      return;
    }
    if (!isPlainObject(msg)) {
      failPending("Guard: opencode-mcp produced an invalid message");
      shutdown(1);
      return;
    }
    if (msg.id !== undefined && pending.has(JSON.stringify(msg.id))) {
      const key = JSON.stringify(msg.id);
      const meta = pending.get(key);
      pending.delete(key);
      Promise.resolve()
        .then(() => guard.pendingResponse(meta, msg))
        .then((out) => {
          if (out !== undefined) sendToClient(out);
        })
        .catch((error) => {
          if (error instanceof GuardError) {
            sendError(meta.id, error.rpcCode, error.message);
            if (error.fatal) shutdown(1);
          } else {
            sendError(meta.id, -32603, "Guard: internal processing failure");
            shutdown(1);
          }
        });
      return;
    }
    if (msg.method !== undefined) {
      if (msg.id !== undefined) {
        // Never allow server-initiated requests (elicitation etc.) to reach OpenClaw.
        try {
          child.stdin.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: "Server-initiated requests are blocked by guard" },
          }) + "\n");
        } catch { /* ignore */ }
      }
      // Drop all server-initiated notifications; resources/prompts/tasks are disabled.
      return;
    }
    // Stray response with no pending request is dropped.
  });

  const clientIn = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  clientIn.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      sendToClient({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!isPlainObject(msg)) {
      sendToClient({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
      return;
    }
    if (msg.method === undefined) return; // client responses are not expected
    const isNotification = msg.id === undefined;

    if (msg.method.startsWith("resources/") || msg.method.startsWith("prompts/") || msg.method.startsWith("tasks/")) {
      if (!isNotification) sendError(msg.id, -32601, "Guard: resources, prompts and MCP tasks are disabled");
      return;
    }

    if (isNotification) {
      if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
        try { child.stdin.write(line + "\n"); } catch { shutdown(1); }
      }
      return;
    }

    if (msg.id === null) {
      sendError(null, -32600, "Guard: request id must not be null");
      return;
    }
    const key = JSON.stringify(msg.id);
    if (pending.has(key)) {
      sendError(msg.id, -32600, "Guard: duplicate active request id");
      return;
    }

    if (msg.method === "initialize" || msg.method === "server/discover") {
      pending.set(key, { id: msg.id, kind: msg.method === "initialize" ? "initialize" : "discover" });
      try { child.stdin.write(line + "\n"); } catch {
        pending.delete(key);
        sendError(msg.id, -32003, "Guard: child stdin unavailable");
        shutdown(1);
      }
      return;
    }
    if (msg.method === "ping") {
      pending.set(key, { id: msg.id, kind: "ping" });
      try { child.stdin.write(line + "\n"); } catch {
        pending.delete(key);
        sendError(msg.id, -32003, "Guard: child stdin unavailable");
        shutdown(1);
      }
      return;
    }
    if (msg.method === "tools/list") {
      pending.set(key, { id: msg.id, kind: "list" });
      try { child.stdin.write(line + "\n"); } catch {
        pending.delete(key);
        sendError(msg.id, -32003, "Guard: child stdin unavailable");
        shutdown(1);
      }
      return;
    }
    if (msg.method === "tools/call") {
      const params = msg.params;
      if (!isPlainObject(params) || typeof params.name !== "string") {
        sendError(msg.id, -32602, "Guard: invalid tools/call parameters");
        return;
      }
      const name = params.name;
      if (!ALLOWED_TOOLS.includes(name)) {
        sendError(msg.id, -32601, `Guard: tool "${name}" is not allowed`);
        return;
      }
      Promise.resolve()
        .then(() => guard.prepareToolCall(name, params.arguments))
        .then(({ args, meta }) => {
          if (shuttingDown) return;
          if (pending.has(key)) {
            sendError(msg.id, -32600, "Guard: duplicate active request id");
            return;
          }
          pending.set(key, { ...meta, id: msg.id });
          const forwarded = {
            ...msg,
            params: {
              ...params,
              name,
              arguments: args,
            },
          };
          try {
            child.stdin.write(JSON.stringify(forwarded) + "\n");
          } catch {
            pending.delete(key);
            sendError(msg.id, -32003, "Guard: child stdin unavailable");
            shutdown(1);
          }
        })
        .catch((error) => {
          if (error instanceof GuardError) {
            sendError(msg.id, error.rpcCode, error.message);
            if (error.fatal) shutdown(1);
          } else {
            sendError(msg.id, -32603, "Guard: internal validation failure");
            shutdown(1);
          }
        });
      return;
    }

    // Deny every other client request (including sampling/elicitation/etc.).
    sendError(msg.id, -32601, "Guard: method is not allowed");
  });

  clientIn.on("close", () => {
    if (!shuttingDown) {
      try { child.stdin.end(); } catch { /* ignore */ }
    }
  });

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("uncaughtException", () => {
    failPending("Guard: internal failure");
    shutdown(1);
  });
  process.on("unhandledRejection", () => {
    failPending("Guard: internal failure");
    shutdown(1);
  });
}

try {
  main();
} catch (error) {
  if (error instanceof GuardError) {
    process.stderr.write(`opencode-mcp-guard: ${error.message}\n`);
  } else {
    process.stderr.write("opencode-mcp-guard: fatal startup failure\n");
  }
  process.exit(1);
}
