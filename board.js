/* The Pot Drop: the message board, a forum of threads. Its posts live with a
   Cloudflare Worker (board/worker.js). The published copy talks to it
   directly; the owner's copy goes through the local server, which adds the
   admin key (src/board.js). The thread list is board.html and a thread is
   board.html#t=123, so threads can be linked to and Back works. */

const $ = (sel, root = document) => root.querySelector(sel);
const STATIC = document.documentElement.hasAttribute('data-static');
const API = STATIC ? (document.documentElement.dataset.board ?? '').replace(/\/$/, '') : '/api/board';
const POLL_MS = 20_000;
const MAX_BODY = 2000;
const NAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const STORE_KEY = 'potdrop.board';
const ICONS = {
  pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5"/><path d="M9 3h6l-1 7 4 3v2H6v-2l4-3z"/></svg>',
  lock: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
};

const state = {
  view: null, // 'list' or 'thread'
  threads: null, more: false, version: null, listScroll: 0,
  threadId: null, thread: null, posts: [],
  admin: false, modName: 'The Pot Drop', turnstile: null, busy: false,
};

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const chars = (s) => [...s].length;
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function relTime(ms) {
  const diff = ms - Date.now();
  const abs = Math.abs(diff);
  if (abs < 45_000) return 'just now';
  const fmt = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (abs < 3600_000) return fmt.format(Math.round(diff / 60_000), 'minute');
  if (abs < 86400_000) return fmt.format(Math.round(diff / 3600_000), 'hour');
  if (abs < 7 * 86400_000) return fmt.format(Math.round(diff / 86400_000), 'day');
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
const fullTime = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const timeHtml = (ms) => `<time datetime="${new Date(ms).toISOString()}" data-at="${ms}" title="${escapeHtml(fullTime(ms))}">${relTime(ms)}</time>`;

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.hidden = true), 3500);
}

/* ---------- what this browser keeps ----------
   names: { lower: { name, code } } and the one in use; reported post ids;
   seen: { threadId: replies when last read }, and since: when this browser
   first opened the board, so older threads don't all count as new. */

function stored() {
  let data = {};
  try { data = JSON.parse(localStorage.getItem(STORE_KEY)) ?? {}; } catch { /* storage off */ }
  return { current: '', names: {}, reported: [], seen: {}, since: Date.now(), ...data };
}
let memory = stored();
function store(change) {
  memory = { ...memory, ...change };
  try { localStorage.setItem(STORE_KEY, JSON.stringify(memory)); } catch { /* storage off: kept for this visit */ }
}
store({}); // keeps `since` from the first visit
const savedName = (name) => memory.names[String(name ?? '').trim().toLowerCase()];

function markSeen(thread) {
  if (!thread) return;
  const { [thread.id]: _, ...rest } = memory.seen; // re-added last, so the oldest are dropped first
  store({ seen: Object.fromEntries([...Object.entries(rest), [thread.id, thread.replies]].slice(-300)) });
}

function newness(t) {
  const seen = memory.seen[t.id];
  if (seen === undefined) return t.at > memory.since ? 'New' : '';
  return t.replies > seen ? `${t.replies - seen} new` : '';
}

/* ---------- talking to the board ---------- */

async function api(path, { method = 'GET', body } = {}) {
  const write = method !== 'GET';
  const res = await fetch(`${API}${path}`, {
    method,
    cache: 'no-store',
    // Writes are always JSON: the owner's server only forwards those (src/board.js).
    headers: write ? { 'Content-Type': 'application/json' } : {},
    body: write ? JSON.stringify(body ?? {}) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `The board didn't answer (${res.status}).`), { status: res.status, data });
  return data;
}

function applyInfo(data) {
  if (!('admin' in data)) return;
  const changed = state.admin !== Boolean(data.admin) || !applyInfo.done;
  state.admin = Boolean(data.admin);
  state.modName = data.modName ?? state.modName;
  state.turnstile = data.turnstile ?? null;
  applyInfo.done = true;
  if (changed) for (const form of FORMS()) renderComposer(form);
  $('#new-thread').hidden = false;
}

function showOff(message) {
  for (const id of ['#list-view', '#thread-view', '#new-thread']) $(id).hidden = true;
  $('#list-head').hidden = false;
  $('#board-off').hidden = false;
  $('#board-off').textContent = message;
}

