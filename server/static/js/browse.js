// Library pages: the folder strip at the top of the list (the folder in force, for everyone) and, for admins, a folder
// browser of the station's media on its Core (POST / GET /api/v1/browse) to pick this page's folder setting.
(function () {
  'use strict';
  const R = window.Radio, $ = R.$, esc = R.esc;
  const kind = $('lib-tile').dataset.kind;
  const KEY = { music: 'music_dir', imaging: 'imaging_dir', ad: 'ads_dir' }[kind];
  const WHAT = { music: 'Music', imaging: 'Imaging', ad: 'Advertisements' }[kind];
  const POLL_MS = 700, GIVE_UP_MS = 25000, NAV_GAP_MS = 400;
  const ICON = {
    folder: '<svg viewBox="0 0 24 24"><path d="M3 5h7l2 2h9v12H3z"/></svg>',
    root: '<svg viewBox="0 0 24 24"><path d="M3 5h18v6H3zm0 8h18v6H3zm13-6v2h2V7zm0 8v2h2v-2z"/></svg>',
    file: '<svg viewBox="0 0 24 24"><path d="M12 3v10.6A4 4 0 1 0 14 17V7h4V3z"/></svg>',
    up: '<svg viewBox="0 0 24 24"><path d="M11 20V7.8l-5.6 5.6L4 12l8-8 8 8-1.4 1.4L13 7.8V20z"/></svg>',
    refresh: '<svg viewBox="0 0 24 24"><path d="M17.6 6.4A8 8 0 1 0 19.7 14h-2.1A6 6 0 1 1 12 6c1.7 0 3.1.7 4.2 1.8L13 11h7V4z"/></svg>',
    open: '<svg viewBox="0 0 24 24"><path d="M10 6 8.6 7.4l4.6 4.6-4.6 4.6L10 18l6-6z"/></svg>',
    close: '<svg viewBox="0 0 24 24"><path d="M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12l5.6 5.6-1.4 1.4-5.6-5.6L6.4 19 5 17.6l5.6-5.6L5 6.4z"/></svg>',
  };
  const strip = { station: '', root: 'Audio/', inForce: null, running: null, shown: false, can: false, seenRun: undefined };
  // fallback: '' = armed when opening at the folder in force, then the folder that could not be listed; focus: the row to focus
  const dlg = { path: '', view: null, seq: 0, timer: null, since: 0, timedOut: false, fallback: null, navAt: 0, confirm: null, focus: '', grab: false };
  const el = $('fb'), body = $('fb-body');

  // "Audio/Test/" as text; crumbs: the same as buttons (each opens that folder) or plain (the strip)
  const full = (root, path) => root + (path || '');
  const parts = (path) => (path || '').split('/').filter(Boolean);
  function crumbs(root, path, live) {
    const all = [root.replace(/\/$/, '') || '/'].concat(parts(path));
    return all.map((name, i) => {
      const to = all.slice(1, i + 1).join('/') + (i ? '/' : ''), last = i === all.length - 1;
      const inner = (i ? '' : ICON.root) + '<span>' + esc(name) + '</span>';
      return (i ? '<i class="fb-sep" aria-hidden="true">/</i>' : '') + (live && !last
        ? '<button type="button" class="fb-crumb" data-go="' + esc(to) + '" title="Open ' + esc(full(root, to)) + '">' + inner + '</button>'
        : '<span class="fb-crumb' + (last ? ' here' : '') + '"' + (last && live ? ' aria-current="location"' : '') + '>' + inner + '</span>');
    }).join('');
  }
  const size = (b) => (R.num(b) == null ? '' : b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB'
    : Math.max(1, Math.round(b / 1e3)) + ' kB');
  const plural = (n, one, many) => R.num(n) + ' ' + (n === 1 ? one : many);

  // ── the strip: the folder in force (GET /api/v1/settings, every signed-in user) ──
  async function loadStrip() {
    try {
      const d = await R.api(R.withStation('/api/v1/settings'));
      const s = (d.settings || []).find((x) => x.name === KEY);
      strip.station = d.station || '';
      strip.shown = !!s;                              // a one-player station's view leaves the Imaging / Ads folders out
      strip.inForce = s ? (s.override != null ? s.override : s.all != null ? s.all : s.default) : null;
      strip.running = s ? s.running : null;
      strip.can = R.isAdmin && !!s && !!d.station && !(d.players === 1 && kind !== 'music');
      drawStrip();
    } catch (e) { R.setHTML($('lib-folder'), '<span class="dim small">Folder: ' + esc(e.message) + '</span>'); }
  }
  function drawStrip() {
    const f = strip.inForce, moving = strip.shown && strip.running != null && strip.running !== f;
    const where = !strip.shown ? '<span class="dim">Not used: this station has one player and plays songs only.</span>'
      : f ? '<span class="fb-path mono">' + crumbs(strip.root, f, false) + '</span>'
      : '<span class="fb-path none">No folder' + (kind === 'ad' ? ': no advertisements play' : ': no bumpers or station IDs play') + '</span>';
    R.setHTML($('lib-folder'), '<span class="fb-ico">' + ICON.folder + '</span><div class="fb-where"><span class="fb-lbl">' + WHAT +
      ' folder</span>' + where + (moving ? ' <span class="tag" title="The Core still plays from ' + esc(full(strip.root, strip.running)) +
      ': it moves over within seconds of its next sync, then scans the new folder">switching…</span>' : '') + '</div>' +
      (strip.can ? '<button type="button" class="sm" id="btn-folder" title="Browse the Core\'s media and choose the ' + WHAT.toLowerCase() +
        ' folder">' + ICON.folder + '<span>Change folder…</span></button>'
        : strip.shown && !R.isAdmin ? '<span class="dim small fb-ro">An admin can change it.</span>' : ''));
  }
  // library.js's status loop: reread the strip when the Core starts running another folder (no loop of its own)
  R.folderStatus = () => {
    const st = R.core(), run = st && st.settings ? st.settings[KEY] : undefined;
    if (run === undefined) return;
    if (strip.seenRun !== undefined && run !== strip.seenRun) loadStrip();
    strip.seenRun = run;
  };

  // ── the browser ─────────────────────────────────────────────────────────
  function stopPoll() { clearTimeout(dlg.timer); dlg.timer = null; }
  function open() {
    if (!strip.can) return;
    dlg.confirm = null;
    dlg.view = null;
    $('fb-title').textContent = 'Choose the ' + WHAT.toLowerCase() + ' folder';
    $('fb-station').textContent = strip.station;
    $('fb-none').hidden = kind === 'music';
    el.showModal();
    dlg.fallback = strip.inForce ? '' : null;       // the folder in force cannot be listed: show the root instead, once
    go(strip.inForce || '');
  }
  function close() { stopPoll(); dlg.seq++; if (el.open) el.close(); }

  // open a folder: ask the Core (unless the server has a fresh listing), then poll while it is listing
  async function go(path, refresh) {
    const my = ++dlg.seq;
    stopPoll();
    dlg.path = path;
    dlg.confirm = null;
    dlg.navAt = Date.now();
    dlg.since = Date.now();
    dlg.timedOut = false;
    dlg.grab = !refresh;
    dlg.view = Object.assign({}, dlg.view || {}, { path, state: 'waiting', listing: null });
    draw();
    try {
      const v = await R.post('/api/v1/browse', { station: strip.station || R.station || undefined, path, refresh: !!refresh });
      if (my === dlg.seq) got(v, my);
    } catch (e) { if (my === dlg.seq) failed(e); }
  }
  async function poll(my) {
    try {
      const v = await R.api('/api/v1/browse?station=' + encodeURIComponent(dlg.view.station || strip.station) + '&path=' + encodeURIComponent(dlg.path));
      if (my === dlg.seq) got(v, my);
    } catch (e) { if (my === dlg.seq) failed(e); }
  }
  function got(v, my) {
    if (v.root) strip.root = v.root;
    if (typeof v.path === 'string' && v.path !== dlg.path) dlg.path = v.path;   // show the folder the server asked for
    if (v.state === 'error' && dlg.fallback === '' && dlg.path) {       // the folder in force is gone: start at the root
      dlg.fallback = dlg.path;
      go('');
      return;
    }
    dlg.view = v;
    if (v.state === 'waiting') {
      if (Date.now() - dlg.since >= GIVE_UP_MS) dlg.timedOut = true;
      else dlg.timer = setTimeout(() => poll(my), POLL_MS);
    }
    draw();
    drawStrip();
    if (v.state === 'ready' && dlg.grab) {          // a folder opened: focus its first row (or the one just left)
      const list = rows();
      dlg.grab = false;
      (list.find((b) => b.dataset.dir === dlg.focus) || list[0] || $('fb-use'))?.focus();
    }
  }
  function failed(e) {
    dlg.view = Object.assign({}, dlg.view, { state: 'failed', message: e.message });
    draw();
  }

  // a message in the list's place: text, an optional button
  const say = (cls, html, btn) => '<div class="fb-msg ' + cls + '"><p>' + html + '</p>' + (btn || '') + '</div>';
  const again = (text) => '<button type="button" class="sm" data-act="retry">' + ICON.refresh + '<span>' + (text || 'Try again') + '</span></button>';

  function listHTML(v) {
    const L = v.listing || {}, where = esc(full(strip.root, dlg.path));
    const ver = v.version ? 'radio.lua ' + esc(v.version) : 'an older radio.lua';
    if (v.state === 'failed') return say('bad', 'The server did not answer: ' + esc(v.message) + '.', again());
    if (v.state === 'old_core') {
      return say('wait', '<b>This station\'s Core runs ' + ver + '.</b> The folder browser needs radio.lua 2.7.0 or later on the Core. ' +
        'Until then, type the folder in <a href="/settings">Settings</a> → Library.');
    }
    if (v.state === 'offline') {
      return say('wait', '<b>The Core is offline.</b> ' + esc(v.station || strip.station) + ' has not synced for a while, so its folders ' +
        'cannot be listed. Try again once it is connected.', again());
    }
    if (v.state === 'waiting' && dlg.timedOut) {
      return say('wait', '<b>No answer from the Core in 25 seconds.</b> It may be busy or restarting, or run a radio.lua older than 2.7.0 ' +
        '(this one: ' + (v.version ? esc(v.version) : 'not known') + ').', again());
    }
    if (v.state === 'waiting') {
      return '<div class="fb-msg wait-spin"><span class="fb-spin" aria-hidden="true"></span><span>Asking the Core for ' + where + '…' +
        (Date.now() - dlg.since > 6000 ? '<br><span class="dim small">The Core answers within its next sync or two.</span>' : '') + '</span></div>';
    }
    if (v.state === 'error') {
      return say('bad', '<b>The Core could not list ' + where + '.</b> ' + esc(L.error || ''),
        dlg.path ? '<button type="button" class="sm" data-act="up">' + ICON.up + '<span>Go up</span></button>' : again());
    }
    const folders = Array.isArray(L.folders) ? L.folders : [], files = Array.isArray(L.files) ? L.files : [];
    const skipped = R.num(L.skipped) > 0 ? plural(L.skipped, 'file', 'files') + ' with unreadable names not shown.' : '';
    if (!folders.length && !files.length) {
      return say('empty', !(R.num(L.audio) > 0) ? 'This folder is empty: no subfolders and no audio files.' + (skipped ? ' ' + skipped : '')
        : plural(L.audio, 'audio file is', 'audio files are') + ' here, but their names could not be shown.' + (skipped ? ' ' + skipped : ''));
    }
    return '<ul class="fb-list">' +
      folders.map((n) => n.trim() !== n      // folder settings are trimmed: such a name cannot be one
        ? '<li class="fb-row dir-off dim" title="Folder settings cannot hold a name that starts or ends with a space">' + ICON.folder +
          '<span class="fb-nm">' + esc(n) + '</span></li>'
        : '<li><button type="button" class="fb-row dir" data-dir="' + esc(n) + '" title="Open ' +
        esc(n) + '">' + ICON.folder + '<span class="fb-nm">' + esc(n) + '</span>' + ICON.open + '</button></li>').join('') +
      (L.more_folders ? '<li class="fb-more">More folders here: showing the first ' + folders.length + '.</li>' : '') +
      (files.length && folders.length ? '<li class="fb-div">Audio files in this folder</li>' : '') +
      files.map((f) => '<li class="fb-row file">' + ICON.file + '<span class="fb-nm">' + esc(f.name) + '</span><span class="fb-sz">' +
        esc(size(f.size)) + '</span></li>').join('') +
      (L.more_files || R.num(L.audio) > files.length ? '<li class="fb-more">Showing the first ' + files.length + ' of ' + R.num(L.audio) +
        ' audio files.</li>' : '') + (skipped ? '<li class="fb-more">' + skipped + '</li>' : '') + '</ul>';
  }

  function counts(v) {
    const L = v.listing;
    if (v.state !== 'ready' || !L) return '';
    const nf = (L.folders || []).length, na = R.num(L.audio) || 0;
    return plural(nf, 'folder', 'folders') + (L.more_folders ? '+' : '') + ' · ' + plural(na, 'audio file', 'audio files') +
      (na > (L.files || []).length ? ', showing the first ' + (L.files || []).length : '');
  }

  function draw() {
    const v = dlg.view || {}, ready = v.state === 'ready', here = dlg.path, cur = (v.current || {})[KEY];
    const inForce = cur != null ? cur : strip.inForce;
    R.setHTML($('fb-crumbs'), crumbs(strip.root, here, true));
    $('fb-up').disabled = !here;
    $('fb-note').hidden = !dlg.fallback;
    if (dlg.fallback) $('fb-note').textContent = full(strip.root, dlg.fallback) + ' (the folder in force) could not be listed: showing ' + strip.root + '.';
    R.setHTML(body, listHTML(v));
    $('fb-count').textContent = counts(v);
    const audio = ready && v.listing ? R.num(v.listing.audio) || 0 : null, inUse = !!here && here === inForce;
    R.setHTML($('fb-sel'), '<span class="fb-lbl">Selected</span><span class="mono fb-selpath" title="' + esc(full(strip.root, here)) + '">' +
      esc(full(strip.root, here)) + '</span>' + (inUse ? ' <span class="tag ok">in use</span>' : '') +
      (audio != null ? ' <span class="dim small">' + plural(audio, 'audio file', 'audio files') + '</span>' : ''));
    // the root itself cannot be the folder ('' is no folder: refused for music, none for imaging / ads)
    $('fb-use').disabled = !ready || !here || inUse;
    $('fb-use').title = !here ? 'Open a folder inside ' + strip.root + ' first' : inUse ? 'This is the ' + WHAT.toLowerCase() + ' folder already'
      : ready ? 'Play the ' + WHAT.toLowerCase() + ' from ' + full(strip.root, here) : 'Wait for the folder to be listed';
    $('fb-none').disabled = inForce === '';
    drawConfirm();
  }

  // the step before saving: what changes, in plain words
  function drawConfirm() {
    const c = dlg.confirm;
    $('fb-confirm').hidden = !c;
    $('fb-foot').hidden = !!c;
    if (!c) return;
    const v = dlg.view || {}, audio = c.path && v.listing ? R.num(v.listing.audio) || 0 : null, to = esc(full(strip.root, c.path));
    const old = strip.inForce ? ' from the old folder (' + esc(full(strip.root, strip.inForce)) + ')' : '';
    const NOUN = { music: 'songs', imaging: 'bumpers and station IDs', ad: 'advertisements' }[kind];
    const text = !c.path ? (kind === 'ad' ? 'No advertisements folder: ' + esc(strip.station) + ' plays no advertisements.'
      : 'No imaging folder: ' + esc(strip.station) + ' plays no bumpers or station IDs.')
      : WHAT + ' will come from <b class="mono">' + to + '</b> (' + plural(audio, 'audio file', 'audio files') + ' directly in it). ' +
        'The library is scanned again; ' + NOUN + old + ' leave the rotation.';
    R.setHTML($('fb-confirm-text'), text + (c.path && audio === 0 ? '<span class="fb-warn">This folder has no audio files directly in it: ' +
      'there will be no ' + NOUN + ' to play.</span>' : ''));
    $('fb-yes').textContent = c.path ? 'Yes, use this folder' : 'Yes, no folder';
    $('fb-yes').focus();
  }

  async function save() {
    const c = dlg.confirm, yes = $('fb-yes');
    yes.disabled = true;
    try {
      const r = await R.post('/api/v1/settings', { scope: 'station', station: strip.station, settings: { [KEY]: c.path } });
      R.toast(r.changed && r.changed.length ? WHAT + ' folder for ' + r.station + ': ' + (c.path ? full(strip.root, c.path) : 'none') +
        '. The Core scans it within seconds.' : 'Nothing changed.', 'ok');
      close();
      await loadStrip();
      R.refresh();                                  // the list reloads by itself once the Core uploads its new scan
    } catch (e) { R.toast('Not saved: ' + e.message, 'bad'); } finally { yes.disabled = false; }
  }

  // keyboard: arrows / Home / End move between folders, Enter opens (a button), Backspace goes up, Esc closes
  function rows() { return [...body.querySelectorAll('.fb-row.dir')]; }
  el.addEventListener('keydown', (e) => {
    if (dlg.confirm || /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
    const list = rows(), i = list.indexOf(document.activeElement);
    let to = null;
    if ((e.key === 'Backspace' || (e.key === 'ArrowUp' && e.altKey)) && dlg.path) { e.preventDefault(); up(); return; }
    if (e.key === 'ArrowDown') to = list[Math.min(list.length - 1, i + 1)];
    else if (e.key === 'ArrowUp' && !e.altKey) to = i <= 0 ? null : list[i - 1];
    else if (e.key === 'Home') to = list[0];
    else if (e.key === 'End') to = list[list.length - 1];
    else return;
    e.preventDefault();
    if (to) to.focus();
    else if (e.key === 'ArrowUp') $('fb-up').disabled ? $('fb-refresh').focus() : $('fb-up').focus();
  });
  el.addEventListener('cancel', (e) => {             // Esc: out of the confirmation first, then closes
    if (dlg.confirm) { e.preventDefault(); dlg.confirm = null; drawConfirm(); $('fb-use').focus(); return; }
    stopPoll();
    dlg.seq++;
  });
  el.addEventListener('click', (e) => {
    if (e.target === el) { close(); return; }       // a click on the backdrop
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    const quick = Date.now() - dlg.navAt < NAV_GAP_MS;   // the second click of a double-click lands on the new list
    if (b.dataset.dir != null) { if (!quick) nav(dlg.path + b.dataset.dir + '/'); }
    else if (b.dataset.go != null) nav(b.dataset.go);
    else if (b.dataset.act === 'up') up();
    else if (b.dataset.act === 'retry') nav(dlg.path, true);
  });
  body.addEventListener('focusin', (e) => {           // the folder under the cursor: the selected row
    body.querySelectorAll('.fb-row.sel').forEach((x) => x.classList.remove('sel'));
    if (e.target.classList.contains('dir')) e.target.classList.add('sel');
  });
  // the operator's own moves (the fallback note goes); up: back to the parent, its row focused
  function nav(path, refresh) { dlg.fallback = null; dlg.focus = ''; go(path, refresh); }
  function up() {
    const p = parts(dlg.path), child = p.pop();
    nav(p.length ? p.join('/') + '/' : '');
    dlg.focus = child;
  }
  [['fb-up', 'up'], ['fb-refresh', 'refresh'], ['fb-x', 'close']].forEach(([id, icon]) => $(id).insertAdjacentHTML('afterbegin', ICON[icon]));
  $('fb-up').addEventListener('click', up);
  $('fb-refresh').addEventListener('click', () => nav(dlg.path, true));
  $('fb-x').addEventListener('click', close);
  $('fb-cancel').addEventListener('click', close);
  $('fb-use').addEventListener('click', () => { dlg.confirm = { path: dlg.path }; drawConfirm(); });
  $('fb-none').addEventListener('click', () => { dlg.confirm = { path: '' }; drawConfirm(); });
  $('fb-back').addEventListener('click', () => { dlg.confirm = null; drawConfirm(); $('fb-use').focus(); });
  $('fb-yes').addEventListener('click', save);
  $('lib-folder').addEventListener('click', (e) => { if (e.target.closest('#btn-folder')) open(); });
  el.addEventListener('close', stopPoll);

  loadStrip();
})();
