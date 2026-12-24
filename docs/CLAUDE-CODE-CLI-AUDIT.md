# Claude Code CLI Audit — Technical Guide

| | |
|---|---|
| **Feature name** | Claude Code CLI Audit (hook-based audit client) |
| **Repository** | AI-Audit-Trail (`cli-audit/`) |
| **Role** | Records your `claude` usage on the tamper-evident hash chain |
| **Document type** | How it works, architecture, delivery guarantees, usage, configuration, troubleshooting, testing |
| **Tested against** | Claude Code 2.1.269, Node 24, real FastAPI backend (see §14) |
| **Last updated** | 26 September 2026 |
| **Audience** | Engineers, technical leads, compliance reviewers |

> **Migrating from the old wrapper?** Earlier versions shadowed the `claude` command on `PATH` and rebuilt
> conversations from transcript files. That design was replaced (see §15). Re-run `install.ps1`; it converts
> the old shim into a harmless passthrough and registers hooks instead.

---

## 1. TL;DR

Claude Code has an official **hooks** mechanism: it calls a program of your choosing at defined moments
and hands it the exact data. This feature registers four hooks. On every turn Claude Code passes the
**exact prompt** and the **exact final answer** to `audit.js`, which stores the pair in a durable local
queue and delivers it to the backend's hash chain (`POST /api/cli/events`).

- **Nothing sits in front of `claude`.** No PATH shim, no wrapper process, no argument handling. `claude`
  behaves exactly as if the feature were not installed.
- **Nothing is lost.** An event leaves the local queue only after the backend confirms it. Outages, wrong keys and
  crashes delay delivery; they never drop events.
- **Nothing is duplicated.** Every event has a stable id; a replay returns the existing entry instead of appending a copy.
- **Per turn, not per session.** A closed terminal or crash loses at most the turn in flight.

---

## 2. Guarantees

| Guarantee | How it is met |
|---|---|
| Never blocks or breaks Claude Code | Hooks always exit `0` and print nothing to stdout; all failures are swallowed and logged locally. Network work is bounded (§6). |
| Correct pairing | The prompt comes from `UserPromptSubmit`, the answer from `Stop.last_assistant_message`, joined on Claude Code's own `prompt_id`. No guessing from transcript files. |
| No silent loss | Durable spool; an event is deleted only after a 2xx that contains an `entry_hash`. |
| No duplicates | `client_event_id` (= `prompt_id`) + a unique index on the server. |
| Loud misconfiguration | `selfcheck` performs an *authenticated* check and exits non-zero on a rejected key. |
| Honest truncation | Text over 20,000 characters is cut and ends with `…[truncated N chars]`. |

---

## 3. Architecture

| # | Component | Where | Role |
|---|---|---|---|
| 1 | **Claude Code hooks** | `~/.claude/settings.json` | Four entries call `node audit.js hook <Event>`. Written and removed by `install-hooks` / `uninstall-hooks`; other hooks are never touched. |
| 2 | **`audit.js`** | `%USERPROFILE%\.audit-cli\audit.js` | Dependency-free Node ≥ 18 program: hook handler, spool, delivery, `selfcheck`, `flush`, `status`. |
| 3 | **Local state** | `%USERPROFILE%\.audit-cli\` | `config.json`, `pending/`, `spool/`, `spool/dead/`, `state/`, `audit.log`. |
| 4 | **Backend** | FastAPI + database | `POST /api/cli/events` (idempotent), `GET /api/cli/ping`; entries join the SHA-256 hash chain. |
| 5 | **Frontend** | React | The **Claude Code Audit** page groups `claude_code_cli` records into sessions. |

```mermaid
graph LR
    subgraph "Your machine"
        CC["Claude Code<br/>(unchanged, no wrapper)"]
        H["audit.js hook<br/>(called by Claude Code)"]
        P["pending/<br/>prompt awaiting its answer"]
        S["spool/<br/>durable outbox"]
        D["spool/dead/<br/>rejected forever"]
    end
    subgraph "Servers"
        API["POST /api/cli/events"]
        DB[("Audit table +<br/>hash chain")]
        FE["Claude Code Audit page"]
    end
    CC -->|"hook JSON on stdin"| H
    H --> P
    H -->|"prompt + final answer"| S
    S -->|"delivered only when confirmed"| API
    S -.->|"400/409/413/422"| D
    API --> DB --> FE
