'use strict';

chrome.action.onClicked.addListener(async (tab) => {
  const url = new URL(chrome.runtime.getURL('repair.html'));
  if (tab && tab.url) url.searchParams.set('src', tab.url);
  if (tab && tab.id != null) url.searchParams.set('tabId', String(tab.id));
  await chrome.tabs.create({ url: url.toString() });
});
