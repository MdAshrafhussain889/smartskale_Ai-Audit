#!/usr/bin/env node
"use strict";

/**
 * Claude Code audit client.
 *
 * Captures every Claude Code turn through Claude Code's official hooks and
 * delivers it to the backend hash chain (POST /api/cli/events) via a durable
 * local spool. It never wraps or shadows the `claude` command.
 *
 *   node audit.js hook [Event]      hook entry point (JSON on stdin); never blocks Claude
 *   node audit.js flush             deliver everything waiting in the spool
 *   node audit.js selfcheck         verify node, config, hooks, backend and auth
 *   node audit.js status            show spool / backoff state
 *   node audit.js install-hooks     register the hooks in ~/.claude/settings.json
 *   node audit.js uninstall-hooks   remove them again
 *
 * Data flow (per turn):
 *   UserPromptSubmit -> pending/<prompt_id>.json
 *   Stop             -> pair(prompt, last_assistant_message) -> spool/*.json -> POST
 *   SessionEnd       -> (interactive) session marker with duration -> spool -> POST
 *
 * An event leaves the spool only after the backend confirmed it, so an outage,
 * a bad key, or a crash delays delivery but never loses an event.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const VERSION = "1.0.0";
const MIN_NODE_MAJOR = 18; // global fetch

const HOME_DIR = process.env.AUDIT_CLI_HOME || path.join(os.homedir(), ".audit-cli");
const CONFIG_FILE = path.join(HOME_DIR, "config.json");
const PENDING_DIR = path.join(HOME_DIR, "pending");
const SPOOL_DIR = path.join(HOME_DIR, "spool");
const DEAD_DIR = path.join(SPOOL_DIR, "dead");
const STATE_DIR = path.join(HOME_DIR, "state");
const BACKOFF_FILE = path.join(STATE_DIR, "backoff.json");
const LOG_FILE = process.env.LEGALBOT_LOCAL_LOG || path.join(HOME_DIR, "audit.log");

const DEFAULT_BACKEND = "http://127.0.0.1:8000";
const MAX_TEXT = 20_000;
const FETCH_TIMEOUT_MS = 5_000;
const HOOK_FLUSH_BUDGET_MS = 4_000;
const END_FLUSH_BUDGET_MS = 3_000;
const CLI_FLUSH_BUDGET_MS = 30_000;
// A turn can legitimately run for a long time; only treat a prompt with no Stop
// as abandoned after this long (or immediately when its session ends).
const ORPHAN_AFTER_MS = 2 * 60 * 60_000;
const CLAIM_STALE_MS = 2 * 60_000;
const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const BACKOFF_NET_MS = 60_000;
const BACKOFF_AUTH_MS = 5 * 60_000;
const LOG_MAX_BYTES = 1_000_000;
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const NO_RESPONSE = "(no response captured: turn interrupted or session ended)";

const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"];
const HOOK_TIMEOUT_SEC = { SessionStart: 10, UserPromptSubmit: 10, Stop: 15, SessionEnd: 10 };

const USAGE = `Claude Code audit v${VERSION}

Usage:
  node audit.js selfcheck                 verify node, config, hooks, backend + auth
  node audit.js status                    show spool / backoff state
  node audit.js flush                     deliver queued events now
  node audit.js install-hooks             register hooks in ~/.claude/settings.json
  node audit.js uninstall-hooks           remove them
  node audit.js hook [Event]              (called by Claude Code, JSON on stdin)
`;

// ---------------------------------------------------------------- utilities

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(stripBom(fs.readFileSync(file, "utf8")));
  } catch (err) {
    return fallback;
  }
}

function writeFileAtomic(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, data, "utf8");
  fs.renameSync(tmp, file);
}

function safeName(id) {
  return String(id).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "x";
}

function clip(text, max = MAX_TEXT) {
  const s = typeof text === "string" ? text : "";
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…[truncated ${s.length - max} chars]`;
}

/** Local diagnostics only. Never put prompt or answer text in here. */
function log(kind, payload) {
  try {
    ensureDir(path.dirname(LOG_FILE));
    try {
      if (fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    } catch (err) {
      // no log yet
    }
    fs.appendFileSync(
      LOG_FILE,
      JSON.stringify({ kind, ts: new Date().toISOString(), v: VERSION, ...payload }) + "\n",
      "utf8"
    );
  } catch (err) {
    // Diagnostics must never break Claude Code.
  }
}

// ------------------------------------------------------------ config/identity

function loadConfig() {
  const file = readJson(CONFIG_FILE, {});
  return {
    backend: String(process.env.LEGALBOT_BACKEND || file.backend || DEFAULT_BACKEND)
      .trim()
      .replace(/\/+$/, ""),
    apiKey: process.env.LEGALBOT_API_KEY || process.env.AGENT_AUDIT_TOKEN || file.apiKey || "",
    userId: process.env.LEGALBOT_USER_ID || file.userId || "",
    userName: process.env.LEGALBOT_USER_NAME || file.userName || "",
    fromFile: fs.existsSync(CONFIG_FILE),
  };
}

/** Claude Code keeps its config in ~/.claude unless CLAUDE_CONFIG_DIR relocates it. */
function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

function loadIdentity(cfg) {
  let email = "";
  let display = "";
  try {
    const claudeJson = process.env.CLAUDE_CONFIG_DIR
      ? path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json")
      : path.join(os.homedir(), ".claude.json");
    const data = readJson(claudeJson, {});
    const oauth = data && data.oauthAccount ? data.oauthAccount : {};
    email = oauth.email || oauth.emailAddress || "";
    display = oauth.displayName || oauth.fullName || email;
  } catch (err) {
    // Identity is best-effort.
  }
  return {
    user_id: cfg.userId || email || "",
    user_display_name: cfg.userName || display || email || "",
  };
}

function buildPayload(identity, fields) {
  return {
    source_type: "claude_code_cli",
    user_id: identity.user_id,
    user_display_name: identity.user_display_name,
    hostname: os.hostname(),
    ...fields,
  };
}

/** `claude -p` reports entrypoint "sdk-cli"; everything else is a live session. */
function currentSessionType() {
  return process.env.CLAUDE_CODE_ENTRYPOINT === "sdk-cli" ? "command" : "interactive";
}

// ---------------------------------------------------------------------- HTTP

async function httpCall(url, options, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    let body = null;
    try {
      body = await res.json();
    } catch (err) {
      // non-JSON body is fine
    }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders(cfg) {
  const headers = { "Content-Type": "application/json" };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  return headers;
}

/**
 * Classify one delivery attempt:
 *   ok    - backend confirmed (2xx with an entry_hash)
 *   dead  - the backend will never accept this payload (400/409/413/422)
 *   auth  - credentials rejected; keep the event, the fix is configuration
 *   retry - anything transient (network, timeout, 5xx, 404, odd 2xx)
 */
async function sendOne(cfg, payload, timeoutMs) {
  try {
    const res = await httpCall(
      `${cfg.backend}/api/cli/events`,
      { method: "POST", headers: authHeaders(cfg), body: JSON.stringify(payload) },
      timeoutMs
    );
    if (res.ok) {
      if (res.body && res.body.entry_hash) return { kind: "ok" };
      return { kind: "retry", status: res.status, error: "unexpected-response" };
    }
    if (res.status === 401 || res.status === 403) return { kind: "auth", status: res.status };
    if ([400, 409, 413, 422].includes(res.status)) {
      return { kind: "dead", status: res.status };
    }
    return { kind: "retry", status: res.status };
  } catch (err) {
    return { kind: "retry", error: err && err.name === "AbortError" ? "timeout" : String((err && err.message) || err) };
  }
}

// -------------------------------------------------------------- spool/flush

function inBackoff() {
  const state = readJson(BACKOFF_FILE, null);
  return !!state && typeof state.until === "number" && state.until > Date.now();
}

function setBackoff(ms, reason) {
  try {
    writeFileAtomic(BACKOFF_FILE, JSON.stringify({ until: Date.now() + ms, reason }));
  } catch (err) {
    // best effort
  }
}

function clearBackoff() {
  try {
    fs.unlinkSync(BACKOFF_FILE);
  } catch (err) {
    // none set
  }
}

/** Queue one event durably. One file per event, tmp+rename: no shared file, no races. */
function enqueue(payload) {
  const id = payload.client_event_id || crypto.randomUUID();
  payload.client_event_id = id;
  const name = `${String(Date.now()).padStart(15, "0")}-${safeName(id)}.json`;
  writeFileAtomic(path.join(SPOOL_DIR, name), JSON.stringify(payload));
  return name;
}

function listSpool() {
  let names = [];
  try {
    names = fs.readdirSync(SPOOL_DIR);
  } catch (err) {
    return [];
  }
  const now = Date.now();
  const ready = [];
  for (const name of names) {
    const claim = name.match(/^(.*\.json)\.\d+\.(\d+)\.claim$/);
    if (claim) {
      // A flusher crashed while holding this event: make it deliverable again.
      if (now - Number(claim[2]) > CLAIM_STALE_MS) {
        try {
          fs.renameSync(path.join(SPOOL_DIR, name), path.join(SPOOL_DIR, claim[1]));
          ready.push(claim[1]);
        } catch (err) {
          // another process got there first
        }
      }
    } else if (name.endsWith(".json")) {
      ready.push(name);
    }
  }
  return ready.sort();
}

function moveToDead(file, name) {
  try {
    ensureDir(DEAD_DIR);
    fs.renameSync(file, path.join(DEAD_DIR, name));
  } catch (err) {
    log("dead-move-error", { file: name, error: String(err) });
  }
}

/**
 * Deliver spooled events oldest-first. Stops at the first transient failure
 * (circuit breaker) so a slow or down backend costs one timeout, not one per
 * event. Events are claimed by renaming, so concurrent flushers never both
 * send the same file.
 */
async function flush({ budgetMs, respectBackoff }) {
  const result = { sent: 0, dead: 0, remaining: 0, stopped: null, detail: "" };
  const names = listSpool();
  if (!names.length) return result;
  if (respectBackoff && inBackoff()) {
    result.stopped = "backoff";
    result.remaining = names.length;
    return result;
  }

  const cfg = loadConfig();
  const deadline = Date.now() + budgetMs;
  for (const name of names) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 250) {
      result.stopped = "budget";
      break;
    }
    const src = path.join(SPOOL_DIR, name);
    const claim = `${src}.${process.pid}.${Date.now()}.claim`;
    try {
      fs.renameSync(src, claim);
    } catch (err) {
      continue; // another flusher owns it
    }

    let payload = null;
    try {
      payload = JSON.parse(fs.readFileSync(claim, "utf8"));
    } catch (err) {
      // corrupt file
    }
    if (!payload) {
      moveToDead(claim, name);
      result.dead += 1;
      log("spool-corrupt", { file: name });
      continue;
    }

    const out = await sendOne(cfg, payload, Math.min(FETCH_TIMEOUT_MS, remainingMs));
    if (out.kind === "ok") {
      try {
        fs.unlinkSync(claim);
      } catch (err) {
        // already gone
      }
      result.sent += 1;
      clearBackoff();
      continue;
    }
    if (out.kind === "dead") {
      moveToDead(claim, name);
      result.dead += 1;
      log("event-rejected", { status: out.status, event: payload.client_event_id });
      continue;
    }

    try {
      fs.renameSync(claim, src); // put it back for the next attempt
    } catch (err) {
      log("requeue-error", { file: name, error: String(err) });
    }
    result.stopped = out.kind === "auth" ? "auth" : "network";
    result.detail = out.status ? `HTTP ${out.status}` : out.error || "";
    setBackoff(out.kind === "auth" ? BACKOFF_AUTH_MS : BACKOFF_NET_MS, result.detail);
    log("flush-stopped", { reason: result.stopped, detail: result.detail });
    break;
  }
  result.remaining = listSpool().length;
  return result;
}