```

### 3.1 One turn

```mermaid
sequenceDiagram
    participant U as You
    participant C as Claude Code
    participant A as audit.js
    participant B as Backend
    U->>C: types a prompt
    C->>A: UserPromptSubmit {prompt, prompt_id, session_id}
    A->>A: write pending/<prompt_id>.json
    Note over C: works: tools, sub-agents, long runs
    C->>A: Stop {last_assistant_message, prompt_id}
    A->>A: pair prompt + answer → spool/ (durable)
    A->>B: POST /api/cli/events {client_event_id = prompt_id}
    B-->>A: 200 + entry_hash
    A->>A: delete spool file
```

---

## 4. Installation

### 4.1 Prerequisites

- Windows (installer is PowerShell; `audit.js` itself is cross-platform).
- **Node.js 18 or newer** on `PATH` (uses the built-in `fetch`). The installer checks and records node's absolute path.
- **Claude Code** with hooks support (tested with 2.1.269). Hooks are registered in *exec form* (`command` + `args`), so no shell quoting is involved.
- The backend URL and its `SERVICE_API_KEY` (or a user session token).

### 4.2 Install

```powershell
cd cli-audit
powershell -ExecutionPolicy Bypass -File install.ps1 -BackendUrl https://your-backend -ApiKey <SERVICE_API_KEY>
```

Omit the parameters to be prompted (the key is read as a secure string). Re-run after upgrading `audit.js`,
changing Node, or rotating the key.

### 4.3 What `install.ps1` does

1. Verifies Node ≥ 18 and records its absolute path.
2. Writes `~/.audit-cli/config.json` (UTF-8, no BOM) and restricts it to the current user with `icacls`, because it contains the key. Warns if the URL is plain `http://` to a non-local host.
3. **Migrates an old wrapper install** if present: rewrites `bin\claude.cmd` / `claude.ps1` as plain passthroughs to the real `claude` (terminals opened before the install keep working), removes `.real-claude-path`, and removes `.audit-cli\bin` from the User `PATH` by editing the registry value directly so `REG_EXPAND_SZ` entries are not flattened.
4. Copies `audit.js` to `~/.audit-cli/` and runs `audit.js install-hooks`, which merges the four hooks into `~/.claude/settings.json` (creating it if needed, keeping a one-time `settings.json.audit-bak` of the original, preserving every other setting and hook, refusing to touch a file that is not valid JSON).
5. Runs `selfcheck`. If it reports a problem the installer still leaves everything installed and safely queueing, but **exits non-zero** so it is not missed.

Start a **new** Claude Code session afterwards — hooks are read at startup.

