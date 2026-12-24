const enabledToggle = document.getElementById('toggle-enabled');
const autoToggle = document.getElementById('toggle-auto');
const autoRow = document.getElementById('row-auto');
const fabToggle = document.getElementById('toggle-fab');

function render(shiftNEnabled, autoNavigate, showFloatingButton) {
  enabledToggle.checked = shiftNEnabled;

  // Toggle 2 depends on Toggle 1.
  autoToggle.disabled = !shiftNEnabled;
  autoRow.classList.toggle('disabled', !shiftNEnabled);
  autoToggle.checked = shiftNEnabled && autoNavigate;

  fabToggle.checked = showFloatingButton;
}

chrome.storage.local.get(['shiftNEnabled', 'autoNavigate', 'showFloatingButton'], (stored) => {
  const shiftNEnabled = typeof stored.shiftNEnabled === 'boolean' ? stored.shiftNEnabled : true;
  const autoNavigate = typeof stored.autoNavigate === 'boolean' ? stored.autoNavigate : false;
  const showFloatingButton = typeof stored.showFloatingButton === 'boolean' ? stored.showFloatingButton : false;
  render(shiftNEnabled, autoNavigate, showFloatingButton);
});

enabledToggle.addEventListener('change', () => {
  const shiftNEnabled = enabledToggle.checked;
  // If Shift+N is turned off, Auto Navigate must also turn off.
  const autoNavigate = shiftNEnabled ? autoToggle.checked : false;

  chrome.storage.local.set({ shiftNEnabled, autoNavigate });
  render(shiftNEnabled, autoNavigate, fabToggle.checked);
});

autoToggle.addEventListener('change', () => {
  // Guard: Auto Navigate can only be on when Shift+N is on.
  if (!enabledToggle.checked) {
    autoToggle.checked = false;
    return;
  }
  chrome.storage.local.set({ autoNavigate: autoToggle.checked });
});

fabToggle.addEventListener('change', () => {
  chrome.storage.local.set({ showFloatingButton: fabToggle.checked });
});

const versionRadios = [...document.querySelectorAll('input[name="nav-version"]')];

chrome.storage.local.get(['navVersion'], ({ navVersion }) => {
  const value = navVersion === 'v2' ? 'v2' : 'v1';
  versionRadios.forEach((r) => { r.checked = r.value === value; });
});

versionRadios.forEach((r) => r.addEventListener('change', () => {
  if (r.checked) chrome.storage.local.set({ navVersion: r.value });
}));


const cornerSelect = document.getElementById('select-corner');

chrome.storage.local.get(['fabCorner'], ({ fabCorner }) => {
  cornerSelect.value = ['br', 'bl', 'tr', 'tl'].includes(fabCorner) ? fabCorner : 'br';
});

cornerSelect.addEventListener('change', () => {
  chrome.storage.local.set({ fabCorner: cornerSelect.value });
});

const pagesModeRadios = [...document.querySelectorAll('input[name="pages-mode"]')];

chrome.storage.local.get(['pagesMode'], ({ pagesMode }) => {
  const value = pagesMode === 'sequential' ? 'sequential' : 'tabs';
  pagesModeRadios.forEach((r) => { r.checked = r.value === value; });
});

pagesModeRadios.forEach((r) => r.addEventListener('change', () => {
  if (r.checked) chrome.storage.local.set({ pagesMode: r.value });
}));

// Transcript copier: reads the transcript panel of the active Google Drive or
// Amigo tab and puts "m:ss text" lines on the clipboard. The extract functions
// are injected into the page, so each must be self-contained.
const transcriptBtn = document.getElementById('btn-transcript');
const transcriptStatus = document.getElementById('transcript-status');

