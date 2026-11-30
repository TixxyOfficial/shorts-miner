'use strict';

// Served from a static host (GitHub Pages / pages.dev) the API lives elsewhere.
// window.SHORTS_MINER.apiBase is the baked value, localStorage can override it,
// and loopback is tried last so the machine running the server keeps working
// even when a tunnel hostname has rolled over.
let API_BASE = '';
let eventsSource = null;

function apiCandidates() {
  const list = [];
  // Loopback FIRST: the machine running the server should never depend on a
  // tunnel hostname that rolls over. Dead candidates fail in milliseconds.
  list.push('http://127.0.0.1:6767', 'http://localhost:6767');
  if (window.SHORTS_MINER && window.SHORTS_MINER.apiBase) {
    list.push(String(window.SHORTS_MINER.apiBase).replace(/\/+$/, ''));
  }
  try {
    const stored = localStorage.getItem('shorts-miner-api');
    if (stored) list.push(stored.replace(/\/+$/, ''));
  } catch {
    // private mode
  }
  return [...new Set(list.filter(Boolean))];
}

/** First candidate that answers /api/status wins. */
async function resolveBackend(force = false) {
  if (API_BASE && !force) return API_BASE;
  for (const candidate of apiCandidates()) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      const response = await fetch(candidate + '/api/status', {
        signal: controller.signal,
        cache: 'no-store',
      });
      clearTimeout(timer);
      if (response.ok) {
        API_BASE = candidate;
        return candidate;
      }
    } catch {
      // dead candidate, try the next
    }
  }
  API_BASE = API_BASE || apiCandidates()[0] || '';
  return API_BASE;
}

const api = (path) => API_BASE + path;

/** Fetch that re-resolves the backend once if the connection died. */
async function apiFetch(path, options) {
  if (!API_BASE) await resolveBackend();
  try {
    return await fetch(api(path), options);
  } catch (err) {
    const before = API_BASE;
    const next = await resolveBackend(true);
    if (!next || next === before) throw err;
    return fetch(api(path), options);
  }
}

/** Live "taken" feed: a download on another machine clears the card here. */
function startEvents() {
  if (!API_BASE || eventsSource) return;
  try {
    const source = new EventSource(api('/api/events'));
    eventsSource = source;
    source.addEventListener('taken', (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data && data.id) retireCard(data.id, null);
      } catch {
        // malformed frame, ignore
      }
    });
    source.onerror = () => {
      source.close();
      eventsSource = null;
      setTimeout(() => {
        resolveBackend(true).then(startEvents);
      }, 4000);
    };
  } catch {
    // EventSource unavailable: the next search still filters taken videos
  }
}

const els = {
  form: document.getElementById('search-form'),
  input: document.getElementById('q'),
  go: document.getElementById('go'),
  maxViews: document.getElementById('max-views'),
  verticalOnly: document.getElementById('vertical-only'),
  maxAge: document.getElementById('max-age'),
  maxDuration: document.getElementById('max-duration'),
  source: document.getElementById('source'),
  budget: document.getElementById('budget'),
  status: document.getElementById('status-line'),
  toolbar: document.getElementById('toolbar'),
  count: document.getElementById('count'),
  copyAll: document.getElementById('copy-all'),
  more: document.getElementById('more'),
  grid: document.getElementById('grid'),
  empty: document.getElementById('empty'),
  toast: document.getElementById('toast'),
  downloaderState: document.getElementById('downloader-state'),
  publishBar: document.getElementById('publish-bar'),
};

const state = {
  query: '',
  videos: [],
  budget: 10,
  busy: false,
  publishMode: 'browser',
};

let toastTimer = null;

function toast(message, bad = false) {
  els.toast.textContent = message;
  els.toast.classList.toggle('bad', bad);
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2600);
}

function setStatus(text, kind = 'idle') {
  els.status.textContent = text;
  els.status.className = `status-line${kind === 'idle' ? '' : ` ${kind}`}`;
}

function formatViews(views) {
  if (views < 1000) return `${views} view${views === 1 ? '' : 's'}`;
  if (views < 1_000_000) return `${(views / 1000).toFixed(views < 10_000 ? 1 : 0)}k views`;
  return `${(views / 1_000_000).toFixed(1)}m views`;
}