function loadError(err) {
  if (!err.status) return "Couldn't reach the board. Check your connection, then reload.";
  if (err.status === 503 && !STATIC) return `${err.message} The README's "Message board" section has the steps.`;
  return `Couldn't load the board. ${err.message}`;
}

const refreshTimes = () => {
  for (const t of document.querySelectorAll('time[data-at]')) t.textContent = relTime(Number(t.dataset.at));
};

/* ---------- avatars and posts ---------- */

// A steady color per name, from the chart palette.
function avatarColor(name) {
  let h = 0;
  for (const c of name.toLowerCase()) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return `var(--series-${(h % 8) + 1})`;
}

function avatar(p) {
  if (p.mod) return '<img class="post-avatar" src="icons/icon.svg" alt="" width="36" height="36" />';
  if (!p.name) return '<span class="post-avatar anon" aria-hidden="true">?</span>';
  return `<span class="post-avatar" style="--av:${avatarColor(p.name)}" aria-hidden="true">${escapeHtml([...p.name][0].toUpperCase())}</span>`;
}

const who = (name, mod) => `<span class="who${name ? '' : ' anon'}">${escapeHtml(name ?? 'Anon')}</span>${mod ? ' <span class="mod-badge">Mod</span>' : ''}`;

function postHtml(p) {
  const reported = memory.reported.includes(p.id);
  const actions = state.admin
    ? `${p.hidden ? '<button type="button" class="link-btn" data-act="restore">Restore</button>' : ''}
       <button type="button" class="link-btn" data-act="delete">${p.first ? 'Delete thread' : 'Delete'}</button>
       ${p.mod ? '' : '<button type="button" class="link-btn danger" data-act="ban">Ban</button>'}`
    : p.mod ? '' : `<button type="button" class="link-btn quiet" data-act="report"${reported ? ' disabled' : ''}>${reported ? 'Reported' : 'Report'}</button>`;
  const flags = state.admin && p.reports
    ? `<span class="tag ${p.hidden ? 'gone' : ''}">${p.hidden ? 'Hidden · ' : ''}${plural(p.reports, 'report')}</span>` : '';
  return `
    <article class="post${p.hidden ? ' is-hidden' : ''}${p.first ? ' is-first' : ''}" data-id="${p.id}">
      ${avatar(p)}
      <div class="post-main">
        <header class="post-head">
          <span class="post-name${p.name ? '' : ' anon'}">${escapeHtml(p.name ?? 'Anon')}</span>
          ${p.mod ? '<span class="mod-badge">Mod</span>' : ''}
          <span class="post-time">${timeHtml(p.at)}</span>
          ${flags}
        </header>
        <p class="post-body">${escapeHtml(p.body)}</p>
        ${actions.trim() ? `<div class="post-actions">${actions}</div>` : ''}
      </div>
    </article>`;
}

/* ---------- the thread list ---------- */

function threadRowHtml(t) {
  const fresh = newness(t);
  // The reply count has its own column on wide screens; on a phone it's in this line.
  const activity = t.replies
    ? `<span class="meta-replies">${plural(t.replies, 'reply', 'replies')} · </span>last reply ${timeHtml(t.lastAt)}${t.lastName ? ` by ${escapeHtml(t.lastName)}` : ''}`
    : `started ${timeHtml(t.at)}`;
  return `
    <a class="thread-row${t.pinned ? ' is-pinned' : ''}${t.hidden ? ' is-hidden' : ''}" href="#t=${t.id}" data-thread="${t.id}">
      <div class="thread-main">
        <div class="thread-title-line">
          ${t.pinned ? `<span class="thread-icon pinned" title="Pinned">${ICONS.pin}</span>` : ''}
          ${t.locked ? `<span class="thread-icon" title="Locked">${ICONS.lock}</span>` : ''}
          <span class="thread-title">${escapeHtml(t.title)}</span>
          ${fresh ? `<span class="new-badge">${fresh}</span>` : ''}
          ${t.hidden ? '<span class="tag gone">Hidden</span>' : ''}
        </div>
        ${t.preview ? `<p class="thread-preview">${escapeHtml(t.preview)}</p>` : ''}
        <p class="thread-meta">${who(t.name, t.mod)} · ${activity}</p>
      </div>
      <div class="thread-count" aria-hidden="true"><strong>${t.replies.toLocaleString()}</strong>${t.replies === 1 ? 'reply' : 'replies'}</div>
    </a>`;
}