function extractDriveTranscript() {
  const seen = new Set();
  const lines = [];
  document.querySelectorAll('[aria-label^="Segment starting at"]').forEach((seg) => {
    const key = seg.getAttribute('data-timestamp');
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    const time = seg.querySelector('.QvmvOc')?.textContent.trim();
    const text = seg.querySelector('.wyBDIb')?.textContent.replace(/\s+/g, ' ').trim();
    if (time || text) lines.push(`${time || ''} ${text || ''}`.trim());
  });
  return { text: lines.join('\n'), missing: 0 };
}

// The Amigo player only keeps cues near the viewport in the DOM, so scroll
// through the whole list and collect cues by index.
async function extractAmigoTranscript() {
  const list = document.querySelector('#transcript-list');
  if (!list) {
    const frameHosts = [...document.querySelectorAll('iframe')]
      .map((f) => { try { return new URL(f.src).host; } catch { return ''; } })
      .filter(Boolean);
    return { text: '', missing: 0, frameHosts };
  }

  const cues = new Map();
  const collect = () => list.querySelectorAll('[id^="transcript-cue-"]').forEach((cue) => {
    const time = cue.querySelector('[class*="timestamp"]')?.textContent.trim() || '';
    const text = cue.querySelector('[class*="cueText"]')?.textContent.replace(/\s+/g, ' ').trim() || '';
    if (time || text) cues.set(Number(cue.id.replace('transcript-cue-', '')), `${time} ${text}`.trim());
  });
  collect();

  let scroller = list;
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 1
    && /auto|scroll|overlay/.test(getComputedStyle(scroller).overflowY))) {
    scroller = scroller.parentElement;
  }

  if (scroller) {
    const original = scroller.scrollTop;
    const scrollTo = (top) => scroller.scrollTo({ top, behavior: 'instant' });
    // Wait until rendered cues reach the bottom of the visible area (max 600ms).
    const settle = async () => {
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 50));
        collect();
        const bottom = Math.min(scroller.getBoundingClientRect().bottom, list.getBoundingClientRect().bottom);
        const covered = [...list.querySelectorAll('[id^="transcript-cue-"]')]
          .some((cue) => cue.getBoundingClientRect().bottom >= bottom - 20);
        if (covered) return;
      }
    };
    const step = Math.max(100, scroller.clientHeight * 0.7);
    for (let top = 0; ; top += step) {
      scrollTo(top);
      await settle();
      if (top + scroller.clientHeight >= scroller.scrollHeight) break;
    }
    scrollTo(original);
  }

  const indexes = [...cues.keys()].sort((a, b) => a - b);
  return {
    text: indexes.map((i) => cues.get(i)).join('\n'),
    missing: indexes.length ? indexes[indexes.length - 1] + 1 - indexes.length : 0,
  };
}

const TRANSCRIPT_SOURCES = {
  'drive.google.com': extractDriveTranscript,
  'amigo.amityonline.com': extractAmigoTranscript,
  'player.vimeo.com': extractAmigoTranscript,
};

transcriptBtn.addEventListener('click', async () => {
  transcriptBtn.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const extract = tab?.url && TRANSCRIPT_SOURCES[new URL(tab.url).hostname];
    if (!extract) {
      transcriptStatus.textContent = 'Open an Amigo or Google Drive video first.';
      return;
    }
    transcriptStatus.textContent = 'Copying… keep this popup open.';
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: extract,
    });
    const frames = results.map((r) => r.result).filter(Boolean);
    const { text, missing } = frames.find((f) => f.text) || {};
    if (!text) {
      const hosts = [...new Set(frames.flatMap((f) => f.frameHosts || []))];
      transcriptStatus.textContent = 'No transcript found. Open the transcript panel and retry.'
        + (hosts.length ? ` (Embedded: ${hosts.join(', ')})` : '');
      return;
    }
    await navigator.clipboard.writeText(text);
    transcriptStatus.textContent = `Copied ${text.split('\n').length} lines.${missing ? ` ${missing} missing, retry.` : ''}`;
  } catch (err) {
    transcriptStatus.textContent = `Failed: ${err.message}`;
  } finally {
    transcriptBtn.disabled = false;
  }
});
