// Content script on the viewer: hands a trace saved by sfx-page.js to the page (?from=sfx&sfxTrace=<id>).
(() => {
  const id = new URLSearchParams(location.search).get('sfxTrace');
  if (!id) return;
  const key = 'trace:' + id, stored = chrome.storage.local.get(key);
  addEventListener('message', async function onReady(e) {
    if (e.source !== window || e.data?.type !== 'sfx-viewer-ready') return;
    removeEventListener('message', onReady);
    const t = (await stored)[key];
    if (!t) return alert(`SignalFx → viewer: trace ${id} is no longer in the extension history`);
    window.postMessage({ type: 'sfx-trace', name: t.name, data: t.data }, location.origin);
  });
})();
