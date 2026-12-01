// Settings shared by the background worker, the options page, the popup and the SignalFx content script.
const DEFAULT_VIEWER_URL = 'https://artycorp.github.io/sfx-trace-viewer/trace_viewer.html';
const HISTORY_SIZE = 10;

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { sfxOrigin: '', viewerUrl: DEFAULT_VIEWER_URL, download: true, ...settings };
}