// ------------------------------------------------------------ pending turns

function pendingFile(id) {
  return path.join(PENDING_DIR, `${safeName(id)}.json`);
}

function stateFile(sessionId) {
  return path.join(STATE_DIR, `session-${safeName(sessionId)}.json`);
}

function savePending(input) {
  const id = input.prompt_id || `${input.session_id || "nosession"}-${Date.now()}`;
  writeFileAtomic(
    pendingFile(id),
    JSON.stringify({
      id,
      prompt_id: input.prompt_id || null,
      session_id: input.session_id || null,
      prompt: typeof input.prompt === "string" ? input.prompt : "",
      started_ms: Date.now(),
      session_type: currentSessionType(),
    })
  );
}

function takePending(promptId, sessionId) {
  if (promptId) {
    const file = pendingFile(promptId);
    const rec = readJson(file, null);
    if (rec) {
      try {
        fs.unlinkSync(file);
      } catch (err) {
        // already taken
      }
      return rec;
    }
  }
  // No usable prompt_id: fall back to the newest pending prompt of this session.
  let best = null;
  let bestFile = null;
  try {
    for (const name of fs.readdirSync(PENDING_DIR)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(PENDING_DIR, name);
      const rec = readJson(file, null);
      if (rec && sessionId && rec.session_id === sessionId && (!best || rec.started_ms > best.started_ms)) {
        best = rec;
        bestFile = file;
      }
    }
  } catch (err) {
    return null;
  }
  if (bestFile) {
    try {
      fs.unlinkSync(bestFile);
    } catch (err) {
      // already taken
    }
  }
  return best;
}

