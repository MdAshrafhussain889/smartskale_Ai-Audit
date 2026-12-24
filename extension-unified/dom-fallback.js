// MAIN world. Generic MutationObserver-based fallback for output_text,
// used only when network-level capture (platform-adapters.js) failed to
// produce any text. Deliberately does not depend on knowing the
// platform's request/response wire format at all — only on the platform
// adapter supplying a CSS selector for its conversation container
// (adapter.domSelectors.conversationContainer). This is what lets a
// platform get *some* output coverage even before its network format is
// understood (see CopilotAdapter in platform-adapters.js), and what lets
// Claude keep working even if a future SSE-shape change breaks the
// network parser again.
//
// NEEDS VERIFICATION: the selector itself lives on each adapter, not here,
// and every adapter's selector is a best-effort placeholder or an
// explicit "unknown" (null) until confirmed against the live DOM — see
// the NEEDS VERIFICATION notes in platform-adapters.js.

function AIAT_captureOutputTextViaDom(adapter, opts) {
  const options = Object.assign({ debounceMs: 1500, timeoutMs: 20000 }, opts || {});
  const selector = adapter && adapter.domSelectors && adapter.domSelectors.conversationContainer;

  return new Promise((resolve) => {
    if (!selector) {
      // No selector known for this platform yet — nothing to observe.
      resolve('');
      return;
    }

    let container = null;
    try {
      container = document.querySelector(selector);
    } catch (e) {
      resolve('');
      return;
    }
    if (!container) {
      resolve('');
      return;
    }

    let settled = false;
    let debounceTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        observer.disconnect();
      } catch (e) {}
      clearTimeout(debounceTimer);
      clearTimeout(hardTimeout);
      resolve((container.innerText || '').trim());
    };

    // Fires whenever the container's content changes; each mutation
    // resets the debounce clock, so `finish` only runs once mutations
    // have actually stopped for `debounceMs` — a proxy for "the response
    // has finished rendering," since there is no network-level completion
    // signal available in this fallback path.
    const observer = new MutationObserver(() => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(finish, options.debounceMs);
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true });

    // Also start the debounce clock immediately, in case the response
    // already finished rendering before this observer attached (no further
    // mutations would ever arrive to trigger it otherwise).
    debounceTimer = setTimeout(finish, options.debounceMs);

    // Hard ceiling so a conversation container that never stops mutating
    // (e.g. a live-updating timestamp elsewhere in the same subtree)
    // can't block completion indefinitely.
    const hardTimeout = setTimeout(finish, options.timeoutMs);
  });
}
