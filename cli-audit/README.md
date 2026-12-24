# Claude Code CLI Audit

Audits your **Claude Code** usage onto the AI Audit Trail hash chain using Claude Code's official **hooks**.
Nothing is placed in front of `claude` — no PATH shim, no wrapper process.

> Full documentation (architecture, diagrams, delivery guarantees, troubleshooting, limitations): [`../docs/CLAUDE-CODE-CLI-AUDIT.md`](../docs/CLAUDE-CODE-CLI-AUDIT.md).

## How it works

`install.ps1` registers four hooks in `~/.claude/settings.json`. On every turn Claude Code hands `audit.js`:

| Hook | Data | What happens |
|---|---|---|
| `UserPromptSubmit` | the exact prompt + `prompt_id` | held as *pending* |
| `Stop` | the final answer (`last_assistant_message`) + `prompt_id` | paired with the prompt, queued, delivered |
| `SessionStart` / `SessionEnd` | session id | session duration marker (interactive sessions) |

Events go into a durable spool (`~/.audit-cli/spool/`) and are deleted **only after the backend confirms them**
(`POST /api/cli/events`). Outages, a wrong key or a crash delay delivery; they never lose an event. Each event carries a
stable `client_event_id`, so a replay never creates a duplicate chain entry.

## Install

Requires Node 18+ and Claude Code with hooks support.

```powershell
cd cli-audit
powershell -ExecutionPolicy Bypass -File install.ps1 -BackendUrl https://your-backend -ApiKey <SERVICE_API_KEY>
```

Omit the parameters to be prompted. Then start a **new** Claude Code session and check the **Claude Code Audit** tab
(login as an audit role, e.g. `alice` / `demo123`). Re-run `install.ps1` after upgrading `audit.js`, changing Node, or
rotating the key. An older PATH-shim install is migrated automatically.

## Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File uninstall.ps1        # add -Force to discard undelivered events
```

Removes the hooks (your own are kept), delivers anything still queued, and deletes `~/.audit-cli`.

## Everyday commands

```powershell
node $env:USERPROFILE\.audit-cli\audit.js selfcheck   # node, config, hooks, backend, AUTHENTICATED credential check
node $env:USERPROFILE\.audit-cli\audit.js status      # spool / dead / pending counts
node $env:USERPROFILE\.audit-cli\audit.js flush       # deliver the queue now
```

## Configuration

`~/.audit-cli/config.json` (written by the installer, readable only by you). Environment variables override it.

| Field | Env var | Purpose | Default |
|---|---|---|---|
| `backend` | `LEGALBOT_BACKEND` | Backend URL | `http://127.0.0.1:8000` |
| `apiKey` | `LEGALBOT_API_KEY` | `SERVICE_API_KEY`, sent as `Authorization: Bearer` | empty |
| `userId` | `LEGALBOT_USER_ID` | Identity override | from `~/.claude.json` |
| `userName` | `LEGALBOT_USER_NAME` | Display-name override | from `~/.claude.json` |

Also: `AUDIT_CLI_HOME` (state dir), `LEGALBOT_LOCAL_LOG` (diagnostic log), `CLAUDE_CONFIG_DIR` (honoured).
`LEGALBOT_REAL_CLAUDE`, `LEGALBOT_TRANSCRIPT_DIR` and `LEGALBOT_UPLOADED_FILE` from the old wrapper are no longer used.

## Development & tests

No dependencies, plain Node, portable (Windows + Linux):

```bash
node test-audit.js                                  # 94 checks against an in-process fake backend
AUDIT_TEST_FILTER="Outage|Auth" node test-audit.js  # selected scenarios
cd ../backend && .venv/Scripts/python -m pytest tests/test_cli_events.py tests/test_migrations.py -q
```

The suite runs the real `audit.js` exactly as Claude Code does (JSON on stdin) in private sandboxes; it never touches
your real `~/.audit-cli` or `~/.claude`. CI runs it on Ubuntu and Windows (`.github/workflows/ci.yml`).

## Notes and limits

- Only the **final** answer of each turn is recorded (not intermediate tool calls); sub-agent activity is ignored.
- Text over 20,000 characters is cut and ends with `…[truncated N chars]`.
- `claude -p` runs are recorded as `command` sessions; everything else as `interactive`.
- The shared service key means identity is client-asserted; per-user credentials are a backend follow-up.
- Hooks are user-editable settings; for enforcement deploy them via Claude Code's managed settings.
