/* eslint-disable no-console */
"use strict";

/**
 * End-to-end tests for the Claude Code audit client. No dependencies.
 *
 * Every scenario drives the real audit.js as a child process exactly the way
 * Claude Code does (hook JSON on stdin) against an in-process fake backend that
 * enforces auth, dedupes on client_event_id like the real endpoint, and can be
 * told to hang, fail, or return junk. Each scenario gets its own sandbox
 * (AUDIT_CLI_HOME + CLAUDE_CONFIG_DIR), so nothing touches the real
 * ~/.audit-cli or ~/.claude.
 *
 *   node test-audit.js
 */

const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const AUDIT_JS = path.join(__dirname, "audit.js");
const INSTALL_PS1 = path.join(__dirname, "install.ps1");
const UNINSTALL_PS1 = path.join(__dirname, "uninstall.ps1");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "audit-test-"));
const GOOD_KEY = "good-key";

let passed = 0;
let failed = 0;

function check(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${extra !== undefined ? " :: " + extra : ""}`);
  }
}

function section(title) {
  console.log(`\n# ${title}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const listDir = (dir, ext) => {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith(ext));
  } catch (err) {
    return [];
  }
};

// --------------------------------------------------------------- fake backend

function startBackend() {
  const state = {
    mode: "ok", // ok | 500 | hang | html200
    key: GOOD_KEY,
    pingMissing: false,
    received: [], // every authenticated POST, duplicates included
    stored: new Map(), // unique entries, as the real endpoint would keep them
    authFailures: 0,
  };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const send = (code, obj, type = "application/json") => {
        res.writeHead(code, { "Content-Type": type });
        res.end(typeof obj === "string" ? obj : JSON.stringify(obj));
      };
      const authed = req.headers.authorization === `Bearer ${state.key}`;
      if (req.method === "GET" && req.url === "/health") return send(200, { status: "ok" });
      if (req.method === "GET" && req.url === "/api/cli/ping") {
        if (state.pingMissing) return send(404, { detail: "Not Found" });
        return authed ? send(200, { ok: true, principal: "service" }) : send(401, { detail: "Not authenticated" });
      }
      if (req.method === "POST" && req.url === "/api/cli/events") {
        if (state.mode === "hang") return; // never answer
        if (!authed) {
          state.authFailures += 1;
          return send(401, { detail: "Not authenticated" });
        }
        let payload;
        try {
          payload = JSON.parse(body);
        } catch (err) {
          return send(422, { detail: "bad json" });
        }
        state.received.push(payload);
        if (state.mode === "500") return send(500, { detail: "boom" });
        if (state.mode === "html200") return send(200, "<html>not the api</html>", "text/html");
        if (payload.question === "POISON") return send(422, { detail: "invalid" });
        const id = payload.client_event_id;
        if (id && state.stored.has(id)) return send(200, state.stored.get(id));
        const entry = { ...payload, entry_hash: `hash-${state.stored.size + 1}`, response_id: `r-${state.stored.size + 1}` };
        state.stored.set(id || `anon-${state.received.length}`, entry);
        return send(200, entry);
      }
      send(404, {});
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        state,
        url: `http://127.0.0.1:${port}`,
        reset() {
          state.mode = "ok";
          state.key = GOOD_KEY;
          state.pingMissing = false;
          state.received.length = 0;
          state.stored.clear();
          state.authFailures = 0;
        },
        close() {
          sockets.forEach((s) => s.destroy());
          server.close();
        },
      });
    });
  });
}

function unusedPort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// -------------------------------------------------------------------- helpers

function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    // The suite may itself run inside Claude Code; never leak its session env.
    if (!/^(CLAUDE|LEGALBOT_|AUDIT_CLI|AGENT_AUDIT)/i.test(k)) env[k] = v;
  }
  return { ...env, ...extra };
}

let sandboxSeq = 0;
function sandbox(overrides) {
  const dir = path.join(ROOT, `sb${++sandboxSeq}`);
  const home = path.join(dir, "audit-home");
  const claudeDir = path.join(dir, "claude");
  fs.mkdirSync(claudeDir, { recursive: true });
  const env = cleanEnv({
    AUDIT_CLI_HOME: home,
    CLAUDE_CONFIG_DIR: claudeDir,
    LEGALBOT_USER_ID: "test@example.com",
    LEGALBOT_USER_NAME: "Tester",
    ...overrides,
  });
  return {
    dir,
    home,
    claudeDir,
    env,
    settings: path.join(claudeDir, "settings.json"),
    spool: () => listDir(path.join(home, "spool"), ".json"),
    dead: () => listDir(path.join(home, "spool", "dead"), ".json"),
    pending: () => listDir(path.join(home, "pending"), ".json"),
    withEnv: (extra) => ({ ...env, ...extra }),
  };
}