function renderList() {
  $('#threads').innerHTML = (state.threads ?? []).map(threadRowHtml).join('');
  $('#threads-empty').hidden = !state.threads || state.threads.length > 0;
  $('#threads-more').hidden = !state.more;
}

async function loadList() {
  try {
    const data = await api('/threads');
    applyInfo(data);
    Object.assign(state, { threads: data.threads, more: data.more, version: data.version });
    if (state.view === 'list') { $('#list-view').hidden = false; renderList(); }
  } catch (err) {
    showOff(loadError(err));
  }
}

async function pollList() {
  if (state.version === null) return;
  try {
    const data = await api(`/threads?since=${state.version}`);
    if (data.changed === false) return refreshTimes();
    applyInfo(data);
    Object.assign(state, { threads: data.threads, more: data.more, version: data.version });
    renderList();
  } catch { /* try again next time */ }
}

$('#threads-more').addEventListener('click', async (e) => {
  const button = e.currentTarget;
  button.disabled = true;
  try {
    const data = await api(`/threads?offset=${state.threads.length}`);
    const known = new Set(state.threads.map((t) => t.id));
    state.threads = [...state.threads, ...data.threads.filter((t) => !known.has(t.id))];
    state.more = data.more;
    renderList();
  } catch (err) {
    toast(err.message);
  } finally {
    button.disabled = false;
  }
});