/**
 * Turn prompts that never reached Stop (interrupted, killed, crashed) into
 * events so a prompt is never silently lost.
 */
function sweepOrphans(cfg, { sessionId = null, olderThanMs = null } = {}) {
  let names = [];
  try {
    names = fs.readdirSync(PENDING_DIR).filter((n) => n.endsWith(".json"));
  } catch (err) {
    return 0;
  }
  let swept = 0;
  let identity = null;
  for (const name of names) {
    const file = path.join(PENDING_DIR, name);
    const rec = readJson(file, null);
    if (!rec) continue;
    const sameSession = sessionId && rec.session_id === sessionId;
    const tooOld = olderThanMs !== null && Date.now() - rec.started_ms > olderThanMs;
    if (!sameSession && !tooOld) continue;
    identity = identity || loadIdentity(cfg);
    enqueue(
      buildPayload(identity, {
        client_event_id: rec.prompt_id || rec.id,
        question: clip(rec.prompt) || "(prompt not captured)",
        answer: NO_RESPONSE,
        session_id: rec.session_id,
        session_type: rec.session_type || "interactive",
      })
    );
    try {
      fs.unlinkSync(file);
    } catch (err) {
      // already taken
    }
    swept += 1;
  }
  if (swept) log("orphans-swept", { count: swept });
  return swept;
}