function run(cmd, args, { env, input, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c.toString()));
    child.stderr.on("data", (c) => (stderr += c.toString()));
    child.stdin.on("error", () => {});
    child.on("error", (err) => resolve({ code: -1, stdout, stderr: String(err), ms: Date.now() - started }));
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (err) {
        // already gone
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - started });
    });
    child.stdin.end(input === undefined ? "" : input);
  });
}

const audit = (args, sb, opts = {}) =>
  run(process.execPath, [AUDIT_JS, ...args], { env: opts.env || sb.env, input: opts.input });

/** Invoke a hook the way Claude Code does: JSON on stdin, event name in the payload. */
function hook(sb, event, payload, opts = {}) {
  return audit(["hook", event], sb, {
    env: opts.env,
    input: JSON.stringify({ hook_event_name: event, ...payload }),
  });
}

async function turn(sb, sessionId, promptId, prompt, answer, opts) {
  await hook(sb, "UserPromptSubmit", { session_id: sessionId, prompt_id: promptId, prompt }, opts);
  return hook(sb, "Stop", { session_id: sessionId, prompt_id: promptId, last_assistant_message: answer, stop_hook_active: false }, opts);
}

// ------------------------------------------------------------------ scenarios

async function testCapture(backend) {
  section("capture: prompt + final answer");
  backend.reset();
  const sb = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });

  const p = await hook(sb, "UserPromptSubmit", { session_id: "s-1", prompt_id: "p-1", prompt: "Refactor the parser" });
  check("UserPromptSubmit exits 0 and prints nothing (stdout would be injected into the prompt)", p.code === 0 && p.stdout === "", JSON.stringify(p));
  check("prompt is held as pending, not uploaded yet", sb.pending().length === 1 && backend.state.received.length === 0);

  const s = await hook(sb, "Stop", { session_id: "s-1", prompt_id: "p-1", last_assistant_message: "Done: the parser is refactored.", stop_hook_active: false });
  check("Stop exits 0 and prints nothing", s.code === 0 && s.stdout === "", JSON.stringify(s));
  check("exactly one event delivered", backend.state.received.length === 1, String(backend.state.received.length));
  const e = backend.state.received[0] || {};
  check("event pairs the prompt with the FINAL assistant message", e.question === "Refactor the parser" && e.answer === "Done: the parser is refactored.", JSON.stringify(e));
  check(
    "event carries session, type, identity, host and idempotency key",
    e.session_id === "s-1" &&
      e.session_type === "interactive" &&
      e.source_type === "claude_code_cli" &&
      e.user_id === "test@example.com" &&
      e.user_display_name === "Tester" &&
      e.client_event_id === "p-1" &&
      typeof e.hostname === "string" &&
      e.hostname.length > 0,
    JSON.stringify(e)
  );
  check("spool and pending are empty after confirmed delivery", sb.spool().length === 0 && sb.pending().length === 0);

  backend.reset();
  const sb2 = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });
  await turn(sb2, "s-2", "p-2a", "first question", "first answer");
  await turn(sb2, "s-2", "p-2b", "second question", "second answer");
  const pairs = backend.state.received.map((x) => `${x.question}=>${x.answer}`);
  check(
    "consecutive turns never cross-pair (each prompt keeps its own answer)",
    pairs.length === 2 && pairs[0] === "first question=>first answer" && pairs[1] === "second question=>second answer",
    JSON.stringify(pairs)
  );
}

