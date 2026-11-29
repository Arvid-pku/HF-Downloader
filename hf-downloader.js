// ==UserScript==
// @name         Hugging Face Batch Downloader
// @namespace    https://github.com/Arvid-pku/HF-Downloader
// @version      2.0.0
// @description  Select files and folders in a Hugging Face model, dataset or Space repository, then download them in one go or copy huggingface-cli, wget or curl commands.
// @author       Xunjian Yin
// @homepageURL  https://github.com/Arvid-pku/HF-Downloader
// @supportURL   https://github.com/Arvid-pku/HF-Downloader/issues
// @match        https://huggingface.co/*
// @match        https://hf-mirror.com/*
// @grant        none
// @noframes
// @run-at       document-idle
// ==/UserScript==

// The script runs on every page of the two sites because Hugging Face moves
// between pages without a full reload; the control only appears on
// repository file pages (/tree/ and /blob/).
(function () {
    'use strict';

    const HOST_TAG = 'hf-batch-downloader';
    if (window.top !== window.self) return;      // not inside frames
    if (document.querySelector(HOST_TAG)) return; // already running (script injected twice)

    const RENDER_LIMIT = 1000;      // rows drawn in the list; selection still covers all matches
    const MAX_LIST_PAGES = 20;      // tree API pages (1000 entries each) fetched per listing
    const DOWNLOAD_GAP_MS = 700;    // pause between starting two browser downloads

    // ---------------------------------------------------------------- helpers

    function safeDecode(s) {
        try { return decodeURIComponent(s); } catch (e) { return s; }
    }

    const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

    /** Parse the current URL into a repository context, or null if this is not a file page. */
    function parseContext(loc) {
        const parts = loc.pathname.split('/').filter(Boolean);
        let type = 'model';
        let i = 0;
        if (parts[0] === 'datasets') { type = 'dataset'; i = 1; }
        else if (parts[0] === 'spaces') { type = 'space'; i = 1; }
        if (parts.length < i + 4) return null;
        const mode = parts[i + 2];
        if (mode !== 'tree' && mode !== 'blob') return null;
        const repo = parts[i] + '/' + parts[i + 1];
        let rev = safeDecode(parts[i + 3]);
        let rest = parts.slice(i + 4);
        // Pull-request and conversion refs may appear unencoded: /tree/refs/pr/1/...
        if (rev === 'refs' && rest.length >= 2 && (rest[0] === 'pr' || rest[0] === 'convert')) {
            rev = 'refs/' + rest[0] + '/' + rest[1];
            rest = rest.slice(2);
        }
        const path = rest.map(safeDecode).join('/');
        const folder = mode === 'blob' ? path.split('/').slice(0, -1).join('/') : path;
        return {
            origin: loc.origin, type, repo, rev, mode, folder,
            focusFile: mode === 'blob' ? path : '',
            prefix: type === 'model' ? '' : type + 's/',
            key: [type, repo, rev, folder, mode === 'blob' ? path : ''].join('\n'),
        };
    }

    const apiBase = (ctx) => `${ctx.origin}/api/${ctx.type}s/${ctx.repo}`;
    const resolveUrl = (ctx, path) =>
        `${ctx.origin}/${ctx.prefix}${ctx.repo}/resolve/${encodeURIComponent(ctx.rev)}/${encPath(path)}`;

    class HttpError extends Error {
        constructor(status, code, message) { super(message); this.status = status; this.code = code; }
    }

    function describeHttp(status, code, what) {
        if (status === 429) return `Hugging Face is limiting requests (HTTP 429). Wait a minute, then choose Retry.`;
        if (code === 'GatedRepo' || ((status === 401 || status === 403) && code !== 'RepoNotFound'))
            return `Access denied (HTTP ${status}). This repository is gated or private: log in and accept its conditions on the repository page, then choose Retry.`;
        if (status === 401 || status === 404) return `${what} was not found, or it is private and you are not logged in (HTTP ${status}).`;
        return `${what} failed with HTTP ${status}.`;
    }

    async function getJson(url) {
        const res = await fetch(url, { credentials: 'same-origin' });
        if (!res.ok) {
            const code = res.headers.get('x-error-code') || '';
            throw new HttpError(res.status, code, describeHttp(res.status, code, 'Listing the files'));
        }
        return { data: await res.json(), next: nextLink(res.headers.get('link')) };
    }

    function nextLink(header) {
        const m = header && header.match(/<([^>]+)>\s*;\s*rel="next"/);
        return m ? m[1] : null;
    }

    /** List a folder through the tree API, following cursor pagination. */
    async function listTree(ctx, folder, recursive) {
        let url = `${apiBase(ctx)}/tree/${encodeURIComponent(ctx.rev)}${folder ? '/' + encPath(folder) : ''}` +
            `?expand=false${recursive ? '&recursive=true' : ''}`;
        const entries = [];
        let pages = 0;
        while (url && pages < MAX_LIST_PAGES) {
            const { data, next } = await getJson(url);
            for (const e of data) entries.push({ path: e.path, type: e.type === 'directory' ? 'dir' : 'file', size: e.size || 0 });
            url = next;
            pages++;
        }
        return { entries, truncated: Boolean(url) };
    }

    // Decimal units, three significant digits: the format Hugging Face shows.
    function formatSize(n) {
        if (n < 1000) return `${n} Bytes`;
        const units = ['kB', 'MB', 'GB', 'TB', 'PB'];
        let v = n / 1000;
        let u = 0;
        while (v >= 999.5 && u < units.length - 1) { v /= 1000; u++; }
        return `${parseFloat(v.toPrecision(3))} ${units[u]}`;
    }

    /**
     * Build a matcher from the filter box. Comma- or space-separated patterns;
     * a pattern with * ? or [ is a glob (** crosses folders), anything else is
     * a case-insensitive substring. A pattern without "/" is matched against
     * the file name only.
     */
    function makeMatcher(text) {
        const pats = text.split(/[,\s]+/).filter(Boolean);
        if (!pats.length) return () => true;
        const tests = pats.map((p) => {
            const onName = !p.includes('/');
            if (!/[*?[]/.test(p)) {
                const low = p.toLowerCase();
                return (rel, name) => (onName ? name : rel).toLowerCase().includes(low);
            }
            let re = '';
            for (let k = 0; k < p.length; k++) {
                const c = p[k];
                if (c === '*' && p[k + 1] === '*') { re += '.*'; k++; if (p[k + 1] === '/') k++; }
                else if (c === '*') re += '[^/]*';
                else if (c === '?') re += '[^/]';
                else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
            }
            const rx = new RegExp('^' + re + '$', 'i');
            return (rel, name) => rx.test(onName ? name : rel);
        });
        return (rel, name) => tests.some((t) => t(rel, name));
    }

    // ------------------------------------------------------------ commands

    const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
    // Escape fnmatch special characters so a file name matches only itself.
    const fnEscape = (s) => s.replace(/[[\]*?]/g, (c) => `[${c}]`);

    function buildCommands(ctx, files, wholeDirs, needsToken, tool) {
        const name = ctx.repo.split('/')[1];
        const lines = [];
        if (tool === 'hf') {
            if (needsToken) lines.push('# Gated or private repository: run `huggingface-cli login` first or export HF_TOKEN.');
            let cmd = `huggingface-cli download ${ctx.repo}`;
            if (wholeDirs.length) {
                const inc = wholeDirs.map((d) => shq(fnEscape(d) + '/*'))
                    .concat(files.filter((f) => !wholeDirs.some((d) => f.path.startsWith(d + '/'))).map((f) => shq(fnEscape(f.path))));
                cmd += ' --include ' + inc.join(' ');
            } else {
                cmd += ' ' + files.map((f) => shq(f.path)).join(' ');
            }
            if (ctx.type !== 'model') cmd += ` --repo-type ${ctx.type}`;
            if (ctx.rev !== 'main') cmd += ` --revision ${shq(ctx.rev)}`;
            cmd += ` --local-dir ${shq(name)}`;
            lines.push(cmd);
            return lines.join('\n');
        }
        if (needsToken) lines.push('# Gated or private repository: export HF_TOKEN=<your token> first.');
        if (tool === 'wget') {
            const dirs = [...new Set(files.map((f) => (name + '/' + f.path).split('/').slice(0, -1).join('/')))];
            lines.push('mkdir -p ' + dirs.map(shq).join(' '));
            const auth = needsToken ? ' --header="Authorization: Bearer $HF_TOKEN"' : '';
            for (const f of files) lines.push(`wget -c${auth} -O ${shq(name + '/' + f.path)} ${shq(resolveUrl(ctx, f.path))}`);
        } else {
            const auth = needsToken ? ' -H "Authorization: Bearer $HF_TOKEN"' : '';
            for (const f of files) lines.push(`curl -L --fail -C - --create-dirs${auth} -o ${shq(name + '/' + f.path)} ${shq(resolveUrl(ctx, f.path))}`);
        }
        return lines.join('\n');
    }

    // ------------------------------------------------------------------ UI

    const STYLES = `
:host { all: initial; }
* { box-sizing: border-box; }
.root {
  --bg: #ffffff; --bg2: #f9fafb; --line: #e5e7eb; --ink: #111827; --muted: #6b7280;
  --btn: #111827; --btn-ink: #ffffff; --hover: #f3f4f6; --bar: #ffd21e; --bad: #b91c1c; --bad-bg: #fef2f2;
  --focus: #2563eb;
  font: 15px/1.4 "Source Sans Pro", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  color: var(--ink);
}
.root.dark {
  --bg: #0b0f19; --bg2: #111827; --line: #1f2937; --ink: #e5e7eb; --muted: #9ca3af;
  --btn: #f3f4f6; --btn-ink: #0b0f19; --hover: #1f2937; --bad: #fca5a5; --bad-bg: #2a1215;
  --focus: #60a5fa; color-scheme: dark;
}
button, input, select, textarea { font: inherit; color: inherit; }
button { cursor: pointer; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.mono { font-family: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }

.launcher {
  position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
  display: flex; align-items: stretch; background: var(--bg); color: var(--ink);
  border: 1px solid var(--line); border-radius: 999px; box-shadow: 0 2px 8px rgba(0,0,0,.12);
}
.launcher button { background: none; border: 0; padding: 8px 14px; border-radius: 999px; }
.launcher .open { font-weight: 600; display: flex; gap: 8px; align-items: center; }
.launcher .open svg { width: 16px; height: 16px; }
.launcher .dismiss { padding: 8px 12px 8px 8px; color: var(--muted); }
.launcher button:hover { background: var(--hover); }

.panel {
  position: fixed; z-index: 2147483001; right: 16px; top: 72px; bottom: 16px;
  width: min(440px, calc(100vw - 32px)); display: flex; flex-direction: column;
  background: var(--bg); border: 1px solid var(--line); border-radius: 10px;
  box-shadow: 0 8px 30px rgba(0,0,0,.18); overflow: hidden;
}
header { padding: 12px 14px 10px; border-bottom: 1px solid var(--line); display: flex; gap: 8px; align-items: flex-start; }
header .title { flex: 1; min-width: 0; }
h2 { font-size: 17px; margin: 0; font-weight: 600; }
.where { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; margin-top: 2px; }
.icon-btn { background: none; border: 1px solid transparent; border-radius: 6px; width: 32px; height: 32px; display: grid; place-items: center; color: var(--muted); flex: none; }
.icon-btn:hover { background: var(--hover); color: var(--ink); }

.tools { padding: 10px 14px; display: grid; gap: 8px; border-bottom: 1px solid var(--line); }
.tools input[type=search] { width: 100%; padding: 6px 10px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.row label { display: flex; gap: 6px; align-items: center; color: var(--muted); font-size: 14px; }
.spacer { flex: 1; }
.btn { padding: 5px 12px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); font-size: 14px; }
.btn:hover:not(:disabled) { background: var(--hover); }
.btn.primary { background: var(--btn); color: var(--btn-ink); border-color: var(--btn); font-weight: 600; }
.btn.primary:hover:not(:disabled) { opacity: .88; background: var(--btn); }
.btn:disabled { opacity: .45; cursor: default; }

.list { flex: 1; overflow: auto; overscroll-behavior: contain; }
.item { display: flex; gap: 10px; align-items: center; padding: 6px 14px; border-bottom: 1px solid var(--line); cursor: pointer; }
.item:hover { background: var(--hover); }
.item input { margin: 0; flex: none; width: 15px; height: 15px; accent-color: var(--btn); }
.item .name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.item.dir .name { font-weight: 600; }
.item .size { color: var(--muted); white-space: nowrap; text-align: right; }
.item.focus { background: var(--bg2); }
.note { padding: 12px 14px; color: var(--muted); font-size: 14px; }
.note.error { color: var(--bad); background: var(--bad-bg); }

footer { border-top: 1px solid var(--line); padding: 10px 14px 12px; display: grid; gap: 8px; background: var(--bg2); }
.summary { font-size: 14px; }
.progress { height: 6px; border-radius: 3px; background: var(--line); overflow: hidden; }
.progress > div { height: 100%; width: 0; background: var(--bar); transition: width .2s; }
.status { font-size: 14px; }
.status.error { color: var(--bad); }
.fails { margin: 0; padding: 0 0 0 18px; font-size: 13px; color: var(--bad); max-height: 96px; overflow: auto; }
textarea { width: 100%; height: 132px; resize: vertical; padding: 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); white-space: pre; }
select { padding: 4px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); }
[hidden] { display: none !important; }

@media (max-width: 600px) {
  .launcher { right: 12px; bottom: 12px; }
  .panel { left: 8px; right: 8px; top: auto; bottom: 8px; width: auto; height: min(82vh, 640px); }
}
@media (prefers-reduced-motion: reduce) { .progress > div { transition: none; } }
`;

    const ICON_DOWNLOAD = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M8 2v8m0 0L4.5 6.5M8 10l3.5-3.5M2.5 12.5v1h11v-1"/></svg>';
    const ICON_CLOSE = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M3.5 3.5l9 9m0-9l-9 9"/></svg>';

    function el(tag, attrs, children) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (k === 'text') node.textContent = v;
            else if (k === 'html') node.innerHTML = v; // only used with the constant icons above
            else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
            else if (v === true) node.setAttribute(k, '');
            else if (v !== false && v != null) node.setAttribute(k, v);
        }
        for (const c of children || []) if (c) node.append(c);
        return node;
    }

    // ---------------------------------------------------------------- state

    let ctx = null;
    let host = null;
    let shadow = null;
    let rootEl = null;
    let panel = null;
    let launcherOpen = null;
    let timer = 0;
    let themeObserver = null;
    let lastHref = '';
    let state = null;       // per-folder state, reset when the folder changes
    let repoInfo = null;    // {key, needsToken}

    function freshState() {
        return {
            entries: null, truncated: false, error: null, loading: false,
            recursive: false, filter: '', selected: new Set(),
            dirs: new Map(),  // dir path -> {files, truncated} | {loading} | {error}
            queue: null, mode: 'download', tool: 'hf',
        };
    }

    // ------------------------------------------------------------ lifecycle

    function mount() {
        if (host) { if (!host.isConnected) document.body.append(host); return; }
        host = document.createElement(HOST_TAG);
        shadow = host.attachShadow({ mode: 'open' });
        shadow.append(el('style', { text: STYLES }));
        rootEl = el('div', { class: 'root' });
        launcherOpen = el('button', {
            class: 'open', type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
            html: ICON_DOWNLOAD, onclick: () => (panel ? closePanel() : openPanel()),
        });
        launcherOpen.append(el('span', { text: 'Batch download' }));
        const dismiss = el('button', {
            class: 'dismiss', type: 'button', title: 'Hide until the page is reloaded',
            'aria-label': 'Hide the batch downloader until the page is reloaded', html: ICON_CLOSE, onclick: destroy,
        });
        rootEl.append(el('div', { class: 'launcher' }, [launcherOpen, dismiss]));
        shadow.append(rootEl);
        applyTheme();
        document.body.append(host);
    }

    function unmount() {
        if (state && state.queue) state.queue.cancelled = true;
        closePanel(false);
        if (host) host.remove();
    }

    /** Remove everything the script added and stop watching the page. */
    function destroy() {
        if (state && state.queue) state.queue.cancelled = true;
        closePanel(false);
        if (host) host.remove();
        host = shadow = rootEl = launcherOpen = null;
        clearInterval(timer);
        window.removeEventListener('popstate', onLocation);
        if (themeObserver) themeObserver.disconnect();
        themeObserver = null;
    }

    function applyTheme() {
        if (rootEl) rootEl.classList.toggle('dark', document.documentElement.classList.contains('dark'));
    }

    function onLocation() {
        if (location.href === lastHref) return;
        lastHref = location.href;
        const next = parseContext(location);
        if (!next) { ctx = null; unmount(); return; }
        const changed = !ctx || ctx.key !== next.key;
        ctx = next;
        mount();
        if (changed) {
            if (state && state.queue) state.queue.cancelled = true;
            state = freshState();
            if (panel) { renderPanel(); load(); }
        }
    }

    function tick() {
        onLocation();
        if (host && ctx && !host.isConnected) document.body.append(host); // page re-rendered its body
    }

    // ---------------------------------------------------------------- panel

    function openPanel() {
        if (!ctx) return;
        renderPanel();
        launcherOpen.setAttribute('aria-expanded', 'true');
        if (!state.entries && !state.loading) load();
        const f = panel.querySelector('input[type=search]');
        if (f) f.focus();
    }

    function closePanel(restoreFocus = true) {
        if (!panel) return;
        panel.remove(); // a running download queue keeps going; reopening shows its progress
        panel = null;
        if (launcherOpen) {
            launcherOpen.setAttribute('aria-expanded', 'false');
            if (restoreFocus) launcherOpen.focus();
        }
    }

    async function load() {
        const s = state;
        s.loading = true; s.error = null; s.entries = null;
        renderList();
        try {
            const res = await listTree(ctx, ctx.folder, s.recursive);
            if (s !== state) return;
            s.entries = res.entries.filter((e) => !s.recursive || e.type === 'file');
            s.truncated = res.truncated;
            if (ctx.focusFile && !s.recursive) s.selected.add(ctx.focusFile);
        } catch (e) {
            if (s !== state) return;
            s.error = e.message || String(e);
        }
        s.loading = false;
        renderList();
        if (ctx.focusFile && panel) {
            const row = panel.querySelector('.item.focus');
            if (row) row.scrollIntoView({ block: 'nearest' });
        }
        ensureRepoInfo();
    }

    async function ensureRepoInfo() {
        const key = ctx.type + '/' + ctx.repo;
        if (repoInfo && repoInfo.key === key) return;
        repoInfo = { key, needsToken: false };
        try {
            const fields = ctx.type === 'space' ? 'expand%5B%5D=private' : 'expand%5B%5D=gated&expand%5B%5D=private'; // Spaces cannot be gated
            const { data } = await getJson(`${apiBase(ctx)}?${fields}`);
            repoInfo.needsToken = Boolean(data.gated || data.private);
            if (state && state.mode === 'commands') renderFooter();
        } catch (e) { /* commands then omit the token hint */ }
    }

    function relName(path) {
        return ctx.folder && path.startsWith(ctx.folder + '/') ? path.slice(ctx.folder.length + 1) : path;
    }

    function visibleEntries() {
        if (!state.entries) return [];
        const m = makeMatcher(state.filter);
        return state.entries.filter((e) => { const rel = relName(e.path); return m(rel, rel.split('/').pop()); });
    }

    function renderPanel() {
        if (panel) panel.remove();
        const where = [ctx.repo, ctx.rev !== 'main' ? `revision ${ctx.rev}` : '', ctx.folder ? `folder ${ctx.folder}` : 'root folder']
            .filter(Boolean).join(', ');
        panel = el('section', { class: 'panel', role: 'dialog', 'aria-labelledby': 'hfbd-title', onkeydown: onPanelKey });
        const header = el('header', {}, [
            el('div', { class: 'title' }, [el('h2', { id: 'hfbd-title', text: 'Batch download' }), el('div', { class: 'where', text: where })]),
            el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', html: ICON_CLOSE, onclick: () => closePanel() }),
        ]);
        const filter = el('input', {
            type: 'search', placeholder: 'Filter, e.g. *.safetensors or config', 'aria-label': 'Filter files',
            value: state.filter, oninput: (ev) => { state.filter = ev.target.value; renderList(); },
        });
        const recursive = el('input', {
            type: 'checkbox', checked: state.recursive,
            onchange: (ev) => { state.recursive = ev.target.checked; state.selected.clear(); load(); },
        });
        const tools = el('div', { class: 'tools' }, [
            filter,
            el('div', { class: 'row' }, [
                el('label', {}, [recursive, document.createTextNode('Include subfolders')]),
                el('span', { class: 'spacer' }),
                el('button', { class: 'btn', type: 'button', text: 'Select shown', onclick: selectShown }),
                el('button', { class: 'btn', type: 'button', text: 'Clear', onclick: () => { state.selected.clear(); renderList(); } }),
            ]),
        ]);
        panel.append(header, tools, el('div', { class: 'list', role: 'group', 'aria-label': 'Files' }), el('footer'));
        rootEl.append(panel);
        renderList();
    }

    function onPanelKey(ev) {
        if (ev.key === 'Escape') { ev.stopPropagation(); closePanel(); }
    }

    function selectShown() {
        for (const e of visibleEntries()) { state.selected.add(e.path); if (e.type === 'dir') fetchDir(e.path); }
        renderList();
    }

    function toggle(entry, on) {
        if (on) { state.selected.add(entry.path); if (entry.type === 'dir') fetchDir(entry.path); }
        else state.selected.delete(entry.path);
        renderFooter();
    }

    async function fetchDir(path) {
        const s = state;
        if (s.dirs.has(path)) return;
        s.dirs.set(path, { loading: true });
        let info;
        try {
            const res = await listTree(ctx, path, true);
            info = { files: res.entries.filter((e) => e.type === 'file'), truncated: res.truncated };
        } catch (e) {
            info = { error: e.message || String(e) };
        }
        if (s !== state) return;
        s.dirs.set(path, info);
        // Update the one row in place so keyboard focus in the list is kept.
        const size = panel && panel.querySelector(`.item[data-path="${CSS.escape(path)}"] .size`);
        if (size) size.textContent = dirLabel(path);
        renderFooter();
    }

    function dirLabel(path) {
        const d = state.dirs.get(path);
        if (!d) return '';
        if (d.loading) return 'counting';
        if (d.error) return 'error';
        const size = d.files.reduce((a, f) => a + f.size, 0);
        return `${d.files.length}${d.truncated ? '+' : ''} files, ${formatSize(size)}`;
    }

    function renderList() {
        if (!panel) return;
        const list = panel.querySelector('.list');
        list.textContent = '';
        if (state.loading) list.append(el('div', { class: 'note', role: 'status', text: 'Loading the file list…' }));
        else if (state.error) {
            list.append(el('div', { class: 'note error', role: 'alert' }, [
                document.createTextNode(state.error + ' '),
                el('button', { class: 'btn', type: 'button', text: 'Retry', onclick: load }),
            ]));
        } else if (state.entries) {
            const shown = visibleEntries();
            if (!shown.length) list.append(el('div', { class: 'note', text: state.entries.length ? 'No file matches the filter.' : 'This folder is empty.' }));
            for (const e of shown.slice(0, RENDER_LIMIT)) {
                const rel = relName(e.path);
                const box = el('input', { type: 'checkbox', checked: state.selected.has(e.path), onchange: (ev) => toggle(e, ev.target.checked) });
                const label = el('label', {
                    class: 'item ' + e.type + (e.path === ctx.focusFile ? ' focus' : ''),
                    'data-path': e.path, 'data-size': e.type === 'file' ? String(e.size) : '',
                }, [
                    box,
                    el('span', { class: 'name', text: e.type === 'dir' ? rel + '/' : rel }),
                    el('span', { class: 'size mono', text: e.type === 'dir' ? dirLabel(e.path) : formatSize(e.size) }),
                ]);
                list.append(label);
            }
            if (shown.length > RENDER_LIMIT)
                list.append(el('div', { class: 'note', text: `Showing ${RENDER_LIMIT} of ${shown.length} entries. Use the filter to narrow the list; "Select shown" covers all ${shown.length}.` }));
            if (state.truncated)
                list.append(el('div', { class: 'note', text: 'This folder is very large and the list is incomplete. Use the copy commands option with a folder pattern instead.' }));
        }
        renderFooter();
    }

    /** Selected files with folders expanded; null while a folder is still being counted. */
    function resolvedSelection() {
        const out = new Map();
        const wholeDirs = [];
        let pending = false;
        let errors = [];
        for (const e of state.entries || []) {
            if (!state.selected.has(e.path)) continue;
            if (e.type === 'file') out.set(e.path, e);
            else {
                const d = state.dirs.get(e.path);
                if (!d || d.loading) pending = true;
                else if (d.error) errors.push(`${e.path}/: ${d.error}`);
                else { wholeDirs.push(e.path); for (const f of d.files) out.set(f.path, f); }
            }
        }
        return { files: [...out.values()], wholeDirs, pending, errors };
    }

    function renderFooter() {
        if (!panel) return;
        const foot = panel.querySelector('footer');
        // The footer is rebuilt on every change; remember which control had focus.
        const active = shadow.activeElement;
        const focusKey = active && foot.contains(active) ? active.getAttribute('data-k') : null;
        foot.textContent = '';
        renderFooterContent(foot);
        if (focusKey) {
            const again = foot.querySelector(`[data-k="${focusKey}"]`) || foot.querySelector('[data-k=action]');
            if (again && !again.disabled) again.focus();
        }
    }

    function renderFooterContent(foot) {
        const sel = resolvedSelection();
        const total = sel.files.reduce((a, f) => a + f.size, 0);
        foot.append(el('div', { class: 'summary', role: 'status', 'aria-live': 'polite', text:
            sel.pending ? 'Counting files in the selected folders…'
                : `${sel.files.length} ${sel.files.length === 1 ? 'file' : 'files'} selected, ${formatSize(total)}` }));
        if (sel.errors.length) foot.append(el('div', { class: 'status error', text: sel.errors.join(' ') }));

        const q = state.queue;
        const busy = q && q.running;
        const modeSel = el('select', { 'data-k': 'mode', 'aria-label': 'Action', onchange: (ev) => { state.mode = ev.target.value; renderFooter(); } }, [
            el('option', { value: 'download', text: 'Download in browser', selected: state.mode === 'download' }),
            el('option', { value: 'commands', text: 'Copy commands', selected: state.mode === 'commands' }),
        ]);
        const row = el('div', { class: 'row' }, [modeSel, el('span', { class: 'spacer' })]);
        const empty = sel.pending || !sel.files.length;

        if (state.mode === 'download') {
            if (busy) row.append(el('button', { class: 'btn', type: 'button', 'data-k': 'action', text: 'Stop', onclick: () => { q.cancelled = true; } }));
            else row.append(el('button', { class: 'btn primary', type: 'button', 'data-k': 'action', text: 'Download', disabled: empty, onclick: () => startQueue(sel.files) }));
            foot.append(row);
            if (q) renderQueue(foot, q);
        } else {
            const toolSel = el('select', { 'data-k': 'tool', 'aria-label': 'Command type', onchange: (ev) => { state.tool = ev.target.value; renderFooter(); } }, [
                el('option', { value: 'hf', text: 'huggingface-cli', selected: state.tool === 'hf' }),
                el('option', { value: 'wget', text: 'wget', selected: state.tool === 'wget' }),
                el('option', { value: 'curl', text: 'curl', selected: state.tool === 'curl' }),
            ]);
            const text = empty ? '' : buildCommands(ctx, sel.files, sel.wholeDirs, Boolean(repoInfo && repoInfo.needsToken), state.tool);
            const area = el('textarea', { class: 'mono', readonly: true, spellcheck: 'false', 'aria-label': 'Commands' });
            area.value = text;
            const copyBtn = el('button', { class: 'btn primary', type: 'button', 'data-k': 'action', text: 'Copy', disabled: !text, onclick: () => copy(area, copyBtn) });
            row.insertBefore(toolSel, row.children[1]);
            row.append(copyBtn);
            foot.append(row, area);
        }
    }

    async function copy(area, btn) {
        try { await navigator.clipboard.writeText(area.value); }
        catch (e) { area.select(); document.execCommand('copy'); }
        btn.textContent = 'Copied';
        setTimeout(() => { if (btn.isConnected) btn.textContent = 'Copy'; }, 1500);
    }

    // ------------------------------------------------------------- downloads

    function renderQueue(foot, q) {
        const started = q.items.filter((i) => i.status === 'started').length;
        const failed = q.items.filter((i) => i.status === 'failed');
        const bar = el('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(q.items.length), 'aria-valuenow': String(started) }, [el('div')]);
        bar.firstChild.style.width = (q.items.length ? (100 * started) / q.items.length : 0) + '%';
        foot.append(bar);
        let msg = `Started ${started} of ${q.items.length} downloads.`;
        if (!q.running) msg += q.cancelled ? ' Stopped.' : ' The browser shows their progress in its downloads list.';
        foot.append(el('div', { class: 'status', text: msg }));
        if (q.message) foot.append(el('div', { class: 'status error', role: 'alert', text: q.message }));
        if (failed.length) {
            foot.append(el('ul', { class: 'fails' }, failed.slice(0, 50).map((i) => el('li', { text: `${i.path}: ${i.error}` }))));
        }
        const left = q.items.filter((i) => i.status !== 'started').length;
        if (!q.running && left) {
            foot.append(el('div', { class: 'row' }, [el('button', {
                class: 'btn', type: 'button', 'data-k': 'retry', text: `Retry ${left} ${left === 1 ? 'file' : 'files'}`, onclick: () => runQueue(q),
            })]));
        }
    }

    function startQueue(files) {
        const q = { items: files.map((f) => ({ path: f.path, status: 'pending', error: '' })), running: false, cancelled: false, message: '' };
        state.queue = q;
        runQueue(q);
    }

    async function runQueue(q) {
        const s = state;
        q.running = true; q.cancelled = false; q.message = '';
        for (const it of q.items) if (it.status === 'failed') { it.status = 'pending'; it.error = ''; }
        renderFooter();
        let first = true;
        for (const it of q.items) {
            if (q.cancelled || s !== state) break;
            if (it.status !== 'pending') continue;
            if (!first) await new Promise((r) => setTimeout(r, DOWNLOAD_GAP_MS));
            first = false;
            if (q.cancelled || s !== state) break;
            const url = resolveUrl(ctx, it.path);
            let status = 0, code = '';
            try {
                // HEAD without following the CDN redirect: errors (gated, missing, rate limit)
                // come from huggingface.co itself, so the status is readable.
                const res = await fetch(url, { method: 'HEAD', redirect: 'manual', credentials: 'same-origin' });
                status = res.type === 'opaqueredirect' ? 302 : res.status;
                code = res.headers.get('x-error-code') || '';
            } catch (e) {
                it.status = 'failed'; it.error = 'Network error. Check the connection, then retry.';
                renderFooter();
                continue;
            }
            if (status >= 400) {
                it.status = 'failed';
                it.error = `HTTP ${status}`;
                if (status === 429 || status === 401 || status === 403) {
                    q.message = describeHttp(status, code, 'The download');
                    if (status === 429) { renderFooter(); break; } // do not keep hitting a rate limit
                }
                renderFooter();
                continue;
            }
            const a = el('a', { href: url + '?download=true', download: it.path.split('/').pop() });
            rootEl.append(a);
            a.click();
            a.remove();
            it.status = 'started';
            renderFooter();
        }
        q.running = false;
        if (s === state) renderFooter();
    }

    // ------------------------------------------------------------------ start

    function init() {
        if (!document.body) return;
        themeObserver = new MutationObserver(applyTheme);
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        window.addEventListener('popstate', onLocation);
        timer = setInterval(tick, 500);
        onLocation();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
    else init();
})();