function pruneState() {
  try {
    for (const name of fs.readdirSync(STATE_DIR)) {
      if (!name.startsWith("session-")) continue;
      const file = path.join(STATE_DIR, name);
      if (Date.now() - fs.statSync(file).mtimeMs > STATE_MAX_AGE_MS) fs.unlinkSync(file);
    }
  } catch (err) {
    // nothing to prune
  }
}

/** Fallback for Claude Code builds whose Stop payload has no last_assistant_message. */
function lastAssistantTextFromTranscript(transcriptPath) {
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString("utf8").split("\n");
      if (start > 0) lines.shift(); // first line may be cut in half
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].trim()) continue;
        let rec = null;
        try {
          rec = JSON.parse(lines[i]);
        } catch (err) {
          continue;
        }
        const content = rec && rec.message ? rec.message.content : null;
        if (rec.type === "assistant" && Array.isArray(content)) {
          const text = content
            .filter((b) => b && b.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
            .join("\n");
          if (text.trim()) return text;
        } else if (rec.type === "user") {
          const isToolResult = Array.isArray(content) && content.some((b) => b && b.type === "tool_result");
          if (!isToolResult) return ""; // reached the human prompt without any answer text
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    // unreadable transcript
  }
  return "";
}

// -------------------------------------------------------------------- hooks