function formatAge(iso) {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return 'unknown';
  const minutes = Math.max(0, Math.round((Date.now() - then) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.round(months / 12)}y ago`;
}

function formatDuration(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    toast(ok ? label : 'copy blocked by the browser', !ok);
  }
}

/**
 * Take the card out of the grid the moment it is taken. The server has already
 * blacklisted the id; this is the part you can see happening.
 */
function retireCard(videoId, reason) {
  const card = document.querySelector(`.card[data-id="${videoId}"]`);
  if (!card) return;
  card.classList.add('card-retiring');
  setTimeout(() => {
    card.remove();
    const remaining = document.querySelectorAll('.card').length;
    if (els.count && remaining === 0) {
      els.count.textContent = 'pool empty — every match here has been taken';
    } else if (els.count) {
      els.count.textContent = `${remaining} left · one move taken`;
    }
  }, 480);
  if (reason) toast(reason);
}

async function downloadVideo(video, button) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'starting…';

  try {
    const url = api(`/api/download?id=${encodeURIComponent(video.id)}&name=${encodeURIComponent(video.title)}`);
    const response = await fetch(url);

    if (!response.ok) {
      let message = `download failed (${response.status})`;
      try {
        const body = await response.json();
        if (body && body.error) message = body.error;
      } catch {
        // Non-JSON error body; status line already says enough.
      }
      throw new Error(message);
    }

    const total = Number(response.headers.get('content-length')) || 0;
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (total > 0) {
        button.textContent = `${Math.round((received / total) * 100)}%`;
      } else {
        button.textContent = `${Math.round(received / 1024)}kb`;
      }
    }

    const blob = new Blob(chunks, { type: 'video/mp4' });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = `${video.id}.mp4`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);

    button.textContent = 'saved';
    retireCard(video.id, 'taken — removed from the pool');
  } catch (err) {
    button.textContent = original;
    button.disabled = false;
    toast(err.message || 'download failed', true);
    return;
  }

  setTimeout(() => {
    button.textContent = original;
    button.disabled = false;
  }, 1500);
}

async function prepareDownload(video, button) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'preparing…';

  try {
    const response = await apiFetch(
      `/api/prepare?id=${encodeURIComponent(video.id)}&title=${encodeURIComponent(video.title)}`,
    );
    if (!response.ok) {
      let message = `prepare failed (${response.status})`;
      try {
        const body = await response.json();
        if (body && body.error) message = body.error;
      } catch {
        // non-JSON error body
      }
      throw new Error(message);
    }

    const watermarked = response.headers.get('x-watermarked') === '1';
    const blob = await response.blob();
    const safeName = (video.title.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || video.id) + '.mp4';
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);

    copyText(video.title, 'title copied');
    toast(watermarked ? 'saved with watermark · title copied — drop it on tiktok' : 'saved clean · title copied');
    button.textContent = 'saved';
    setTimeout(() => {
      button.textContent = original;
      button.disabled = false;
    }, 1600);
  } catch (err) {
    button.textContent = original;
    button.disabled = false;
    toast(err.message || 'prepare failed', true);
  }
}

async function publishVideo(video, button) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'grabbing…';

  try {
    if (state.publishMode !== 'api') {
      await publishViaBrowser(video, button);
      return;
    }

    const response = await apiFetch('/api/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: video.id, title: video.title }),
    });
    const payload = await response.json();
    if (!response.ok) {
      throw new Error(payload.error || `publish failed (${response.status})`);
    }

    button.textContent = 'tiktok processing…';
    toast('sent to tiktok — processing');

    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const statusResponse = await apiFetch(
        `/api/publish/status?publishId=${encodeURIComponent(payload.publishId)}`,
      );
      const status = await statusResponse.json();
      if (!statusResponse.ok) throw new Error(status.error || 'status check failed');

      if (status.status === 'PUBLISH_COMPLETE') {
        button.textContent = 'posted';
        button.disabled = false;
        setTimeout(() => {
          button.textContent = original;
        }, 4000);
        toast('posted to tiktok');
        return;
      }
      if (status.status === 'FAILED') {
        throw new Error(status.failReason || 'tiktok rejected the post');
      }
      button.textContent = status.status === 'PROCESSING_DOWNLOAD' ? 'tiktok processing…' : 'uploading…';
    }
    throw new Error('tiktok is still processing — check the app in a minute');
  } catch (err) {
    button.textContent = original;
    button.disabled = false;
    toast(err.message || 'publish failed', true);
  }
}

/**
 * No-app route: the server drives a real browser window through the upload
 * page. Slower (a window opens and uploads), but nothing to register.
 */
async function publishViaBrowser(video, button) {
  const response = await apiFetch('/api/publish/browser', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: video.id, title: video.title }),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `publish failed (${response.status})`);
  if (!payload.jobId) throw new Error('server did not return a job id');

  const labels = {
    queued: 'queued…',
    downloading: 'grabbing…',
    watermarking: 'watermarking…',
    uploading: 'posting…',
  };

  for (let attempt = 0; attempt < 150; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const statusResponse = await fetch(
      api(`/api/publish/browser/status?jobId=${encodeURIComponent(payload.jobId)}`),
    );
    const status = await statusResponse.json();
    if (!statusResponse.ok) throw new Error(status.error || 'status check failed');

    if (status.state === 'done') {
      button.textContent = 'posted';
      button.disabled = false;
      setTimeout(() => {
        button.textContent = 'post to tiktok';
      }, 4000);
      toast('posted to tiktok');
      return;
    }
    if (status.state === 'failed') {
      throw new Error(status.error || 'browser post failed');
    }
    if (labels[status.state]) button.textContent = labels[status.state];
  }
  throw new Error('browser post is still running — check the window');
}

function buildCard(video) {
  const card = document.createElement('article');
  card.className = 'card';
  card.dataset.id = video.id;

  const thumb = document.createElement('div');
  thumb.className = 'thumb';

  const img = document.createElement('img');
  img.loading = 'lazy';
  img.alt = video.title;
  img.src = api(`/api/thumb?id=${encodeURIComponent(video.id)}`);
  thumb.appendChild(img);

  const views = document.createElement('span');
  views.className = 'badge views';
  views.textContent = formatViews(video.views);
  thumb.appendChild(views);

  const time = document.createElement('span');
  time.className = 'badge time';
  time.textContent = video.durationSec > 0 ? formatDuration(video.durationSec) : 'short';
  thumb.appendChild(time);

  const body = document.createElement('div');
  body.className = 'body';

  const title = document.createElement('h2');
  title.className = 'title';
  title.textContent = video.title;
  title.title = video.title;

  const meta = document.createElement('div');
  meta.className = 'meta';
  const channel = document.createElement('span');
  channel.className = 'channel';
  channel.textContent = video.channel || 'unknown channel';
  const age = document.createElement('span');
  age.textContent = formatAge(video.publishedAt);
  meta.append(channel, age);

  const actions = document.createElement('div');
  actions.className = 'actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'copy';
  copyBtn.textContent = 'copy link';
  copyBtn.addEventListener('click', () => copyText(video.url, 'link copied'));

  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = 'dl';
  dlBtn.textContent = 'download';
  dlBtn.addEventListener('click', () => downloadVideo(video, dlBtn));

  const open = document.createElement('a');
  open.className = 'ghost';
  open.href = video.url;
  open.target = '_blank';
  open.rel = 'noreferrer noopener';
  open.textContent = 'open ↗';
  open.style.cssText =
    'display:flex;align-items:center;justify-content:center;text-decoration:none;padding:0.5rem 0.4rem;font-size:0.72rem;border-radius:12px;';

  const postBtn = document.createElement('button');
  postBtn.type = 'button';
  postBtn.className = 'post';
  postBtn.textContent = 'post to tiktok';
  postBtn.addEventListener('click', () => publishVideo(video, postBtn));

  const prepBtn = document.createElement('button');
  prepBtn.type = 'button';
  prepBtn.className = 'prep';
  prepBtn.textContent = 'save + copy title';
  prepBtn.addEventListener('click', () => prepareDownload(video, prepBtn));

  actions.append(copyBtn, dlBtn, open, postBtn, prepBtn);
  body.append(title, meta, actions);

  card.append(thumb, body);
  return card;
}

function render(payload) {
  state.videos = payload.videos || [];
  els.grid.replaceChildren();
  els.toolbar.hidden = state.videos.length === 0;
  els.empty.hidden = state.videos.length !== 0;

  const stats = payload.stats || {};
  const scanned = stats.scanned || 0;
  const units = stats.quotaUnits || 0;
  const backend =
    payload.source === 'scrape'
      ? `page scrape · ${stats.searchCalls || 0} fetches · 0 quota`
      : `data api · ${units} quota units`;
  const landscape = stats.droppedNotVertical || 0;
  const unknownAspect = stats.droppedUnknownAspect || 0;
  const taken = stats.droppedDownloaded || 0;
  els.count.textContent = `${state.videos.length} kept of ${scanned} scanned · ${backend}${
    landscape ? ` · ${landscape} not vertical` : ''
  }${taken ? ` · ${taken} already taken` : ''}${unknownAspect ? ` · ${unknownAspect} unchecked` : ''}${
    payload.cached ? ' · cached' : ''
  }`;

  setStatus(
    `scanned ${scanned} uploads for "${stats.query || state.query}" — kept ${state.videos.length} under ${
      stats.ceilings ? stats.ceilings.maxViews.toLocaleString() : '?'
    } views${stats.verticalOnly ? ', vertical' : ''} · via ${
      payload.source === 'scrape' ? 'youtube search page' : 'data api'
    }`,
  );

  if (state.videos.length === 0) {
    els.empty.hidden = false;
    els.empty.replaceChildren();
    const strong = document.createElement('strong');
    strong.textContent =
      taken > 0 ? 'everything here is already taken.' : 'nothing under the ceiling on this sweep.';
    const line1 = document.createElement('div');
    line1.textContent =
      taken > 0
        ? `${taken} match${taken === 1 ? '' : 'es'} removed because they were already downloaded.`
        : `${scanned} videos scanned, none matched.`;
    const line2 = document.createElement('div');
    line2.textContent =
      taken > 0
        ? 'dig deeper or widen the window — the board keeps growing.'
        : 'loosen the view ceiling, widen the upload window, or dig deeper.';
    els.empty.append(strong, line1, line2);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const video of state.videos) fragment.appendChild(buildCard(video));
  els.grid.appendChild(fragment);
}

async function runSearch({ deeper = false } = {}) {
  if (state.busy) return;
  const query = els.input.value.trim();
  if (!query) {
    els.input.focus();
    return;
  }

  if (deeper) {
    state.budget = Math.min(24, state.budget + 6);
    els.budget.value = String([6, 10, 16, 24].find((value) => value >= state.budget) ?? 24);
  } else {
    state.budget = Number(els.budget.value) || 10;
  }

  state.query = query;
  state.busy = true;
  els.go.disabled = true;
  els.more.disabled = true;
  els.go.textContent = 'mining';
  setStatus(`sweeping ${state.budget} search calls for "${query}"…`, 'working');

  const params = new URLSearchParams({
    q: query,
    budget: String(state.budget),
    source: els.source.value || 'auto',
    vertical: els.verticalOnly.checked ? '1' : '0',
    maxViews: els.maxViews.value || '1000',
    maxAge: els.maxAge.value || '0',
    maxDuration: els.maxDuration.value || '60',
  });

  try {
    const response = await apiFetch(`/api/search?${params.toString()}`);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || `search failed (${response.status})`);
    render(payload);
    if (payload.videos && payload.videos.length > 0) {
      const how = payload.source === 'scrape' ? 'no quota spent' : `${payload.stats.quotaUnits} quota units`;
      toast(`${payload.videos.length} fresh verticals · ${how}`);
    }
  } catch (err) {
    setStatus(err.message || 'search failed', 'error');
    els.empty.hidden = true;
    toast(err.message || 'search failed', true);
  } finally {
    state.busy = false;
    els.go.disabled = false;
    els.more.disabled = false;
    els.go.textContent = 'mine';
  }
}

els.form.addEventListener('submit', (event) => {
  event.preventDefault();
  runSearch();
});

els.more.addEventListener('click', () => runSearch({ deeper: true }));

els.copyAll.addEventListener('click', () => {
  if (state.videos.length === 0) return;
  const blob = state.videos.map((video) => video.url).join('\n');
  copyText(blob, `${state.videos.length} links copied`);
});

function renderPublishBar(payload) {
  const publish = payload.publish;
  const bar = els.publishBar;
  if (!publish) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  bar.replaceChildren();

  const stateEl = document.createElement('span');
  const action = document.createElement('span');
  const tiktok = publish.tiktok || {};
  const watermark = publish.watermark || {};
  const browserPoster = publish.browser || {};
  const apiReady = Boolean(tiktok.configured && tiktok.connected);
  state.publishMode = apiReady ? 'api' : 'browser';

  if (apiReady) {
    stateEl.textContent = `tiktok api · ${tiktok.scope || 'scope?'} · posts as ${tiktok.privacy}`;
    stateEl.className = 'state-ok';
    const out = document.createElement('button');
    out.type = 'button';
    out.className = 'ghost';
    out.textContent = 'disconnect';
    out.addEventListener('click', async () => {
      await apiFetch('/api/tiktok/disconnect', { method: 'POST' });
      toast('tiktok disconnected');
      checkStatus();
    });
    action.appendChild(out);
  } else {
    stateEl.textContent = browserPoster.loggedIn
      ? 'tiktok via browser · logged in'
      : 'tiktok via browser · log in once, then post';
    stateEl.className = 'state-ok';

    const loginBtn = document.createElement('button');
    loginBtn.type = 'button';
    loginBtn.className = 'ghost';
    loginBtn.textContent = browserPoster.loggedIn ? 're-login' : 'log in';
    loginBtn.addEventListener('click', async () => {
      loginBtn.disabled = true;
      loginBtn.textContent = 'window open…';
      toast('log into tiktok in the window that opens');
      try {
        const response = await apiFetch('/api/tiktok/browser/login', { method: 'POST' });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error || 'login failed');
        toast('tiktok session saved');
      } catch (err) {
        toast(err.message || 'login failed', true);
      } finally {
        loginBtn.disabled = false;
        loginBtn.textContent = 'log in';
        checkStatus();
      }
    });
    action.appendChild(loginBtn);
  }

  const mark = document.createElement('span');
  if (watermark.configured) {
    mark.textContent =
      watermark.mode === 'text'
        ? `watermark text · ${watermark.text}`
        : `watermark ok · ${String(watermark.file || '').split(/[\\/]/).pop()}`;
  } else {
    mark.textContent = 'watermark off · posting clean';
    mark.className = 'state-ok';
  }
  state.watermarkOn = Boolean(watermark.configured);

  action.append(document.createTextNode(' · '), mark);

  const backendBtn = document.createElement('button');
  backendBtn.type = 'button';
  backendBtn.className = 'ghost';
  backendBtn.style.marginLeft = '0.5rem';
  backendBtn.textContent = API_BASE ? 'backend' : 'set backend';
  backendBtn.title = API_BASE || 'same origin';
  backendBtn.addEventListener('click', () => {
    const current = API_BASE || location.origin;
    const next = window.prompt('Backend URL (blank = same origin)', current);
    if (next === null) return;
    try {
      if (next.trim()) localStorage.setItem('shorts-miner-api', next.trim().replace(/\/+$/, ''));
      else localStorage.removeItem('shorts-miner-api');
    } catch {
      // private mode: nothing to persist
    }
    location.reload();
  });
  action.appendChild(backendBtn);

  bar.append(stateEl, action);
}

async function checkStatus() {
  try {
    const response = await apiFetch('/api/status');
    const payload = await response.json();
    renderPublishBar(payload);
    const quotaBlocked = payload.search && payload.search.apiQuotaBlockedUntil > Date.now();
    if (!payload.apiKeyConfigured && payload.search.defaultSource === 'api') {
      els.downloaderState.textContent = 'no api key — fill .env';
      return;
    }
    els.downloaderState.textContent = payload.downloader.ready
      ? quotaBlocked
        ? 'api quota spent · scraping'
        : 'downloader ready'
      : `downloader warming${payload.downloader.error ? ` (${payload.downloader.error.slice(0, 60)})` : ''}`;
    return true;
  } catch {
    els.downloaderState.textContent = 'server offline';
    renderOfflineBar();
    return false;
  }
}

/** No API reachable yet: keep trying in the background, offer the URL field. */
function renderOfflineBar() {
  const bar = els.publishBar;
  bar.hidden = false;
  bar.replaceChildren();

  const stateEl = document.createElement('span');
  stateEl.className = 'state-bad';
  stateEl.textContent = 'backend offline — reconnecting…';

  const action = document.createElement('span');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ghost';
  btn.textContent = 'set backend';
  btn.addEventListener('click', () => {
    const next = window.prompt('Backend URL, e.g. https://abc.trycloudflare.com', API_BASE || '');
    if (next === null) return;
    try {
      if (next.trim()) localStorage.setItem('shorts-miner-api', next.trim().replace(/\/+$/, ''));
      else localStorage.removeItem('shorts-miner-api');
    } catch {
      // private mode
    }
    location.reload();
  });
  action.appendChild(btn);

  bar.append(stateEl, action);
}

const bootParams = new URLSearchParams(location.search);
const tiktokResult = bootParams.get('tiktok');
if (tiktokResult) {
  if (tiktokResult === 'connected') toast('tiktok connected');
  else toast(`tiktok connect failed: ${bootParams.get('reason') || 'unknown'}`, true);
  history.replaceState({}, '', '/');
}

// Resolve once (loopback -> config -> localStorage), then keep the status fresh.
// While the backend is down we retry every 3s instead of every 15s, so the page
// heals by itself the moment the server is back — no reload, no scary message.
let statusTimer = null;
async function statusTick() {
  const ok = await checkStatus();
  statusTimer = setTimeout(statusTick, ok ? 15_000 : 3_000);
}

resolveBackend().then(() => {
  startEvents();
  statusTick();
});

// Coming back to the tab after the machine woke up: check immediately.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (statusTimer) clearTimeout(statusTimer);
  statusTick();
});
