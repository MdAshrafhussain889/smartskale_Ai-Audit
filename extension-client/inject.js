// MAIN world, document_start: patches the page's real window.fetch before
// Claude.ai's own bundle runs. This replaces the old chrome.debugger/CDP
// Network-domain capture path, which does not reliably deliver
// Network.loadingFinished for fetch()-initiated text/event-stream (SSE)
// responses (a documented Chromium limitation, not an extension bug) —
// so the response side of every chat completion was silently never
// captured. Reading the same bytes the page itself reads, via a cloned
// Response, has no such dependency.

(function () {
  const originalFetch = window.fetch;

  function getRequestBodyText(input, init) {
    if (init && typeof init.body === 'string') return Promise.resolve(init.body);
    if (input instanceof Request) {
      return input.clone().text().catch(() => '');
    }
    return Promise.resolve('');
  }

  async function captureAndPost(url, input, init, response) {
    try {
      const bodyText = await getRequestBodyText(input, init);
      const extracted = bodyText ? extractInputAndModel(bodyText) : null;
      const inputText = (extracted && extracted.inputText) || '';
      let model = (extracted && extracted.model) || '';

      const reader = response.body ? response.body.getReader() : null;
      let raw = '';
      if (reader) {
        const decoder = new TextDecoder('utf-8');
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          raw += decoder.decode(value, { stream: true });
        }
        raw += decoder.decode();
      } else {
        raw = await response.text().catch(() => '');
      }

      const parsed = parseClaudeSSE(raw);
      const outputText = parsed.outputText;
      if (!model) model = parsed.model || guessModelFromPageText() || '';

      if (!inputText || !outputText) {
        console.log('[aiat] capture aborted: missing', !inputText ? 'input' : '', !outputText ? 'output' : '');
        return;
      }

      window.postMessage(
        {
          source: 'aiat-capture',
          payload: {
            url,
            inputText,
            outputText,
            model,
            tabTitle: document.title || '',
          },
        },
        '*'
      );
    } catch (e) {
      console.log('[aiat] capture error:', e);
    }
  }

  window.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const [input, init] = args;
      const url = input instanceof Request ? input.url : String(input);
      if (isChatRequest(url)) {
        const clone = response.clone(); // page still gets the untouched original
        captureAndPost(url, input, init, clone);
      }
    } catch (e) {
      console.log('[aiat] fetch-patch error:', e);
    }
    return response;
  };
})();