// Opening a thread from the list remembers that, so its "All threads" goes Back.
$('#threads').addEventListener('click', (e) => {
  const row = e.target.closest('[data-thread]');
  if (!row || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
  e.preventDefault();
  history.pushState({ fromList: true }, '', `#t=${row.dataset.thread}`);
  route();
});

$('#back-to-list').addEventListener('click', (e) => {
  e.preventDefault();
  if (history.state?.fromList) return history.back();
  history.pushState(null, '', `${location.pathname}${location.search}`);
  route();
});

/* ---------- one thread ---------- */

function renderThreadHead() {
  const t = state.thread;
  document.title = `${t.title} · Board · The Pot Drop`;
  $('#thread-title').textContent = t.title;
  const tags = [
    t.pinned ? `<span class="thread-tag">${ICONS.pin}Pinned</span>` : '',
    t.locked ? `<span class="thread-tag">${ICONS.lock}Locked</span>` : '',
    t.hidden ? '<span class="tag gone">Hidden</span>' : '',
  ].join('');
  $('#thread-meta').innerHTML = `${tags}Started by ${who(t.name, t.mod)} ${timeHtml(t.at)} · ${plural(t.replies, 'reply', 'replies')}`;
  $('#thread-tools').hidden = !state.admin;
  $('[data-thread-act="pin"]').textContent = t.pinned ? 'Unpin' : 'Pin';
  $('[data-thread-act="lock"]').textContent = t.locked ? 'Unlock' : 'Lock';
  const closed = t.locked && !state.admin;
  $('#thread-locked').hidden = !t.locked;
  $('#reply-form').hidden = closed;
  if (!closed) ensureWidget($('#reply-form'));
}

function renderPosts() {
  $('#posts').innerHTML = state.posts.map(postHtml).join('');
}

async function loadThread(id) {
  try {
    const data = await api(`/threads/${id}`);
    if (state.threadId !== id) return; // moved on meanwhile
    applyInfo(data);
    state.thread = data.thread;
    state.posts = data.posts;
    $('#thread-view').hidden = false;
    renderThreadHead();
    renderPosts();
    markSeen(state.thread);
  } catch (err) {
    if (state.threadId !== id) return;
    if (err.status === 404) return threadGone();
    showOff(loadError(err));
  }
}

function threadGone() {
  $('#thread-view').hidden = false;
  $('#thread-title').textContent = 'Thread not found';
  $('#thread-meta').textContent = '';
  for (const id of ['#posts', '#thread-tools', '#thread-locked', '#reply-form']) $(id).hidden = true;
  $('#thread-gone').hidden = false;
}

async function pollThread() {
  if (!state.thread) return;
  const id = state.threadId;
  try {
    const data = await api(`/threads/${id}?after=${state.posts.at(-1)?.id ?? 0}`);
    if (state.threadId !== id) return;
    state.thread = data.thread;
    const known = new Set(state.posts.map((p) => p.id));
    const fresh = data.posts.filter((p) => !known.has(p.id));
    renderThreadHead();
    if (fresh.length) {
      state.posts = [...state.posts, ...fresh];
      renderPosts();
    } else refreshTimes();
    markSeen(state.thread);
  } catch (err) {
    if (err.status === 404 && state.threadId === id) threadGone();
  }
}

const listIsStale = () => { state.version = null; state.threads = null; };

$('#posts').addEventListener('click', async (e) => {
  const button = e.target.closest('[data-act]');
  if (!button || button.disabled) return;
  const id = Number(button.closest('[data-id]').dataset.id);
  const post = state.posts.find((p) => p.id === id);
  const { act } = button.dataset;
  if (act === 'delete' && !confirm(post?.first ? 'Delete this whole thread?' : 'Delete this post?')) return;
  if (act === 'ban' && !confirm("Ban this poster? Everything they've posted from this address or under this name comes down (threads they started too), and they can't post from either again.")) return;
  button.disabled = true;
  try {
    if (act === 'report') {
      await api(`/posts/${id}/report`, { method: 'POST' });
      store({ reported: [...memory.reported, id].slice(-300) });
      button.textContent = 'Reported';
      toast('Reported. Thanks for keeping the board clean.');
      return;
    }
    const out = await api(act === 'delete' ? `/posts/${id}` : `/posts/${id}/${act}`, { method: act === 'delete' ? 'DELETE' : 'POST' });
    listIsStale();
    if (act === 'restore') {
      toast("Restored. Reports won't hide it again.");
      await loadThread(state.threadId);
    } else if (act === 'delete') {
      toast(out.threadRemoved ? 'Thread deleted' : 'Deleted');
      if (out.threadRemoved) return goToList();
      await loadThread(state.threadId);
    } else {
      toast(`Banned. ${plural(out.removed, 'post')} taken down.`);
      await loadThread(state.threadId);
    }
  } catch (err) {
    button.disabled = false;
    toast(err.message);
  }
});

$('#thread-tools').addEventListener('click', async (e) => {
  const button = e.target.closest('[data-thread-act]');
  if (!button || !state.thread) return;
  const t = state.thread;
  let act = button.dataset.threadAct;
  if (act === 'pin' && t.pinned) act = 'unpin';
  if (act === 'lock' && t.locked) act = 'unlock';
  if (act === 'delete' && !confirm(`Delete "${t.title}" and all its replies?`)) return;
  button.disabled = true;
  try {
    await api(act === 'delete' ? `/threads/${t.id}` : `/threads/${t.id}/${act}`, { method: act === 'delete' ? 'DELETE' : 'POST' });
    listIsStale();
    if (act === 'delete') {
      toast('Thread deleted');
      return goToList();
    }
    state.thread = { ...t, pinned: act === 'pin' ? true : act === 'unpin' ? false : t.pinned, locked: act === 'lock' ? true : act === 'unlock' ? false : t.locked };
    renderThreadHead();
    toast({ pin: 'Pinned to the top', unpin: 'Unpinned', lock: 'Locked', unlock: 'Unlocked' }[act]);
  } catch (err) {
    toast(err.message);
  } finally {
    button.disabled = false;
  }
});

function goToList() {
  history.replaceState(null, '', `${location.pathname}${location.search}`);
  route();
}

/* ---------- views ---------- */

function route() {
  const id = Number(location.hash.match(/^#t=(\d+)$/)?.[1]) || null;
  if (id && state.view === 'thread' && state.threadId === id) return;
  if (!id && state.view === 'list') return;
  if (state.view === 'list') state.listScroll = scrollY;
  $('#board-off').hidden = true;
  if (id) {
    state.view = 'thread';
    state.threadId = id;
    state.thread = null;
    state.posts = [];
    $('#list-head').hidden = true;
    $('#list-view').hidden = true;
    $('#thread-view').hidden = true;
    $('#posts').hidden = false;
    $('#thread-gone').hidden = true;
    $('#posts').innerHTML = '';
    scrollTo(0, 0);
    loadThread(id);
  } else {
    state.view = 'list';
    state.threadId = null;
    document.title = 'Board · The Pot Drop';
    $('#list-head').hidden = false;
    $('#thread-view').hidden = true;
    if (state.threads) {
      $('#list-view').hidden = false;
      renderList();
      scrollTo(0, state.listScroll);
      pollList();
    } else {
      loadList();
    }
  }
}

/* ---------- writing: the new-thread form and the reply form ---------- */

const FORMS = () => [$('#thread-form'), $('#reply-form')];

function renderComposer(form) {
  $('.composer-who', form).hidden = state.admin;
  $('.composer-mod', form).hidden = !state.admin;
  $('.mod-name', form).textContent = state.modName;
  const input = form.elements.name;
  if (!input.value && memory.current) input.value = memory.names[memory.current]?.name ?? '';
  $('#saved-names').innerHTML = Object.values(memory.names).map((n) => `<option value="${escapeHtml(n.name)}"></option>`).join('');
  renderHint(form);
  renderCount(form);
}

function renderHint(form) {
  const name = form.elements.name.value.trim();
  const saved = savedName(name);
  $('[data-show-code]', form).hidden = state.admin || !saved;
  let hint = 'Posting as Anon.';
  if (state.admin) hint = 'Your posts carry the mod badge.';
  else if (saved) hint = `Posting as ${saved.name}.`;
  else if (name && !NAME_RE.test(name)) hint = 'Names are 3–20 letters, numbers or underscores.';
  else if (name) hint = `${name} becomes yours if nobody has it.`;
  $('.composer-hint', form).textContent = hint;
}

function renderCount(form) {
  const n = chars(form.elements.body.value);
  const count = $('.composer-count', form);
  count.textContent = `${n.toLocaleString()}/${MAX_BODY.toLocaleString()}`;
  count.classList.toggle('near', n > MAX_BODY - 100);
}

function showError(el, message) {
  el.textContent = message ?? '';
  el.hidden = !message;
}

for (const form of FORMS()) {
  form.elements.name.addEventListener('input', () => {
    renderHint(form);
    showError($('.form-error', form));
  });
  form.elements.body.addEventListener('input', () => renderCount(form));
  form.elements.body.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit();
  });
  $('[data-show-code]', form).addEventListener('click', () => {
    const saved = savedName(form.elements.name.value);
    if (saved) showCode(saved.name, saved.code, false);
  });
  $('[data-use-code]', form).addEventListener('click', () => openRecover(form));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit(form);
  });
}