function readStdin(maxMs = 3000) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let data = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(data);
    };
    const timer = setTimeout(finish, maxMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function onSessionStart(input) {
  if (!input.session_id) return;
  const file = stateFile(input.session_id);
  // startup/resume begin a new run; clear/compact continue the current one.
  const restart = input.source === "startup" || input.source === "resume" || !input.source;
  if (restart || !fs.existsSync(file)) {
    writeFileAtomic(file, JSON.stringify({ started_ms: Date.now(), source: input.source || null }));
  }
  pruneState();
}

function onPrompt(input, cfg) {
  savePending(input);
  sweepOrphans(cfg, { olderThanMs: ORPHAN_AFTER_MS });
}

async function onStop(input, cfg) {
  const rec = takePending(input.prompt_id, input.session_id);
  if (!rec && input.stop_hook_active) return; // re-entry after a blocking Stop hook; already captured

  const sessionType = currentSessionType();
  let answer = typeof input.last_assistant_message === "string" ? input.last_assistant_message : null;
  if (answer === null && input.transcript_path) {
    answer = lastAssistantTextFromTranscript(input.transcript_path);
  }
  answer = answer || "";
  const question = rec ? rec.prompt : "";

  const payload = buildPayload(loadIdentity(cfg), {
    client_event_id: input.prompt_id || (rec && rec.id) || crypto.randomUUID(),
    question: clip(question) || "(prompt not captured)",
    answer: clip(answer),
    session_id: input.session_id || null,
    session_type: sessionType,
  });
  if (sessionType === "command" && rec) payload.duration_ms = Date.now() - rec.started_ms;
  enqueue(payload);
  log("captured", {
    session_id: payload.session_id,
    prompt_id: input.prompt_id || null,
    type: sessionType,
    q_len: question.length,
    a_len: answer.length,
  });
  await flush({ budgetMs: HOOK_FLUSH_BUDGET_MS, respectBackoff: true });
}

async function onSessionEnd(input, cfg) {
  const sessionId = input.session_id || null;
  if (sessionId) sweepOrphans(cfg, { sessionId });

  if (sessionId && currentSessionType() === "interactive") {
    const state = readJson(stateFile(sessionId), null);
    const payload = buildPayload(loadIdentity(cfg), {
      client_event_id: `end-${safeName(sessionId)}-${(state && state.started_ms) || 0}`,
      question: "(interactive session)",
      answer: "",
      session_id: sessionId,
      session_type: "interactive",
    });
    if (state && state.started_ms) payload.duration_ms = Date.now() - state.started_ms;
    enqueue(payload);
  }
  if (sessionId) {
    try {
      fs.unlinkSync(stateFile(sessionId));
    } catch (err) {
      // no state recorded
    }
  }
  await flush({ budgetMs: END_FLUSH_BUDGET_MS, respectBackoff: true });
}

async function runHook(argvEvent) {
  const raw = await readStdin();
  let input = null;
  try {
    input = JSON.parse(stripBom(raw));
  } catch (err) {
    // handled below
  }
  if (!input || typeof input !== "object") {
    log("hook-bad-input", { event: argvEvent || null, bytes: raw.length });
    return;
  }
  if (input.agent_id) return; // sub-agent activity is not a user turn

  const event = input.hook_event_name || argvEvent;
  const cfg = loadConfig();
  switch (event) {
    case "SessionStart":
      return onSessionStart(input);
    case "UserPromptSubmit":
      return onPrompt(input, cfg);
    case "Stop":
      return onStop(input, cfg);
    case "SessionEnd":
      return onSessionEnd(input, cfg);
    default:
      log("hook-unknown-event", { event: event || null });
  }
}

// ------------------------------------------------------- settings.json hooks

function isOurHandler(handler, scriptPath) {
  if (!handler || typeof handler !== "object") return false;
  if (Array.isArray(handler.args)) {
    const script = String(handler.args[0] || "");
    const isAuditJs = /[\\/]audit\.js$/i.test(script);
    return isAuditJs && handler.args[1] === "hook" && (script === scriptPath || /audit-cli/i.test(script));
  }
  return typeof handler.command === "string" && /audit-cli[\\/]audit\.js"?\s+hook(\s|$)/i.test(handler.command);
}

function desiredHandler(event, nodePath, scriptPath) {
  return {
    type: "command",
    command: nodePath,
    args: [scriptPath, "hook", event],
    timeout: HOOK_TIMEOUT_SEC[event],
  };
}

function mergeHooks(settings, { nodePath, scriptPath }) {
  const next = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  next.hooks = next.hooks && typeof next.hooks === "object" ? next.hooks : {};
  let changed = false;
  for (const event of HOOK_EVENTS) {
    const groups = Array.isArray(next.hooks[event]) ? next.hooks[event] : [];
    const desired = desiredHandler(event, nodePath, scriptPath);
    let found = false;
    for (const group of groups) {
      if (!group || !Array.isArray(group.hooks)) continue;
      group.hooks = group.hooks.flatMap((handler) => {
        if (!isOurHandler(handler, scriptPath)) return [handler];
        if (found) {
          changed = true; // duplicate of ours
          return [];
        }
        found = true;
        if (JSON.stringify(handler) !== JSON.stringify(desired)) {
          changed = true;
          return [desired];
        }
        return [handler];
      });
    }
    if (!found) {
      groups.push({ hooks: [desired] });
      changed = true;
    }
    next.hooks[event] = groups.filter((g) => !(g && Array.isArray(g.hooks) && g.hooks.length === 0));
  }
  return { settings: next, changed };
}

function removeHooks(settings, scriptPath) {
  if (!settings || typeof settings !== "object" || !settings.hooks || typeof settings.hooks !== "object") {
    return { settings, changed: false };
  }
  let changed = false;
  for (const event of Object.keys(settings.hooks)) {
    const groups = settings.hooks[event];
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!group || !Array.isArray(group.hooks)) continue;
      const kept = group.hooks.filter((h) => !isOurHandler(h, scriptPath));
      if (kept.length !== group.hooks.length) {
        group.hooks = kept;
        changed = true;
      }
    }
    settings.hooks[event] = groups.filter((g) => !(g && Array.isArray(g.hooks) && g.hooks.length === 0));
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return { settings, changed };
}

