// MV3 Service Worker: opens the Side Panel when clicking the extension icon.
// No global mutable state is stored here because service workers are ephemeral.

async function configureSidePanel() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (err) {
    console.warn("Could not set side panel behavior:", err);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void configureSidePanel();
});

chrome.runtime.onStartup.addListener(() => {
  void configureSidePanel();
});

// Fallback explicit trigger registered synchronously at top level.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.windowId) return;
  try {
    await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch (err) {
    console.warn("Could not open side panel:", err);
  }
});

void configureSidePanel();
