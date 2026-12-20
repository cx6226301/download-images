// Chrome 在 openPanelOnActionClick 为 true 时不授予 activeTab，
// 侧边栏里的 scripting.executeScript 会因没有主机权限而失败。
// 图标点击仍打开侧边栏，只是改由 onClicked 调用 sidePanel.open。
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});

chrome.action.onClicked.addListener((tab) => {
  if (!tab || tab.id == null) return;
  chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
});
