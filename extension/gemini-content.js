(() => {
  if (globalThis.__englishCompanionGemini) return;
  globalThis.__englishCompanionGemini = true;
  let expected;
  let observer;
  let scanTimer;
  let importButton;
  let currentRaw;

  function editor() {
    for (const selector of ['.ql-editor[contenteditable="true"]', 'rich-textarea [contenteditable="true"]',
      '[role="textbox"][contenteditable="true"]', 'textarea[placeholder]']) {
      const node = Array.from(document.querySelectorAll(selector)).find(el => el.getClientRects().length && !el.disabled);
      if (node) return node;
    }
    return null;
  }

  function fill(node, prompt) {
    const current = (node.value ?? node.innerText ?? node.textContent ?? '').trim();
    if (current === prompt.trim()) return;
    if (current) throw new Error('Ô chat đã có bản nháp. Hãy gửi hoặc lưu bản nháp rồi thử lại.');
    node.focus();
    if (node instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(node, prompt);
      node.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    const inserted = document.execCommand('insertText', false, prompt);
    if (!inserted || !node.textContent.trim()) {
      node.textContent = prompt;
      node.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
    }
  }

  function responseJson() {
    const answers = document.querySelectorAll('model-response, [data-message-author-role="assistant"], [data-test-id="model-response"]');
    for (const answer of Array.from(answers).reverse()) {
      const blocks = Array.from(answer.querySelectorAll('pre, code')).reverse();
      for (const block of blocks) {
        const text = block.textContent.trim();
        if (!text || text.length > 450000) continue;
        let parsed;
        try { parsed = JSON.parse(text); } catch { continue; }
        if (!parsed || typeof parsed !== 'object' || parsed.request_id !== expected?.requestId ||
            parsed.response_type !== expected.requestType ||
            (expected.episodeId && parsed.episode_id !== expected.episodeId) ||
            (expected.weekId && parsed.week_id !== expected.weekId)) continue;
        return { raw: text, parent: block.closest('pre') || block };
      }
    }
    return null;
  }

  function scan() {
    const response = responseJson();
    if (!response) return;
    if (importButton?.isConnected && currentRaw === response.raw) return;
    importButton?.remove();
    currentRaw = response.raw;
    const button = document.createElement('button');
    const context = { ...expected };
    const label = '📥 Nạp vào English Companion';
    button.type = 'button';
    button.textContent = label;
    button.style.cssText = 'border:1px solid #0d7957;background:#0b674b;color:white;border-radius:.6em;padding:.6em .9em;margin:.45em 0;cursor:pointer;font:600 .9rem system-ui;';
    button.addEventListener('click', async event => {
      if (!event.isTrusted || context.requestId !== expected?.requestId) return;
      button.disabled = true;
      try {
        const result = await chrome.runtime.sendMessage({
          type: 'IMPORT_GEMINI_REVIEW', rawText: response.raw, expectedContext: context
        });
        button.textContent = result?.ok ? 'Đã nạp Review'
          : (result?.error || 'Chưa nạp được Review');
        button.disabled = Boolean(result?.ok);
      } catch {
        button.textContent = 'Chưa kết nối được. Hãy thử lại.';
        button.disabled = false;
      }
    });
    response.parent.after(button);
    importButton = button;
  }

  function observe(context) {
    if (expected?.requestId !== context.requestId) {
      importButton?.remove();
      currentRaw = null;
    }
    expected = { ...context };
    if (!observer) {
      observer = new MutationObserver(() => {
        clearTimeout(scanTimer);
        scanTimer = setTimeout(scan, 180);
      });
      observer.observe(document.body, { childList: true, characterData: true, subtree: true });
    }
    scan();
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || message?.bridge !== 'gemini:fill') return;
    const context = message.context;
    if (typeof message.prompt !== 'string' || !message.prompt.trim() || !context?.requestId ||
        !['episode_review', 'weekly_review'].includes(context.requestType)) {
      reply({ ok: false, terminal: true, error: 'Thiếu yêu cầu Review hợp lệ.' });
      return;
    }
    const node = editor();
    if (!node) {
      reply({ ok: false, error: 'Mở chat Gemini đã đăng nhập để thấy ô nhập tin nhắn.' });
      return;
    }
    try {
      fill(node, message.prompt);
      observe(context);
      reply({ ok: true, data: {} });
    } catch (error) {
      reply({ ok: false, terminal: true, error: error.message });
    }
  });
})();