async function testFilteringAndModes(backend) {
  section("sub-agents, -p mode, session markers");
  backend.reset();
  const sb = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });

  await hook(sb, "UserPromptSubmit", { session_id: "s-3", prompt_id: "sub-1", prompt: "sub-agent task", agent_id: "agent-x" });
  await hook(sb, "Stop", { session_id: "s-3", prompt_id: "sub-1", last_assistant_message: "sub-agent result", agent_id: "agent-x" });
  check("sub-agent activity is ignored (no pending, no event)", sb.pending().length === 0 && backend.state.received.length === 0);

  const cmd = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
  await hook(cmd, "SessionStart", { session_id: "s-cmd", source: "startup" });
  await turn(cmd, "s-cmd", "p-cmd", "What is 2+2?", "4");
  await hook(cmd, "SessionEnd", { session_id: "s-cmd", reason: "other" });
  const e = backend.state.received[0] || {};
  check("claude -p is recorded as a 'command' with a duration", e.session_type === "command" && typeof e.duration_ms === "number" && e.duration_ms >= 0, JSON.stringify(e));
  check("claude -p produces no extra session marker", backend.state.received.length === 1, String(backend.state.received.length));

  backend.reset();
  const inter = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });
  await hook(inter, "SessionStart", { session_id: "s-4", source: "startup" });
  await sleep(200);
  await turn(inter, "s-4", "p-4", "hello", "hi there");
  await hook(inter, "SessionEnd", { session_id: "s-4", reason: "prompt_input_exit" });
  const marker = backend.state.received.find((x) => x.question === "(interactive session)") || {};
  check("interactive session posts one pair + one marker", backend.state.received.length === 2, String(backend.state.received.length));
  check(
    "marker carries the session duration and a stable id",
    marker.session_id === "s-4" && marker.duration_ms >= 150 && /^end-s-4-\d+$/.test(marker.client_event_id || ""),
    JSON.stringify(marker)
  );
  check("session state file is cleaned up", listDir(path.join(inter.home, "state"), ".json").filter((n) => n.startsWith("session-")).length === 0);

  // /clear and compaction continue the same run: the start time must not reset.
  const st = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });
  await hook(st, "SessionStart", { session_id: "s-5", source: "startup" });
  const before = readJson(path.join(st.home, "state", "session-s-5.json")).started_ms;
  await sleep(120);
  await hook(st, "SessionStart", { session_id: "s-5", source: "compact" });
  const after = readJson(path.join(st.home, "state", "session-s-5.json")).started_ms;
  check("compact does not restart the session clock", before === after, `${before} vs ${after}`);
}

async function testOrphansAndGaps(backend) {
  section("interrupted turns and missing pieces");
  backend.reset();
  const sb = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });

  await hook(sb, "UserPromptSubmit", { session_id: "s-6", prompt_id: "p-6", prompt: "interrupted question" });
  await hook(sb, "SessionEnd", { session_id: "s-6", reason: "other" });
  const orphan = backend.state.received.find((x) => x.client_event_id === "p-6") || {};
  check(
    "a prompt whose turn never finished is still recorded when the session ends",
    orphan.question === "interrupted question" && /^\(no response captured/.test(orphan.answer || ""),
    JSON.stringify(orphan)
  );
  check("nothing is left pending", sb.pending().length === 0);

  backend.reset();
  await hook(sb, "Stop", { session_id: "s-7", prompt_id: "p-7", last_assistant_message: "answer without a prompt" });
  const noPrompt = backend.state.received[0] || {};
  check("a Stop without a recorded prompt is kept and flagged", noPrompt.question === "(prompt not captured)" && noPrompt.answer === "answer without a prompt", JSON.stringify(noPrompt));

  backend.reset();
  await hook(sb, "Stop", { session_id: "s-8", prompt_id: "p-8", stop_hook_active: true, last_assistant_message: "re-entry" });
  check("a Stop re-entry after a blocking hook is not double-counted", backend.state.received.length === 0);
}

async function testOutageAndReplay(backend) {
  section("outage: nothing is lost, replay is exactly-once");
  backend.reset();
  const dead = await unusedPort();
  const sb = sandbox({ LEGALBOT_BACKEND: `http://127.0.0.1:${dead}`, LEGALBOT_API_KEY: GOOD_KEY });

  const a = await turn(sb, "s-9", "p-9a", "queued one", "answer one");
  const b = await turn(sb, "s-9", "p-9b", "queued two", "answer two");
  check("hooks exit 0 while the backend is down", a.code === 0 && b.code === 0);
  check("both events are kept in the spool", sb.spool().length === 2, String(sb.spool().length));
  const queued = readJson(path.join(sb.home, "spool", sb.spool()[0]));
  check("spooled event keeps the full answer (the old local log dropped it)", queued.question === "queued one" && queued.answer === "answer one" && queued.session_id === "s-9");
  check("circuit breaker engaged", fs.existsSync(path.join(sb.home, "state", "backoff.json")));

  const live = sb.withEnv({ LEGALBOT_BACKEND: backend.url });
  const fl = await audit(["flush"], sb, { env: live });
  check("flush drains the spool and exits 0", fl.code === 0 && sb.spool().length === 0, JSON.stringify(fl));
  check(
    "replayed events arrive once each, oldest first",
    JSON.stringify(backend.state.received.map((x) => x.client_event_id)) === JSON.stringify(["p-9a", "p-9b"]),
    JSON.stringify(backend.state.received.map((x) => x.client_event_id))
  );
  check("backoff is cleared after a successful delivery", !fs.existsSync(path.join(sb.home, "state", "backoff.json")));
  await audit(["flush"], sb, { env: live });
  check("a second flush sends nothing more", backend.state.received.length === 2);

  // Two Stop hooks carrying the same prompt_id (e.g. a retried hook): the
  // backend's idempotency key keeps a single entry.
  backend.reset();
  const dup = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });
  await turn(dup, "s-10", "p-10", "same event", "same answer");
  await hook(dup, "Stop", { session_id: "s-10", prompt_id: "p-10", last_assistant_message: "same answer" });
  check("re-delivered event id yields one stored entry", backend.state.stored.size === 1, `stored=${backend.state.stored.size}`);
}