function readSettings(file) {
  let raw = null;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  let settings = {};
  if (raw !== null && raw.trim()) {
    try {
      settings = JSON.parse(stripBom(raw));
    } catch (err) {
      throw new Error(`${file} is not valid JSON (${err.message}); leaving it untouched`);
    }
  }
  return { raw, settings };
}

function writeSettings(file, raw, settings) {
  const backup = `${file}.audit-bak`;
  if (raw !== null && !fs.existsSync(backup)) fs.writeFileSync(backup, raw, "utf8"); // keep the original
  writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`);
}

function installHooks(opts) {
  const { raw, settings } = readSettings(opts.settings);
  const merged = mergeHooks(settings, { nodePath: opts.nodePath, scriptPath: opts.scriptPath });
  if (merged.changed) writeSettings(opts.settings, raw, merged.settings);
  return { changed: merged.changed, file: opts.settings };
}

function uninstallHooks(opts) {
  const { raw, settings } = readSettings(opts.settings);
  if (raw === null) return { changed: false, file: opts.settings };
  const removed = removeHooks(settings, opts.scriptPath);
  if (removed.changed) writeSettings(opts.settings, raw, removed.settings);
  return { changed: removed.changed, file: opts.settings };
}

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith("--")) continue;
    const key = args[i].slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function hookOptions(flags) {
  return {
    settings: typeof flags.settings === "string" ? flags.settings : path.join(claudeConfigDir(), "settings.json"),
    nodePath: typeof flags.node === "string" ? flags.node : process.execPath,
    scriptPath: typeof flags.script === "string" ? flags.script : __filename,
  };
}

// ---------------------------------------------------------- selfcheck/status

function countFiles(dir, ext) {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith(ext)).length;
  } catch (err) {
    return 0;
  }
}

async function selfcheck(flags) {
  const opts = hookOptions(flags);
  const cfg = loadConfig();
  const lines = [`Claude Code audit v${VERSION}`];
  let failed = false;
  const ok = (msg) => lines.push(`[ OK ] ${msg}`);
  const warn = (msg) => lines.push(`[WARN] ${msg}`);
  const fail = (msg) => {
    failed = true;
    lines.push(`[FAIL] ${msg}`);
  };

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= MIN_NODE_MAJOR) ok(`node v${process.versions.node}`);
  else fail(`node v${process.versions.node} is too old (need >= ${MIN_NODE_MAJOR})`);

  if (cfg.fromFile) ok(`config: ${CONFIG_FILE}`);
  else warn(`no ${CONFIG_FILE}; using environment / defaults`);
  ok(`backend url: ${cfg.backend}`);
  if (cfg.apiKey) ok("api key: set");
  else warn("api key: not set (backend will answer 401 unless a user token is used)");

  const identity = loadIdentity(cfg);
  if (identity.user_id) ok(`identity: ${identity.user_display_name} <${identity.user_id}>`);
  else warn("identity: not detected (set userId in config.json); events are stamped 'unknown'");

  try {
    const { settings } = readSettings(opts.settings);
    const registered = HOOK_EVENTS.map((event) => {
      const groups = settings.hooks && Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
      const handler = groups
        .flatMap((g) => (g && Array.isArray(g.hooks) ? g.hooks : []))
        .find((h) => isOurHandler(h, opts.scriptPath));
      return { event, handler };
    });
    const missing = registered.filter((r) => !r.handler).map((r) => r.event);
    if (missing.length) fail(`hooks not registered: ${missing.join(", ")} (run install.ps1)`);
    else ok(`hooks registered in ${opts.settings}`);
    for (const { handler } of registered) {
      if (!handler) continue;
      if (handler.command && !fs.existsSync(handler.command)) {
        fail(`hook command not found: ${handler.command} (re-run install.ps1)`);
        break;
      }
      if (Array.isArray(handler.args) && !fs.existsSync(handler.args[0])) {
        fail(`hook script not found: ${handler.args[0]} (re-run install.ps1)`);
        break;
      }
    }
  } catch (err) {
    fail(`cannot read settings: ${err.message}`);
  }

  let reachable = false;
  try {
    const health = await httpCall(`${cfg.backend}/health`, { method: "GET" });
    reachable = health.ok;
    if (health.ok) ok(`backend reachable (HTTP ${health.status})`);
    else fail(`backend answered HTTP ${health.status} on /health`);
  } catch (err) {
    fail(`backend unreachable at ${cfg.backend}: ${(err && err.message) || err}`);
  }
  if (reachable) {
    try {
      const ping = await httpCall(`${cfg.backend}/api/cli/ping`, { method: "GET", headers: authHeaders(cfg) });
      if (ping.ok) ok(`credentials accepted (${(ping.body && ping.body.principal) || "ok"})`);
      else if (ping.status === 401 || ping.status === 403) fail("backend REJECTED the credentials (401): set a valid api key");
      else if (ping.status === 404) warn("backend has no /api/cli/ping yet (older backend); credentials could not be verified");
      else fail(`credential check answered HTTP ${ping.status}`);
    } catch (err) {
      fail(`credential check failed: ${(err && err.message) || err}`);
    }
  }

  const pending = listSpool().length;
  const dead = countFiles(DEAD_DIR, ".json");
  if (dead) warn(`${dead} event(s) rejected by the backend, see ${DEAD_DIR}`);
  if (pending) warn(`${pending} event(s) waiting in the spool (run: node audit.js flush)`);
  else ok("spool empty");

  console.log(lines.join("\n"));
  return failed ? 1 : 0;
}

function status() {
  const cfg = loadConfig();
  const backoff = readJson(BACKOFF_FILE, null);
  console.log(
    JSON.stringify(
      {
        version: VERSION,
        home: HOME_DIR,
        backend: cfg.backend,
        api_key_set: !!cfg.apiKey,
        spool_pending: listSpool().length,
        spool_dead: countFiles(DEAD_DIR, ".json"),
        pending_turns: countFiles(PENDING_DIR, ".json"),
        backoff_until: backoff && backoff.until > Date.now() ? new Date(backoff.until).toISOString() : null,
        backoff_reason: backoff && backoff.until > Date.now() ? backoff.reason : null,
      },
      null,
      2
    )
  );
  return 0;
}

// --------------------------------------------------------------------- main

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const nodeMajor = Number(process.versions.node.split(".")[0]);

  if (cmd === "hook") {
    // A hook must never disturb Claude Code: always exit 0 and print nothing.
    try {
      if (nodeMajor < MIN_NODE_MAJOR) log("hook-node-too-old", { node: process.versions.node });
      else await runHook(rest[0]);
    } catch (err) {
      log("hook-error", { error: String((err && err.stack) || err).slice(0, 500) });
    }
    return 0;
  }

  if (nodeMajor < MIN_NODE_MAJOR) {
    process.stderr.write(`audit: node ${process.versions.node} is too old (need >= ${MIN_NODE_MAJOR})\n`);
    return 1;
  }
  const flags = parseFlags(rest);

  switch (cmd) {
    case "flush": {
      const result = await flush({ budgetMs: CLI_FLUSH_BUDGET_MS, respectBackoff: false });
      console.log(JSON.stringify(result));
      return result.remaining === 0 ? 0 : 1;
    }
    case "selfcheck":
      return selfcheck(flags);
    case "status":
      return status();
    case "install-hooks": {
      const result = installHooks(hookOptions(flags));
      console.log(result.changed ? `hooks installed in ${result.file}` : `hooks already installed in ${result.file}`);
      return 0;
    }
    case "uninstall-hooks": {
      const result = uninstallHooks(hookOptions(flags));
      console.log(result.changed ? `hooks removed from ${result.file}` : `no audit hooks found in ${result.file}`);
      return 0;
    }
    case "version":
    case "--version":
      console.log(VERSION);
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(USAGE);
      return cmd ? 0 : 2;
    default:
      process.stderr.write(`audit: unknown command '${cmd}'\n${USAGE}`);
      return 2;
  }
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = typeof code === "number" ? code : 0;
      // Let stdout drain; only force the exit if a stray handle keeps the loop alive.
      setTimeout(() => process.exit(process.exitCode), 500).unref();
    })
    .catch((err) => {
      process.stderr.write(`audit: ${err.message}\n`);
      process.exit(1);
    });
}

module.exports = { mergeHooks, removeHooks, isOurHandler, clip, VERSION };
