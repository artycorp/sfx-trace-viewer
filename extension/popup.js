document.getElementById('opts').onclick = () => chrome.runtime.openOptionsPage();

(async () => {
  const list = document.getElementById('list');
  const [{ history = [] }, { sfxOrigin }] = await Promise.all([chrome.storage.local.get('history'), getSettings()]);
  if (!sfxOrigin) return (list.textContent = 'Укажи адрес SignalFx в настройках.');
  if (!history.length) return (list.textContent = 'Пока пусто: открой трейс в SignalFx и нажми «Открыть во вьюере».');
  for (const h of history) {
    const b = document.createElement('button');
    b.dataset.trace = h.traceId;
    b.append(h.traceId, document.createElement('br'));
    const meta = document.createElement('small');
    meta.textContent = `${h.spans} спанов · ${new Date(h.savedAt).toLocaleString()}`;
    b.append(meta);
    b.onclick = () => chrome.runtime.sendMessage({ type: 'open', traceId: h.traceId });
    list.append(b);
  }
})();