async function testAuth(backend) {
  section("auth: a bad key is loud, never lossy");
  backend.reset();
  const sb = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: "wrong-key" });

  const t = await turn(sb, "s-11", "p-11", "will be rejected", "answer");
  check("hook still exits 0 on 401", t.code === 0);
  check("rejected event stays queued (not dropped, not dead-lettered)", sb.spool().length === 1 && sb.dead().length === 0);
  check("backend saw the rejected attempt", backend.state.authFailures === 1, String(backend.state.authFailures));

  const sc = await audit(["selfcheck"], sb);
  check("selfcheck FAILS on rejected credentials (the old one reported 'backend: 200')", sc.code === 1 && /REJECTED/.test(sc.stdout), JSON.stringify(sc));
  check("selfcheck does not blame the port for an auth problem", !/port 8000/.test(sc.stdout));

  const fixed = sb.withEnv({ LEGALBOT_API_KEY: GOOD_KEY });
  const fl = await audit(["flush"], sb, { env: fixed });
  check("after fixing the key, flush delivers the queued event", fl.code === 0 && backend.state.received.length === 1 && sb.spool().length === 0, JSON.stringify(fl));
}

async function testFailureModes(backend) {
  section("slow, broken, and hostile backends");
  backend.reset();
  const sb = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });

  backend.state.mode = "hang";
  const first = await turn(sb, "s-12", "p-12a", "hang one", "a1");
  const second = await turn(sb, "s-12", "p-12b", "hang two", "a2");
  const third = await turn(sb, "s-12", "p-12c", "hang three", "a3");
  check("a hung backend cannot stall Claude for long (bounded budget)", first.ms < 12_000, `${first.ms}ms`);
  check("after the first timeout later hooks return fast (circuit breaker)", second.ms < 3_000 && third.ms < 3_000, `${second.ms}ms / ${third.ms}ms`);
  check("nothing is lost while it hangs", sb.spool().length === 3, String(sb.spool().length));
  backend.state.mode = "ok";
  const fl = await audit(["flush"], sb);
  check("all three deliver once it recovers", fl.code === 0 && backend.state.received.length === 3 && sb.spool().length === 0, JSON.stringify(fl));

  backend.reset();
  const s5 = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });
  backend.state.mode = "500";
  await turn(s5, "s-13", "p-13", "server error", "a");
  check("5xx keeps the event queued", s5.spool().length === 1 && s5.dead().length === 0);

  // A struggling backend must see ONE attempt per flush, not one per queued event.
  backend.reset();
  const gone = await unusedPort();
  const sq = sandbox({ LEGALBOT_BACKEND: `http://127.0.0.1:${gone}`, LEGALBOT_API_KEY: GOOD_KEY });
  for (let i = 0; i < 3; i++) await turn(sq, "s-21", `p-21-${i}`, `q${i}`, `a${i}`);
  backend.state.mode = "500";
  const one = await audit(["flush"], sq, { env: sq.withEnv({ LEGALBOT_BACKEND: backend.url }) });
  check(
    "flush stops at the first transient failure (1 attempt, not 1 per event)",
    backend.state.received.length === 1 && sq.spool().length === 3 && one.code === 1,
    `attempts=${backend.state.received.length} spool=${sq.spool().length} code=${one.code}`
  );

  backend.reset();
  const sh = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });
  backend.state.mode = "html200";
  await turn(sh, "s-14", "p-14", "wrong server", "a");
  check("a 200 that is not the audit API (no entry_hash) is NOT treated as delivered", sh.spool().length === 1, String(sh.spool().length));

  backend.reset();
  const sp = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });
  await turn(sp, "s-15", "p-15a", "POISON", "rejected forever");
  await turn(sp, "s-15", "p-15b", "healthy", "goes through");
  check("a permanently rejected event is dead-lettered and does not block the queue", sp.dead().length === 1 && sp.spool().length === 0, `dead=${sp.dead().length} spool=${sp.spool().length}`);
  check("the healthy event after it was delivered", backend.state.stored.has("p-15b"));

  backend.reset();
  const sc = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });
  fs.mkdirSync(path.join(sc.home, "spool"), { recursive: true });
  fs.writeFileSync(path.join(sc.home, "spool", "000000000000001-corrupt.json"), "{{{ not json");
  await turn(sc, "s-16", "p-16", "after corruption", "ok");
  check("a corrupt spool file is quarantined, later events still deliver", sc.dead().length === 1 && backend.state.stored.has("p-16"), `dead=${sc.dead().length}`);
}

