const $ = id => document.getElementById(id);
const toUrl = v => new URL(/^https?:\/\//i.test(v.trim()) ? v.trim() : 'https://' + v.trim());

getSettings().then(s => {
  $('sfx').value = s.sfxOrigin;
  $('viewer').value = s.viewerUrl;
  $('download').checked = s.download;
});

$('form').onsubmit = async e => {
  e.preventDefault();
  try {
    const sfxOrigin = toUrl($('sfx').value).origin;
    const viewer = toUrl($('viewer').value), viewerUrl = viewer.origin + viewer.pathname;
    const sfxMatch = sfxOrigin + '/*', viewerMatch = viewer.origin + '/*';
    // the first await: Chrome asks for site access only inside the click's user gesture
    if (!await chrome.permissions.request({ origins: [sfxMatch, viewerMatch] })) throw new Error('доступ к сайтам не выдан');
    await chrome.scripting.unregisterContentScripts();
    await chrome.scripting.registerContentScripts([
      { id: 'sfx-page', matches: [sfxMatch], js: ['settings.js', 'sfx-page.js'] },
      { id: 'viewer-bridge', matches: [viewerMatch], js: ['viewer-bridge.js'], runAt: 'document_start' },
    ]);
    await chrome.storage.local.set({ settings: { sfxOrigin, viewerUrl, download: $('download').checked } });
    $('status').textContent = 'Сохранено. Открытые вкладки SignalFx обнови, чтобы появилась кнопка.';
  } catch (err) {
    $('status').textContent = 'Ошибка: ' + err.message;
  }
};
