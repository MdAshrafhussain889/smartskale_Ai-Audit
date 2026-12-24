// MAIN world, document_start: patches the page's real window.fetch before
// the page's own bundle runs. This is the same mechanism the previous
// extension-client build used (and for the same reason: chrome.debugger/
// CDP's Network.loadingFinished does not reliably fire for fetch()-
// initiated text/event-stream (SSE) responses — a documented Chromium
// limitation, not an extension bug — so reading the same bytes the page
// itself reads, via a cloned Response, is the only reliable option found
// so far). What changed from the previous build:
//   1. Platform matching/parsing is delegated to platform-adapters.js
//      instead of being hardcoded to Claude only.
//   2. The previous unconditional `if (!inputText || !outputText) return;`
//      guard is GONE. A capture that only got half of the exchange is
//      still forwarded, tagged with captureStatus, instead of being
//      silently discarded before it ever reaches bridge.js/background.js.
//   3. A DOM MutationObserver fallback (dom-fallback.js) is tried before
//      giving up on output_text, independent of whatever the network
//      parser did or didn't recognize.

(function () {
  // Unconditional liveness signal — see the matching comment in
  // copilot-dom-capture.js. Kept here too so the popup's per-platform
  // heartbeat indicator is meaningful for Claude as well, not just
  // Copilot, and so any future adapter follows the same pattern.
  window.postMessage(
    { source: 'aiat-heartbeat', payload: { platform: 'claude', url: location.href, ts: Date.now() } },
    '*'
  );

  const originalFetch = window.fetch;

  // Ceiling on how long a single response stream is read for. The
  // previous build's `for (;;) { await reader.read(); }` loop had no
  // ceiling at all; an unusually long-lived stream would block that
  // capture indefinitely. On timeout we finalize with whatever text has
  // accumulated so far rather than waiting forever.
  const RESPONSE_READ_TIMEOUT_MS = 180000;

  function getRequestBodyText(input, init) {
    if (init && typeof init.body === 'string') return Promise.resolve(init.body);
    if (input instanceof Request) {
      return input.clone().text().catch(() => '');
    }
    return Promise.resolve('');
  }

  function newClientEventId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'aiat-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  }

  async function captureAndPost(adapter, url, input, init, response) {
    let inputText = '';
    let model = '';
    let conversationId = '';
    try {
      const bodyText = await getRequestBodyText(input, init);
      const extracted = bodyText ? adapter.extractRequest(bodyText) : null;
      inputText = (extracted && extracted.inputText) || '';
      model = (extracted && extracted.model) || '';
      conversationId = (extracted && extracted.conversationId) || '';
    } catch (e) {
      console.log('[aiat] request extraction error:', e);
    }

    let outputText = '';
    try {
      const reader = response.body ? response.body.getReader() : null;
      let raw = '';
      if (reader) {
        const decoder = new TextDecoder('utf-8');
        const deadline = Date.now() + RESPONSE_READ_TIMEOUT_MS;
        for (;;) {
          if (Date.now() > deadline) {
            console.log('[aiat] response read timed out after', RESPONSE_READ_TIMEOUT_MS, 'ms — finalizing with partial text');
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          raw += decoder.decode(value, { stream: true });
        }
        raw += decoder.decode();
      } else {
        raw = await response.text().catch(() => '');
      }

      const parsed = adapter.parseStream(raw);
      outputText = parsed.outputText || '';
      if (!model) model = parsed.model || '';
    } catch (e) {
      console.log('[aiat] response read error:', e);
    }

    // Network-level output extraction failed (empty string) — fall back
    // to the DOM instead of giving up. This is what lets a Claude SSE-
    // shape drift (or an as-yet-unconfirmed Copilot format, once that
    // adapter is enabled) degrade to a lower-confidence capture rather
    // than no capture at all.
    let captureSource = 'network';
    if (!outputText) {
      try {
        const domText = await AIAT_captureOutputTextViaDom(adapter);
        if (domText) {
          outputText = domText;
          captureSource = 'dom_fallback';
        }
      } catch (e) {
        console.log('[aiat] dom fallback error:', e);
      }
    }

    if (!model) model = adapter.guessModel() || '';

    let captureStatus;
    if (inputText && outputText) captureStatus = 'full';
    else if (inputText && !outputText) captureStatus = 'input_only';
    else if (!inputText && outputText) captureStatus = 'output_only';
    else captureStatus = 'failed';

    // Always forward — never silently drop. The previous build's
    // unconditional `return` here on a missing half is the direct,
    // confirmed cause of "response extraction is unreliable / data may
    // not reach the backend" (see
    // docs/UNIFIED_EXTENSION_IMPLEMENTATION_PLAN.md Finding A). Even a
    // `failed` capture (both halves empty) still carries evidence that a
    // matching chat request happened, once it reaches the backend's
    // existing visit-record fallback.
    window.postMessage(
      {
        source: 'aiat-capture',
        payload: {
          url,
          platform: adapter.id,
          inputText,
          outputText,
          model,
          conversationId,
          captureStatus,
          captureSource,
          clientEventId: newClientEventId(),
          tabTitle: document.title || '',
        },
      },
      '*'
    );
  }

  window.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const [input, init] = args;
      const url = input instanceof Request ? input.url : String(input);
      const adapter = AIAT_matchAdapterForRequest(url);
      if (adapter) {
        const clone = response.clone(); // page still gets the untouched original
        captureAndPost(adapter, url, input, init, clone);
      }
    } catch (e) {
      console.log('[aiat] fetch-patch error:', e);
    }
    return response;
  };
})();