async function testConcurrency(backend) {
  section("concurrent flushers");
  backend.reset();
  const dead = await unusedPort();
  const sb = sandbox({ LEGALBOT_BACKEND: `http://127.0.0.1:${dead}`, LEGALBOT_API_KEY: GOOD_KEY });
  for (let i = 0; i < 12; i++) await turn(sb, "s-17", `p-17-${i}`, `q${i}`, `a${i}`);
  check("12 events queued during the outage", sb.spool().length === 12, String(sb.spool().length));

  const live = sb.withEnv({ LEGALBOT_BACKEND: backend.url });
  const results = await Promise.all([audit(["flush"], sb, { env: live }), audit(["flush"], sb, { env: live }), audit(["flush"], sb, { env: live })]);
  check("three simultaneous flushers all exit cleanly", results.every((r) => r.code === 0), JSON.stringify(results.map((r) => r.code)));
  check("every event was POSTed exactly once (no double-send)", backend.state.received.length === 12 && backend.state.stored.size === 12, `posts=${backend.state.received.length} stored=${backend.state.stored.size}`);
  check("spool is empty", sb.spool().length === 0);

  backend.reset();
  const sc = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });
  const spoolDir = path.join(sc.home, "spool");
  fs.mkdirSync(spoolDir, { recursive: true });
  const body = (id) => JSON.stringify({ source_type: "claude_code_cli", user_id: "u", user_display_name: "U", question: id, answer: "a", session_type: "interactive", client_event_id: id });
  fs.writeFileSync(path.join(spoolDir, `000000000000001-crashed.json.99999.${Date.now() - 10 * 60_000}.claim`), body("crashed"));
  fs.writeFileSync(path.join(spoolDir, `000000000000002-inflight.json.99998.${Date.now()}.claim`), body("inflight"));
  const fl = await audit(["flush"], sc);
  check("a claim abandoned by a crashed flusher is recovered and delivered", backend.state.stored.has("crashed"));
  check("a fresh claim held by a live flusher is left alone", !backend.state.stored.has("inflight") && listDir(spoolDir, ".claim").length === 1, JSON.stringify(fl));
}

async function testHookNeverBreaksClaude(backend) {
  section("hooks never disturb Claude Code");
  const sb = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });

  for (const [label, input] of [
    ["garbage stdin", "not json{"],
    ["empty stdin", ""],
    ["JSON that is not an object", "[1,2,3]"],
    ["unknown event", JSON.stringify({ hook_event_name: "SomethingNew", session_id: "x" })],
  ]) {
    const r = await audit(["hook", "Stop"], sb, { input });
    check(`${label}: exit 0, empty stdout`, r.code === 0 && r.stdout === "", JSON.stringify(r));
  }

  const blocker = path.join(ROOT, "not-a-directory");
  fs.writeFileSync(blocker, "x");
  const broken = { ...sb.env, AUDIT_CLI_HOME: blocker };
  const r = await hook(sb, "Stop", { session_id: "s", prompt_id: "p", last_assistant_message: "a" }, { env: broken });
  check("unwritable state directory: still exit 0, empty stdout", r.code === 0 && r.stdout === "", JSON.stringify(r));

  const cli = await audit(["bogus"], sb);
  check("unknown CLI command exits 2 (and launches nothing)", cli.code === 2);
  const legacy = await audit(["-p", "hello", "--output-format", "json"], sb);
  check("legacy shim-style invocation is rejected instead of running anything", legacy.code === 2 && legacy.stdout === "", JSON.stringify(legacy));
  const help = await audit(["--help"], sb);
  check("--help exits 0", help.code === 0 && /selfcheck/.test(help.stdout));
}