### 4.4 Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File uninstall.ps1 [-Force]
```

Removes the hooks (yours are kept), removes any legacy PATH entry, **delivers anything still queued**, then deletes `~/.audit-cli`.
It refuses to delete undelivered events unless you pass `-Force`, and it keeps `audit.js` if the hooks could not be removed (so Claude Code never reports a missing hook script). Claude Code itself is never touched.

---

## 5. How capture works

| Hook | Handler | Notes |
|---|---|---|
| `SessionStart` | records the session start time in `state/` | `startup`/`resume` restart the clock; `clear`/`compact` continue it. |
| `UserPromptSubmit` | writes `pending/<prompt_id>.json` | Prints **nothing** — stdout of this hook is injected into the conversation. |
| `Stop` | joins the pending prompt with `last_assistant_message`, enqueues, then does a bounded delivery attempt | The answer is the **final** message of the turn, not the narration before tool calls. |
| `SessionEnd` | closes leftover turns, enqueues the session marker (interactive only), bounded delivery attempt | Claude Code gives this hook only ~1.5 s by default; the installed timeout is 10 s. |

Rules that matter:

- **Sub-agents are ignored** (`agent_id` present) — only real user turns are audited.
- **`claude -p`** (entrypoint `sdk-cli`) is recorded as `session_type = "command"` with the turn duration and no session marker. Everything else is `"interactive"`.
- **Interrupted turns** (Esc, crash, kill): a prompt that never reached `Stop` is recorded with the answer `(no response captured: turn interrupted or session ended)` when its session ends, or after 2 hours as a safety net. A long-running turn is never swept early.
- **Older Claude Code** without `last_assistant_message`: the final answer is read from the tail of `transcript_path` instead.
- **Identity** comes from `~/.claude.json` (`oauthAccount`), overridable in `config.json` or `LEGALBOT_USER_ID` / `LEGALBOT_USER_NAME`. `CLAUDE_CONFIG_DIR` is honoured.

---

## 6. Delivery

Each event is one file in `~/.audit-cli/spool/`, written atomically (temp file + rename). There is no shared index file, so concurrent Claude sessions cannot corrupt or race each other.

**Delivery attempt (`flush`)**, oldest first:

| Backend answer | Action |
|---|---|
| 2xx **with** `entry_hash` | Delete the spool file. |
| 2xx without `entry_hash` (wrong server, HTML page) | Keep — not proof of delivery. |
| 401 / 403 | Keep; pause delivery for 5 min; `selfcheck` reports *rejected credentials*. |
| Network error, timeout, 5xx, 404, 429 | Keep; pause delivery for 60 s. |
| 400 / 409 / 413 / 422 | Move to `spool/dead/` so one poisoned event can never block the queue. |

- **Circuit breaker:** a flush stops at the first transient failure — a struggling backend sees one request, not one per queued event.
- **Latency budget:** 4 s inside `Stop`, 3 s inside `SessionEnd`, 5 s per request, 30 s for the explicit `flush` command. While a pause is active, hooks skip the network entirely and only enqueue.
- **Concurrency:** a flusher claims a file by renaming it, so two flushers never send the same event. A claim abandoned by a crashed process is released after 2 minutes.
- **Idempotency:** `client_event_id` is the turn's `prompt_id` (session markers use `end-<session>-<start>`). If a POST succeeded but its acknowledgement was lost, the replay returns the existing entry.

---

## 7. Backend

### 7.1 `POST /api/cli/events`

Authentication: `Authorization: Bearer <SERVICE_API_KEY>`; a valid user session token is also accepted, in which case identity is derived server-side.

```json
{
  "source_type": "claude_code_cli",
  "user_id": "you@example.com",
  "user_display_name": "Your Name",
  "question": "Refactor the parser",
  "answer": "Done: the parser is refactored.",
  "session_id": "7f5cd5b5-d5ae-46e2-b532-81b6ceb8d18b",
  "session_type": "interactive",
  "duration_ms": 120000,
  "hostname": "WORKSTATION-1",
  "client_event_id": "126c4cd5-855d-4e37-86b6-616bd91a160c"
}
```

`client_event_id` (max 200 chars) is optional; clients that omit it behave exactly as before. On a repeat of an id:

- same author → `200` with the **existing** entry (nothing appended);
- different author → `409`, with no data returned (an id cannot be used to read someone else's entry).

`client_event_id` is stored in an indexed, unique column and is **not** part of the hashed fields, so it does not change how the chain is computed or verified.

Field mapping onto the chain is unchanged (`ai_system` = `Claude Code (command|interactive)`, `input_source` = `terminal_cli`, `policy_invoked` = `claude_code_usage_policy_v1`, `reasoning_summary` = first 2,000 characters of the answer, etc.); the entry is hashed and linked to the previous one by the same audit-service function as every other source.

### 7.2 `GET /api/cli/ping`

Accepts exactly what the ingest endpoint accepts and writes **nothing** to the chain. Returns `{"ok": true, "principal": "service"|"user"}`, or `401`. Used by `selfcheck` to verify credentials without polluting the audit trail. An older backend without this route answers `404`; `selfcheck` then warns instead of failing.

### 7.3 Listing, export, verification

Unchanged: `GET /api/audit-logs?source_type=claude_code_cli` feeds the Claude Code Audit page; the general Audit Trail page uses `exclude_source_types=claude_code_cli`; `GET /api/audit-logs/verify` walks the whole chain and returns `{"valid": true}` or the first broken `response_id`.

---

## 8. Frontend

The **Claude Code Audit** tab (audit roles only) fetches immediately and every 15 s, and groups records by `session_id`. Each card shows the session id, user, start, duration and host; expanding it lists every exchange and the entry hash, and **Export CSV** downloads one row per record. The session marker (`(interactive session)`) supplies the duration for interactive sessions; `claude -p` runs carry their own duration.

---

## 9. Usage

```powershell
node $env:USERPROFILE\.audit-cli\audit.js selfcheck   # verify everything, incl. an authenticated credential check
node $env:USERPROFILE\.audit-cli\audit.js status      # spool / dead / pending counts, backoff state (JSON)
node $env:USERPROFILE\.audit-cli\audit.js flush       # deliver the queue now (ignores the backoff pause)
```

Then just use `claude` as usual and watch the **Claude Code Audit** tab.

`selfcheck` output:

```
[ OK ] node v24.15.0
[ OK ] config: C:\Users\you\.audit-cli\config.json
[ OK ] identity: Your Name <you@example.com>
[ OK ] hooks registered in C:\Users\you\.claude\settings.json
[ OK ] backend reachable (HTTP 200)
[ OK ] credentials accepted (service)
[ OK ] spool empty
```

Exit code is non-zero if any line is `[FAIL]`.

---

## 10. Configuration

`~/.audit-cli/config.json` (written by the installer; environment variables override it):

| Field | Env override | Purpose | Default |
|---|---|---|---|
| `backend` | `LEGALBOT_BACKEND` | Backend base URL | `http://127.0.0.1:8000` |
| `apiKey` | `LEGALBOT_API_KEY` (or `AGENT_AUDIT_TOKEN`) | Sent as `Authorization: Bearer` | empty |
| `userId` | `LEGALBOT_USER_ID` | Identity override | from `~/.claude.json` |
| `userName` | `LEGALBOT_USER_NAME` | Display-name override | from `~/.claude.json` |

