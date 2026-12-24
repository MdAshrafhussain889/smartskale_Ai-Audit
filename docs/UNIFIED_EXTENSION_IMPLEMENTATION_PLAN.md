# Unified AI Audit Trail Extension — Implementation Plan (Claude + Microsoft Copilot)

**Status:** Planning document only. No code has been written or changed as part of producing this document.
**Scope of research:** Static repository analysis (source code, git history, tests, docs) plus grounded technical reasoning. **No live browser session was opened against claude.ai or copilot.com while writing this document** — that was an explicit scoping decision for this pass, not an oversight. Every claim about live platform behavior is labeled:

- **[VERIFIED]** — confirmed by reading this repository's code/tests/git history directly.
- **[INFERRED]** — a reasoned technical judgment based on verified facts, not itself observed.
- **[UNVERIFIED — REQUIRES BROWSER TESTING]** — unknown until a developer opens real Chrome DevTools against the live site. Treated as a blocking prerequisite before writing the corresponding code, not a detail to guess at.

Do not treat any `[UNVERIFIED]` item as settled. This document is deliberately conservative about what it claims to know.

---

## 1. Executive Summary

**Purpose.** This document plans a single, unified Chrome (Manifest V3) extension that captures AI-conversation usage on two platforms — `claude.ai` and `copilot.com` — and reports normalized audit events to the existing FastAPI backend (`POST /api/detector/event`, deployed at `https://ai-audit-trail.onrender.com`, persisted to Supabase Postgres).

**Supported platforms.**
- Claude (`claude.ai`, `www.claude.ai`) — capture already exists and works for *input*; response capture is unreliable. **[VERIFIED]**
- Microsoft Copilot at `copilot.com` — **no capture code for this literal domain exists anywhere in this repository's history.** **[VERIFIED — absence confirmed]** Earlier, now-abandoned code targeted `copilot.microsoft.com` and `github.com/copilot`, which are different products/domains from `copilot.com`. Whether `copilot.com` is even a distinct application (vs. a redirect to one of those, or to `m365.cloud.microsoft`, or to `bing.com/chat`) is **[UNVERIFIED — REQUIRES BROWSER TESTING]**.

**Existing problems (confirmed causes, not symptoms).**
1. `extension-client/inject.js:46-49` unconditionally aborts and drops the entire capture event — before it ever reaches the storage queue — whenever response-text extraction yields an empty string, even if the input text was captured successfully. Nothing is queued, nothing retried; the only trace is an invisible `console.log` in the page's own DevTools console.
2. The response parser `parseClaudeSSE()` (`extension-client/capture-lib.js:99-124`) only recognizes two SSE payload shapes (`parsed.completion`, `parsed.delta.text`). Any other current or future Claude streaming event shape yields silent empty output, triggering (1).
3. Even when a capture *does* reach the backend, `backend/main.py:797-823` requires **both** `input_text` and `output_text` to be non-empty (after 100-word truncation) or the whole entry is downgraded to a generic "site visit" record, discarding the captured prompt text and writing a canned sentence that inaccurately claims "prompts, responses, and page content are never captured" (`backend/main.py:816-817`) — untrue when a capture attempt actually occurred but was incomplete.
4. `chrome.debugger`/Chrome DevTools Protocol (CDP) was tried previously (`git show HEAD:extension-debugger/background.js`) and abandoned specifically because `Network.loadingFinished` does not reliably fire for `fetch()`-initiated `text/event-stream` (SSE) responses — a documented Chromium limitation, not an implementation bug. That means CDP-based response capture for **any** modern streaming chat UI (Claude or Copilot) is a fundamentally unreliable foundation, not merely one this repo implemented poorly.

**Proposed implementation direction.** Keep the current MAIN-world `fetch()`-patch capture mechanism (it is the *correct* choice per the CDP failure above), but restructure it into: (a) a platform-detection layer with one adapter per platform instead of one hardcoded Claude parser; (b) a capture pipeline that **decouples** input-capture success from output-capture success, so partial captures are queued and sent (with a `capture_status` flag) instead of silently discarded; (c) a DOM-`MutationObserver` fallback that can supply `output_text` when network-level parsing fails, for either platform; (d) a Copilot adapter that ships **disabled behind a feature flag** until a developer has confirmed real request/response shapes in a live browser, because guessing here would reproduce the exact silent-failure problem this plan exists to fix.

**Expected benefits.** No more silent, total data loss on Claude captures. A structured, extensible path to add Copilot (and, later, other platforms) without hardcoding platform logic into the transport layer. No backend schema changes required to ship the reliability fix for Claude — the existing `DetectorEventRequest` contract already tolerates partial captures (they land as "visit" records, which is what happens today anyway for a dropped event, except now the input text that *was* captured is preserved instead of thrown away).

**Main technical risks (see Section 19 for the full register).** The identity and wire format of `copilot.com` are completely unknown to this codebase and must be treated as the single largest unresolved risk. Streaming/SSE formats on both platforms can change without notice (Claude's already has, per the symptom that motivated this project). MV3 service-worker lifecycle (suspension/restart) can interrupt in-flight queue flushes. There is no server-side deduplication anywhere in the backend today, so any retry logic must be conservative about not creating duplicate rows.

**This document does not claim guaranteed success.** Every design decision below is falsifiable by real browser testing, and Section 15/20 make that testing a hard gate before calling any of this production-ready.

---

## 2. Existing Project Assessment

### 2.1 Current architecture (as it exists on disk today)

Two extension folders exist, `extension-debugger/` and `extension-client/`. **[VERIFIED]** They are byte-identical except for user-facing copy: `extension-debugger/popup.js` and `INSTALL.txt` show demo credentials (`alice`/`demo123`), `extension-client`'s equivalent text says "credentials provided by your organization administrator." There is no architectural difference — treat them as one implementation with two packaging targets.

Both are Manifest V3, version `0.5.0`, and capture **Claude.ai only**:

| File | Path | Responsibility |
|---|---|---|
| Manifest | `extension-client/manifest.json` | Declares `permissions: ["storage", "alarms"]` (no `debugger`, no `tabs`, no `webRequest`), `host_permissions` limited to `*://claude.ai/*`, `*://www.claude.ai/*`, `http://localhost:*/*`, `https://localhost:*/*`, `https://ai-audit-trail.onrender.com/*`. Two content-script blocks, both matching only claude.ai hosts. |
| Config | `extension-client/config.js` | `const BACKEND_URL = 'https://ai-audit-trail.onrender.com'` — a single hardcoded constant, `importScripts`'d by `background.js` and `<script>`-loaded by `popup.html`. No runtime override; the `.env.example`'s `EXTENSION_BACKEND_URL` variable is not read by any extension file. |
| Shared parsing | `extension-client/capture-lib.js` (160 lines) | Pure JS, no `chrome.*` calls, loaded both as a MAIN-world content script and via `importScripts` in the service worker. Contains `isChatRequest`, `textFromContent`, `extractInputAndModel`, `parseSSE`, `parseClaudeSSE`, `guessModelFromPageText`. |
| Capture entry point | `extension-client/inject.js` (84 lines) | MAIN-world content script at `document_start`. Monkey-patches `window.fetch`; for matching requests, clones the response, reads the SSE stream, calls the parser, and **posts a message only if both input and output text are non-empty.** |
| Relay | `extension-client/bridge.js` (22 lines) | ISOLATED-world content script; the only file with `chrome.*` access on the page. Listens for `window.postMessage({source:'aiat-capture',...})` and forwards to the background service worker via `chrome.runtime.sendMessage`. |
| Service worker | `extension-client/background.js` (222 lines) | Holds `DOMAIN_MAP` (claude.ai → "Claude (Anthropic)" only), a durable retry queue in `chrome.storage.local` (`aiatQueue`, cap 300, FIFO drop-oldest), a 2-minute `chrome.alarms`-driven flush loop with stop-on-first-failure ordering, and the `handleCaptureEvent` normalizer that builds the POST payload. |
| Popup UI | `extension-client/popup.html` / `popup.js` | Login form (POSTs to `${BACKEND_URL}/api/auth/login`), sign-out, and a diagnostics panel (`renderStatus`, polled every 2s via `PING_CAPTURE`) showing last-capture time, in/captured counters, queue length, and last POST status. No backend-URL configuration field in this build. |

### 2.2 Key findings, with confidence levels

**Finding A — Silent client-side drop on incomplete capture.**
- File: `extension-client/inject.js`
- Function: the inline async function `captureAndPost`
- Lines: 46-49 — `if (!inputText || !outputText) { console.log('[aiat] capture aborted: missing', ...); return; }`
- Problem: if either half of the capture is empty, the event is discarded before `window.postMessage` is ever called, meaning it never reaches `bridge.js`, the background queue, or the backend. There is no telemetry visible outside the page's own DevTools console (not even in the extension's own popup diagnostics, since `handleCaptureEvent` in `background.js` is never invoked for a dropped event).
- Impact: this is the direct, mechanical cause of "Claude response extraction is unreliable / data may not be sent to backend" as reported by the user.
- Confidence: **[VERIFIED]** — read directly from source.

**Finding B — Response parser recognizes only two SSE shapes.**
- File: `extension-client/capture-lib.js`
- Function: `parseClaudeSSE`
- Lines: 99-124
- Problem: accumulates output text only from `parsed.completion` (string) or `parsed.delta.text` (string) fields inside each SSE `data:` JSON block. Any other current/future Anthropic streaming shape (e.g., a `content_block_delta` variant with a different nesting, a `thinking`/reasoning block, a tool-use block) is silently ignored — contributing zero characters to `outputText`, which then triggers Finding A.
- Impact: this is the parser bug that feeds Finding A's drop condition. It also cannot yet recognize the named SSE `event:` lines Anthropic's Messages API streaming protocol defines (`message_start`, `content_block_delta`, `content_block_stop`, `message_stop`) — `parseSSE` captures `event.name` but `parseClaudeSSE` never inspects it, relying purely on the JSON body shape.
- Confidence: **[VERIFIED]** for the code; **[INFERRED]** that this specific gap is presently causing real-world failures (plausible and consistent with the reported symptom, but this session did not capture a live failing SSE payload to prove which exact shape is missing today — see Section 4.1).

**Finding C — Backend downgrades partial captures and misrepresents what happened.**
- File: `backend/main.py`
- Function: `log_detector_event`
- Lines: 797-823 (the branch), with the misleading text at 816-817
- Problem: `captured_input`/`captured_output` (both run through `clean_capture_text`, 100-word cap, `backend/main.py:756-779`) must both be truthy or the entry becomes a generic "visit" record. The "visit" branch's `reasoning_summary` text states: *"Enterprise governance scan — only site presence is recorded; prompts, responses, and page content are never captured."* This is factually inaccurate whenever a capture was attempted and partially succeeded (e.g., input captured, output not) — the policy statement implies capture was never attempted, when in fact it was and failed.
- Impact: (i) partial captures lose their content entirely at the backend even if the client successfully sent them; (ii) the audit trail's own compliance-facing text is misleading about what the system does, which is itself a compliance/privacy-accuracy concern worth fixing alongside the extension work.
- Confidence: **[VERIFIED]**.

**Finding D — `chrome.debugger`/CDP was already tried and abandoned for a documented, structural reason.**
- File: `git show HEAD:extension-debugger/background.js` (prior committed version; not present in the working tree) and the explanatory comment at the top of the current `extension-client/inject.js:1-8`
- Problem: CDP's `Network.loadingFinished` event does not reliably fire for `fetch()`-initiated SSE responses. Anthropic's and (by strong implication) Microsoft's chat completion APIs both stream via SSE-over-fetch, so this is not a Claude-specific defect — it would affect a Copilot CDP-based capture attempt identically.
- Secondary reason recorded in `extension-debugger/INSTALL.txt`: the `debugger` permission causes Chrome to show a persistent "this page is being debugged" banner, which is undesirable for a background monitoring tool.
- Impact: rules out re-introducing `chrome.debugger` for the unified extension (see Section 6).
- Confidence: **[VERIFIED]** (the comment and the abandoned code both exist and say this explicitly); **[INFERRED]** that the same limitation would necessarily affect Copilot (very likely, since it's a Chromium-level constraint on `fetch`+SSE generally, not an Anthropic-specific one, but not independently confirmed against Copilot's actual transport, which is itself unknown — see Section 4.2).

**Finding E — No Copilot capture code exists for the domain `copilot.com`.**
- Files: `extension-client/manifest.json`, `extension-client/background.js` (`DOMAIN_MAP`), and the abandoned `git show HEAD:extension-debugger/background.js`
- Problem: the current build's `host_permissions`/`content_scripts.matches` list only claude.ai hosts. The abandoned prior version supported `copilot.microsoft.com` (Microsoft/Bing consumer Copilot) and `github.com` paths containing `copilot` (GitHub Copilot Chat) — both different domains/products from `copilot.com`. No file in this repository, current or historical, has ever referenced the literal domain `copilot.com`.
- Impact: Copilot support for `copilot.com` specifically is greenfield work with no reusable domain-matching or parsing logic in this codebase. Building it correctly requires confirming, in a real browser, what `copilot.com` actually is (see Section 4.2 and Section 19).
- Confidence: **[VERIFIED — absence confirmed by direct search]**.

