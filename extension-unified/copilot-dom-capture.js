// MAIN world, document_idle. Copilot has no confirmed network signal to
// intercept (see the long comment on CopilotAdapter in
// platform-adapters.js — live testing found the requests that do fire
// carry only sidebar-state-sync and telemetry, never the actual message
// or reply). This file is the entire capture mechanism for copilot.com:
// it watches the composer for a "message sent" action and diffs the
// page's rendered text before/after to recover the exchange, instead of
// patching window.fetch the way inject.js does for Claude.
//
// NEEDS VERIFICATION: the selectors in CopilotAdapter.domSelectors are
// best-effort guesses, not confirmed against the live DOM. This is
// written defensively around them matching nothing or matching the wrong
// element — expect to tune it after real-world testing (see
// docs/UNIFIED_EXTENSION_IMPLEMENTATION_PLAN.md Section 9).

(function () {
  const adapter = CopilotAdapter;
  if (!adapter.domainMap[location.hostname]) return;
  console.log('[aiat] copilot-dom-capture active on', location.hostname);

  // Unconditional liveness signal — fires the instant this script runs,
  // independent of console.log (which the host page may suppress; see
  // docs/UNIFIED_EXTENSION_IMPLEMENTATION_PLAN.md's debugging notes) and
  // independent of any DOM selector ever matching anything. Goes through
  // the same postMessage -> bridge.js -> background.js pipe already
  // proven reliable for real captures, so its arrival (or absence) in the
  // popup is a trustworthy signal regardless of what this page does to
  // its own window.console.
  window.postMessage(
    { source: 'aiat-heartbeat', payload: { platform: adapter.id, url: location.href, ts: Date.now() } },
    '*'
  );

  const SETTLE_DEBOUNCE_MS = 1800;
  const SETTLE_HARD_TIMEOUT_MS = 25000;
  const SEND_COOLDOWN_MS = 800;
  // Live testing found the DOM goes quiet for a moment right after the
  // user's own message renders and BEFORE Copilot's reply starts
  // streaming in — long enough to trip the debounce below on its own,
  // finishing the capture with output_chars: 0 even though a real answer
  // shows up a second later. This floor stops `finish` from firing at
  // all until this much time has passed, no matter how quiet the DOM
  // gets in the meantime, so that early lull can't be mistaken for "the
  // response is done."
  const MIN_SETTLE_WAIT_MS = 4000;

  let busy = false;
  let lastTriggerAt = 0;

  function newClientEventId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'aiat-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  }

  function findComposer() {
    for (const selector of adapter.domSelectors.inputCandidates) {
      let els;
      try {
        els = document.querySelectorAll(selector);
      } catch (e) {
        continue;
      }
      for (const el of els) {
        const rect = el.getBoundingClientRect();
        // A page can have several matching nodes (hidden templates,
        // offscreen clones); prefer the one actually visible/usable.
        if (rect.width > 40 && rect.height > 10) return el;
      }
    }
    return null;
  }

  function readComposerText(el) {
    if (!el) return '';
    if (typeof el.value === 'string') return el.value;
    return el.innerText || el.textContent || '';
  }

  function snapshotPageText() {
    return (document.body && document.body.innerText) || '';
  }

  // The conversation is append-only, so "what's new" is whatever got
  // added after the part that was already there before the send. Coarse
  // on purpose — it needs no confirmed selector to work at all, which is
  // the point of a DOM-only fallback. It can be thrown off by unrelated
  // page changes (e.g. the sidebar re-sorting) between the two snapshots.
  function diffPageText(before, after) {
    if (after.startsWith(before)) return after.slice(before.length).trim();
    let i = 0;
    const max = Math.min(before.length, after.length);
    while (i < max && before[i] === after[i]) i++;
    return after.slice(i).trim();
  }

  function waitForSettled() {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let settled = false;
      let debounceTimer = null;

      const finish = () => {
        if (settled) return;
        const elapsed = Date.now() - startedAt;
        if (elapsed < MIN_SETTLE_WAIT_MS) {
          // Too early — a quiet moment right now doesn't mean the reply
          // is done, it likely just means it hasn't started yet. Push
          // the check out to the floor instead of finishing early.
          clearTimeout(debounceTimer);
          debounceTimer = setTimeout(finish, MIN_SETTLE_WAIT_MS - elapsed);
          return;
        }
        settled = true;
        try {
          observer.disconnect();
        } catch (e) {}
        clearTimeout(debounceTimer);
        clearTimeout(hardTimeout);
        resolve();
      };

      const observer = new MutationObserver(() => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(finish, SETTLE_DEBOUNCE_MS);
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });

      debounceTimer = setTimeout(finish, SETTLE_DEBOUNCE_MS);
      const hardTimeout = setTimeout(finish, SETTLE_HARD_TIMEOUT_MS);
    });
  }

  // KNOWN LIMITATION: a second send while one capture is still settling
  // is dropped rather than queued — acceptable for a first DOM-only pass
  // (under-capturing beats producing a garbled merged capture), but worth
  // revisiting if rapid follow-up messages turn out to be common.
  async function handleSend(composerEl) {
    const now = Date.now();
    if (busy || now - lastTriggerAt < SEND_COOLDOWN_MS) return;
    busy = true;
    lastTriggerAt = now;

    console.log('[aiat] copilot send trigger detected, composer:', composerEl && composerEl.tagName);

    try {
      const inputText = readComposerText(composerEl).trim();
      const beforeText = snapshotPageText();

      await waitForSettled();

      const afterText = snapshotPageText();
      let outputText = diffPageText(beforeText, afterText);
      // The delta includes the user's own message too (it renders
      // immediately on send) — strip one leading occurrence of it so
      // outputText is a best-effort isolation of just the reply.
      if (inputText && outputText.startsWith(inputText)) {
        outputText = outputText.slice(inputText.length).trim();
      }

      let captureStatus;
      if (inputText && outputText) captureStatus = 'full';
      else if (inputText && !outputText) captureStatus = 'input_only';
      else if (!inputText && outputText) captureStatus = 'output_only';
      else captureStatus = 'failed';

      console.log('[aiat] copilot capture result', {
        captureStatus,
        input_chars: inputText.length,
        output_chars: outputText.length,
      });

      window.postMessage(
        {
          source: 'aiat-capture',
          payload: {
            url: location.href,
            platform: adapter.id,
            inputText,
            outputText,
            model: adapter.guessModel() || '',
            conversationId: adapter.extractConversationId(),
            captureStatus,
            captureSource: 'dom_fallback',
            clientEventId: newClientEventId(),
            tabTitle: document.title || '',
          },
        },
        '*'
      );
    } catch (e) {
      console.log('[aiat] copilot dom capture error:', e);
    } finally {
      busy = false;
    }
  }

  function wireComposer(el) {
    if (!el || el.__aiatWired) return;
    el.__aiatWired = true;
    console.log('[aiat] copilot composer found:', el.tagName, el.className || '(no class)');
    el.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        handleSend(el);
      }
    });
  }

  function wireSendButtons() {
    const buttons = document.querySelectorAll('button');
    for (const btn of buttons) {
      if (btn.__aiatWired) continue;
      const label = (btn.getAttribute('aria-label') || btn.textContent || '').toLowerCase();
      if (label.includes('send') || label.includes('submit')) {
        btn.__aiatWired = true;
        btn.addEventListener('click', () => {
          handleSend(findComposer());
        });
      }
    }
  }

  // The composer and send button are (re)rendered by Copilot's own SPA
  // routing at an unconfirmed time, so re-scan periodically rather than
  // wiring once at load — cheap, and resilient to exact mount timing.
  setInterval(() => {
    wireComposer(findComposer());
    wireSendButtons();
  }, 1500);
})();
