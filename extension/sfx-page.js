// Content script on the SignalFx origin from the options: an "Open in viewer" button on trace pages.
const btn = document.createElement('button');
btn.id = 'sfx-viewer-open';
btn.textContent = 'Открыть во вьюере';
btn.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;padding:8px 14px;border:0;'
  + 'border-radius:6px;background:#1a73e8;color:#fff;font:600 13px system-ui;cursor:pointer;box-shadow:0 2px 8px #0004';

const syncButton = () => {
  if (!/traces\/[0-9a-f]+/i.test(location.hash)) btn.remove();
  else if (!btn.isConnected) document.body.append(btn);
};
addEventListener('hashchange', syncButton);
syncButton();

async function saveTrace(data, name) {
  const { history = [] } = await chrome.storage.local.get('history');
  const next = [
    { traceId: data.traceId, name, spans: data.spans.length, savedAt: Date.now() },
    ...history.filter(h => h.traceId !== data.traceId),
  ];
  await chrome.storage.local.set({ ['trace:' + data.traceId]: { name, data }, history: next.slice(0, HISTORY_SIZE) });
  await chrome.storage.local.remove(next.slice(HISTORY_SIZE).map(h => 'trace:' + h.traceId));
}

btn.onclick = async () => {
  btn.disabled = true;
  btn.textContent = 'Выгружаю…';
  const { download } = await getSettings();
  window.SFX_GRAB = {
    download,
    deliver: async (data, name) => {
      await saveTrace(data, name);
      await chrome.runtime.sendMessage({ type: 'open', traceId: data.traceId });
    },
  };
  try { await chrome.runtime.sendMessage({ type: 'grab' }); }
  finally { btn.disabled = false; btn.textContent = 'Открыть во вьюере'; }
};
