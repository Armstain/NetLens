// Chrome runs this as a service worker and pulls the bridge in here; Firefox
// loads both from the manifest's background.scripts instead.
if (typeof importScripts === 'function') importScripts('mcp-bridge.js');

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason !== 'install') return;
  chrome.tabs.create({ url: `https://armstain.github.io/netlens-website/welcome/?v=${chrome.runtime.getManifest().version}` });
});

if (chrome.sidePanel) {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {});
} else {
  chrome.action.onClicked.addListener(() => { browser.sidebarAction.toggle(); });
}

function openPanel(tabId) {
  const opening = chrome.sidePanel ? chrome.sidePanel.open({ tabId }) : browser.sidebarAction.open();
  opening.catch(() => {});
}

// A page's cross-origin stylesheets are unreadable from the content script
// (touching .cssRules throws SecurityError), so fetch them here where
// host_permissions applies, and let the content script re-parse the text.
// A toast's "Locate" click reaches here relayed through content.js's message,
// so it may not carry a live user gesture by the time it does — best effort,
// not guaranteed by Chrome to succeed. Firefox always refuses it here, so the
// pending-action fallback in sidepanel.js covers it there.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== 'netlens:openPanel' || !sender.tab) return;
  openPanel(sender.tab.id);
});

// This fetch runs with the extension's host permissions, so it is limited to
// what it exists for: a web stylesheet, asked for by a tab's content script.
function isWebUrl(url) {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'netlens:fetchCss' || !msg.url) return;
  if (!sender.tab || !isWebUrl(msg.url)) {
    sendResponse({ error: 'Not a web stylesheet URL' });
    return;
  }
  fetch(msg.url, { credentials: 'omit' })
    .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`HTTP ${res.status}`))))
    .then((text) => sendResponse({ text }))
    .catch((err) => sendResponse({ error: String(err && err.message || err) }));
  return true;
});

chrome.commands.onCommand.addListener((command, tab) => {
  const tabId = tab && tab.id;
  if (!tabId) return;
  const type = command === 'pick-reveal' ? 'netlens:reveal:start' : (command === 'pick-inspect' ? 'netlens:inspect:start' : null);
  if (!type) return;

  chrome.tabs.sendMessage(tabId, { type }, () => {
    if (chrome.runtime.lastError) {
      chrome.scripting.executeScript({
        target: { tabId },
        files: ['css-format.js', 'net-format.js', 'decoders.js', 'provenance.js', 'content.js']
      }, () => {
        if (!chrome.runtime.lastError) chrome.tabs.sendMessage(tabId, { type }).catch(() => {});
      });
    }
  });
});