// Shared by both forms: checks, the name and its code, the bot check, then the post.
async function submit(form) {
  const isThread = form.id === 'thread-form';
  const title = isThread ? form.elements.title.value.trim() : '';
  const body = form.elements.body.value.trim();
  const name = state.admin ? '' : form.elements.name.value.trim();
  const error = $('.form-error', form);
  if (isThread && chars(title) < 3) return showError(error, 'Give the thread a title (at least 3 characters).');
  if (!body) return showError(error, 'Write something first.');
  if (name && !NAME_RE.test(name)) return showError(error, 'Names are 3–20 letters, numbers or underscores.');
  showError(error);
  const button = $('button[type="submit"]', form);
  button.disabled = true;
  state.busy = true;
  try {
    const payload = { body, ...(isThread && { title }), ...(name && { name }) };
    if (savedName(name)) payload.key = savedName(name).code;
    if (state.turnstile && !state.admin) payload.turnstile = await tokenFor(form);
    const out = await api(isThread ? '/threads' : `/threads/${state.threadId}/posts`, { method: 'POST', body: payload });
    form.elements.body.value = '';
    if (isThread) form.elements.title.value = '';
    renderCount(form);
    listIsStale();
    if (out.key) {
      const lower = out.post.name.toLowerCase();
      store({ current: lower, names: { ...memory.names, [lower]: { name: out.post.name, code: out.key } } });
      for (const f of FORMS()) { f.elements.name.value = out.post.name; renderComposer(f); }
    } else {
      store({ current: name.toLowerCase() });
    }
    if (isThread) {
      markSeen(out.thread);
      // The new thread takes the open form's place in the history, so Back goes to the
      // list, and closing the form afterwards doesn't step Back.
      history.replaceState({ fromList: true }, '', `#t=${out.thread.id}`);
      route();
      $('#new-thread-dialog').close();
    } else {
      state.posts = [...state.posts, out.post];
      state.thread = { ...state.thread, replies: state.thread.replies + 1, lastAt: out.post.at, lastName: out.post.name };
      renderThreadHead();
      renderPosts();
      markSeen(state.thread);
    }
    if (out.key) showCode(out.post.name, out.key, true);
  } catch (err) {
    showError(error, err.message);
    if (err.data?.field && form.elements[err.data.field]) form.elements[err.data.field].focus();
  } finally {
    button.disabled = false;
    state.busy = false;
    resetWidget(form);
  }
}

