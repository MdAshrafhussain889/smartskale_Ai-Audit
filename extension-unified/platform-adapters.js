// Pure JS, no chrome.* calls — loaded both as a MAIN-world content script
// and via importScripts() in the background service worker, same as
// capture-lib.js. This file is the ONLY place platform-specific request/
// response parsing lives. Adding a new platform means adding a new adapter
// object here — it must never mean touching inject.js's transport logic.
//
// Adapter interface (every adapter implements all of these):
//   id             - short string, e.g. 'claude'
//   domainMap      - { hostname: humanLabel } used both for URL-matching
//                    context and for labeling a capture from the tab's URL
//   matchesRequest(url)      -> boolean
//   extractRequest(bodyText) -> { inputText, model } | null
//   parseStream(rawBody)     -> { outputText, model, sawCompletionEvent }
//   guessModel()             -> string (page-text fallback)
//   domSelectors             -> { conversationContainer: string|null }
//                                used by dom-fallback.js; null means "no
//                                fallback available for this platform yet".

const ClaudeAdapter = {
  id: 'claude',

  domainMap: {
    'claude.ai': 'Claude (Anthropic)',
    'www.claude.ai': 'Claude (Anthropic)',
  },

  // Verbatim port of the existing, working isChatRequest() from the
  // previous extension-client/capture-lib.js.
  matchesRequest(url) {
    try {
      // `url` can be a bare relative string (Claude.ai calls fetch('/api/...')
      // directly, not with a Request object), and `new URL()` throws without
      // a base for those — so it must always be resolved against the
      // current location, not parsed standalone.
      const path = new URL(url, location.href).pathname;
      return path.includes('chat_conversations') && path.includes('completion');
    } catch (e) {}
    return false;
  },

  // Verbatim port of extractInputAndModel().
  extractRequest(body) {
    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch (e) {
      return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;

    let inputText = '';
    if (typeof parsed.prompt === 'string' && parsed.prompt) {
      inputText = parsed.prompt;
    }

    const findUserMessage = (obj, depth = 0) => {
      if (!obj || typeof obj !== 'object' || depth > 6) return;
      if (Array.isArray(obj)) {
        for (const item of obj) findUserMessage(item, depth + 1);
        return;
      }
      const role = obj.role || (obj.author && obj.author.role);
      if (role === 'user' && obj.content) {
        if (Array.isArray(obj.content.parts)) {
          const text = obj.content.parts
            .map((p) => (typeof p === 'string' ? p : p && p.text ? p.text : ''))
            .join('\n')
            .trim();
          if (text && !inputText) inputText = text;
        } else {
          const text = textFromContent(obj.content);
          if (text && !inputText) inputText = text;
        }
      } else {
        for (const val of Object.values(obj)) findUserMessage(val, depth + 1);
      }
    };

    if (!inputText) findUserMessage(parsed);

    // Claude also carries a conversation id in the request URL
    // (.../chat_conversations/<uuid>/completion) — extract it so events can
    // be grouped server-side (DetectorEventRequest.conversation_id already
    // supports this; the previous extension build never populated it).
    let conversationId = '';
    try {
      const m = /chat_conversations\/([0-9a-f-]{8,})\//i.exec(location.href);
      if (m) conversationId = m[1];
    } catch (e) {}

    return {
      inputText,
      model: typeof parsed.model === 'string' ? parsed.model : '',
      conversationId,
    };
  },

  // Extends the previous parseClaudeSSE() with additive-only recognition of
  // named completion events (message_stop/content_block_stop). Every check
  // the old code performed for text accumulation is still performed
  // unchanged; nothing that used to produce output text can stop doing so
  // as a result of this change.
  //
  // NEEDS VERIFICATION: whether claude.ai's *internal* chat_conversations
  // endpoint actually emits named `event: message_stop` /
  // `event: content_block_stop` lines is NOT confirmed against live
  // traffic — see docs/UNIFIED_EXTENSION_IMPLEMENTATION_PLAN.md Section
  // 4.1/8. This is a reasoned addition based on Anthropic's public
  // Messages API streaming conventions, not a guarantee it matches this
  // specific internal endpoint. If unconfirmed, sawCompletionEvent simply
  // stays false and the stream-drain fallback (inject.js) is still used —
  // this addition can only help, never regress, completion detection.
  parseStream(body) {
    let outputText = '';
    let model = '';
    let sawCompletionEvent = false;

    for (const evt of parseSSE(body)) {
      const name = evt.name || '';
      if (name === 'message_stop' || name === 'content_block_stop') {
        sawCompletionEvent = true;
      }

      const json = evt.data.join('\n');
      if (!json) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(json);
      } catch (e) {
        continue;
      }

      // Shape 1 (pre-existing): old completion-style streaming.
      if (parsed.completion && typeof parsed.completion === 'string') {
        outputText += parsed.completion;
      }
      // Shape 2 (pre-existing, and covers the Messages-API
      // content_block_delta convention too): any `delta.text` string is
      // accumulated regardless of whether a `delta.type` discriminator
      // (e.g. 'text_delta') is also present — the discriminator doesn't
      // need a separate check since this one already matches on the field
      // that actually carries the text.
      if (parsed.delta && typeof parsed.delta.text === 'string') {
        outputText += parsed.delta.text;
      }

      if (parsed.message && parsed.message.model) {
        model = parsed.message.model;
      } else if (parsed.model) {
        model = parsed.model;
      }
    }

    return { outputText, model, sawCompletionEvent };
  },

  guessModel() {
    return guessModelFromPageText();
  },

  // NEEDS VERIFICATION: this selector is a best-effort placeholder, not a
  // confirmed value. Claude's web client's class names are not stable,
  // documented, or guaranteed by Anthropic. Before relying on DOM fallback
  // for Claude in production, a developer must inspect the live claude.ai
  // DOM (DevTools Elements panel) during an active response and update this
  // selector to match what actually renders assistant messages.
  domSelectors: {
    conversationContainer: '[data-testid="conversation-turn"], main',
  },
};

