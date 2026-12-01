importScripts('settings.js');

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') chrome.runtime.openOptionsPage();
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === 'grab') {
    // runs in the content script's isolated world, where sfx-page.js has set window.SFX_GRAB
    chrome.scripting.executeScript({ target: { tabId: sender.tab.id }, files: ['sfx-grab.js'] })
      .finally(() => reply());
    return true;
  }
  if (msg.type === 'open') {
    getSettings().then(s => chrome.tabs.create({
      url: `${s.viewerUrl}?from=sfx&sfxTrace=${encodeURIComponent(msg.traceId)}`,
    }));
  }
});
