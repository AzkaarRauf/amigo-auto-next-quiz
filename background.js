// Visits every incomplete non-quiz, non-feedback activity in the #Module
// / Live Class / Study Material sections (visiting the page is what marks it as viewed). Two modes:
//  - 'tabs' (default): a background tab every 5 seconds; each closes itself
//    once it finishes loading (and its "Mark as done" button, if any, is clicked).
//  - 'sequential': loads each page in the current tab, one after another,
//    moving on once the page has loaded, then returns to the starting page.

const OPEN_INTERVAL_MS = 5000;
const SEQ_SETTLE_MS = 1000; // pause after a page loads before the next one
const SEQ_NO_NAV_MS = 15000; // URL never started loading (e.g. a download): skip it
const MARK_DONE_TRIES = 4; // content script may not be listening yet right at "complete"
const MARK_DONE_RETRY_MS = 500;

// Asks the loaded page's content script to click "Mark as done" (if present)
// and resolves once it's done. Pages without our content script (non-amigo,
// downloads) just fail the message and resolve after a few retries.
async function markDone(tabId) {
  for (let i = 0; i < MARK_DONE_TRIES; i++) {
    try {
      return await chrome.tabs.sendMessage(tabId, { type: 'markDone' });
    } catch (_) {
      await new Promise(r => setTimeout(r, MARK_DONE_RETRY_MS));
    }
  }
  return null;
}

// { mode, items: [{url, name}], index, sourceTabId, returnUrl, timer }
let run = null;
const openedTabs = new Set();

function closeTab(tabId) {
  loadingTabs.delete(tabId);
  if (!openedTabs.delete(tabId)) return;
  chrome.tabs.remove(tabId).catch(() => {});
}

// Tabs that have started loading their page. Without the "tabs" permission
// `tab.url` isn't exposed here, so instead of checking the URL we only close on
// a "complete" that follows a "loading" (skips any initial about:blank complete).
const loadingTabs = new Set();

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (run?.mode === 'sequential' && tabId === run.sourceTabId) {
    onSequentialUpdate(info);
    return;
  }
  if (!openedTabs.has(tabId)) return;
  if (info.status === 'loading') loadingTabs.add(tabId);
  if (info.status === 'complete' && loadingTabs.has(tabId)) {
    loadingTabs.delete(tabId);
    markDone(tabId).finally(() => closeTab(tabId));
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  openedTabs.delete(tabId);
  // Stop if the tab that started the run goes away.
  if (run && run.sourceTabId === tabId) stopPages();
});

async function openNext() {
  if (!run) return;
  if (run.index >= run.items.length) {
    run = null;
    return;
  }
  const item = run.items[run.index++];
  try {
    const source = await chrome.tabs.get(run.sourceTabId);
    const tab = await chrome.tabs.create({
      url: item.url,
      active: false,
      index: source.index + 1,
      windowId: source.windowId,
    });
    openedTabs.add(tab.id);
    // The first "loading" event may fire before we get here.
    if (tab.status === 'loading') loadingTabs.add(tab.id);
  } catch (_) {
    stopPages();
    return;
  }
  if (run) run.timer = setTimeout(openNext, OPEN_INTERVAL_MS);
}

// ---------- Sequential mode: same tab, one page after another ----------

// Sequential run state lives on `run`: `seqLoading` is true once the current
// page has started loading, so we only move on after its "complete".
function onSequentialUpdate(info) {
  if (info.status === 'loading') {
    run.seqLoading = true;
    clearTimeout(run.timer);
    run.timer = null;
  }
  if (info.status === 'complete' && run.seqLoading) {
    const r = run;
    r.seqLoading = false;
    clearTimeout(r.timer);
    r.timer = null;
    markDone(r.sourceTabId).finally(() => {
      if (run === r && !r.seqLoading) r.timer = setTimeout(visitNext, SEQ_SETTLE_MS);
    });
  }
}

async function visitNext() {
  if (!run) return;
  const r = run;
  r.timer = null;
  r.seqLoading = false;
  const done = r.index >= r.items.length;
  const url = done ? r.returnUrl : r.items[r.index++].url;
  if (done) run = null;
  if (!url) return;
  try {
    await chrome.tabs.update(r.sourceTabId, { url });
  } catch (_) {
    stopPages();
    return;
  }
  // If the tab never starts loading (e.g. the link is a file download), skip it.
  if (run === r && !r.seqLoading) r.timer = setTimeout(visitNext, SEQ_NO_NAV_MS);
}

function startPages(tabId, items, mode, returnUrl) {
  stopPages();
  run = {
    mode: mode === 'sequential' ? 'sequential' : 'tabs',
    items, index: 0, sourceTabId: tabId, returnUrl, timer: null, seqLoading: false,
  };
  if (run.mode === 'sequential') visitNext();
  else openNext();
  return items.length;
}

function stopPages() {
  if (run?.timer) clearTimeout(run.timer);
  run = null;
}

function pagesStatus() {
  if (!run) return { running: false };
  return { running: true, mode: run.mode, done: run.index, total: run.items.length };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg?.type) {
    case 'startPages':
      sendResponse({ total: startPages(sender.tab.id, msg.items ?? [], msg.mode, msg.returnUrl) });
      return false;
    case 'stopPages':
      stopPages();
      sendResponse({ ok: true });
      return false;
    case 'pagesStatus':
      sendResponse(pagesStatus());
      return false;
    default:
      return false;
  }
});