**Finding F — `conversation_id` is documented but never populated by the extension.**
- Files: `README.md` (claims "Claude conversations are grouped by `conversation_id`"), `extension-client/background.js` (`handleCaptureEvent`'s payload construction)
- Problem: the backend's `DetectorEventRequest.conversation_id` field exists and is stored/indexed (`backend/models.py`), and backend tests exercise it (`backend/tests/test_detector_events.py`), but the current extension's capture payload never sets it.
- Impact: conversation grouping in the dashboard doesn't actually work for extension-sourced events, contradicting documented behavior. Worth fixing as part of the unified rebuild (both adapters should extract a conversation/thread id where the platform exposes one in the request URL or body).
- Confidence: **[VERIFIED]**.

**Finding G — Root-level and `docs/` documentation is stale relative to the code.**
- Files: `README.md`, `architecture.txt`, `QUICKSTART.md`, `SETUP.md`, `docs/PRIVACY_POLICY.md`
- Problem: all of these describe multi-platform support (ChatGPT, Microsoft Copilot, GitHub Copilot, Gemini) and `chrome.debugger`/CDP-based "content capture" with 100-word truncation, none of which matches the current Claude-only, fetch-patch-based, untruncated-at-the-client (truncation actually happens at 60k/100k chars client-side and 100-words server-side, not "100 words" end-to-end as the README implies) implementation.
- Impact: none of these are safe to treat as a specification for the new work; they need a rewrite pass once the unified extension ships, but that rewrite is out of scope for this document (see Section 17, Phase 11, and Section 21).
- Confidence: **[VERIFIED]**.

### 2.3 Authentication flow

`POST /api/auth/login` (`backend/main.py:309-312` route registration; validated in `backend/auth.py`) issues an opaque bearer token (`secrets.token_hex(32)`) stored server-side in an `auth_sessions` table with **no expiry column** — sessions persist indefinitely until explicitly invalidated. **[VERIFIED]** The extension's popup performs this login and stores the token in `chrome.storage.local`; `background.js`'s `flushQueue` attaches it as `Authorization: Bearer <token>` on every `POST /api/detector/event`. `/api/detector/event` uses `Depends(get_current_user)` exclusively — there is **no service-API-key path** for this endpoint (unlike `/api/cli/events` and `/api/agent-audit/events`, which also accept a shared-secret `SERVICE_API_KEY`/`AGENT_AUDIT_TOKEN`). **[VERIFIED]** On the server, identity for a detector event always comes from the verified session — any `user_id`/`user_display_name` in the request body is ignored (`backend/main.py:788-790`, and asserted by `backend/tests/test_detector_events.py:112-114`).

### 2.4 Current limitations summary

- Single-platform (Claude only) despite documentation claiming otherwise.
- Silent, total data loss on response-extraction failure (Finding A/B).
- Backend discards partial captures and mislabels them (Finding C).
- No conversation grouping in practice despite the field existing (Finding F).
- No server-side deduplication anywhere (confirmed by absence of any unique constraint besides the server-generated `response_id` UUID, which by construction cannot collide with a legitimate retry).
- No rate limiting on any ingestion endpoint.
- CORS `ALLOWED_ORIGINS` (`backend/.env`) currently lists only local Vite dev ports; no `chrome-extension://` or platform origin is present — worth a pre-flight check during integration testing even though extension background-worker fetches are not bound by page-origin CORS the same way a content-script-injected fetch would be.

---

## 3. Current End-to-End Data Flow

```text
User types a prompt into claude.ai's chat UI
  → Claude.ai's own JS calls window.fetch(...) to its internal chat_conversations/.../completion endpoint
    → extension-client/inject.js's patched fetch intercepts the call
      → capture-lib.js: isChatRequest() matches the URL
      → capture-lib.js: extractInputAndModel() parses the OUTGOING request body → inputText, model
      → response.clone().body.getReader() reads the incoming SSE stream
      → capture-lib.js: parseClaudeSSE() parses the SSE body → outputText, model
      → inject.js: if (!inputText || !outputText) → SILENTLY DROPPED HERE (Finding A) — flow ends
      → [else] window.postMessage({source:'aiat-capture', payload:{...}})
        → bridge.js (ISOLATED world) relays via chrome.runtime.sendMessage
          → background.js: handleCaptureEvent() builds the normalized payload
            → enqueueCapture() pushes onto chrome.storage.local['aiatQueue']
              → flushQueue() (2-min alarm / onStartup / onInstalled / manual trigger)
                → POST https://ai-audit-trail.onrender.com/api/detector/event
                  Authorization: Bearer <token from chrome.storage.local>
                  → backend/main.py: log_detector_event()
                    → clean_capture_text() truncates to 100 words each field
                    → if both input_text and output_text non-empty:
                        → full interaction record (source_type="shadow_detector")
                      else:
                        → generic "visit" record — captured text (if any) is discarded (Finding C)
                    → create_audit_log_entry() → Supabase Postgres, SHA-256 hash-chained
                      → visible in the React dashboard (AuditTrail.tsx / DatabaseViewer.tsx)
```

**Gaps identified in this flow:**
1. The single largest gap is the branch labeled "SILENTLY DROPPED HERE" — an entire capture, including a successfully-extracted `inputText`, never proceeds past `inject.js` if `outputText` is empty.
2. Even for captures that do proceed, `conversation_id` is never populated (Finding F), so the "grouped by conversation" behavior documented in `README.md` doesn't actually occur for extension-sourced data.
3. There is no telemetry path from a dropped or downgraded capture back to the user or an operator — the popup's diagnostics only reflect events that made it into the background service worker's counters.

---

## 4. Platform-Specific Research

### 4.1 Claude

**Capture options considered:**
- `chrome.debugger`/CDP — **rejected**, per Finding D: documented Chromium limitation prevents reliable SSE-over-fetch response capture, and it triggers a visible debugging banner.
- MAIN-world `fetch()` monkey-patch — **[VERIFIED]** already implemented and functional for the *request* side; this is the mechanism to keep.
- XHR interception — not currently needed for Claude; `claude.ai` is observed (via the working `fetch`-patch capturing input successfully) to use `fetch`, not `XMLHttpRequest`, for chat completions. **[INFERRED]** from the fact that the existing `fetch`-only patch already successfully captures Claude input traffic; if Claude used XHR instead, input capture would not be working at all, which the user did not report as broken.
- DOM `MutationObserver` — not currently implemented; recommended as an *additional* fallback (Section 5/8), not a replacement.

**Recommended approach:** Keep the MAIN-world `fetch` patch as the primary and only currently-necessary mechanism for Claude; fix the response-parser and the drop-on-partial-capture behavior (Findings A/B) rather than changing the capture *mechanism* itself, which is sound.

**Response format:** Server-Sent Events (SSE) over a `fetch()`-initiated `text/event-stream` response. **[VERIFIED]** `parseSSE` (`capture-lib.js:71-97`) — generic `event:`/`data:` block tokenizer, confirmed working since it successfully parses *some* Claude responses today (partial reliability, not total failure, per the user's report that input works and output is merely "unreliable," not "never works"). The specific JSON shapes recognized inside each `data:` block are `{completion: "..."}` (Anthropic's older, non-Messages-API streaming format) and `{delta: {text: "..."}}` (a Messages-API-style delta). **[VERIFIED — these are the only two shapes the code recognizes; whether these are still the *complete* set of shapes claude.ai's current web client actually emits is [UNVERIFIED — REQUIRES BROWSER TESTING].**

**Streaming/event-name structure:** Anthropic's public Messages API streaming protocol documents named SSE events (`message_start`, `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`) — but `parseClaudeSSE` never inspects `evt.name` (only `evt.data`), so even though `parseSSE` captures the event name, it is discarded. **[INFERRED]** that claude.ai's internal web endpoint (distinct from the public Messages API, and reached via `chat_conversations/.../completion`, an internal, undocumented path) may or may not use the exact same named-event framing as the public API — this is a **reasonable hypothesis for what to check first**, not a confirmed fact about the internal endpoint's wire format. **[UNVERIFIED — REQUIRES BROWSER TESTING]**.

**Text delta structure:** Confirmed recognized shapes are flat strings at `parsed.completion` or `parsed.delta.text`. Not yet handled: multi-block responses (e.g., a `content_block_delta` with `index` and a nested `delta.type` discriminator such as `text_delta` vs. `input_json_delta` for tool calls) — if claude.ai's internal endpoint uses an `index`/`type`-discriminated delta shape rather than a flat `delta.text`, today's code would fail to accumulate text from it. **[INFERRED — plausible cause of the reported unreliability, not proven against a captured live payload.]**

**Response completion indicators:** Today's code treats "stream fully drained" (`reader.read()` returns `done: true`) as the only completion signal — there is no recognition of a `message_stop` event as an earlier/more explicit completion marker. **[VERIFIED — absence in code]**. Recommendation (Section 8): add `message_stop`/`content_block_stop` event-name recognition as an additive signal, without removing the stream-drain fallback.

**Model information:** Extracted from `parsed.message.model` or `parsed.model` inside the SSE data, with a page-text regex-scan fallback (`guessModelFromPageText`, `capture-lib.js:129-159`) that already includes patterns for `claude 4/3.7/3.5` and a generic `/claude/gi` catch-all. **[VERIFIED]**.

**Tool-use events, error responses, delayed responses, long responses:** No specific handling exists for tool-use SSE blocks, mid-stream error events, or unusually long/delayed streams beyond the generic read-loop. **[VERIFIED — absence]**. Whether the current silent-drop bug is more frequently triggered by tool-use responses, very long responses, or a specific new Claude UI feature is **[UNVERIFIED — REQUIRES BROWSER TESTING]** — a developer should reproduce with the specific test prompts in Section 15 (short arithmetic, long explanatory answer, markdown-heavy answer, code-block answer, follow-up message) and capture the raw SSE body for any prompt that fails, before writing new parser code.

**Testing requirements before implementation:** A developer must open `https://claude.ai` in a real Chrome browser with DevTools Network tab open, send each of the test prompts listed in Section 15, and for any response that the *current* extension fails to capture, save the raw response body (Network tab → response → "Copy response") to compare against `parseClaudeSSE`'s two known shapes. This is the fastest way to convert Finding B from "plausible cause" to "confirmed root cause with a concrete fix."

### 4.2 Microsoft Copilot (`copilot.com`)

**This entire subsection is [UNVERIFIED — REQUIRES BROWSER TESTING] except where explicitly marked otherwise.** No code, test, or documentation artifact in this repository has ever captured real traffic from `copilot.com`.

**Domain identity — the first open question.** `copilot.com` may:
- Redirect to `copilot.microsoft.com` (the domain the abandoned v0.3.0 code targeted, for Microsoft's consumer/Bing-derived Copilot product), or
- Redirect to `m365.cloud.microsoft` / a Microsoft 365-branded surface (enterprise Copilot), or
- Redirect to `bing.com/chat` or another Bing-family surface, or
- Serve a genuinely distinct application at that domain.

Each of these is a **different product with, plausibly, a different request/response wire format**, so this must be resolved *before* any adapter code is written, not discovered by trial and error in production. **How to verify:** load `https://copilot.com` in a real browser and observe the final URL after any redirect chain, and note whether login is required and what product branding/UI appears.

**Login behavior:** Unknown — whether `copilot.com` requires a Microsoft account sign-in before any chat UI is reachable, and whether that sign-in flow itself generates network traffic that could be mistaken for chat traffic by a naive URL matcher, is **[UNVERIFIED]**.

**Chat page structure, request/response behavior, streaming format:** Entirely unknown. The now-abandoned `copilot.microsoft.com` parser (`git show HEAD:extension-debugger/background.js`) recognized a proprietary `parsed.type === 3 && parsed.evt.tokens[]` event shape over a WebSocket at `wss://copilot.microsoft.com/c/api/chat`, plus a `parsed.message.content` fallback. **[VERIFIED, for that different domain]** — but this cannot be assumed to carry over to `copilot.com`; it is, at best, a starting hypothesis for what *a* Microsoft Copilot surface might look like, not evidence about this specific one.

**DOM rendering, fetch/XHR usage, WebSocket usage:** Unknown. Microsoft web properties have historically used both `fetch`/SSE and `XMLHttpRequest`-based streaming in different products, and the abandoned code found a WebSocket-based transport for `copilot.microsoft.com` specifically — so a developer must check DevTools' Network tab with all three filters (Fetch/XHR, WS, and "Other") when testing, rather than assuming `fetch` will be used by analogy with Claude.

**MutationObserver feasibility:** Feasible in principle for *any* chat UI (DOM fallback does not depend on knowing the network wire format), but the specific CSS selectors/DOM structure for `copilot.com`'s conversation container are unknown and must be identified by inspecting the live page.

**Chrome Debugger Protocol feasibility:** Not recommended, for the same structural reason as Claude (Finding D) — if `copilot.com` streams chat completions over `fetch()`-initiated SSE (as most modern LLM chat UIs do), CDP's `Network.loadingFinished` unreliability would apply equally. If it turns out `copilot.com` uses WebSocket instead (as the old `copilot.microsoft.com` code found), CDP-based WebSocket frame sniffing is technically more viable than CDP-based fetch/SSE capture — but still carries the debugger-banner UX cost, and reintroduces a permission (`debugger`) the unified extension is otherwise trying to avoid. **[INFERRED]**.

**Reliable response-completion detection:** Cannot be designed without first knowing the transport (Section above). If SSE, look for the analogous "stream drained" or a named completion event; if WebSocket, look for the message-type/flag the old code used (`evt.tokens` with a `done`/`partCompleted` flag, per the abandoned code's debounce-based finalization logic — 500ms after `done`, 2000ms otherwise) as a *hypothesis* to test, not an assumption to ship on.

**Required tests before implementation** (mirrors Claude's list in Section 15, applied to whatever `copilot.com` turns out to be): short response, long response, markdown-formatted response, code-block response, follow-up question in the same conversation, multiple concurrent conversations, a deliberately slow/throttled response, an interrupted (stop-button) response, and an error response (e.g., a message that triggers a content-policy refusal) — each captured via DevTools Network tab before any parser is written.

**Why platform-specific adapters are necessary (applies to both 4.1 and 4.2):** Claude and Copilot are different products built by different organizations, with independently-evolving internal APIs. Even *within* the historical record in this repo, Claude, ChatGPT, GitHub Copilot, and consumer Copilot all required entirely different response-parsing functions (`parseClaudeSSE`, `parseChatGPTSse`, `parseCopilotSSE`, and a WebSocket-frame handler, respectively, all found in the abandoned `git show HEAD:extension-debugger/background.js`). There is no evidence anywhere that a single generic parser could cover multiple platforms reliably — the adapter pattern in Section 5 formalizes what the codebase has already, empirically, needed to do.

---

## 5. Proposed Unified Architecture

```mermaid
flowchart TB
    subgraph PAGE["Web Page — claude.ai or copilot.com (MAIN world, untrusted realm)"]
        FX["fetch/XHR patch\n(inject.js)"]
        AD["Platform Adapter Registry\n(platform-adapters.js:\nClaudeAdapter, CopilotAdapter)"]
        DOMF["DOM MutationObserver fallback\n(dom-fallback.js)"]
        FX --> AD
    end
    AD -- window.postMessage --> BR["bridge.js (ISOLATED world)\nvalidates message shape/origin"]
    DOMF -- window.postMessage --> BR
    BR -- chrome.runtime.sendMessage --> BG["background.js (service worker)"]
    BG --> PR["Platform Router\n(hostname -> adapter id, for labeling)"]
    PR --> NRM["Event Normalizer\n(adapter output -> normalized schema,\ntruncation, capture_status assignment)"]
    NRM --> SM["Lifecycle State Machine\n(per client_event_id — Section 10)"]
    SM --> DDP["Deduplication guard\n(client_event_id, in-memory + queue check)"]
    DDP --> Q["Local Retry Queue\nchrome.storage.local['aiatQueue']\nFIFO, cap 300, drop-oldest"]
    Q -- chrome.alarms every 2 min / onStartup / manual --> FL["Flush Loop\n(stop-on-first-failure ordering)"]
    FL -- Authorization: Bearer <token> --> AUTHM["Authentication Manager\n(login, token storage, 401 handling)"]
    FL --> API["Backend API Client\nPOST https://ai-audit-trail.onrender.com/api/detector/event"]
    POP["Diagnostics Popup\n(popup.html/popup.js)"] <--> BG
```

**Component responsibilities:**

| Component | Responsibility | Relationship to existing code |
|---|---|---|
| **Manifest V3** | Declares permissions, host permissions, content-script world/timing, service worker entry point. | Extend existing `manifest.json`: add confirmed Copilot host(s) once known (Section 4.2); keep `permissions: ["storage","alarms"]` — no `debugger`, no `tabs`. |
| **Background Service Worker** | Owns the retry queue, flush loop, auth-token lifecycle, and popup messaging. | Existing `background.js`, extended with the normalizer/state-machine/dedup responsibilities below. |
| **Platform Detection** | Given the current tab's hostname, selects which adapter(s) to activate. | New; today this is implicit (only one platform exists). |
| **Claude Adapter** | `matchesRequest`, `extractRequest`, `extractResponseChunk`, `isStreamComplete`, `finalizeModel` for claude.ai. | Behavior-preserving port of `isChatRequest`, `extractInputAndModel`, `parseClaudeSSE`, `guessModelFromPageText` from `capture-lib.js`. |
| **Copilot Adapter** | Same interface, for `copilot.com`. | New; **ships disabled (`matchesRequest` returns `false`) until Section 4.2's open questions are resolved by live testing.** |
| **Input Capture** | Reads the outgoing request body via the fetch/XHR patch. | Existing `getRequestBodyText`/`extractInputAndModel` pattern, generalized behind the adapter interface. |
| **Output Capture** | Reads the incoming (cloned) response body/stream. | Existing `response.body.getReader()` pattern, generalized. |
| **Streaming Parser** | Adapter-specific SSE/JSON/WebSocket-frame parsing. | Existing `parseSSE`/`parseClaudeSSE`, generalized; new parser for Copilot once its shape is confirmed. |
| **Response Completion Manager** | Decides when a response is "done" (stream-drain, named completion event, or a timeout ceiling). | New formalization of logic that today is implicit (stream-drain only). |
| **Event Normalizer** | Maps adapter output into the schema in Section 7, applies truncation, assigns `capture_status`. | New; today this logic is inline and incomplete in `handleCaptureEvent`. |
| **Deduplication Manager** | Assigns/checks `client_event_id` to avoid double-queuing the same underlying capture (e.g., if a fetch is retried by the page itself). | New — no deduplication exists anywhere today, client or server. |
| **Local Retry Queue** | Durable, ordered, capped delivery buffer. | Existing `chrome.storage.local['aiatQueue']` mechanism, kept as-is; queued item shape gains new fields (Section 7). |
| **Authentication Manager** | Login, token storage, 401 handling (clear token, keep item queued, trigger re-flush after re-login). | Existing logic in `popup.js`/`background.js`, kept as-is. |
| **Backend API Client** | The actual `fetch()` call to `/api/detector/event` with retry/backoff semantics. | Existing `flushQueue` POST logic, kept as-is. |
| **Diagnostics Popup** | Shows capture/queue/auth status; extended to show per-platform and per-`capture_status` breakdowns. | Existing `popup.html`/`popup.js`, extended. |

---

## 6. Capture Strategy

| Method | Advantages | Disadvantages / Security Implications | Reliability | Platform Compatibility | Maintenance Cost |
|---|---|---|---|---|---|
| **Chrome Debugger Protocol (`chrome.debugger`)** | Sees raw wire traffic including WebSocket frames; transport-agnostic in theory. | Requires the `debugger` permission (visible "being debugged" banner — poor UX for a background monitor, and a stronger Chrome Web Store review flag). **Documented failure**: `Network.loadingFinished` does not reliably fire for `fetch()`-initiated SSE responses (Finding D) — the exact traffic shape modern streaming chat UIs use. | Low for the primary use case (SSE response capture) — this is *why the current codebase already abandoned it once*. | Would need per-platform response parsers regardless (as the abandoned code shows: separate parsers were needed for ChatGPT, Copilot, Claude, Gemini). | High — CDP event routing, attach/detach lifecycle per tab, and per-platform WS/HTTP parsing all add substantial surface area. |
| **`fetch()` interception (MAIN-world monkey-patch)** | Reads the exact bytes the page's own JS receives; no special permissions beyond content-script injection; no visible banner; already proven to work for Claude's request side. | Must run at `document_start` in `world: "MAIN"` to win the race against the page's own bundle. Runs in the same JS realm as the untrusted host page — a compromised/hostile page script could in principle observe or interfere with the patched `fetch` (see Section 13). Only sees traffic that actually goes through `window.fetch`. | High for the traffic it covers, confirmed by today's working Claude *input* capture. | Works for any platform whose chat UI uses `fetch`, which is the common case for modern SPA chat interfaces (confirmed for Claude; **[UNVERIFIED]** for Copilot). | Low-to-moderate — one shared patch, one adapter object per platform. |
| **XMLHttpRequest interception** | Same MAIN-world advantages; necessary if a platform streams via legacy XHR instead of `fetch`. | Slightly more complex to read partial/streamed bytes (must read `responseText` incrementally via `progress`/`readystatechange` rather than a single `Response` object). | Unknown until tested against Copilot; not needed for Claude today. | Conditional — include as a second patch, gated by adapter capability, cost to ship is low even if unused. | Low incremental cost on top of the fetch patch. |
| **WebSocket interception (`WebSocket.prototype` patch)** | Only option if a platform pushes completions over a persistent socket rather than request/response HTTP (as the old, different-domain `copilot.microsoft.com` capture found). | Real complexity: framing, binary vs. text frames, subprotocol-specific message shapes; cannot reuse CDP's WS frame inspection since CDP is rejected outright (Section above). | Unknown until tested; not a speculative build. | Only relevant if `copilot.com` is confirmed to use WebSocket — **do not build this before that's confirmed.** | Moderate-to-high if needed; zero if not. |
| **Content scripts + DOM `MutationObserver`** | Immune to any request/response wire-format change; can see fully-rendered content; works as a backstop even when network parsing totally fails. | No structured metadata (model name, conversation id) without additional DOM scraping; "response finished" timing is fuzzy (must infer from DOM stability, e.g. a debounced "no new mutations for N ms" heuristic); brittle to UI/class-name redesigns. | Moderate — good for *presence* and eventual full text, weak for structured metadata and precise completion timing. | Universal in principle; selectors differ per platform and must be identified by live inspection. | Low per platform once selectors are known; ongoing cost is re-verifying selectors after platform UI changes. |
| **Hybrid: `fetch`-patch (primary) + XHR-patch (conditional) + DOM-observer (fallback)** | Combines the reliability of reading real network bytes with resilience to format drift or an as-yet-unknown Copilot transport; DOM fallback directly satisfies the "decouple input/output capture" reliability requirement from the user's known issue. | Slightly larger codebase surface (three code paths instead of one), but each path is small, independently testable, and only the fetch-patch is unconditionally active — XHR and WS patches are adapter-declared and only installed where a platform is confirmed to need them. | Highest achievable given the constraints already discovered in this codebase's own history. | Best fit for a genuinely multi-platform extension. | Moderate, but bounded — this is the same shape of complexity the abandoned CDP build had, minus the CDP reliability problem and minus the debugger banner. |

**Recommendation:** Adopt the **hybrid** approach as the single primary architecture: MAIN-world `fetch()`-patch is the mandatory baseline for every platform; an XHR patch is included in the shared injected script but only activated for a platform whose adapter declares it needs one; a WebSocket patch is **not built speculatively** — it is documented here as a fallback path to build only if live Copilot testing (Section 4.2) confirms WebSocket transport; a DOM `MutationObserver` fallback is added for every platform from day one, specifically to supply `output_text` when network-level extraction fails, directly closing the reliability gap described in Findings A/B without requiring the network parser to be perfect. This is presented as the one recommended architecture, not a menu of equally-valid options — the comparison table exists to justify the choice, not to leave it open.

---

## 7. Normalized Event Schema

Design principle: the **wire payload** sent to the existing `POST /api/detector/event` stays a strict subset that already validates against today's `DetectorEventRequest` (`backend/main.py:218-230`), so shipping the reliability fix requires **zero backend changes**. Additional fields are **internal-only**, carried in the local retry-queue item, not sent to the backend in the MVP.

| Field | Type | Required? | Source | Sent to backend today? | Privacy note |
|---|---|---|---|---|---|
| `domain` | string (hostname) | yes | `location.hostname` / tab URL | **Yes** — matches `DetectorEventRequest.domain` | Low sensitivity (site name only). |
| `matched_ai_system` | string (human label, e.g. `"Claude (Anthropic)"`, `"Microsoft Copilot"`) | yes | adapter's domain-map entry | **Yes** | Low sensitivity. |
| `timestamp_client` | ISO-8601 string | yes | `new Date().toISOString()` at send time | **Yes** | — |
| `tab_title` | string | optional | `document.title` | **Yes** | May incidentally reveal a conversation's subject via the tab title. |
| `model_version` | string | optional | adapter-parsed field or page-text regex fallback | **Yes** | Low sensitivity. |
| `conversation_id` | string | optional | adapter-extracted from request URL/body (currently **not populated** — Finding F; the unified rebuild should fix this) | **Yes** (schema already supports it) | Correlates events; no content by itself. |
| `input_text` | string, truncated (60,000 chars client-side today, 100 words server-side) | optional, presence controls `capture_status` | adapter `extractRequest` | **Yes** | **High sensitivity** — raw prompt content, may include secrets/PII the user typed. |
| `output_text` | string, truncated (100,000 chars client-side today, 100 words server-side) | optional, presence controls `capture_status` | adapter stream parse, or DOM fallback | **Yes** | **High sensitivity** — raw model output. |
| `user_note` | string | optional | not currently populated by the extension (exists in the backend schema for other callers) | Schema supports it, extension doesn't send it | User-authored annotation, if ever added to the UI. |

**Internal-only fields (queue item, not sent to backend in MVP):**

| Field | Type | Purpose |
|---|---|---|
| `client_event_id` | string (UUIDv4) | Opaque per-capture id, generated at `DETECTED`. Enables the deduplication guard (Section 5) and is the natural key for a **future, optional** backend enhancement (see below). No content itself. |
| `platform` | enum `claude` \| `copilot` | Which adapter produced this event; used for popup diagnostics and future backend `source_type` refinement. |
| `capture_status` | enum `full` \| `input_only` \| `output_only` \| `failed` | Records what was actually captured — the field whose *absence* is the structural reason Finding A can happen silently today. |
| `capture_source` | enum `network` \| `dom_fallback` \| `network+dom` | Records which mechanism supplied the text, for debugging extraction reliability over time. |
| `retry_count` | integer | Incremented on each failed send attempt; used for future dead-letter handling (Section 12). |
| `enqueued_at` | epoch ms | Queue-age diagnostics. |

**Why the wire contract needs no backend change for MVP:** an `input_only` or `output_only` internal event still sends whatever text it has as `input_text`/`output_text` (the other left `null`/empty) to the existing endpoint. Because `log_detector_event` already branches on "both present" vs. "not both present" (`backend/main.py:797-823`), a partial capture naturally lands in the existing "visit" branch — which is exactly what happens today when Finding A drops an event, except **the input text that was actually captured is no longer thrown away before ever reaching the server.** That is a strict improvement achievable without touching `backend/main.py` at all.

**Optional backend enhancements (explicitly not required for MVP; call out clearly if pursued later):**
1. Add `client_event_id: Optional[str]` to `DetectorEventRequest` (`backend/main.py:218-230`) and a nullable-unique index on it in `backend/models.py`, with `log_detector_event` doing a get-or-create on that key. This is the real fix for "no deduplication exists anywhere" (confirmed absence — the only unique constraint is the server-generated `response_id` UUID, which cannot collide with a legitimate client retry). Backward compatible: old extension versions that omit the field are unaffected.
2. Optionally persist `capture_status` server-side (a new nullable column) purely for operator analytics ("what fraction of ingested events are full vs. partial"). Cosmetic, not required for correctness.
3. Optionally correct the misleading "visit" text at `backend/main.py:816-817` so it doesn't claim capture "never" happens when a capture attempt in fact occurred and was partial — a small, low-risk copy fix, worth doing alongside either of the above, or independently.

Any of these three are backend-code changes and are explicitly **out of scope for this extension-focused document to implement** — they are recorded here only so the developer has the option on record, with a clear "not required" caveat per the task's instructions not to change the backend contract without calling it out.

---

## 8. Claude Adapter Design

**Request detection:** Port `isChatRequest` verbatim (`capture-lib.js:6-16`) — `path.includes('chat_conversations') && path.includes('completion')`, resolved against `location.href` to handle the bare relative URLs Claude's own code uses. No behavior change.

**Input extraction:** Port `extractInputAndModel` verbatim (`capture-lib.js:32-69`) — JSON-parses the outgoing body, checks `parsed.prompt` first, then recursively walks for a `role:'user'` (or `author.role`) node and extracts `content.parts` (array) or `content` (string/array) via `textFromContent`.

**Response extraction / streaming parsing:** Port `parseSSE` + `parseClaudeSSE` (`capture-lib.js:71-124`) as the baseline, then **add** (not replace) recognition of named SSE `event:` lines that `parseSSE` already tokenizes but `parseClaudeSSE` currently ignores — specifically treat `message_stop`/`content_block_stop` as an explicit completion signal, and treat an unrecognized `content_block_delta` shape with a nested `delta.type === 'text_delta'` discriminator (Anthropic's public Messages API convention) as an additional text-accumulation path alongside the existing flat `delta.text` check. This is additive: it only creates new ways to *succeed* at extracting text, never removes an existing one. **Must be validated against a real captured payload from Section 4.1's testing requirement before being finalized — this is a hypothesis for the fix, not a guaranteed one.**

**Text accumulation:** Same string-concatenation approach as today (`outputText += ...`), unchanged.

**Duplicate prevention:** New — assign `client_event_id` at `DETECTED` (Section 10) so that if Claude's own client retries a fetch (e.g., after a transient network blip on the page's side), the adapter doesn't produce two independent captures for what the user experiences as one exchange. Keying strategy: hash of `(conversationId, inputText)` if a duplicate `client_event_id` scheme based on content is preferred over pure randomness — recommend starting with random UUIDs plus a short in-memory (service-worker-lifetime) recently-seen-hash set as a cheap first line of defense, escalating to content-hash keying only if duplicates are observed in practice.

**Completion detection:** Primary: stream fully drained (`reader.read()` returns `done: true`), unchanged from today. Secondary (new, additive): a `message_stop` named event, checked as soon as it arrives, to allow the completion manager to finalize slightly earlier when present, without changing behavior when it's absent (i.e., stream-drain remains the guaranteed fallback).

**Model extraction:** Unchanged three-tier fallback — SSE-embedded `parsed.message.model`/`parsed.model` → `guessModelFromPageText()` regex scan (kept verbatim, including its `/claude\s*(4|3\.7|3\.5)/gi` and generic `/claude/gi` patterns).

**Error handling:** Today's `try/catch` around the whole `captureAndPost` function (logging to console only) is kept, but the **catch block should still forward a `capture_status: failed` event with whatever partial `inputText`/`model` was obtained before the exception**, rather than swallowing the failure entirely — this is the same "never silently discard" principle applied to genuine exceptions, not just empty-string results.

**Timeout handling:** New — the current code has no ceiling on how long it will wait inside the `for (;;) { await reader.read(); }` loop. Recommend an explicit maximum wait (e.g., a generous multi-minute ceiling, tuned after observing real long-response durations per Section 15's "long response" test) after which the adapter finalizes with whatever text has accumulated so far and marks `capture_status` accordingly, rather than a stream that never resolves blocking that tab's capture indefinitely.

**Long-response handling:** The existing 60,000/100,000-char client-side truncation already bounds memory/storage growth for very long exchanges; no change needed beyond confirming these limits are still reasonable after real long-response testing.

**Tool-use handling:** Not currently supported. Recommendation: at minimum, detect (without necessarily fully rendering) tool-use content blocks so they don't silently reduce `outputText` to empty when a response mixes tool calls with text — treat any recognized-but-unparsed block type as contributing to `capture_status: output_only`-with-partial-text rather than a hard failure. Full tool-use content parsing is **out of scope for MVP** and should be tracked as a follow-up.

**Functions to create or modify (design only, no code written here):** `extension-client/capture-lib.js` — refactor `isChatRequest`/`extractInputAndModel`/`parseSSE`/`parseClaudeSSE`/`guessModelFromPageText` into a `ClaudeAdapter` object implementing the shared interface from Section 5; add the `message_stop`/`content_block_delta` recognition described above. `extension-client/inject.js` — remove the unconditional drop at lines 46-49; replace with a call into the Event Normalizer (Section 7) that always proceeds to `postMessage`, carrying `capture_status`.

---

## 9. Copilot Adapter Design

**Every concrete detail in this section requires real-browser confirmation before implementation, per Section 4.2.** This section describes the adapter's *shape* and *posture*, not its final parsing logic.

**Domain detection:** Ship `matchesRequest` returning `false` unconditionally until a developer confirms (a) `copilot.com`'s actual final URL after any redirect, and (b) the correct `host_permissions`/`content_scripts.matches` pattern for that confirmed URL. Do not add broad wildcard host permissions (e.g., `*://*.microsoft.com/*`) speculatively — narrow the manifest to exactly what's confirmed needed, both for security review and Chrome Web Store scrutiny reasons (Section 13).

**Page detection:** Once the real domain is known, mirror Claude's `document_start`/MAIN-world injection timing — copilot.com is presumed (by analogy, not confirmed) to be a modern SPA where the same document-start race applies.

**Input extraction:** Cannot be designed concretely until the request body shape is inspected live (Section 4.2). The adapter interface slot (`extractRequest`) is reserved; implementation is a stub that returns `null` until real data is available to model it against.

**Response extraction / streaming handling:** Same posture — reserved interface slot (`extractResponseChunk`, `isStreamComplete`), stubbed pending live confirmation of transport (fetch/XHR/WebSocket) and payload shape.

**DOM fallback:** This is the one part of the Copilot adapter that is **not blocked** on network-format confirmation — a `MutationObserver` targeting the (to-be-identified) conversation container can be built and shipped as soon as the correct CSS selectors are identified by inspecting the live DOM, independent of whatever the network layer turns out to be. Recommend building this first, ahead of the network-layer adapter, so Copilot gets *some* coverage (lower-confidence, `capture_source: dom_fallback`, likely missing structured metadata like model name and conversation id) while the network side is still being reverse-engineered.

**Completion detection:** Cannot be finalized until transport is known; if DOM-only initially, use a debounce heuristic (e.g., "no new text mutations in the response container for N seconds" → treat as complete) as an interim measure, tuned empirically.

**Duplicate prevention:** Same `client_event_id` mechanism as Claude (Section 8), platform-agnostic.

**Model extraction:** `guessModelFromPageText()`'s existing generic pattern list already includes `/copilot/gi` (`capture-lib.js:137`), so a baseline model-name guess is already partially available even before any Copilot-specific network parsing exists.

**Error handling:** Same "never silently discard, always forward whatever was captured with an accurate `capture_status`" principle as Claude.

**Login/session limitations:** Whether `copilot.com` requires an active Microsoft account session, and whether that session state can change mid-tab-lifetime in a way that invalidates an in-progress capture, is **[UNVERIFIED]** — flag as a testing requirement (Section 15) rather than assuming parity with Claude's session model.

**Changes in page structure:** Because the entire Copilot adapter starts from zero confirmed information, it should be treated as *more* fragile to UI changes than the Claude adapter until it has accumulated real-world operating experience — recommend an explicit "Copilot adapter health" indicator in the diagnostics popup (Section 14) so a silent regression here is visible sooner than it would otherwise be.

**Recommended implementation posture:** Ship the unified extension for Claude first, with the Copilot adapter present in code but disabled (`matchesRequest` always `false`, or the platform entirely absent from `host_permissions` until confirmed) so its absence doesn't block shipping the Claude reliability fix. Enable Copilot only after a developer completes the live-browser research this section repeatedly defers to.

---

## 10. Request Lifecycle and State Machine

```mermaid
stateDiagram-v2
    [*] --> DETECTED: fetch/XHR matched by adapter.matchesRequest()
    DETECTED --> REQUEST_REGISTERED: client_event_id assigned, request body read started
    REQUEST_REGISTERED --> INPUT_CAPTURED: adapter.extractRequest() found user text
    REQUEST_REGISTERED --> INPUT_FAILED: extraction returned empty/unparseable
    INPUT_CAPTURED --> RESPONSE_STARTED: response.body reader attached
    INPUT_FAILED --> RESPONSE_STARTED: response capture proceeds independently
    RESPONSE_STARTED --> RESPONSE_ACCUMULATING: first chunk read
    RESPONSE_ACCUMULATING --> RESPONSE_ACCUMULATING: subsequent chunks
    RESPONSE_ACCUMULATING --> RESPONSE_COMPLETED: stream drained or completion event, parser yielded text
    RESPONSE_ACCUMULATING --> RESPONSE_FAILED: stream drained but parser yielded empty text
    RESPONSE_ACCUMULATING --> TIMEOUT: no completion within ceiling (Section 8)
    RESPONSE_FAILED --> DOM_FALLBACK_ATTEMPT
    TIMEOUT --> DOM_FALLBACK_ATTEMPT
    DOM_FALLBACK_ATTEMPT --> RESPONSE_COMPLETED: DOM observer supplied text (capture_source updated)
    DOM_FALLBACK_ATTEMPT --> RESPONSE_FAILED: DOM fallback also unavailable
    RESPONSE_COMPLETED --> NORMALIZED
    RESPONSE_FAILED --> NORMALIZED: still proceeds — capture_status reflects the gap
    INPUT_FAILED --> NORMALIZED: merges here regardless of response outcome
    NORMALIZED --> DUPLICATE: client_event_id already seen this session
    NORMALIZED --> QUEUED: dedup check passed, capture_status assigned
    DUPLICATE --> [*]: discarded, not queued
    QUEUED --> SENT: POST succeeds (2xx)
    QUEUED --> BACKEND_FAILED: network error / 5xx
    QUEUED --> AUTH_FAILED: 401 — token cleared, item stays queued
    BACKEND_FAILED --> QUEUED: retried on next flush trigger
    AUTH_FAILED --> QUEUED: retried after re-login triggers FLUSH_QUEUE
    SENT --> [*]
```

**How this specifically prevents today's bug:** Today, `inject.js` collapses `INPUT_FAILED` and what this state machine calls `RESPONSE_FAILED` into one unconditional `return` at line 46-49 — the event never reaches `NORMALIZED`, `QUEUED`, or any storage at all. In the redesign, both failure states still flow forward to `NORMALIZED` (and then `QUEUED`) rather than aborting the whole pipeline. The only scenario that still produces an empty-content event is if *both* input extraction and output extraction (network **and** DOM fallback) fail — and even then, per Section 7, the event still reaches the backend and lands in the existing "visit" branch, which is strictly better than reaching nothing at all.

**Handling specific failure scenarios:**
- **Missing request bodies:** `extractRequest` returning empty is `INPUT_FAILED`, which — per the diagram — no longer blocks response capture from proceeding independently.
- **Late request registration:** if the response starts streaming before request-body reading finishes (a genuine race in async code), the state machine's `REQUEST_REGISTERED`/`RESPONSE_STARTED` transitions are independent enough that a slow request-read doesn't need to block starting the response reader; the two merge at `NORMALIZED` regardless of which finished first.
- **Response completion before registration:** guard by keying in-flight captures by `client_event_id` from the moment the fetch is intercepted (`DETECTED`), not from when parsing completes, so an unusually fast response can't "arrive" before there's a record to attach it to.
- **Failed response retrieval (e.g., `reader.read()` throws):** treated as `RESPONSE_FAILED`, falls through to `DOM_FALLBACK_ATTEMPT` like any other output failure.
- **Tab closure / page navigation mid-stream:** a MAIN-world script's state is torn down when the page navigates away; any in-flight capture that hasn't reached `postMessage` yet is lost at that point — this is an inherent limit of the fetch-patch approach (not present in a CDP/service-worker-side approach, though CDP is rejected for other reasons). Mitigation: keep the per-request processing (request-body read, response-stream accumulation) as short-lived and eagerly-flushed as possible so the window for a navigation-interrupted capture is small; this is a residual, accepted risk, not something eliminable within the chosen architecture — record it in Section 19 (Risk Register) rather than pretending it's solved.
- **Multiple tabs / multiple simultaneous conversations:** each tab runs its own independent MAIN-world script instance with its own closures, so concurrent tabs do not interfere with each other's in-flight state; the shared resource is only the background service worker's queue, which is already designed to be append-only and order-preserving across all callers.
- **Service worker restarts (MV3 lifecycle):** the queue lives in `chrome.storage.local`, which survives service-worker suspension/restart; the flush loop is re-armed via `chrome.alarms` (which also survives) plus `onStartup`/`onInstalled`, so a restart does not lose already-`QUEUED` items. An in-flight `RESPONSE_ACCUMULATING` capture that hasn't reached `NORMALIZED`/`QUEUED` yet, however, lives only in the MAIN-world page script's memory and would be lost if the *page* (not the service worker) is what gets torn down — same caveat as tab closure above.
- **Browser crashes:** same durability guarantee as service-worker restarts for anything already in `chrome.storage.local`; anything still in-flight in a page's memory at crash time is lost, an accepted residual risk.
- **Long-running streams:** bounded by the timeout ceiling introduced in Section 8, which forces a `TIMEOUT → DOM_FALLBACK_ATTEMPT → NORMALIZED` resolution rather than an indefinite hang.

---

## 11. Backend Integration Plan

**Endpoint:** `POST https://ai-audit-trail.onrender.com/api/detector/event` (local dev: `http://localhost:8000/api/detector/event`), implemented at `backend/main.py:782-841`.

**Authentication:** `Authorization: Bearer <token>` where `<token>` is obtained from `POST /api/auth/login` (`backend/main.py:309-312`, validated in `backend/auth.py`). This endpoint has **no service-key fallback** — unlike `/api/cli/events`/`/api/agent-audit/events`, a session token from a real logged-in user is mandatory. The extension's existing login-in-popup flow already satisfies this; no change needed for MVP.

**Required headers:** `Content-Type: application/json`, `Authorization: Bearer <token>` — both already sent by today's `flushQueue`.

**Payload validation:** FastAPI/Pydantic validates `DetectorEventRequest` (`backend/main.py:218-230`) automatically; `domain`, `matched_ai_system`, `timestamp_client` are required strings — a payload missing any of these gets an HTTP 422 (default FastAPI behavior; not explicitly tested in this repo's test suite, but this is standard framework behavior, not a custom code path). All other fields are optional.

**HTTP status handling required in the client:**

| Status | Meaning | Required client behavior |
|---|---|---|
| 2xx | Accepted | Dequeue the item, mark `SENT`. |
| 401 | Token invalid/expired | Clear stored token, keep item queued (existing behavior), prompt re-login via popup, re-flush after successful login (existing `FLUSH_QUEUE` message trigger). |
| 422 | Payload validation failure | Should not occur if the normalizer is correct — if seen, this indicates a normalizer bug, not a transient condition; do not blindly retry forever (see dead-letter recommendation, Section 12). |
| 5xx / network error | Backend or connectivity issue | Keep item queued, retry on next flush trigger (existing stop-on-first-failure ordering, unchanged). |

**Retry behavior:** Unchanged from today — stop-on-first-failure preserves ordering; a 2-minute alarm plus `onStartup`/`onInstalled`/manual triggers drive retries. **Timeout behavior:** the fetch call to the backend should have an explicit timeout (not currently confirmed present — verify in `background.js`'s `flushQueue` implementation and add one if absent) so a hung connection doesn't block the queue indefinitely.

**Duplicate event prevention:** None exists server-side today (confirmed — the only unique constraint is the server-generated `response_id` UUID). The client-side `client_event_id`+recently-seen-hash guard from Section 10 is the only line of defense in the MVP; the optional backend enhancement in Section 7 (nullable-unique `client_event_id` column) is the real fix if duplicate rows become an observed problem in practice.

**Supabase persistence verification:** Every successful `POST /api/detector/event` results in a row in `audit_log_entries` via `create_audit_log_entry` (`backend/audit_service.py`), hash-chained (`prev_hash`/`entry_hash`) like every other audit source. Verification approach: after a test capture, query `GET /api/db/audit-log-entries` or use the `DatabaseViewer.tsx` frontend to confirm the row exists with the expected `source_type="shadow_detector"`, `ai_system` value, and (for a full capture) actual prompt/response text rather than the generic visit sentence.

**Backend compatibility checklist:**
- [ ] Confirm `ALLOWED_ORIGINS` (`backend/.env`) doesn't need a `chrome-extension://<id>` entry for the specific way this extension issues its background-worker fetch (background-worker fetches are generally not subject to page-origin CORS enforcement the same way a content-script fetch would be, but this should be verified empirically against the deployed Render backend, not assumed).
- [ ] Confirm no rate limiting will reject the extension's traffic pattern (none exists today, so this is currently a non-issue, but note it if rate limiting is ever added).
- [ ] Confirm the health check (`GET /health`, `backend/main.py:294-300`) is reachable from the extension's `host_permissions` if the diagnostics popup is extended to ping it (Section 14) — `https://ai-audit-trail.onrender.com/*` is already in `host_permissions`, so this should already work.
- [ ] Do not assume the backend is fully healthy merely because `/health` returns `{"status":"ok"}` — that endpoint only checks `SELECT 1` against the database (`backend/main.py:282-291`), not that `/api/detector/event` specifically accepts and correctly persists a real payload; always confirm with an actual end-to-end test POST (Section 15/20), not just a health-check ping.

---

## 12. Retry Queue and Reliability

**Queue storage:** `chrome.storage.local['aiatQueue']` — kept as-is; chosen (correctly, per existing design) over `chrome.storage.sync` (avoids cross-device sync of potentially sensitive prompt/response text and sync-quota conflicts) and over in-memory-only storage (survives MV3 service-worker suspension/restart).

**Maximum queue size:** Kept at 300 (existing `QUEUE_MAX`), FIFO drop-oldest on overflow. With the new internal fields added (Section 7), per-item size grows modestly (a few dozen extra bytes of metadata) against a worst-case ~160KB per item (60k input + 100k output chars) — the existing cap remains the dominant size constraint; no change recommended to `QUEUE_MAX` itself.

**Retry limits:** Today's design retries indefinitely (stop-on-first-failure just re-attempts the same head-of-queue item every flush cycle). **Recommended addition:** track `retry_count` per item (Section 7) and, if an item repeatedly fails with a *non-transient* status (e.g., a persistent 422 that indicates a normalizer bug rather than a network blip) past a sane ceiling (e.g., 20 attempts), move it to a small side-channel `aiatDeadLetter` array instead of letting one poison item block the entire queue forever (a starvation failure mode that exists today in theory, even though it hasn't been observed in practice because the backend currently accepts nearly any payload shape).

**Retry delay:** Unchanged — the 2-minute `chrome.alarms` cadence is appropriate for MV3 lifecycle (alarms survive service-worker suspension; a bare `setTimeout` would not).

**Permanent failures:** Handled via the dead-letter mechanism above; a permanently-failed item should still be visible in the diagnostics popup (Section 14) so an operator isn't unaware that some captures are silently rotting in a side channel — the whole point of this document is eliminating silent loss, and a dead-letter queue that nobody ever looks at would reintroduce exactly that failure mode in a new form.

**Token expiration:** Existing 401-handling (clear token, keep item queued, re-flush after login) is sound and unchanged. Note that `auth_sessions` tokens never expire server-side (no TTL column in `backend/models.py`), so 401s in practice should only occur after an explicit logout/token-clear, not organic expiry — worth confirming this assumption doesn't change if the backend's session model is ever hardened.

**Backend downtime:** Handled by the existing stop-on-first-failure retry loop; no change needed beyond the dead-letter refinement above for *payload*-level (not availability-level) permanent failures.

**Duplicate prevention:** Client-side `client_event_id` + recently-seen guard (Section 10) is the MVP mitigation; true prevention requires the optional backend enhancement in Section 7.

**Queue cleanup:** Dequeue immediately on confirmed `SENT`; never retain a copy of sent content "for debugging" — this is a hard privacy requirement, not a nice-to-have (Section 13).

**Privacy risks of storing conversation content locally:** The queue holds raw (truncated) prompt/response text in `chrome.storage.local`, unencrypted at rest, for as long as an item is queued (typically well under the 2-minute flush cadence under normal network conditions, but potentially much longer during an extended backend outage). This is an accepted, documented trade-off of the durable-queue design — the mitigation is bounding *how much* text is retained (existing 60k/100k-char truncation) and *how long* (prompt dequeue on success, dead-letter side-channel kept small), not eliminating local storage entirely, since a lossy in-memory-only queue would reintroduce the exact "response may not be sent to backend" reliability problem this whole document exists to fix.

---

## 13. Security and Privacy Plan

**Manifest permissions:** Keep to the minimum confirmed necessary — `storage`, `alarms` only; **do not** add `debugger` (Finding D), `tabs`, or `webRequest`/`declarativeNetRequest` unless a specific, confirmed need emerges from live testing.

**Host permissions:** Keep narrow and platform-confirmed — today's `*://claude.ai/*`, `*://www.claude.ai/*` plus the exact backend origin; add only the concretely-verified Copilot hostname(s) from Section 4.2 once confirmed. Do not add speculative wildcards (e.g., broad `*://*.microsoft.com/*`) "just in case" — broad host permissions increase both the extension's attack surface and the scrutiny it receives in Chrome Web Store review and from security-conscious enterprise admins, for no benefit until the real domain is known.

**Debugger permission:** Explicitly not requested, reinforcing the Section 6 decision and avoiding both the CDP reliability problem and the visible "being debugged" banner.

**Authentication token storage:** Kept in `chrome.storage.local`, same exposure profile as queue content below. Since `/api/detector/event` has no service-key path, the token is inherently a user credential whose compromise is bounded to that user's own audit-submission capability, not a privileged backend credential.

**Sensitive data logging:** Today's `handleCaptureEvent` already logs only text *lengths*, never content — this must be preserved in every new log statement added for the Copilot adapter, DOM fallback, and lifecycle-state-machine instrumentation. No `console.log` of raw `input_text`/`output_text` in production builds, ever.

**Prompt and response storage:** Local, truncated, transient (Section 12) — never persisted beyond the queue's own lifecycle, never written to any other extension storage area, never included in diagnostic exports (Section 14) beyond lengths/counts.

**Cross-origin communication / message passing:** `bridge.js`'s `window.postMessage` listener should validate not just `event.source === window` (existing check) but also the exact expected shape of `event.data` (correct `source` string, expected top-level keys, primitive types) before forwarding to `chrome.runtime.sendMessage` — tightening this is cheap insurance against a compromised or adversarial page abusing the one-directional channel the extension itself opened.

**XSS risk / untrusted page content:** The MAIN-world injected scripts (`inject.js`, the platform adapters, the DOM-fallback observer) run in the same JS realm as the untrusted host page. Mitigations: never `eval`/`Function()`-construct anything derived from page content; treat all extracted text as opaque **data**, never as HTML to be rendered unsanitized anywhere downstream — including in the extension's own popup UI, which should use `textContent`/DOM-node construction, not `innerHTML`, for any field that could contain captured page text.

**Data minimization:** Truncation limits (60k/100k chars client, 100 words server) already bound exposure; the unified extension should not increase these limits without a specific justification, and should consider whether they can be *tightened* for a monitoring/audit use case where full verbatim capture may exceed what's actually needed for compliance purposes — this is a product/policy decision for the user's organization, not something this document resolves unilaterally.

**Production credential exposure — must never appear in:**
- **Source code:** no hardcoded API keys, tokens, or passwords beyond the already-public `BACKEND_URL` constant (which is not a secret).
- **ZIP packages:** verify before packaging that no `.env`, no `chrome.storage.local`-dumped debug fixture, and no real user's captured conversation content is ever bundled into a release ZIP. (Note: the current `client-releases/` zips were confirmed, during this document's research, to contain only the 13 expected extension source/asset files — no credentials were found bundled in them.)
- **Logs:** per the logging rule above.
- **Documentation:** this document and any future docs should use synthetic examples only (as this document does), never a real captured prompt/response pair.
- **Screenshots:** any future README/setup screenshots should be taken against demo accounts with synthetic data, never a real user's monitored conversation.
- **Test fixtures:** `backend/tests/test_detector_events.py`'s existing fixtures already use clearly synthetic sample data ("What is the capital of France?") — preserve this convention for any new extension-side tests.

---

## 14. Popup and Diagnostics Plan

Extend the existing `popup.html`/`popup.js` diagnostics panel (`renderStatus`, polled every 2s via `PING_CAPTURE`) to show:

- Extension version (from `manifest.json`).
- Active platform(s) detected on the current tab (claude / copilot / none), and whether the Copilot adapter is currently enabled or still stubbed-disabled (Section 9) — this transparency matters precisely because Copilot's rollout is expected to be gradual.
- Capture status breakdown for a recent window (e.g., last N events): counts of `full` / `input_only` / `output_only` / `failed`, directly surfacing the reliability metric this whole document is designed to improve — today's popup cannot show this at all, since dropped events never reach the background worker's counters in the first place.
- Authentication status (logged in / logged out / token-cleared-pending-relogin) — existing capability, kept.
- Backend connectivity (a lightweight `GET /health` ping, using the already-granted `https://ai-audit-trail.onrender.com/*` host permission) — new, gives an at-a-glance signal distinct from "did my last POST succeed," since a health-check failure and a payload-validation failure have different causes and different fixes.
- Last capture time, last upload status — existing capability, kept.
- Pending queue count, and (new) dead-letter count if the Section 12 dead-letter mechanism is implemented.
- Last error (existing `lastError` field) — extend its possible values to include the new failure states from Section 10's state machine, not just backend POST failures.
- Safe diagnostic export: a button that copies/downloads a JSON blob containing only non-sensitive fields — timestamps, `capture_status` counts, queue length, platform, extension version, last HTTP status code — explicitly **excluding** any `input_text`/`output_text` content, auth tokens, or cookies. This is the mechanism by which a user or admin can share "here's what my extension reports" with a support contact without ever exposing conversation content or credentials.

**Never displayed:** passwords, auth tokens, full private conversation text (even truncated prompt/response snippets should not appear in the diagnostics UI — only lengths/counts/statuses, consistent with the logging rule in Section 13).

---

## 15. Testing Strategy

### Unit tests

| Target | What to test |
|---|---|
| Claude parser (`parseClaudeSSE` / adapter) | Given synthetic SSE bodies covering both known shapes (`completion`, `delta.text`) and the new proposed shapes (named `message_stop` event, `content_block_delta` with `delta.type==='text_delta'`), confirm correct text accumulation and correct completion detection. |
| Copilot parser (once shape is confirmed) | Analogous synthetic-payload tests, built only after Section 4.2's live research produces a real shape to test against — writing these tests before that research would just encode a guess as a false sense of coverage. |
| Input extraction (`extractInputAndModel` / adapter equivalent) | `role:'user'` nested-object walk, `content.parts` array shape, `parsed.prompt` shortcut, and the "no user message found" empty-result case. |
| Output extraction | Empty-stream, single-chunk, multi-chunk-with-late-JSON-boundary-split cases (SSE frames can arrive split across multiple `TextDecoder` chunks — confirm the decoder's `{stream:true}` incremental mode plus `parseSSE`'s line-buffering handles this correctly). |
| Event normalization | Given each combination of (input present/absent) × (output present/absent) × (DOM fallback available/unavailable), confirm the correct `capture_status` is assigned and the item is always produced (never silently dropped) — this is the single most important unit-test category, since it directly encodes the fix for Finding A. |
| Deduplication | Same `client_event_id` submitted twice → second is discarded before queuing; two genuinely distinct captures with different ids → both queued. |
| Completion detection | Stream-drain-only case, named-event-present case, timeout-ceiling case. |
| Retry logic | Simulated 401 (token cleared, item stays queued), simulated 5xx (item stays queued, order preserved), simulated persistent 422 past the retry ceiling (moves to dead-letter, does not block the queue). |

### Integration tests

| Target | What to test |
|---|---|
| Extension → backend | A normalized event with both `input_text` and `output_text` results in a full interaction record via `/api/detector/event`; an `input_only` event results in a "visit" record that at least doesn't crash or reject. |
| Authentication | Valid login → token stored and used; invalid credentials → login rejected; 401 mid-session → token cleared and re-login flow works. |
| Failed uploads | Backend temporarily unreachable (mock/stub) → queue retains items and successfully flushes once connectivity returns. |
| Supabase persistence | After a successful test POST, confirm the row is queryable via `GET /api/db/audit-log-entries` or the `DatabaseViewer.tsx` UI with expected field values. |
| Multiple events | A burst of several captures in quick succession all queue and flush in the correct order (stop-on-first-failure ordering preserved). |
| Duplicate events | Two POSTs with the same synthetic content but different `client_event_id`s are both accepted server-side today (no server dedup) — document this as expected current behavior, distinct from the client-side dedup guard's job of not *generating* spurious duplicates in the first place. |

### Browser tests (require a real Chrome browser; cannot be executed as part of producing this document — see Section 20)

For each of the following, record: **Preconditions**, **Steps**, **Expected result**, **Evidence required** (e.g., a screenshot of DevTools Network tab + a screenshot of the resulting audit-log row), and **Pass/Fail criteria**.

1. **Claude short response** — Preconditions: logged into claude.ai and the extension; Steps: send `5+5`; Expected: a full-capture event with `input_text` containing "5+5" and `output_text` containing "10"; Evidence: popup diagnostics showing `capture_status: full`, and the corresponding row in `DatabaseViewer.tsx`; Pass/fail: fails if `capture_status` is anything other than `full`, or if no event appears within a reasonable time.
2. **Claude long response** — a prompt designed to elicit a multi-paragraph answer; same evidence/criteria, additionally checking the 100,000-char truncation boundary is respected without truncating mid-multibyte-character.
3. **Claude Markdown response** — a prompt that elicits headers/lists/bold text; confirm `clean_capture_text`'s markdown-stripping (`backend/main.py:756-779`) produces readable plain text server-side, and that the client-side capture isn't corrupted by markdown syntax confusing the SSE JSON parsing (it shouldn't, since markdown is inside the JSON string values, not the SSE framing — this test exists to confirm that assumption in practice).
4. **Claude code-block response** — a prompt that elicits a fenced code block; confirm the code block's content (including special characters, backticks, and multi-line structure) survives capture and the backend's code-fence-stripping regex (`main.py:763`) without corrupting the surrounding text.
5. **Claude follow-up message** — send a second message in the same conversation; confirm `conversation_id` (once Finding F is fixed) correctly groups both events, and that the second capture doesn't accidentally include the first message's text.
6. **Copilot short/long/Markdown/code-block response, follow-up conversation** — same test shapes as Claude, executed only after Section 4.2's adapter is implemented against confirmed live data; until then, these remain blocked/not-applicable.
7. **Multiple tabs** — open two claude.ai tabs with different conversations simultaneously; confirm both capture independently and correctly without cross-contamination.
8. **Delayed responses** — a prompt that's slow to start streaming (e.g., during high load); confirm the capture doesn't time out prematurely and still completes once the response arrives.
9. **Interrupted responses** — use the platform's own "stop generating" control mid-stream; confirm the capture still produces a sensible partial-output event (`capture_status: output_only` or `full` with a shorter-than-expected `output_text`, not a crash or an infinite wait) — this directly exercises the `TIMEOUT`/`RESPONSE_FAILED` paths in Section 10.

---

## 16. Debugging and Observability Plan

**Safe diagnostic log fields (permitted):** a per-capture correlation id (`client_event_id`), platform, capture method/source (`network` / `dom_fallback` / both), parser state transitions (state-machine state names from Section 10), `output_text.length` (not the text itself), `capture_status`, backend HTTP status code, retry count, and a coarse error category (e.g., `"parse_error"`, `"network_error"`, `"auth_error"`, `"timeout"`) rather than raw exception messages that might incidentally embed page content.

**Never logged:** authentication tokens, cookies, passwords, full prompts, full responses — by default, in production builds, unconditionally. (A verbose/debug build flag *could* in principle enable fuller logging for a developer's own local testing, but such a flag must default to off and must never ship enabled in a distributed build or ZIP — this is a policy this document is recording, not a feature it is designing in detail.)

**Debugging a failed capture without exposing sensitive data:** given a `client_event_id` and its logged state-machine trajectory (e.g., `DETECTED → REQUEST_REGISTERED → INPUT_FAILED → RESPONSE_STARTED → RESPONSE_ACCUMULATING → RESPONSE_FAILED → DOM_FALLBACK_ATTEMPT → RESPONSE_FAILED → NORMALIZED(capture_status=failed) → QUEUED → SENT`), a developer can identify *which stage* failed (here: both input and output extraction, and DOM fallback also found nothing) without ever needing to see the actual prompt/response text — the state trajectory itself, plus text *lengths* at each stage, is normally sufficient to distinguish "parser doesn't recognize this shape" from "network request never happened" from "backend rejected the payload." Only if the state trajectory is insufficient should a developer reproduce the *specific* failing prompt themselves, in their own test session, rather than requesting a real user's captured content.

---

## 17. Implementation Phases

### Phase 1: Repository and Backend Audit
**Objectives:** Establish ground truth before writing any code (this document's own research). **Tasks:** confirm current extension behavior, backend contract, and the exact mechanics of the reported bug. **Files expected to change:** none. **Dependencies:** none. **Risks:** stale documentation misleading the effort (confirmed present — Finding G — mitigated by grounding everything in code, not docs). **Acceptance criteria:** a documented, code-cited root cause for the reported bug (delivered as Findings A–C above). **Required evidence:** file:line citations (provided throughout Section 2).

### Phase 2: Browser Research
**Objectives:** Resolve every `[UNVERIFIED]` item in Sections 4.1/4.2. **Tasks:** live DevTools inspection of claude.ai (to confirm/refute the specific SSE-shape hypothesis in Finding B) and copilot.com (to resolve domain identity, transport, and payload shape from scratch). **Files expected to change:** none (research only) — this document's Section 15 test list is the checklist to work through. **Dependencies:** a real Chrome browser and, for Copilot, a Microsoft account. **Risks:** copilot.com's identity may turn out to require enterprise/tenant access not available to whoever performs this research; Claude's SSE shape may have already changed again by the time this is done. **Acceptance criteria:** every `[UNVERIFIED]` item in Section 4 is replaced with a confirmed fact or an explicit "still blocked because X" note. **Required evidence:** saved raw request/response payloads (redacted of any real personal content before being stored/shared) for at least one success and one failure case per platform.

### Phase 3: Architecture Design
**Objectives:** Finalize the adapter interface, event schema, and state machine (Sections 5, 7, 10 of this document) against the Phase 2 findings, adjusting any assumption that Phase 2 disproves. **Tasks:** revise this document's adapter-interface contract if live data contradicts an assumption (e.g., if Claude turns out to need XHR interception after all, or Copilot turns out not to use `fetch` at all). **Files expected to change:** this planning document, if assumptions need revision. **Dependencies:** Phase 2 complete. **Risks:** designing an interface too early that doesn't fit what Phase 2 discovers — mitigated by keeping the adapter interface small and generic (five methods, Section 5) rather than over-fitting to Claude's specifics. **Acceptance criteria:** an adapter interface that both a (confirmed-working) Claude implementation and a (newly-confirmed) Copilot implementation can satisfy without interface changes. **Required evidence:** a short design note confirming the interface fits both platforms' confirmed realities.

### Phase 4: Claude Adapter
**Objectives:** Implement the behavior-preserving refactor plus the additive parser fixes from Section 8. **Tasks:** extract `ClaudeAdapter` from today's `capture-lib.js`; remove the Finding A drop condition from `inject.js`; add `message_stop`/`content_block_delta` recognition per the Phase 2-confirmed shape. **Files expected to change:** `extension-client/capture-lib.js`, `extension-client/inject.js` (and mirrored in `extension-debugger/`, or better, the two folders should be unified into one build target at this point rather than hand-kept-in-sync — a packaging decision for the developer, noted here but not mandated). **Dependencies:** Phase 2/3 complete for Claude. **Risks:** the additive parser fix could still miss a shape Phase 2 didn't happen to trigger — mitigated by the DOM-fallback backstop (Phase 6) rather than depending on parser perfection. **Acceptance criteria:** all Claude unit tests (Section 15) pass; a full manual test pass through Section 15's Claude browser-test list shows `capture_status: full` for every test case that should succeed. **Required evidence:** test run output plus at least one before/after comparison showing a previously-dropped capture now reaching the backend as `input_only` or `full`.

### Phase 5: Copilot Adapter
**Objectives:** Implement the Copilot adapter per whatever Phase 2 confirmed. **Tasks:** implement `matchesRequest`/`extractRequest`/stream-parsing per the confirmed shape; if no shape could be confirmed (Phase 2 blocked), ship the DOM-fallback-only interim version described in Section 9 instead, and leave network-level parsing stubbed. **Files expected to change:** new `extension-client/platform-adapters.js` (or equivalent), `extension-client/manifest.json` (new host permissions once confirmed), new `extension-client/dom-fallback.js`. **Dependencies:** Phase 2 complete for Copilot — this phase should not begin in earnest before that, per Section 9's explicit recommendation. **Risks:** the single largest risk in the whole project (Section 19) — copilot.com's identity/format could turn out to be substantially more complex (e.g., multiple product surfaces under one domain) than a single adapter can cleanly cover. **Acceptance criteria:** Copilot unit tests pass against confirmed synthetic fixtures; a full manual test pass through Section 15's Copilot browser-test list. **Required evidence:** same evidence bar as Phase 4, for Copilot.

### Phase 6: Unified Event Pipeline
**Objectives:** Build the shared Normalizer, Lifecycle State Machine, and Deduplication Manager (Sections 7/10) that both adapters feed into. **Tasks:** implement `capture_status` assignment logic; implement the `client_event_id` dedup guard; implement the DOM-fallback trigger condition (only invoked when network extraction yields `RESPONSE_FAILED`). **Files expected to change:** `extension-client/background.js` (or a new normalizer module it imports). **Dependencies:** Phases 4/5 (need at least one working adapter to test the pipeline against). **Risks:** a normalizer bug could itself become a new silent-failure point — mitigated by the "never silently discard" unit-test category in Section 15 being the most heavily weighted test category. **Acceptance criteria:** the full state-machine unit-test matrix (Section 15) passes. **Required evidence:** test output covering every input/output-present/absent combination.

### Phase 7: Backend Delivery and Retry Queue
**Objectives:** Confirm the existing queue/flush mechanism correctly carries the new internal fields and correctly maps to the unchanged wire contract (Section 11). **Tasks:** verify no regression in existing queue behavior; add the optional dead-letter mechanism (Section 12) if pursued; add explicit fetch timeout if not already present. **Files expected to change:** `extension-client/background.js`. **Dependencies:** Phase 6. **Risks:** low — this is mostly verifying existing, already-working logic still works with a slightly richer payload shape. **Acceptance criteria:** integration tests (Section 15) pass against a real or staged backend instance. **Required evidence:** integration test output plus a confirmed Supabase row for at least one test capture per platform.

### Phase 8: Diagnostics and Security Hardening
**Objectives:** Implement the extended popup (Section 14) and the security tightening items (Section 13 — `bridge.js` message validation, no-`innerHTML`-for-captured-text, log-content audit). **Files expected to change:** `extension-client/popup.html`, `extension-client/popup.js`, `extension-client/bridge.js`. **Dependencies:** Phase 6/7 for the data the popup displays. **Risks:** low. **Acceptance criteria:** manual security review checklist (Section 13) fully checked off; popup correctly shows `capture_status` breakdown and per-platform status in a live test. **Required evidence:** a completed security-review checklist and a popup screenshot showing the new diagnostics fields (with synthetic/demo data only).

### Phase 9: Automated Testing
**Objectives:** Land the full unit + integration test suites from Section 15 in the repository's existing test tooling (mirroring `backend/pytest.ini`'s pattern for the backend; establish an equivalent for the extension's JS, e.g., via a lightweight test runner — none currently exists for the extension side, confirmed by its absence in the current repo). **Files expected to change:** new test files under a proposed `extension-client/tests/` (or similar) directory; possibly `.github/workflows/ci.yml` to add an extension-test job (today's CI only does `node --check` syntax validation and a manifest JSON-parse check on `extension-debugger/`, confirmed — no actual behavioral tests run for the extension currently). **Dependencies:** Phases 4-8. **Risks:** none of the extension's current logic has any test coverage today, so this phase is greenfield test-infrastructure work, not just adding a few tests to an existing suite. **Acceptance criteria:** CI runs and passes the new test job on every push/PR, mirroring the existing backend/frontend job pattern. **Required evidence:** a green CI run.

### Phase 10: Real Browser Validation
**Objectives:** Execute the full Section 15 browser-test list end-to-end, for both platforms, in real Chrome. **Files expected to change:** none (validation only) — findings may loop back to earlier phases if bugs are found. **Dependencies:** all prior phases. **Risks:** this is the phase most likely to surface that an earlier assumption was wrong — treat findings here as authoritative over anything assumed earlier in this document. **Acceptance criteria:** every browser test in Section 15 passes with documented evidence, for both platforms (or Copilot is explicitly deferred with a documented reason, per Section 9's staged-rollout recommendation). **Required evidence:** the full evidence set described per-test in Section 15.

### Phase 11: Packaging and Release
**Objectives:** Produce the distributable extension build(s), update the now-confirmed-stale documentation (Finding G), and ship. **Tasks:** unify `extension-debugger`/`extension-client` into one build-with-two-output-targets (or confirm the decision to keep hand-syncing them, if preferred); rewrite `README.md`, `architecture.txt`, `QUICKSTART.md`, `SETUP.md`, `docs/PRIVACY_POLICY.md` to match actual shipped behavior (in particular, fix the privacy-policy text described in Finding C, and stop describing multi-platform/CDP-based capture as already-shipped when it wasn't, prior to this project). **Files expected to change:** the documentation files listed above; new release ZIP(s). **Dependencies:** Phase 10 sign-off. **Risks:** shipping before Phase 10's validation is complete would repeat this project's own motivating mistake (shipping a capture mechanism whose reliability wasn't actually confirmed against live behavior). **Acceptance criteria:** Section 20's full acceptance-criteria list is satisfied. **Required evidence:** a final, dated sign-off referencing Phase 10's evidence.

---

## 18. File-Level Implementation Roadmap

| File | Function/Area | Planned Change | Reason | Priority | Testing |
|---|---|---|---|---|---|
| `extension-client/inject.js` | `captureAndPost` (lines 46-49) | Remove the unconditional `return` on empty input/output; always forward to the normalizer with an accurate `capture_status`. | Finding A — the direct cause of silent data loss. | **Critical** | Unit (normalizer matrix) + browser test #1/#9. |
| `extension-client/capture-lib.js` | `parseClaudeSSE` | Add recognition of named `message_stop`/`content_block_stop` SSE events and a `content_block_delta`/`delta.type==='text_delta'` shape, additively. | Finding B — closes the most likely gap in current parsing, pending Phase 2 confirmation. | **High** | Unit (synthetic SSE fixtures) + browser test #1-#5. |
| `extension-client/capture-lib.js` | new: `ClaudeAdapter` object wrapping existing functions | Refactor into the shared adapter interface (Section 5) without changing behavior. | Enables platform-agnostic pipeline (Section 6/7). | **High** | Unit (interface conformance). |
| `extension-client/manifest.json` | `host_permissions`, `content_scripts.matches` | Add confirmed Copilot host(s) once Phase 2 resolves domain identity. | Section 4.2/9. | **Blocked on Phase 2** | Manifest JSON-parse check (existing CI job pattern) + browser test #6. |
| *(new)* `extension-client/platform-adapters.js` | Platform registry + `CopilotAdapter` (stub) | New file; ships with `matchesRequest` returning `false` until confirmed. | Section 9. | **Medium** (High once Phase 2 unblocks it) | Unit (stub behavior) + integration once enabled. |
| *(new)* `extension-client/dom-fallback.js` | `MutationObserver`-based output-text fallback | New file; targets a per-platform conversation-container selector. | Sections 6/9/10 — closes the reliability gap independent of network-format drift. | **High** | Unit (synthetic DOM fixtures) + browser test #9 (interrupted response). |
| `extension-client/background.js` | `handleCaptureEvent`, `enqueueCapture`, `flushQueue` | Extend queued-item shape with `client_event_id`, `platform`, `capture_status`, `capture_source`, `retry_count`, `enqueued_at`; add dedup guard; optionally add dead-letter handling. | Sections 7/10/12. | **Critical** | Unit (queue/dedup/retry matrix) + integration. |
| `extension-client/popup.html` / `popup.js` | `renderStatus` | Add capture-status breakdown, backend-health ping, dead-letter count, safe diagnostic export. | Section 14. | **Medium** | Manual UI check with synthetic data. |
| `extension-client/bridge.js` | `postMessage` listener | Tighten shape/type validation before forwarding. | Section 13. | **Medium** | Unit (malformed-message rejection). |
| `backend/main.py` | `DetectorEventRequest`, `log_detector_event` (lines 218-230, 782-841) | *Optional, not required for MVP:* add nullable `client_event_id` field + get-or-create dedup; correct the misleading "visit" text at lines 816-817. | Section 7 (optional enhancement) / Finding C. | **Low (optional)** | Backend unit test extending `test_detector_events.py`. |
| `backend/models.py` | `AuditLogEntry` | *Optional:* nullable-unique `client_event_id` column; optional `capture_status` column. | Section 7 (optional enhancement). | **Low (optional)** | `backend/tests/test_migrations.py`-style migration test. |
| *(new)* `extension-client/tests/` | Unit test suite | New test infrastructure — none currently exists for the extension. | Phase 9. | **High** | Self-referential — this *is* the test layer. |
| `.github/workflows/ci.yml` | `extension` job | Extend beyond today's `node --check`/manifest-parse-only checks to run the new unit test suite. | Phase 9; today's CI only syntax-checks `extension-debugger/background.js`, confirmed. | **Medium** | CI run itself. |
| `README.md`, `architecture.txt`, `QUICKSTART.md`, `SETUP.md`, `docs/PRIVACY_POLICY.md` | (whole documents) | Rewrite to match actual shipped behavior (Finding G); fix the privacy-policy's inaccurate capture-scope claim (Finding C). | Phase 11. | **Medium** (do not ship without this) | Manual proofreading against the actually-shipped extension. |

**Not modified as part of this plan:** `cli-audit/` (separate subsystem, referenced only as a pattern example — Section 5/9's dedup and queue ideas partially echo its idempotency approach, but its code is not touched); `frontend/` (the dashboard already displays whatever the backend stores; no frontend change is required unless the optional `capture_status` backend column is added, in which case `DatabaseViewer.tsx`'s column list could optionally surface it — not required for MVP).

---

## 19. Risk Register

| Risk | Severity | Probability | Impact | Mitigation | Validation |
|---|---|---|---|---|---|
| `copilot.com`'s actual identity/product is unknown and may differ substantially from any product this repo has ever targeted. | **Critical** | High (confirmed unknown, not just unverified) | Copilot adapter could be built against the wrong assumptions entirely, wasting implementation effort. | Phase 2 (live browser research) as a hard gate before Phase 5 begins; ship the DOM-fallback-only interim version if network format can't be confirmed quickly. | Manual DevTools inspection; documented in Section 4.2. |
| Claude's internal SSE shape changes again without notice (it plausibly already has, per the reported symptom). | High | Medium-High | Recurrence of the exact reliability bug this project fixes, for a new reason. | Decoupled capture (Section 7/10) ensures even a full parser miss still produces a `capture_status: output_only`/`failed` event instead of nothing; DOM fallback provides a format-independent backstop. | Ongoing: monitor the popup's capture-status breakdown (Section 14) for a rising `output_only`/`failed` rate as an early-warning signal. |
| Race condition: MAIN-world fetch-patch losing to the page's own bundle initialization (missing early requests). | Medium | Low (existing `document_start` timing already mitigates this for Claude) | Missed captures for requests made very early in page load. | Keep `run_at: document_start`, `world: "MAIN"` timing exactly as today's proven-working configuration; do not change injection timing without re-validating. | Browser test: reload the page and immediately send a message; confirm capture still occurs. |
| `chrome.debugger`/CDP reintroduced later by a future developer unaware of Finding D's history. | Medium | Low-Medium (a plausible mistake for someone not reading this document) | Reintroduces the exact SSE-capture failure this project already discovered and fixed once. | This document, Section 6's comparison table, and the code comment already present at `extension-client/inject.js:1-8` all explicitly record the reason — preserve that comment through any refactor. | Code review checklist item: "does this PR add the `debugger` permission? If so, has the SSE-reliability history been re-litigated with evidence, not assumption?" |
| No server-side deduplication — retries (client bug, or a future well-intentioned "just resend to be safe" change) create duplicate audit rows. | Medium | Medium | Inflated/duplicated audit trail, potential compliance-reporting inaccuracy. | Client-side `client_event_id` dedup guard (MVP); optional backend unique-index enhancement (Section 7) for a real fix. | Integration test: send the same `client_event_id` twice, confirm the client-side guard suppresses the second send; separately document that server-side, duplicates are still currently possible if the client-side guard is ever bypassed. |
| Privacy exposure of locally-queued conversation content (`chrome.storage.local`) during extended backend outages. | Medium | Low-Medium (depends on outage frequency/duration) | Sensitive prompt/response text sits unencrypted on disk longer than intended. | Existing truncation limits; prompt dequeue on success; recommend bounding maximum queue *residency time* in addition to *count*, if outages are observed to be a real operational pattern. | Manual test: simulate a multi-hour backend outage (point `BACKEND_URL` at an unreachable host) and confirm queue behavior remains bounded and content is purged immediately once connectivity returns. |
| MV3 service-worker suspension interrupting an in-flight (not-yet-queued) capture on tab/browser closure. | Low-Medium | Medium (inherent to the chosen architecture, not fixable without reintroducing CDP's own worse problems) | A capture in `RESPONSE_ACCUMULATING` state is lost if the page is torn down before reaching `NORMALIZED`/`QUEUED`. | Accepted residual risk; minimize the in-flight window by processing/finalizing as eagerly as possible. Not solvable within the fetch-patch architecture. | Browser test #9's "interrupted response" case, and a deliberate tab-close-mid-stream test, to characterize (not eliminate) the actual frequency of this loss mode. |
| Chrome Web Store review friction from broad host permissions, if Copilot hosts are added speculatively rather than confirmed-narrow. | Low-Medium | Low if Section 13's narrow-permissions guidance is followed | Extension review delay or rejection. | Add only confirmed-necessary host permissions (Section 13); never wildcard speculatively. | Manifest review against the confirmed Section 4.2 findings before each submission. |
| Platform UI/API changes breaking DOM-fallback selectors or adapter URL-matching over time (both platforms are outside this project's control). | Medium | Medium-High over a long time horizon (near-certain eventually, timing unknown) | Gradual capture-quality degradation that could go unnoticed without monitoring. | The popup's capture-status breakdown (Section 14) is the primary early-warning mechanism; no fully automated detection is proposed here beyond that visibility. | Operational: periodic manual spot-check against Section 15's test list, especially after either platform is known to have shipped a UI update. |
| Backend downtime (Render free/low tiers can cold-start or sleep). | Low-Medium | Medium | Delayed (not lost) delivery. | Existing retry queue already handles this correctly; no change needed, just confirm the client-side timeout (Section 11) is generous enough to not falsely mark a slow-cold-start response as a hard failure. | Integration test against a deliberately cold-started backend instance. |

---

## 20. Acceptance Criteria

**Required for MVP (Claude reliability fix, Copilot optional/stubbed):**
- [ ] Claude has been tested in a real Chrome browser per Section 15's browser-test list, with documented evidence.
- [ ] User input is captured correctly for every Claude test case.
- [ ] Complete Claude responses are captured for every test case that should succeed, including long, Markdown, and code-block responses.
- [ ] Streaming responses are handled without indefinite hangs (timeout ceiling verified).
- [ ] A capture that fails on one side (input or output) is queued and sent as `input_only`/`output_only` rather than silently dropped — directly demonstrating Finding A is fixed.
- [ ] Duplicate events are prevented client-side via `client_event_id`.
- [ ] Backend authentication (login, token storage, 401 handling) works end-to-end.
- [ ] Events reach the deployed Render backend.
- [ ] Records are verified present and correctly-shaped in Supabase (via `DatabaseViewer.tsx` or a direct query).
- [ ] Failed uploads are retried safely without losing ordering or content.
- [ ] Multiple tabs with independent Claude conversations work without cross-contamination.
- [ ] No credentials, tokens, or real conversation content are packaged into any release ZIP.
- [ ] The Section 13 security checklist passes.
- [ ] The final packaged extension has been installed via "load unpacked" (or the release ZIP) and smoke-tested, not just tested from a raw source checkout.

**Required for production (beyond MVP):**
- [ ] Copilot has been tested in a real Chrome browser per Section 15's browser-test list (all items in Section 4.2 resolved from `[UNVERIFIED]` to confirmed), with the same evidence bar as Claude.
- [ ] The Copilot adapter meets the same reliability bar as Claude (full/partial capture distinction working, no silent drops).
- [ ] Automated test suite (Section 15 unit + integration tests) is running in CI (Phase 9) and passing.
- [ ] Documentation (`README.md`, `architecture.txt`, `QUICKSTART.md`, `SETUP.md`, `docs/PRIVACY_POLICY.md`) has been rewritten to accurately describe the shipped behavior, including a corrected privacy-policy statement about capture scope (Finding C).
- [ ] The diagnostics popup's capture-status breakdown has been observed in real operation long enough to establish a baseline "normal" full-vs-partial ratio, so future regressions are detectable.

**Future improvements (explicitly not required for either MVP or initial production release):**
- Server-side deduplication via a `client_event_id` unique column (Section 7's optional backend enhancement).
- Server-side persistence of `capture_status` for operator analytics.
- Tool-use content-block parsing for Claude (Section 8).
- WebSocket interception, only if Phase 2 confirms Copilot needs it (Section 6) — not built speculatively.
- Dead-letter queue handling for permanently-failing items (Section 12) — recommended, but the MVP's existing indefinite-retry behavior is not itself a blocking defect.
- Additional platforms beyond Claude and Copilot (out of scope for this document entirely).

The extension must not be marked production-ready until every "Required for production" item above is checked, with real evidence, not inference from this document's design work alone.

---

## 21. Known Limitations

| Limitation | Affected platform | User impact | Possible workaround | Future improvement |
|---|---|---|---|---|
| Copilot's wire format is entirely unconfirmed at the time of writing this document. | Copilot | Copilot support cannot ship with any reliability guarantee until Phase 2 research completes. | Ship with Copilot disabled/DOM-fallback-only in the interim (Section 9). | Full network-level adapter once confirmed. |
| Even the fixed Claude parser may not recognize every possible future SSE shape Anthropic introduces. | Claude | A future Anthropic API change could reintroduce partial-capture events (though no longer *silent* full drops, per the Section 7/10 redesign). | DOM-fallback backstop; capture-status monitoring in the popup as an early-warning signal. | Track Anthropic's public API changelog, if this becomes a recurring pattern; consider a versioned/pluggable parser strategy. |
| Tab-closure or page-navigation mid-stream can lose an in-flight (not-yet-queued) capture. | Both | A user who navigates away or closes a tab immediately after receiving a response may lose that one capture. | None fully eliminates this within the fetch-patch architecture (Section 10); minimizing the in-flight window is the only mitigation. | Would require a fundamentally different capture point (e.g., service-worker-side interception), which reintroduces the CDP reliability problem this project is deliberately avoiding — not recommended. |
| No server-side deduplication. | Both | A rare client-side bug or retry-logic edge case could still produce a duplicate audit row. | Client-side `client_event_id` guard (MVP mitigation, not a guarantee). | Optional backend unique-index enhancement (Section 7). |
| Local storage of unencrypted (truncated) conversation content in the retry queue. | Both | On a compromised or shared machine, queued-but-not-yet-sent prompt/response text is readable by anything with local profile access. | Bounded truncation limits and minimized queue residency time (Section 12) — not encryption, which is not currently proposed. | Consider encrypting queue contents at rest if this repository's threat model ever requires it — not assumed necessary here. |
| DOM-fallback completion detection relies on a debounce heuristic ("no new mutations for N seconds"), which is inherently fuzzier than a network-level completion signal. | Both, but especially Copilot if it ends up DOM-fallback-only for an extended period | Possible premature or delayed completion detection, leading to truncated or duplicated `output_text` in edge cases. | Tune the debounce window empirically against real observed response patterns (Section 15 testing). | Replace with network-level completion detection once/if Copilot's transport is confirmed. |
| Two extension folders (`extension-debugger`, `extension-client`) are currently hand-kept-in-sync rather than built from one source. | Both (packaging, not capture) | Risk of the two drifting apart if a future change is made to one and not the other (as already happened historically with `INSTALL.txt`/`popup.js` copy differences, though not with functional code so far). | Manual diff-check before each release. | Unify into a single source tree with a build step producing two labeled outputs (Phase 11). |
| This document itself was produced without live browser access, per an explicit scoping decision for this pass. | Both, especially Copilot | Every Copilot-specific implementation detail and some Claude specifics remain hypotheses, not facts, until Phase 2. | None — this is disclosed, not worked around. | Execute Phase 2 as the very next step before writing adapter code. |

---

## 22. Final Recommended Implementation Approach

**Why this approach was selected.** The current codebase has already tried and rejected `chrome.debugger`/CDP once, for a documented, structural reason (unreliable SSE-response capture) that would apply to Copilot just as much as it did to Claude — resurrecting CDP would not be a fresh idea, it would be repeating a mistake this project's own history already paid for. The MAIN-world `fetch()`-patch mechanism is proven for Claude's input side and is the correct foundation to keep; the actual defect is not the capture *mechanism* but the *policy* of discarding an event entirely when only half of it succeeds. Fixing that policy (Section 7/10) requires no backend changes, which minimizes blast radius while directly addressing the reported symptom. Building Copilot support on an honestly-labeled foundation of "confirmed" vs. "needs testing" (rather than guessing at Microsoft's API shape by analogy with a different, abandoned Copilot-adjacent domain) avoids reproducing the same category of silent-failure risk for a second platform.

**Main components.** A shared MAIN-world fetch/XHR patch; a small, platform-agnostic adapter interface (five methods) with one implementation per platform; a DOM-`MutationObserver` fallback that is platform-agnostic in mechanism (though platform-specific in selectors); an Event Normalizer and Lifecycle State Machine that guarantee every detected capture attempt reaches the retry queue, however incomplete; the existing, already-sound `chrome.storage.local` retry queue and alarm-driven flush loop, extended with a small set of new metadata fields; the existing, unchanged backend contract for MVP.

**Platform-specific responsibilities.** Claude: a behavior-preserving refactor plus additive parser robustness improvements, validated against real captured payloads before being considered done. Copilot: ships disabled/stubbed until a developer completes the live-browser research this document repeatedly and deliberately defers rather than guesses at.

**Reliability measures.** Decoupled input/output capture; DOM fallback as a format-independent backstop; an explicit `capture_status` taxonomy replacing today's binary "captured or silently gone"; a client-side dedup guard; a bounded-not-indefinite retry policy with an optional dead-letter path for genuinely poisoned items.

**Security measures.** No `debugger` permission; narrowest-confirmed `host_permissions`; no logging of captured content, ever; tightened cross-realm message validation in `bridge.js`; explicit data-minimization posture on local queue storage; a security checklist (Section 13) gating release.

**Testing requirements.** A full unit-test matrix specifically targeting the "never silently discard" property (Section 15); integration tests against the real backend contract; and — as a hard, non-negotiable gate before calling anything production-ready — real Chrome browser testing of both platforms per Section 15's browser-test list, since no amount of static analysis in this document can substitute for observing actual live wire traffic.

**Conditions required before production release.** All "Required for MVP" and "Required for production" items in Section 20 are checked with real evidence; Copilot is either fully validated or explicitly, visibly deferred (never silently shipped half-working); documentation is rewritten to match actual behavior, correcting the privacy-policy inaccuracy identified in Finding C.

This is presented as the one recommended path — the alternatives considered in Section 6 are documented for their reasoning value, not as live options to choose between at implementation time.

---

## 23. Developer Handoff Checklist

**Repository preparation**
- [ ] Read this document in full, including every `[UNVERIFIED]` marker — treat those as blocking prerequisites, not footnotes.
- [ ] Confirm the working tree matches what this document describes (`extension-client/`, `extension-debugger/` byte-identical except cosmetic text; `backend/main.py` matching the line numbers cited) — repository state may have drifted since this document was written.

**Backup and branch creation**
- [ ] Create a feature branch before touching `extension-client/`/`extension-debugger/` or `backend/`; do not work directly on `main`.
- [ ] Do not delete or overwrite `extension-debugger/`/`extension-client/` wholesale when unifying them (Phase 11) — migrate incrementally so the currently-working Claude capture is never left in a broken intermediate state for real users.

**Browser research (do this before writing adapter code)**
- [ ] Execute Phase 2 in full: live DevTools inspection of claude.ai (targeted at resolving Finding B's specific hypothesis) and copilot.com (targeted at resolving Section 4.2's domain-identity question first, then transport, then payload shape).
- [ ] Save redacted (no real personal conversation content) example payloads for both a success and a failure case, per platform, as fixtures for the unit tests in Phase 9.

**Implementation order**
- [ ] Phase 4 (Claude adapter fix) before Phase 5 (Copilot adapter) — the Claude fix is the confirmed, scoped win; Copilot is the open-ended research-dependent one.
- [ ] Phase 6 (unified pipeline) before Phase 7 (queue/delivery changes) — the normalizer/state-machine logic should be solid before extending what flows through the queue.
- [ ] Phase 8 (diagnostics/security) can proceed in parallel with Phase 7 once Phase 6 is stable.

**Testing order**
- [ ] Unit tests (Section 15) before integration tests, integration before real-browser validation (Phase 10) — do not skip straight to manual browser testing without automated coverage of the normalizer's never-silently-discard property, since that's the property most likely to regress silently in future changes.
- [ ] Do not mark Phase 10 (real browser validation) complete based on a partial subset of Section 15's test list — every listed test needs a pass/fail result, even if some are marked "blocked, not applicable" for Copilot pending Phase 2.

**Security review**
- [ ] Walk the Section 13 checklist explicitly before packaging; specifically re-check that no debug logging path was left enabled that logs full `input_text`/`output_text`.
- [ ] Re-verify `manifest.json`'s `host_permissions` contains only confirmed-necessary entries, not speculative ones, immediately before each Chrome Web Store submission.

**Backend verification**
- [ ] Confirm end-to-end delivery against the actual deployed Render backend (`https://ai-audit-trail.onrender.com`), not just a local dev instance — cold-start/timeout behavior can differ.
- [ ] If pursuing any optional backend enhancement from Section 7/18, add a corresponding backend test alongside `backend/tests/test_detector_events.py`, and confirm `backend/tests/test_migrations.py`-style migration safety if a new column is added.

**Packaging**
- [ ] Confirm the release ZIP contains no `.env`, no real captured content, no auth tokens (per Section 13's ZIP checklist).
- [ ] Update `README.md`, `architecture.txt`, `QUICKSTART.md`, `SETUP.md`, `docs/PRIVACY_POLICY.md` to match actual shipped behavior before calling the release final (Phase 11) — do not ship with the currently-stale multi-platform/CDP claims still in place.

**Rollback**
- [ ] Keep the current, working (Claude-only, input-reliable) extension version available as a fallback release until the new unified extension has passed Phase 10 validation in practice, not just in testing — if the new build regresses Claude's currently-working input capture, users should be able to revert without waiting for a fix-forward release.

---

## Summary

1. **Markdown file created:** `docs/UNIFIED_EXTENSION_IMPLEMENTATION_PLAN.md` (this file) — the only file created or modified while producing this plan.
2. **Repository files inspected (read-only):** `extension-debugger/*` and `extension-client/*` (all files), `backend/main.py`, `backend/auth.py`, `backend/models.py`, `backend/audit_service.py`, `backend/export_service.py`, `backend/tests/*.py`, `backend/privacy_policy.html`, `cli-audit/*`, `client-releases/*`, `docs/*` (pre-existing), `README.md`, `SETUP.md`, `QUICKSTART.md`, `architecture.txt`, `template.md`, `.env.example`, `.github/workflows/ci.yml`, `frontend/src/{ClaudeCodeAudit,AgentAudit,DatabaseViewer}.tsx`, and git history (`git log`, `git show HEAD:extension-debugger/*`) for the abandoned CDP-based prior version.
3. **Research completed:** static code analysis of both extension builds and the backend ingestion/auth/schema layer; git-history comparison of the current fetch-patch design against the abandoned `chrome.debugger`-based prior design; cross-referencing documentation against actual code to identify staleness. **No live browser session was opened** against claude.ai or copilot.com, per an explicit scoping decision made during this task.
4. **Confirmed findings:** the exact client-side silent-drop bug and its line number (Finding A); the response-parser's limited shape recognition (Finding B); the backend's partial-capture downgrade behavior and its inaccurate policy text (Finding C); the documented, structural reason `chrome.debugger`/CDP was previously abandoned (Finding D); the complete absence of any `copilot.com`-targeting code anywhere in this repository's history (Finding E); the unpopulated `conversation_id` field despite documented/tested backend support for it (Finding F); and the staleness of top-level documentation relative to actual shipped code (Finding G).
5. **Items requiring real browser testing:** every concrete detail of Copilot's identity, transport, and wire format (Section 4.2, entirely unverified); confirmation of exactly which Claude SSE shape(s) are currently missing from `parseClaudeSSE` (Section 4.1's specific hypothesis); all of Section 15's "Browser tests" and Section 20's real-browser acceptance criteria.
6. **Source files modified:** none. Only the new documentation file listed in item 1 was created.