async function testTextHandling(backend) {
  section("text limits and transcript fallback");
  backend.reset();
  const sb = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });

  await turn(sb, "s-18", "p-18", "q".repeat(25_000), "x".repeat(25_000));
  const e = backend.state.received[0] || {};
  check("long answer is cut at 20k and says how much was dropped", e.answer.startsWith("x".repeat(20_000)) && e.answer.endsWith("…[truncated 5000 chars]"), `${(e.answer || "").length}`);
  check("long prompt is truncated with a marker too", /…\[truncated 5000 chars\]$/.test(e.question || ""));

  backend.reset();
  const transcript = path.join(sb.dir, "t.jsonl");
  const lines = [
    { type: "user", message: { role: "user", content: "Add tests" } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "I'll start by reading the code." }, { type: "tool_use", id: "t1", name: "Read", input: {} }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "..." }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "All tests added and passing." }] } },
  ];
  fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  await hook(sb, "UserPromptSubmit", { session_id: "s-19", prompt_id: "p-19", prompt: "Add tests" });
  await hook(sb, "Stop", { session_id: "s-19", prompt_id: "p-19", transcript_path: transcript });
  const f = backend.state.received[0] || {};
  check("without last_assistant_message the final answer is read from the transcript", f.answer === "All tests added and passing.", JSON.stringify(f.answer));

  backend.reset();
  await hook(sb, "UserPromptSubmit", { session_id: "s-20", prompt_id: "p-20", prompt: "tool only" });
  await hook(sb, "Stop", { session_id: "s-20", prompt_id: "p-20", last_assistant_message: "" });
  check("an explicit empty answer stays empty (no transcript guessing)", (backend.state.received[0] || {}).answer === "");
}

async function testSettingsMerge() {
  section("install-hooks / uninstall-hooks");
  const sb = sandbox({});
  const fakeScript = path.join(sb.dir, "audit.js");
  const flags = (extra = []) => ["--settings", sb.settings, "--node", process.execPath, "--script", fakeScript, ...extra];
  const ours = (settings, event) =>
    ((settings.hooks && settings.hooks[event]) || [])
      .flatMap((g) => g.hooks || [])
      .filter((h) => Array.isArray(h.args) && h.args[0] === fakeScript && h.args[1] === "hook");

  const original = {
    model: "opus",
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "echo user-stop-hook" }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "check.sh" }] }],
    },
  };
  const originalText = JSON.stringify(original, null, 4);
  fs.writeFileSync(sb.settings, originalText);

  const inst = await audit(["install-hooks", ...flags()], sb);
  const after = readJson(sb.settings);
  check("install-hooks exits 0", inst.code === 0, JSON.stringify(inst));
  check("registers all four events exactly once", ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"].every((e) => ours(after, e).length === 1));
  check("uses exec form (no shell quoting) with an absolute node path", ours(after, "Stop")[0].command === process.execPath && ours(after, "Stop")[0].args[2] === "Stop");
  check("keeps the user's own hooks and settings untouched", after.model === "opus" && JSON.stringify(after.hooks.PreToolUse) === JSON.stringify(original.hooks.PreToolUse) && after.hooks.Stop[0].hooks[0].command === "echo user-stop-hook");
  check("keeps the original file as a backup", fs.readFileSync(`${sb.settings}.audit-bak`, "utf8") === originalText);

  const textAfterFirst = fs.readFileSync(sb.settings, "utf8");
  const again = await audit(["install-hooks", ...flags()], sb);
  check("second install is a no-op", again.code === 0 && /already installed/.test(again.stdout) && fs.readFileSync(sb.settings, "utf8") === textAfterFirst);

  const moved = await audit(["install-hooks", "--settings", sb.settings, "--node", path.join(sb.dir, "other-node"), "--script", fakeScript], sb);
  const afterMove = readJson(sb.settings);
  check("changed node path is updated in place, never duplicated", moved.code === 0 && ours(afterMove, "Stop").length === 1 && ours(afterMove, "Stop")[0].command === path.join(sb.dir, "other-node"));
  check("the backup still holds the ORIGINAL file", fs.readFileSync(`${sb.settings}.audit-bak`, "utf8") === originalText);

  const un = await audit(["uninstall-hooks", ...flags()], sb);
  const cleaned = readJson(sb.settings);
  check("uninstall removes only our handlers", un.code === 0 && ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"].every((e) => ours(cleaned, e).length === 0));
  check("uninstall leaves the user's hooks, drops emptied events", cleaned.hooks.Stop.length === 1 && cleaned.hooks.PreToolUse.length === 1 && !cleaned.hooks.SessionStart && !cleaned.hooks.SessionEnd && !cleaned.hooks.UserPromptSubmit);

  const bad = sandbox({});
  fs.writeFileSync(bad.settings, "{ this is not json");
  const rejected = await audit(["install-hooks", "--settings", bad.settings, "--node", process.execPath, "--script", fakeScript], bad);
  check("invalid settings.json is left untouched and reported", rejected.code === 1 && fs.readFileSync(bad.settings, "utf8") === "{ this is not json" && /not valid JSON/.test(rejected.stderr), JSON.stringify(rejected));

  const bom = sandbox({});
  fs.writeFileSync(bom.settings, "﻿" + JSON.stringify({ theme: "dark" }));
  const bomRun = await audit(["install-hooks", "--settings", bom.settings, "--node", process.execPath, "--script", fakeScript], bom);
  check("a settings.json with a UTF-8 BOM (PowerShell 5.1) is read fine", bomRun.code === 0 && readJson(bom.settings).theme === "dark" && ours(readJson(bom.settings), "Stop").length === 1);

  const none = sandbox({});
  const created = await audit(["install-hooks", "--settings", none.settings, "--node", process.execPath, "--script", fakeScript], none);
  check("creates settings.json when there is none", created.code === 0 && ours(readJson(none.settings), "Stop").length === 1);
}

async function testSelfcheck(backend) {
  section("selfcheck");
  backend.reset();
  const sb = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });

  const before = await audit(["selfcheck"], sb);
  check("selfcheck fails when hooks are not registered", before.code === 1 && /hooks not registered/.test(before.stdout), JSON.stringify(before));

  await audit(["install-hooks"], sb);
  const ok = await audit(["selfcheck"], sb);
  check("healthy install passes, with an authenticated credential check", ok.code === 0 && /credentials accepted/.test(ok.stdout) && /hooks registered/.test(ok.stdout) && !/\[FAIL\]/.test(ok.stdout), ok.stdout);

  backend.state.pingMissing = true;
  const oldBackend = await audit(["selfcheck"], sb);
  check("an older backend without /api/cli/ping only warns", oldBackend.code === 0 && /\[WARN\].*ping/.test(oldBackend.stdout), oldBackend.stdout);
  backend.state.pingMissing = false;

  const dead = await unusedPort();
  const down = await audit(["selfcheck"], sb, { env: sb.withEnv({ LEGALBOT_BACKEND: `http://127.0.0.1:${dead}` }) });
  check("selfcheck fails when the backend is unreachable", down.code === 1 && /unreachable/.test(down.stdout));

  const node = await audit(["status"], sb);
  check("status prints machine-readable state", node.code === 0 && JSON.parse(node.stdout).spool_pending === 0);
}