// Explicit stub. copilot.com has NO capture code anywhere in this
// repository's history — the abandoned prior extension version targeted
// copilot.microsoft.com and github.com/copilot, which are different
// domains/products. Live DevTools verification (2026-09-24, see
// docs/UNIFIED_EXTENSION_IMPLEMENTATION_PLAN.md Section 4.2) found:
//   - copilot.com is its own real app (not a redirect) — URLs look like
//     copilot.com/chat/conversation/<uuid>?fromcode=...&hasLW=...
//     served by Microsoft 365's "officeweb"/"SSR" infrastructure.
//   - The only two fetch/XHR requests that fire per message
//     (`chat?fromcode=...` and repeated `events` calls) do NOT carry the
//     user's message or the assistant's reply. `chat?fromcode=...`'s
//     payload is a generic `{action:"ConversationResponseComplete",
//     state:{conversationPageHistoryList:{...}}}` state-sync call (just
//     the sidebar chat list + perf metrics); `events` responses are a
//     generic `{"success":true,"received":N}` telemetry ack. No
//     WebSocket connection was observed either.
//   - A `blob:https://copilot.com/...` resource of Type "script" was
//     observed (likely a Worker created from generated code) — if the
//     actual response streaming happens inside that worker, it would
//     never appear as a `window.fetch` call on the main thread at all,
//     which is consistent with finding nothing in (a).
// Conclusion: unlike Claude, there is currently no confirmed network
// signal to intercept for Copilot. matchesRequest() stays false — do not
// flip it to true without first finding an actual network request that
// contains real message content, or this will just reintroduce silent
// failures under a different name. Copilot capture instead happens
// entirely through DOM observation, driven by copilot-dom-capture.js
// (a separate trigger, since inject.js's fetch-patch never fires here).
const CopilotAdapter = {
  id: 'copilot',

  domainMap: {
    'copilot.com': 'Microsoft Copilot',
    'www.copilot.com': 'Microsoft Copilot',
  },

  matchesRequest(_url) {
    return false;
  },

  extractRequest(_body) {
    return null;
  },

  parseStream(_body) {
    return { outputText: '', model: '', sawCompletionEvent: false };
  },

  guessModel() {
    return guessModelFromPageText();
  },

  // Extracts the conversation id from copilot.com's URL pattern
  // (/chat/conversation/<id>), mirroring ClaudeAdapter.extractRequest's
  // conversationId logic. Confirmed present in the live URL structure;
  // the id itself can be a UUID or a short opaque string (both observed).
  extractConversationId() {
    try {
      const m = /\/chat\/conversation\/([0-9a-zA-Z-]{6,})/.exec(location.href);
      return m ? m[1] : '';
    } catch (e) {
      return '';
    }
  },

  // NEEDS VERIFICATION: these are best-effort guesses based on visual
  // inspection of screenshots (a "Message Copilot" placeholder input at
  // the bottom of the page, and plain rendered text turns above it), NOT
  // a confirmed DOM structure. copilot-dom-capture.js is written
  // defensively around these being wrong or matching nothing, but capture
  // quality depends entirely on tightening these selectors against the
  // live page (right-click the input box / an assistant reply -> Inspect).
  domSelectors: {
    // Any of these matching is treated as "the composer" — first visible
    // match wins. Broad on purpose since the real markup isn't confirmed.
    inputCandidates: ['textarea', '[contenteditable="true"]'],
    // No confirmed container for "just the latest turn," so
    // copilot-dom-capture.js diffs document.body.innerText before/after
    // a send instead of watching a scoped conversationContainer the way
    // ClaudeAdapter does. Kept null here so nothing accidentally treats
    // this as a confirmed selector.
    conversationContainer: null,
  },
};

const AIAT_ADAPTERS = [ClaudeAdapter, CopilotAdapter];

function AIAT_matchAdapterForRequest(url) {
  for (const adapter of AIAT_ADAPTERS) {
    try {
      if (adapter.matchesRequest(url)) return adapter;
    } catch (e) {}
  }
  return null;
}

function AIAT_adapterForHostname(hostname) {
  for (const adapter of AIAT_ADAPTERS) {
    if (adapter.domainMap && adapter.domainMap[hostname]) return adapter;
  }
  return null;
}