Other variables: `AUDIT_CLI_HOME` (state directory, default `~/.audit-cli`), `LEGALBOT_LOCAL_LOG` (diagnostic log path), `CLAUDE_CONFIG_DIR` (Claude Code's own relocation of `~/.claude`).

**Removed** (no longer used): `LEGALBOT_REAL_CLAUDE`, `LEGALBOT_TRANSCRIPT_DIR`, `LEGALBOT_UPLOADED_FILE`.

| Path | Purpose |
|---|---|
| `~/.claude/settings.json` | Holds the four hook entries (original backed up once as `settings.json.audit-bak`) |
| `~/.audit-cli/audit.js` | The client |
| `~/.audit-cli/config.json` | Backend URL + key (user-only permissions) |
| `~/.audit-cli/pending/` | Prompts waiting for their answer |
| `~/.audit-cli/spool/` | Durable outbox; `spool/dead/` holds permanently rejected events |
| `~/.audit-cli/state/` | Session start times, delivery pause marker |
| `~/.audit-cli/audit.log` | Diagnostics only (rotated at 1 MB). Contains **no** prompt or answer text |

---

## 11. Troubleshooting

**Nothing appears on the page.** Run `selfcheck`. `[FAIL] hooks not registered` → run `install.ps1`; start a *new* Claude Code session. `[FAIL] backend REJECTED the credentials` → fix `apiKey` (`install.ps1 -ApiKey ...`); queued events deliver afterwards (`flush`). `spool` non-empty → the backend is down or rejecting; nothing is lost.

**`hook command not found` / hook errors inside Claude Code.** Node moved or was upgraded: re-run `install.ps1` so the absolute path is refreshed.

**Events in `spool/dead/`.** The backend rejected them permanently (validation error, or an id owned by another user). Inspect the JSON and the backend log; they are never retried.

**"(prompt not captured)".** A `Stop` arrived with no recorded prompt — typically the hooks were installed mid-turn.

**"(no response captured …)".** The turn never finished (interrupted or the session ended). The prompt is still on record.

**Identity shows `unknown`.** `~/.claude.json` had no account; set `userId` / `userName` in `config.json`.

**Slow first turn after an outage starts.** With a black-holed backend the first affected turn can wait up to ~4 s, then hooks skip the network for 60 s.

---

## 12. Security & data integrity

- **Chain integrity:** every entry is linked by hash to the previous one; `Verify Chain` pinpoints any edited record.
- **Access control:** Claude records are visible only to audit roles.
- **Credentials at rest:** `config.json` is restricted to the current user. The key travels only in the `Authorization` header — use `https://`.
- **No code injection surface:** hooks use exec form, so prompt text never passes through a shell.
- **Diagnostics carry no content:** `audit.log` holds ids, lengths and error kinds only. The *spool* does hold prompts and answers until delivered.

**Known limitations (be explicit about these with reviewers)**

- **Identity is client-asserted.** With the shared service key, any holder can submit an entry under any `user_id`. Per-user or per-device credentials need a backend login flow (not part of this change).
- **Hooks are user-editable configuration**, exactly as the old PATH shim was: a user can remove them or run Claude Code with different settings. For enforcement, deploy the hooks through Claude Code's managed (organisation-level) settings.
- **Only the final answer is captured**, not intermediate tool calls or file edits. `PostToolUse` capture would be a follow-up.
- **No secret redaction** of prompts/answers before upload.
- **VS Code / other front-ends:** hooks are a Claude Code feature and should apply wherever the same settings are read, but only the CLI (`claude` and `claude -p`) is covered by this repository's tests.
- The unhashed metadata columns (`session_id`, `duration_ms`, `hostname`, `client_event_id`) are not covered by the hash chain, as was already the case for the existing metadata.

---

## 13. Developers — testing

```bash
node cli-audit/test-audit.js          # 94 checks, no dependencies, portable (Windows + Linux)
AUDIT_TEST_FILTER="Outage|Auth" node cli-audit/test-audit.js   # run selected scenarios
cd backend && python -m pytest tests/test_cli_events.py tests/test_migrations.py -q
```

The suite drives the real `audit.js` as a child process, exactly as Claude Code does (JSON on stdin), against an in-process fake backend that enforces auth, dedupes on `client_event_id`, and can hang, return 500, return HTML, or reject with 422. Every scenario runs in a private sandbox (`AUDIT_CLI_HOME` + `CLAUDE_CONFIG_DIR`); nothing touches your real `~/.audit-cli` or `~/.claude`. Scenarios: capture and pairing, sub-agents and `-p`, session markers, interrupted turns, outage and exactly-once replay, bad credentials, hung/failing/hostile backends, dead-lettering, concurrent flushers and stale claims, hooks never disturbing Claude (garbage stdin, unwritable state), truncation, transcript fallback, settings merge/uninstall, `selfcheck`, and (Windows only) the sandboxed `install.ps1` / `uninstall.ps1` including migration of a legacy shim. CI runs it on `ubuntu-latest` and `windows-latest`.

---

## 14. What was verified against the real stack

- Real Claude Code 2.1.269 `-p`, hooks generated by `install-hooks`, real FastAPI backend on an isolated database: one entry with the **final** answer (not the narration before a tool call), identity auto-detected, `client_event_id` = `prompt_id`, hash chain valid.
- Backend stopped mid-flight: Claude answered normally, the event waited in the spool with its full question and answer; after restart `flush` delivered it exactly once, a second `flush` was a no-op, the chain stayed valid, `selfcheck` all green.

---

## 15. Why this replaced the wrapper

The original design shadowed `claude` on `PATH` and rebuilt conversations from transcript files after exit. A review found, among others: uploads rejected with 401 (no key was ever configured) and lost; the local log kept only the question, so nothing could be replayed; Q&A pairs zipped by index (one real transcript had 4 prompts and 102 assistant text records, so answers were attributed to the wrong prompts); a `cmd.exe` command-injection path through prompt text; flags, piped stdin and subcommands not passed through faithfully; a 5-minute kill of long `-p` runs; a lockout if the real `claude` moved; and whole sessions lost when a terminal closed. Hooks remove that whole class of problem instead of patching each symptom.