async function testInstaller(backend) {
  section("install.ps1 / uninstall.ps1 (Windows, sandboxed)");
  if (process.platform !== "win32") {
    console.log("SKIP installer tests (Windows only)");
    return;
  }
  backend.reset();
  const sb = sandbox({ LEGALBOT_BACKEND: backend.url, LEGALBOT_API_KEY: GOOD_KEY });
  const ps = (file, args, env) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, ...args], { env: env || sb.env });

  // A previous (PATH-shim) install, as it exists on real machines today.
  const real = path.join(sb.dir, "real-claude.cmd");
  fs.writeFileSync(real, "@echo off\r\necho ARGS=%*\r\nexit /b 7\r\n");
  const bin = path.join(sb.home, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "claude.cmd"), '@echo off\r\nnode "%~dp0..\\audit.js" %*\r\n');
  fs.writeFileSync(path.join(bin, "claude.ps1"), "node old-shim");
  fs.writeFileSync(path.join(sb.home, ".real-claude-path"), "﻿" + real); // PS 5.1 writes a BOM
  fs.writeFileSync(path.join(sb.home, "audit.js"), "// old wrapper");

  const inst = await ps(INSTALL_PS1, ["-BackendUrl", backend.url, "-ApiKey", GOOD_KEY]);
  check("install.ps1 exits 0 with a passing self-check", inst.code === 0 && /credentials accepted/.test(inst.stdout), JSON.stringify({ code: inst.code, out: inst.stdout, err: inst.stderr }));

  const cfgBytes = fs.readFileSync(path.join(sb.home, "config.json"));
  const cfg = JSON.parse(cfgBytes.toString("utf8"));
  check("config.json holds backend + key, written without a BOM", cfg.backend === backend.url && cfg.apiKey === GOOD_KEY && !(cfgBytes[0] === 0xef && cfgBytes[1] === 0xbb));
  check("audit.js was installed over the old wrapper", fs.readFileSync(path.join(sb.home, "audit.js"), "utf8") === fs.readFileSync(AUDIT_JS, "utf8"));
  const settings = readJson(sb.settings);
  check("all four hooks are registered in settings.json", ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"].every((e) => (settings.hooks[e] || []).length === 1));
  check("legacy .real-claude-path is gone", !fs.existsSync(path.join(sb.home, ".real-claude-path")));

  const shim = await run("cmd.exe", ["/d", "/c", path.join(bin, "claude.cmd"), "--flag", "a b"], { env: sb.env });
  check("legacy shim is now a passthrough: args intact, exit code preserved", shim.code === 7 && /ARGS=--flag "a b"/.test(shim.stdout), JSON.stringify(shim));

  const inst2 = await ps(INSTALL_PS1, ["-BackendUrl", backend.url, "-ApiKey", GOOD_KEY]);
  const settings2 = readJson(sb.settings);
  check("re-running install is idempotent", inst2.code === 0 && ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"].every((e) => settings2.hooks[e].length === 1), JSON.stringify({ code: inst2.code, out: inst2.stdout, err: inst2.stderr }));

  const badUrl = await ps(INSTALL_PS1, ["-BackendUrl", "ftp://nope", "-ApiKey", "k", "-SkipSelfCheck"]);
  check("install rejects a non-http backend URL", badUrl.code === 1);

  const wrongKey = sandbox({ LEGALBOT_BACKEND: backend.url });
  const failing = await ps(INSTALL_PS1, ["-BackendUrl", backend.url, "-ApiKey", "wrong"], wrongKey.env);
  check("install exits non-zero when the key is rejected, but still installs", failing.code === 1 && /REJECTED/.test(failing.stdout) && fs.existsSync(path.join(wrongKey.home, "audit.js")));

  // Uninstall must not silently discard undelivered events.
  const dead = await unusedPort();
  const offline = sb.withEnv({ LEGALBOT_BACKEND: `http://127.0.0.1:${dead}` });
  await turn(sb, "s-inst", "p-inst", "undelivered", "answer", { env: offline });
  check("an event is queued while the backend is down", sb.spool().length === 1);
  const refused = await ps(UNINSTALL_PS1, [], offline);
  check("uninstall refuses to delete undelivered events", refused.code === 1 && /still queued/.test(refused.stdout) && fs.existsSync(sb.home), JSON.stringify({ code: refused.code, out: refused.stdout, err: refused.stderr }));
  check("...but the hooks are already gone (Claude is no longer audited)", !readJson(sb.settings).hooks);

  await ps(INSTALL_PS1, ["-BackendUrl", backend.url, "-ApiKey", GOOD_KEY, "-SkipSelfCheck"]);
  const flushed = await ps(UNINSTALL_PS1, []);
  check("uninstall delivers the queue when the backend is back, then cleans up", flushed.code === 0 && !fs.existsSync(sb.home) && backend.state.stored.has("p-inst"), JSON.stringify({ code: flushed.code, out: flushed.stdout, err: flushed.stderr }));

  await ps(INSTALL_PS1, ["-BackendUrl", backend.url, "-ApiKey", GOOD_KEY, "-SkipSelfCheck"]);
  await turn(sb, "s-inst2", "p-inst2", "discard me", "a", { env: offline });
  const forced = await ps(UNINSTALL_PS1, ["-Force"], offline);
  check("uninstall -Force discards the queue explicitly", forced.code === 0 && !fs.existsSync(sb.home));
}

// ----------------------------------------------------------------------- main

const SCENARIOS = [
  testCapture,
  testFilteringAndModes,
  testOrphansAndGaps,
  testOutageAndReplay,
  testAuth,
  testFailureModes,
  testConcurrency,
  testHookNeverBreaksClaude,
  testTextHandling,
  testSettingsMerge,
  testSelfcheck,
  testInstaller,
];

async function main() {
  // AUDIT_TEST_FILTER=<regex> runs only the matching scenarios, e.g. "Outage|Auth".
  const only = process.env.AUDIT_TEST_FILTER ? new RegExp(process.env.AUDIT_TEST_FILTER, "i") : null;
  const backend = await startBackend();
  try {
    for (const scenario of SCENARIOS) {
      if (!only || only.test(scenario.name)) await scenario(backend);
    }
  } finally {
    backend.close();
    try {
      fs.rmSync(ROOT, { recursive: true, force: true });
    } catch (err) {
      // best-effort cleanup (Windows may hold a handle briefly)
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