$('#new-thread').addEventListener('click', () => {
  const form = $('#thread-form');
  showError($('.form-error', form));
  renderComposer(form);
  $('#new-thread-dialog').showModal();
  form.elements.title.focus();
  ensureWidget(form);
});

/* ---------- recovery codes ---------- */

function showCode(name, code, justClaimed) {
  $('#claimed-title').textContent = justClaimed ? `${name} is yours` : 'Your recovery code';
  $('#claimed-name').textContent = name;
  $('#claimed-code').textContent = code;
  $('#claimed-copy').textContent = 'Copy';
  $('#claimed').showModal();
}

$('#claimed-copy').addEventListener('click', async (e) => {
  const button = e.currentTarget;
  try {
    await navigator.clipboard.writeText($('#claimed-code').textContent);
    button.textContent = 'Copied';
  } catch {
    getSelection().selectAllChildren($('#claimed-code')); // copy it by hand
  }
});

let recoverFor = null;
function openRecover(form) {
  recoverFor = form;
  $('#recover-name').value = form.elements.name.value.trim();
  $('#recover-code').value = '';
  showError($('#recover-error'));
  $('#recover').showModal();
  ($('#recover-name').value ? $('#recover-code') : $('#recover-name')).focus();
}

$('#recover-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#recover-name').value.trim();
  const code = $('#recover-code').value.trim();
  if (!name || !code) return showError($('#recover-error'), 'Enter both the name and its code.');
  $('#recover-submit').disabled = true;
  try {
    const out = await api('/names/recover', { method: 'POST', body: { name, code } });
    const lower = out.name.toLowerCase();
    store({ current: lower, names: { ...memory.names, [lower]: { name: out.name, code: out.code } } });
    for (const form of FORMS()) { form.elements.name.value = out.name; renderComposer(form); }
    $('#recover').close();
    toast(`You can post as ${out.name} here now.`);
    recoverFor?.elements.body.focus();
  } catch (err) {
    showError($('#recover-error'), err.message);
  } finally {
    $('#recover-submit').disabled = false;
  }
});

for (const button of document.querySelectorAll('dialog [data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}

/* ---------- Cloudflare Turnstile, when the board asks for it ---------- */

const turnstile = { ready: null, widgets: new Map() }; // form → { id, token }

function loadTurnstile() {
  turnstile.ready ??= new Promise((resolve, reject) => {
    window.onTurnstileLoad = resolve;
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onTurnstileLoad&render=explicit';
    script.async = true;
    script.onerror = reject;
    document.head.append(script);
  });
  return turnstile.ready;
}

// Each form gets its own check, which runs in the background and shows only if it needs a click.
async function ensureWidget(form) {
  if (!state.turnstile || state.admin || turnstile.widgets.has(form)) return;
  const widget = { id: null, token: null };
  turnstile.widgets.set(form, widget);
  try {
    await loadTurnstile();
  } catch {
    turnstile.widgets.delete(form);
    return;
  }
  widget.id = window.turnstile.render($('.turnstile', form), {
    sitekey: state.turnstile,
    appearance: 'interaction-only',
    size: 'flexible',
    callback: (token) => { widget.token = token; },
    'expired-callback': () => { widget.token = null; },
    'error-callback': () => { widget.token = null; },
  });
}

// A post waits for the check (up to 15 seconds).
async function tokenFor(form) {
  await ensureWidget(form);
  const widget = turnstile.widgets.get(form);
  for (let i = 0; i < 60 && widget && !widget.token; i++) await new Promise((r) => setTimeout(r, 250));
  return widget?.token ?? undefined;
}

function resetWidget(form) {
  const widget = turnstile.widgets.get(form);
  if (widget?.id == null) return;
  widget.token = null;
  window.turnstile?.reset(widget.id);
}

/* ---------- start ---------- */

if (!API) {
  showOff("The board isn't open yet.");
} else {
  for (const form of FORMS()) renderComposer(form);
  window.addEventListener('hashchange', route);
  window.addEventListener('popstate', route);
  route();
  setInterval(() => {
    if (document.hidden || state.busy) return;
    if (state.view === 'thread') pollThread();
    else pollList();
  }, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (state.view === 'thread') pollThread();
    else pollList();
  });
}
