// ReVerb encrypted sync of Past Meetings: the engine. Opt-in; with it off nothing here runs and
// nothing is sent. The library in localStorage stays the primary copy: sync mirrors it, and
// anything sync (rather than the user's own tap on this device) takes out of this browser goes to
// Recently Removed for 30 days. No DOM here; app.js draws the switch, the sheets and the status.
//
// Local state:
//   localStorage 'reverb.sync'               { v, on, email, keyId, cursor, base, lastSyncAt, skipped, unreadable, joining }
//                                            written only inside the 'reverb-sync' Web Lock
//   localStorage 'reverb.sync.del.<id>'      a delete made on this device, waiting to be sent
//   localStorage 'reverb.sync.resave.<id>'   a deliberate re-save: may bring back a meeting deleted elsewhere
//   IndexedDB 'reverb-sync'                  'keys' (non-extractable CryptoKeys), 'removed' (Recently Removed,
//                                            each record tagged with the email whose sync put it there)
// Never logged: passphrases, recovery keys, keys, proofs, peppers, meeting content.
(function () {
    'use strict';
    const C = window.REVERB_SYNC_CRYPTO;
    const STATE_KEY = 'reverb.sync';
    const DEL = 'reverb.sync.del.';
    const RESAVE = 'reverb.sync.resave.';
    const DB_NAME = 'reverb-sync';
    const REMOVED_DAYS = 30, REMOVED_MAX = 60;
    const MIN_GAP_MS = 60 * 1000;
    const DEBOUNCE_MS = 2000;

    window.REVERB_SYNC_FACTORY = function (deps) {
        const base = `${deps.API_BASE}/api/reverb/sync`;
        const MAX = deps.LIBRARY_MAX || 30;
        const supported = Boolean(C && C.supported() && window.indexedDB && navigator.locks);
        const listeners = new Set();
        const view = {
            offered: false, supported, status: 'off', detail: '', progress: null, lastSyncAt: 0,
            resetPendingUntil: null, review: null, notSynced: {}, unlocked: false, config: null,
        };
        const mem = { keys: null, keyId: null, proof: null, email: null };
        let running = false, again = false, debounce = 0, retryTimer = 0, backoff = 0, lastAuto = 0;

        const emit = () => { for (const fn of listeners) { try { fn(view); } catch (err) { /* a listener's problem */ } } };
        function set(status, detail = '') { view.status = status; view.detail = detail; if (status !== 'syncing') view.progress = null; emit(); }

        // ---------- local state ----------
        function readState() {
            try { const s = JSON.parse(localStorage.getItem(STATE_KEY) || 'null'); return s && s.v === 2 ? s : null; } catch (err) { return null; }
        }
        function writeState(s) { try { localStorage.setItem(STATE_KEY, JSON.stringify(s)); } catch (err) { /* full: next pass redoes the work */ } }
        const freshState = (email, keyId) => ({ v: 2, on: true, email, keyId, cursor: 0, base: {}, lastSyncAt: 0, skipped: {}, unreadable: {} });
        const flagIds = (prefix) => {
            const out = [];
            try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(prefix)) out.push(k.slice(prefix.length)); } } catch (err) { /* blocked */ }
            return out;
        };
        const has = (prefix, id) => { try { return localStorage.getItem(prefix + id) !== null; } catch (err) { return false; } };
        const drop = (prefix, id) => { try { localStorage.removeItem(prefix + id); } catch (err) { /* blocked */ } };
        const flag = (prefix, id, v) => { try { localStorage.setItem(prefix + id, JSON.stringify(v)); } catch (err) { /* blocked */ } };
        const signedInEmail = () => { const a = deps.readAuth(); return a && a.email ? String(a.email).toLowerCase() : null; };
        /** Whose Recently Removed this browser shows: the signed-in email, else the one sync was last used with. */
        const ownerEmail = () => signedInEmail() || ((readState() || {}).email) || null;
        /** More than this many meetings out of this browser in one pass needs a yes first. */
        const guardLimit = (n) => Math.max(3, Math.ceil(n * 0.25));

        // ---------- IndexedDB ----------
        let dbp = null;
        function db() {
            if (!dbp) {
                dbp = new Promise((resolve, reject) => {
                    const r = indexedDB.open(DB_NAME, 1);
                    r.onupgradeneeded = () => { r.result.createObjectStore('keys'); r.result.createObjectStore('removed', { keyPath: 'localId' }); };
                    r.onsuccess = () => { const d = r.result; d.onversionchange = () => { d.close(); dbp = null; }; resolve(d); };
                    r.onerror = () => { dbp = null; reject(r.error); };
                    r.onblocked = () => { dbp = null; reject(new Error('blocked')); };
                });
            }
            return dbp;
        }
        async function tx(store, mode, fn) {
            const d = await db();
            return new Promise((resolve, reject) => {
                const t = d.transaction(store, mode);
                let out;
                Promise.resolve(fn(t.objectStore(store))).then((v) => { out = v; });
                t.oncomplete = () => resolve(out);
                t.onerror = () => reject(t.error);
                t.onabort = () => reject(t.error);
            });
        }
        const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        async function closeDb() { if (dbp) { try { (await dbp).close(); } catch (err) { /* gone */ } dbp = null; } }

        async function loadKeys(email, keyId) {
            mem.keys = null; mem.proof = null; mem.keyId = null;
            let rec = null;
            try { rec = await tx('keys', 'readonly', (s) => req(s.get('k'))); } catch (err) { rec = null; }
            if (!rec || rec.email !== email || rec.keyId !== keyId) return false;
            mem.keys = { contentKey: rec.contentKey, idKey: rec.idKey, authKey: rec.authKey };
            mem.keyId = keyId; mem.email = email;
            mem.proof = await C.proofFor(mem.keys, keyId);
            return true;
        }
        async function storeKeys(email, keyId, keys) {
            await tx('keys', 'readwrite', (s) => { s.put({ email, keyId, ...keys, unlockedAt: Date.now() }, 'k'); });
            mem.keys = keys; mem.keyId = keyId; mem.email = email;
            mem.proof = await C.proofFor(keys, keyId);
        }
        // Recently Removed is not cleared with the keys: it holds meetings sync took out of this
        // browser, and only the user's own Delete Now (or clearing ReVerb from the browser) ends them
        // before their 30 days are up.
        async function forgetKeys() {
            mem.keys = null; mem.proof = null; mem.keyId = null;
            try { await tx('keys', 'readwrite', (s) => { s.clear(); }); } catch (err) { /* nothing stored */ }
        }

        // ---------- Recently Removed ----------
        async function addRemoved(items, email = ownerEmail()) {
            if (!items.length) return;
            await tx('removed', 'readwrite', (s) => { for (const it of items) s.put({ localId: it.entry.id, removedAt: Date.now(), reason: it.reason, entry: it.entry, email }); });
            await listRemoved();
        }
        async function unRemove(ids) {
            if (!ids.length) return;
            try { await tx('removed', 'readwrite', (s) => { for (const id of ids) s.delete(id); }); } catch (err) { /* next time */ }
        }
        /** This email's Recently Removed, newest first. Someone else who used sync in this browser sees none of it. */
        async function listRemoved() {
            let all = [];
            try { all = await tx('removed', 'readonly', (s) => req(s.getAll())); } catch (err) { return []; }
            const cutoff = Date.now() - REMOVED_DAYS * 864e5;
            all.sort((a, b) => b.removedAt - a.removedAt);
            const stale = all.filter((r, i) => r.removedAt < cutoff || i >= REMOVED_MAX);
            if (stale.length) try { await tx('removed', 'readwrite', (s) => { for (const r of stale) s.delete(r.localId); }); } catch (err) { /* next time */ }
            const me = ownerEmail();
            return all.filter((r) => !stale.includes(r) && me && r.email === me);
        }

        // ---------- network: its own fetch, never apiFetch (a background pass must never navigate) ----------
        class SyncError extends Error {
            constructor(code, extra = {}) { super(code); this.code = code; Object.assign(this, extra); }
        }
        async function call(method, path, { body, raw, headers = {}, proof = mem.proof } = {}) {
            const h = { ...headers, ...deps.authHeader() };
            if (proof) h['X-Sync-Proof'] = proof;
            let b;
            if (raw) { b = raw; h['Content-Type'] = 'application/octet-stream'; } else if (body !== undefined) { b = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
            let r;
            try { r = await fetch(`${base}${path}`, { method, headers: h, body: b, cache: 'no-store' }); } catch (err) {
                throw new SyncError(navigator.onLine === false ? 'offline' : 'network');
            }
            let json = null;
            try { json = await r.json(); } catch (err) { /* 204, or not JSON */ }
            return { status: r.status, json: json || {} };
        }
        /** The answers every call treats alike. */
        function common(r) {
            if (r.status === 401) throw new SyncError('signed_out');
            if (r.status === 429) throw new SyncError('rate_limited', { retryAfter: Number(r.json.retryAfter) || 60 });
            if (r.status === 503 || r.status >= 500 && r.status !== 507) throw new SyncError('server', { retryAfter: Number(r.json.retryAfter) || 0 });
            if (r.status === 403 && r.json.code === 'fresh_sign_in_required') throw new SyncError('fresh');
            if (r.status === 403 && r.json.code === 'bad_proof') throw new SyncError('bad_proof');
            if (r.status === 404 && r.json.enabled === false) throw new SyncError('disabled');
            return r;
        }

        // ---------- helpers on meetings ----------
        const editedOf = (e) => (Number.isFinite(e.editedAt) ? e.editedAt : Number.isFinite(e.savedAt) ? e.savedAt : 0);
        async function localHash(e, b) {
            // A transcript dropped for space here is not an edit: it hashes as the one synced.
            if (b && b.hadTranscript && !e.transcript && b.thash) return C.entryHash(e, b.thash);
            return C.entryHash(e);
        }
        const unionDocs = (loser, winner) => {
            const docs = { ...((loser && loser.docs) || {}), ...((winner && winner.docs) || {}) };
            return Object.keys(docs).length ? docs : undefined;
        };
        function mergeEntries(winner, loser) {
            const docs = unionDocs(loser, winner);
            const m = { ...winner };
            if (docs) m.docs = docs; else delete m.docs;
            return m;
        }
        const order = (a, b) => (b.savedAt || 0) - (a.savedAt || 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
        const sameEntry = (a, b) => (a && b ? JSON.stringify(a) === JSON.stringify(b) : a === b);
        /**
         * What applying per-meeting changes to the library as it is now would give. `snap` is the
         * library as the pass read it: a meeting changed since (renamed, a document finished, saved
         * again, deleted, in this tab or another) keeps that change — the pass's own copy only adds
         * documents it lacks — and the next pass reconciles it. Nothing done here meanwhile is lost.
         */
        function planPatch(changes, snap) {
            const byId = new Map(deps.readLibrary().map((e) => [e.id, e]));
            const skipped = new Set();
            for (const [id, e] of changes) {
                const cur = byId.get(id);
                if (!sameEntry(cur, snap.get(id))) {
                    skipped.add(id);
                    if (cur && e) byId.set(id, mergeEntries(cur, e));
                    continue;
                }
                if (e) byId.set(id, e); else byId.delete(id);
            }
            const list = [...byId.values()].sort(order);
            return { list, evicted: list.slice(MAX), skipped };
        }
        /**
         * Writes the changes. Only transcripts already safe in the synced copy may be dropped to make
         * room (never one kept in this browser only), and room is left for the meeting in progress;
         * failing that, the library stays as it was and the pass stops with storage_full.
         */
        async function patchLibrary(changes, snap, st, nextBase = {}) {
            if (!changes.size) return { evicted: [], skipped: new Set() };
            const plan = planPatch(changes, snap);
            const safe = new Set();
            for (const e of plan.list) {
                if (!e.transcript) continue;
                const b = e.id in nextBase ? nextBase[e.id] : st.base[e.id];
                if (b && !b.localOnly && !b.deleted && b.hadTranscript && b.thash && b.thash === await C.transcriptHash(e.transcript)) safe.add(e.id);
            }
            const res = deps.writeLibrary(plan.list, { fromSync: true, canDrop: (e) => safe.has(e.id) });
            if (res === false) throw new SyncError('storage_full');
            return { evicted: Array.isArray(res) ? res : [], skipped: plan.skipped };
        }
        async function openItem(it) {
            const obj = await C.open(mem.keys, mem.keyId, it.id, C.unb64(it.body));
            if (obj.deleted) return { obj, entry: null };
            const entry = deps.cleanMeeting(obj.entry);
            if (!entry || entry.id !== obj.localId) throw new Error('bad_item');
            entry.editedAt = obj.editedAt;
            return { obj, entry };
        }
        const baseFor = async (it, obj, entry) => (entry
            ? { id: it.id, ver: it.version, editedAt: obj.editedAt, hash: await C.entryHash(entry), thash: await C.transcriptHash(entry.transcript), hadTranscript: Boolean(entry.transcript) }
            : { id: it.id, ver: it.version, editedAt: obj.editedAt, deleted: true });

        // ---------- the pass ----------
        async function pull(st, opts) {
            let since = st.cursor || 0, full = false, cursor = since;
            const seen = new Set(), got = [];
            for (let guard = 0; guard < 200; guard++) {
                const r = common(await call('GET', `/items?since=${since}&limit=50${full ? '&full=1' : ''}`));
                if (r.status === 404 && r.json.setup === false) throw new SyncError('gone');
                if (r.status !== 200) throw new SyncError('server');
                if (r.json.reset) { since = 0; full = true; seen.clear(); got.length = 0; continue; }
                for (const it of r.json.items || []) { seen.add(it.id); got.push(it); }
                cursor = r.json.cursor;
                since = cursor;
                if (!r.json.more) break;
            }
            const lib = deps.readLibrary();
            const byId = new Map(lib.map((e) => [e.id, e]));   // also the snapshot patchLibrary checks against
            const changes = new Map(), removals = [], nextBase = {};
            for (const it of got) {
                let opened;
                try { opened = await openItem(it); } catch (err) { st.unreadable[it.id] = 1; continue; }
                delete st.unreadable[it.id];
                const { obj, entry } = opened;
                const id = obj.localId, b = st.base[id];
                if (b && b.ver === it.version && b.id === it.id) continue;          // our own write coming back
                if (has(DEL, id)) continue;                                         // our delete goes out next and wins
                if (b && !b.localOnly && obj.editedAt < b.editedAt) continue;        // never roll this device back
                const nb = await baseFor(it, obj, entry);
                if (!entry) {
                    const local = changes.has(id) ? changes.get(id) : byId.get(id);
                    if (local && !has(RESAVE, id)) { removals.push({ entry: local, reason: 'Deleted on another device' }); changes.set(id, null); }
                    nextBase[id] = nb;
                    continue;
                }
                const local = byId.get(id);
                if (!local) changes.set(id, entry);
                else {
                    const lh = await localHash(local, b);
                    if (lh === nb.hash) { /* already the same */ } else if (b && !b.localOnly && !b.deleted && lh === b.hash) changes.set(id, entry);
                    else if (editedOf(local) <= obj.editedAt) changes.set(id, mergeEntries(entry, local));   // ties: the synced copy wins
                    else if (unionDocs(entry, local)) changes.set(id, mergeEntries(local, entry));          // ours is newer: keep it, it goes up next
                }
                nextBase[id] = nb;
            }
            // A full listing after the server forgot old deletes: what this device synced before and
            // the server no longer has is moved aside, not uploaded again (that would undo deletes).
            if (full) {
                for (const [id, b] of Object.entries(st.base)) {
                    if (b.deleted || b.localOnly || seen.has(b.id) || nextBase[id]) continue;
                    if (byId.has(id) && !has(RESAVE, id)) { removals.push({ entry: byId.get(id), reason: 'No longer in your synced copy' }); changes.set(id, null); }
                    nextBase[id] = null;
                }
            }
            // Synced before, missing here, and not deleted here: a damaged or wiped library. Downloaded
            // again, never deleted on the server.
            for (const [id, b] of Object.entries(st.base)) {
                if (b.deleted || b.localOnly || !b.id || byId.has(id) || changes.has(id) || id in nextBase || has(DEL, id)) continue;
                const it = await getItem(b.id);
                if (!it) { nextBase[id] = null; continue; }
                try {
                    const o = await openItem(it);
                    // Older than what this device last agreed on: a replay, never taken. The base stays.
                    if (o.obj.editedAt < b.editedAt) continue;
                    if (o.entry) changes.set(id, o.entry);
                    nextBase[id] = await baseFor(it, o.obj, o.entry);
                } catch (err) { st.unreadable[it.id] = 1; }
            }
            // The mass-removal guard: a pass that would take out many meetings — deleted elsewhere,
            // moved aside, or pushed past the 30-meeting cap by what arrived — asks first. So does
            // any eviction on a device's first pass after joining (the union of two libraries).
            const plan = planPatch(changes, byId);
            const evicting = plan.evicted.length;
            const taking = removals.filter((x) => !plan.skipped.has(x.entry.id)).length + evicting;
            if (!opts.allowRemovals && (taking > guardLimit(lib.length) || (st.joining && evicting))) {
                view.review = {
                    count: taking, ids: removals.map((x) => x.entry.id),
                    removed: taking - evicting, evicted: evicting, total: plan.list.length, joining: Boolean(st.joining),
                };
                throw new SyncError('review');
            }
            view.review = null;
            await addRemoved(removals, st.email);
            const { evicted, skipped } = await patchLibrary(changes, byId, st, nextBase);
            // A removal the user overtook (they edited or re-saved it meanwhile) stays in the library.
            await unRemove(removals.map((x) => x.entry.id).filter((id) => skipped.has(id)));
            if (evicted.length) {
                // Past the 30-meeting cap: every device drops the same ones, and the drop is synced as a delete.
                await addRemoved(evicted.map((e) => ({ entry: e, reason: 'Over the 30-meeting limit' })), st.email);
                for (const e of evicted) if (st.base[e.id] || nextBase[e.id]) flag(DEL, e.id, { at: Date.now(), reason: 'evicted' });
            }
            for (const [id, b] of Object.entries(nextBase)) { if (b) st.base[id] = b; else delete st.base[id]; }
            st.cursor = cursor;
            delete st.joining;
            writeState(st);
            if (changes.size) deps.onLibraryChanged();
        }

        async function put(itemId, env, match) {
            const headers = { 'X-Key-Id': mem.keyId };
            if (match == null) headers['If-None-Match'] = '*'; else headers['If-Match'] = `"${match}"`;
            return call('PUT', `/items/${itemId}`, { raw: env, headers });
        }
        async function getItem(itemId) {
            const r = common(await call('GET', `/items/${itemId}`));
            if (r.status === 404) return null;
            if (r.status !== 200) throw new SyncError('server');
            return r.json;
        }
        function writeFailure(r) {
            common(r);
            if (r.status === 402) throw new SyncError('pro_required');
            if (r.status === 409) throw new SyncError('key_changed');
            if (r.status === 507) throw new SyncError('server_full');
            if (r.status === 413 && r.json.code !== 'item_too_large') throw new SyncError('full');
            if (r.status === 403) throw new SyncError('bad_proof');
            if (r.status === 404 && r.json.setup === false) throw new SyncError('gone');
            if (r.status !== 413) throw new SyncError('server');
        }

        async function pushDeletes(st) {
            for (const id of flagIds(DEL)) {
                const b = st.base[id];
                if (!b || b.localOnly || b.deleted) { drop(DEL, id); continue; }
                let ver = b.ver, edited = b.editedAt;
                for (let t = 0; t < 3; t++) {
                    const editedAt = Math.max(Date.now(), edited + 1);
                    const env = await C.seal(mem.keys, mem.keyId, b.id, { schema: 1, localId: id, editedAt, deleted: true });
                    const r = await put(b.id, env, ver);
                    if (r.status === 200) { st.base[id] = { id: b.id, ver: r.json.version, editedAt, deleted: true }; drop(DEL, id); break; }
                    if (r.status !== 412) writeFailure(r);
                    const cur = r.json.current;
                    if (!cur) { delete st.base[id]; drop(DEL, id); break; }
                    if (cur.deleted) { st.base[id] = { id: b.id, ver: cur.version, editedAt, deleted: true }; drop(DEL, id); break; }
                    // Edited elsewhere meanwhile: the delete still wins, made after that edit.
                    const it = await getItem(b.id);
                    if (!it) { delete st.base[id]; drop(DEL, id); break; }
                    ver = it.version;
                    try { edited = Math.max(edited, (await openItem(it)).obj.editedAt); } catch (err) { /* sealed by us or nobody */ }
                }
                writeState(st);
            }
        }

        async function pushEdits(st, opts) {
            const lib = deps.readLibrary().slice().sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0));
            const snap = new Map(lib.map((e) => [e.id, e]));
            const work = [];
            for (const e of lib) {
                if (has(DEL, e.id)) continue;
                const b = st.base[e.id];
                const resave = has(RESAVE, e.id);
                if (b && b.localOnly && !resave) continue;
                const h = await localHash(e, b);
                if (b && !b.deleted && !b.localOnly && h === b.hash) { if (resave) drop(RESAVE, e.id); continue; }
                const skip = st.skipped[e.id];
                if (skip && skip.hash === h) continue;
                work.push(e);
            }
            const changes = new Map(), removals = [];
            let done = 0;
            for (const e of work) {
                view.progress = { done: done + 1, total: work.length };
                set('syncing');
                await pushOne(st, e, changes, removals);
                done++;
                writeState(st);
            }
            // Removals decided while pushing ("deleted on another device" found on a conflict) go
            // through the same guard as a pull's. Asked about, they wait: the base already says
            // deleted, so the next pass finds them again and does what the user chose.
            if (removals.length > guardLimit(lib.length) && !opts.allowRemovals) {
                for (const x of removals) changes.delete(x.entry.id);
                if (changes.size) { await patchLibrary(changes, snap, st); deps.onLibraryChanged(); }
                view.review = { count: removals.length, ids: removals.map((x) => x.entry.id), removed: removals.length, evicted: 0, total: lib.length };
                throw new SyncError('review');
            }
            await addRemoved(removals, st.email);
            if (changes.size) {
                const { skipped } = await patchLibrary(changes, snap, st);
                await unRemove(removals.map((x) => x.entry.id).filter((id) => skipped.has(id)));
                deps.onLibraryChanged();
            }
        }

        async function pushOne(st, local, changes, removals) {
            const id = local.id;
            let b = st.base[id];
            const resave = has(RESAVE, id);
            if (b && b.deleted && !resave) {
                // Deleted on another device before this edit was seen: the delete wins, the copy stays aside here.
                removals.push({ entry: local, reason: 'Deleted on another device' });
                changes.set(id, null);
                return;
            }
            const itemId = (b && b.id) || await C.itemIdFor(mem.keys, id);
            let send = { ...local };
            const floor = b && !b.localOnly ? b.editedAt : 0;
            if (editedOf(send) <= floor || resave) send.editedAt = Math.max(Date.now(), floor + 1, editedOf(send));
            else if (!Number.isFinite(send.editedAt)) send.editedAt = editedOf(send);
            if (send.editedAt !== local.editedAt) changes.set(id, { ...local, editedAt: send.editedAt });
            // A transcript dropped here for space: the synced copy keeps the full one.
            if (!send.transcript && b && b.hadTranscript && !b.deleted) {
                const it = await getItem(itemId);
                if (it) { try { const o = await openItem(it); if (o.entry && o.entry.transcript) send.transcript = o.entry.transcript; } catch (err) { /* keep ours */ } }
            }
            let match = b && !b.localOnly ? b.ver : null;
            for (let t = 0; t < 4; t++) {
                const env = await C.seal(mem.keys, mem.keyId, itemId, { schema: 1, localId: id, editedAt: send.editedAt, entry: send });
                const r = await put(itemId, env, match);
                if (r.status === 200) {
                    st.base[id] = { id: itemId, ver: r.json.version, editedAt: send.editedAt, hash: await C.entryHash(send), thash: await C.transcriptHash(send.transcript), hadTranscript: Boolean(send.transcript) };
                    delete st.skipped[id];
                    drop(RESAVE, id);
                    if (r.json.usage) view.usage = r.json.usage;
                    return;
                }
                if (r.status === 413 && r.json.code === 'item_too_large') { st.skipped[id] = { code: 'too_large', hash: await localHash(local, b) }; return; }
                if (r.status !== 412) writeFailure(r);
                // Someone else wrote first.
                const it = await getItem(itemId);
                if (!it) { match = null; continue; }
                let o;
                try { o = await openItem(it); } catch (err) { match = it.version; continue; }   // unreadable: ours replaces it
                // Older than what this device last agreed on: a replay of an old copy (a delete since
                // undone, say), never taken. Ours replaces it; nothing is removed, the base never goes back.
                const agreed = st.base[id];
                // (What we send is always later than the base: see the floor above and the merges below.)
                if (agreed && !agreed.localOnly && o.obj.editedAt < agreed.editedAt) { match = it.version; continue; }
                if (!o.entry) {
                    if (resave) { match = it.version; send.editedAt = Math.max(send.editedAt, o.obj.editedAt + 1); continue; }
                    st.base[id] = await baseFor(it, o.obj, null);
                    removals.push({ entry: local, reason: 'Deleted on another device' });
                    changes.set(id, null);
                    return;
                }
                const serverHash = await C.entryHash(o.entry);
                st.base[id] = await baseFor(it, o.obj, o.entry);
                if (serverHash === await C.entryHash(send)) return;                            // a lost answer: it's there
                const ours = send.editedAt > o.obj.editedAt;
                const merged = ours ? mergeEntries(send, o.entry) : mergeEntries(o.entry, send);
                if (await C.entryHash(merged) === serverHash) { changes.set(id, o.entry); return; }
                if (!ours) merged.editedAt = Math.max(Date.now(), o.obj.editedAt + 1);
                changes.set(id, merged);
                send = merged;
                match = it.version;
            }
        }

        async function doPass(opts) {
            const st = readState();
            const email = signedInEmail();
            if (!st || !st.on) { view.unlocked = false; set('off'); return; }
            if (!email) { set('signed_out'); return; }
            if (st.email !== email) { view.unlocked = false; set('other_email'); return; }
            st.base = st.base || {}; st.skipped = st.skipped || {}; st.unreadable = st.unreadable || {};
            if (!mem.keys || mem.keyId !== st.keyId || mem.email !== email) {
                if (!(await loadKeys(email, st.keyId))) { view.unlocked = false; set('locked', view.status === 'locked' ? view.detail : ''); return; }
            }
            view.unlocked = true;
            set('syncing');
            const a = common(await call('GET', '/account'));
            if (a.status === 404 && a.json.setup === false) throw new SyncError('gone');
            if (a.status !== 200) throw new SyncError('server');
            if (a.json.keyId !== st.keyId) throw new SyncError('key_changed');
            if (a.json.proofOk === false) throw new SyncError('bad_proof');
            view.resetPendingUntil = a.json.resetPendingUntil || null;
            view.usage = a.json.usage; view.limits = a.json.limits;
            // Without Pro (billing on): meetings still come down and deletes still go up, but nothing
            // new or changed is uploaded until Pro is back. deleteAt: when an unused copy is deleted.
            view.canSync = a.json.canSync !== false;
            view.deleteAt = a.json.deleteAt || null;
            if (!deps.isListening()) await pull(st, opts);
            await pushDeletes(st);
            if (view.canSync) await pushEdits(st, opts);
            st.lastSyncAt = Date.now();
            writeState(st);
            view.lastSyncAt = st.lastSyncAt;
            view.notSynced = Object.fromEntries([
                ...Object.entries(st.skipped).map(([id, s]) => [id, s.code]),
                ...Object.entries(st.base).filter(([, b]) => b.localOnly).map(([id]) => [id, 'local_only']),
            ]);
            view.unreadable = Object.keys(st.unreadable).length;
            backoff = 0;
            set(view.canSync ? 'synced' : 'pro_required');
        }

        async function onFailure(err) {
            const code = err && err.code;
            if (!code) { console.error('ReVerb sync: pass failed', err && err.name); set('error'); return retry(); }
            if (code === 'review') { set('review'); return; }
            if (code === 'offline') { set('offline'); return; }
            if (code === 'signed_out') { set('signed_out'); return; }
            if (code === 'disabled') { view.offered = false; set('off'); return; }
            if (code === 'gone') { view.unlocked = false; set('gone'); return; }
            if (code === 'key_changed' || code === 'bad_proof') {
                await forgetKeys({ removed: false });
                view.unlocked = false;
                set('locked', 'Sync was reset on another device. Unlock with the new passphrase.');
                return;
            }
            if (code === 'full') { set('full'); return; }
            if (code === 'pro_required') { view.canSync = false; set('pro_required'); return; }
            if (code === 'server_full') { set('server_full'); return retry(3600); }
            if (code === 'storage_full') { set('storage_full'); return; }
            console.error(`ReVerb sync: pass failed (${code})`);
            set('error');
            retry(err.retryAfter);
        }
        function retry(seconds) {
            clearTimeout(retryTimer);
            const ms = seconds ? seconds * 1000 : Math.min(300000, 2000 * 2 ** backoff);
            backoff = Math.min(backoff + 1, 8);
            retryTimer = setTimeout(() => run(), ms);
        }

        /** One pass at a time, across tabs too. */
        async function run(opts = {}) {
            if (!view.offered) return;
            if (running) { again = true; return; }
            running = true;
            clearTimeout(retryTimer);
            try {
                await navigator.locks.request('reverb-sync', async () => {
                    try { await doPass(opts); } catch (err) { await onFailure(err); }
                });
            } catch (err) { await onFailure(err); }
            finally {
                running = false;
                if (again) { again = false; setTimeout(() => run(), 0); }
            }
        }
        function poke() {
            if (!view.offered) return;
            clearTimeout(debounce);
            debounce = setTimeout(() => run(), DEBOUNCE_MS);
        }
        function nudge() {
            if (!view.offered || Date.now() - lastAuto < MIN_GAP_MS) return;
            lastAuto = Date.now();
            run();
        }

        // ---------- turning it on ----------
        async function account(proof) {
            const r = common(await call('GET', '/account', { proof }));
            if (r.status === 404 && r.json.setup === false) return null;
            if (r.status !== 200) throw new SyncError('server');
            return r.json;
        }
        async function prepareSetup(passphrase) {
            const email = signedInEmail();
            if (!email) throw new SyncError('signed_out');
            const keyId = C.b64url(C.rand(16));
            const p = common(await call('POST', '/account/pepper', { body: { keyId }, proof: null }));
            if (p.status === 402) throw new SyncError('pro_required');
            if (p.status !== 200 || !p.json.pepper) throw new SyncError('server');
            const pepper = C.unb64(p.json.pepper);
            const kdf = { name: 'PBKDF2', hash: 'SHA-256', iterations: C.ITERATIONS, salt: C.b64(C.rand(16)), pepper: 1 };
            const kekPass = await C.passKek(passphrase, kdf, pepper);
            const rec = C.rand(20), recoverySalt = C.rand(16);
            const kekRec = await C.recoveryKek(rec, recoverySalt);
            const raw = C.rand(32);
            const wrapPass = await C.wrapDek(kekPass, raw, 'pass', keyId);
            const wrapRecovery = await C.wrapDek(kekRec, raw, 'recovery', keyId);
            const keys = await C.subKeys(await C.importDek(raw), keyId);
            raw.fill(0);
            const keyCheck = await C.makeKeyCheck(keys.contentKey, keyId);
            // Self-check: both wraps open to the key that made the check.
            for (const [kek, wrap, kind] of [[kekPass, wrapPass, 'pass'], [kekRec, wrapRecovery, 'recovery']]) {
                const k = await C.subKeys(await C.unwrapDek(kek, wrap, kind, keyId), keyId);
                if (!(await C.verifyKeyCheck(k.contentKey, keyId, keyCheck))) throw new SyncError('self_check');
            }
            const recoveryKey = await C.encodeRecovery(rec);
            rec.fill(0);
            const proof = await C.proofFor(keys, keyId);
            return {
                recoveryKey,
                async commit(uploadAll) {
                    const r = common(await call('PUT', '/account', {
                        headers: { 'If-None-Match': '*' }, proof: null,
                        body: { keyId, kdf, recoverySalt: C.b64(recoverySalt), wrapPass: C.b64(wrapPass), wrapRecovery: C.b64(wrapRecovery), keyCheck: C.b64(keyCheck), proof },
                    }));
                    if (r.status === 412) throw new SyncError('exists');
                    if (r.status === 429) throw new SyncError('setup_limit');
                    if (r.status === 402) throw new SyncError('pro_required');
                    if (r.status !== 201) throw new SyncError('server');
                    await adopt(email, keyId, keys, uploadAll, true);
                },
            };
        }

        async function adopt(email, keyId, keys, uploadAll, fresh) {
            await navigator.locks.request('reverb-sync', async () => {
                await storeKeys(email, keyId, keys);
                let st = readState();
                if (!st || st.email !== email || st.keyId !== keyId || fresh) {
                    const intents = st && st.email === email ? st : null;
                    st = freshState(email, keyId);
                    if (!intents) for (const id of flagIds(DEL)) drop(DEL, id);
                    // Joining a synced copy: the first pass asks before the cap takes anything out.
                    if (!fresh) st.joining = true;
                }
                st.on = true;
                if (!uploadAll) {
                    for (const e of deps.readLibrary()) if (!st.base[e.id]) st.base[e.id] = { localOnly: true, editedAt: 0 };
                }
                writeState(st);
            });
            try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (err) { /* best effort */ }
            view.unlocked = true;
            run({});
        }

        async function unlockMaterial() {
            const a = await account(mem.proof);
            if (!a) throw new SyncError('gone');
            if (!a.unlock) throw new SyncError('fresh');
            C.checkKdf(a.unlock.kdf, C.unb64(a.unlock.pepper));
            return a;
        }
        async function unlockWithPassphrase(passphrase, uploadAll) {
            const email = signedInEmail();
            const a = await unlockMaterial();
            const kek = await C.passKek(passphrase, a.unlock.kdf, C.unb64(a.unlock.pepper));
            let dek;
            try { dek = await C.unwrapDek(kek, C.unb64(a.unlock.wrapPass), 'pass', a.keyId); } catch (err) { throw new SyncError('wrong_passphrase'); }
            const keys = await C.subKeys(dek, a.keyId);
            if (!(await C.verifyKeyCheck(keys.contentKey, a.keyId, C.unb64(a.unlock.keyCheck)))) throw new SyncError('wrong_passphrase');
            await adopt(email, a.keyId, keys, uploadAll, false);
        }
        /** Recovery key: opens the key, then the caller chooses a new passphrase. */
        async function openWithRecovery(text) {
            const bytes = await C.decodeRecovery(text);
            const a = await unlockMaterial();
            const kek = await C.recoveryKek(bytes, C.unb64(a.unlock.recoverySalt));
            bytes.fill(0);
            let raw;
            try { raw = await C.openWrap(kek, C.unb64(a.unlock.wrapRecovery), 'recovery', a.keyId); } catch (err) { throw new SyncError('wrong_recovery'); }
            const keys = await C.subKeys(await C.importDek(raw), a.keyId);
            if (!(await C.verifyKeyCheck(keys.contentKey, a.keyId, C.unb64(a.unlock.keyCheck)))) { raw.fill(0); throw new SyncError('wrong_recovery'); }
            return { a, raw, keys };
        }
        async function rewrapPass(a, raw, keys, newPassphrase) {
            const kdf = { name: 'PBKDF2', hash: 'SHA-256', iterations: Math.max(C.ITERATIONS, a.unlock.kdf.iterations), salt: C.b64(C.rand(16)), pepper: 1 };
            const kek = await C.passKek(newPassphrase, kdf, C.unb64(a.unlock.pepper));
            const wrapPass = await C.wrapDek(kek, raw, 'pass', a.keyId);
            const check = await C.subKeys(await C.unwrapDek(kek, wrapPass, 'pass', a.keyId), a.keyId);
            if (!(await C.verifyKeyCheck(check.contentKey, a.keyId, C.unb64(a.unlock.keyCheck)))) throw new SyncError('self_check');
            await rewrap(a, keys, { kdf, wrapPass: C.b64(wrapPass) });
        }
        async function rewrap(a, keys, body) {
            const proof = await C.proofFor(keys, a.keyId);
            const r = common(await call('POST', '/account/rewrap', { body, headers: { 'If-Match': `"${a.keyVersion}"` }, proof }));
            if (r.status === 412) throw new SyncError('stale');
            if (r.status === 403) throw new SyncError('bad_proof');
            if (r.status !== 200) throw new SyncError('server');
        }
        async function finishRecovery(handle, newPassphrase, uploadAll) {
            try { await rewrapPass(handle.a, handle.raw, handle.keys, newPassphrase); } finally { handle.raw.fill(0); }
            await adopt(signedInEmail(), handle.a.keyId, handle.keys, uploadAll, false);
        }
        /** The DEK's raw bytes from the current passphrase (or a recovery handle); zeroed by the caller. */
        async function rawFromPassphrase(a, passphrase) {
            const kek = await C.passKek(passphrase, a.unlock.kdf, C.unb64(a.unlock.pepper));
            try { return await C.openWrap(kek, C.unb64(a.unlock.wrapPass), 'pass', a.keyId); } catch (err) { throw new SyncError('wrong_passphrase'); }
        }
        async function changePassphrase({ current, recovery }, newPassphrase) {
            let a, raw;
            if (recovery) { const h = await openWithRecovery(recovery); a = h.a; raw = h.raw; } else { a = await unlockMaterial(); raw = await rawFromPassphrase(a, current); }
            try { await rewrapPass(a, raw, mem.keys || await C.subKeys(await C.importDek(raw), a.keyId), newPassphrase); } finally { raw.fill(0); }
        }
        async function prepareNewRecovery(current) {
            const a = await unlockMaterial();
            const raw = await rawFromPassphrase(a, current);
            const rec = C.rand(20), salt = C.rand(16);
            try {
                const kek = await C.recoveryKek(rec, salt);
                const wrap = await C.wrapDek(kek, raw, 'recovery', a.keyId);
                const check = await C.subKeys(await C.unwrapDek(kek, wrap, 'recovery', a.keyId), a.keyId);
                if (!(await C.verifyKeyCheck(check.contentKey, a.keyId, C.unb64(a.unlock.keyCheck)))) throw new SyncError('self_check');
                const recoveryKey = await C.encodeRecovery(rec);
                const keys = mem.keys || await C.subKeys(await C.importDek(raw), a.keyId);
                return { recoveryKey, commit: () => rewrap(a, keys, { recoverySalt: C.b64(salt), wrapRecovery: C.b64(wrap) }) };
            } finally { raw.fill(0); rec.fill(0); }
        }

        // ---------- turning it off ----------
        /** Sync off and nothing left to send. Whose sync it was is kept: it names Recently Removed's owner, and a shared computer's next user is asked before uploading. */
        function clearLocalState() {
            const st = readState();
            if (st && st.email) writeState({ ...freshState(st.email, null), on: false });
            else try { localStorage.removeItem(STATE_KEY); } catch (err) { /* blocked */ }
            for (const id of flagIds(DEL)) drop(DEL, id);
            for (const id of flagIds(RESAVE)) drop(RESAVE, id);
        }
        async function forget() {
            await navigator.locks.request('reverb-sync', async () => {
                await forgetKeys();
                const st = readState();
                if (st) { st.on = false; writeState(st); }
            });
            view.unlocked = false; view.review = null; view.resetPendingUntil = null;
            set('off');
        }
        async function deleteFromServer() {
            await navigator.locks.request('reverb-sync', async () => {
                const r = common(await call('DELETE', '/account'));
                if (r.status !== 204 && !(r.status === 404 && r.json.setup === false)) throw new SyncError(r.status === 403 ? 'bad_proof' : 'server');
                await forgetKeys();
                clearLocalState();
            });
            view.unlocked = false; view.review = null; view.resetPendingUntil = null;
            set('off');
        }
        async function acknowledgeGone() {
            await navigator.locks.request('reverb-sync', async () => { await forgetKeys(); clearLocalState(); });
            view.unlocked = false;
            set('off');
        }
        async function requestReset() {
            const r = common(await call('POST', '/account/reset', { proof: null }));
            if (r.status !== 202) throw new SyncError(r.status === 404 ? 'gone' : 'server');
            return r.json.resetPendingUntil;
        }
        async function cancelReset() {
            const r = common(await call('DELETE', '/account/reset'));
            if (r.status !== 204) throw new SyncError('server');
            view.resetPendingUntil = null;
            emit();
        }

        /** This browser's meetings merged with the decrypted synced copies, for a backup file. */
        async function everything() {
            const byId = new Map(deps.readLibrary().map((e) => [e.id, e]));
            if (mem.keys) {
                let since = 0;
                for (let guard = 0; guard < 200; guard++) {
                    const r = common(await call('GET', `/items?since=${since}&limit=50&full=1`));
                    if (r.status !== 200) throw new SyncError('server');
                    for (const it of r.json.items || []) {
                        try {
                            const { entry } = await openItem(it);
                            if (!entry) continue;
                            const have = byId.get(entry.id);
                            if (!have) byId.set(entry.id, entry);
                            else if (!have.transcript && entry.transcript) byId.set(entry.id, { ...have, transcript: entry.transcript });
                        } catch (err) { /* unreadable: left out */ }
                    }
                    since = r.json.cursor;
                    if (!r.json.more) break;
                }
            }
            for (const r of await listRemoved()) if (!byId.has(r.localId)) byId.set(r.localId, r.entry);
            return [...byId.values()].sort(order);
        }

        // ---------- what the app calls ----------
        return {
            view, supported,
            onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
            readState,
            /** After /auth/config: asks /sync/config only when sign-in is on. */
            async init(authMode) {
                if (!authMode || authMode === 'off') return;
                try {
                    const r = await fetch(`${base}/config`, { cache: 'no-store', signal: AbortSignal.timeout(6000) });
                    view.config = r.ok ? await r.json() : null;
                } catch (err) { view.config = null; }
                view.offered = Boolean(view.config && view.config.enabled);
                const st = readState();
                if (view.offered && st && st.on) { lastAuto = Date.now(); run(); } else set(st && st.on ? 'locked' : 'off');
                emit();
            },
            run: () => run({}),
            nudge, poke,
            /** Back online: a pass that stopped for want of a network goes again now, not a minute later. */
            reconnect() { if (view.status === 'offline' || view.status === 'error') run({}); else nudge(); },
            allowRemovals: () => run({ allowRemovals: true }),
            keepRemovals() {
                const ids = view.review ? view.review.ids : [];
                for (const id of ids) flag(RESAVE, id, { at: Date.now() });
                view.review = null;
                return run({});
            },
            /**
             * A meeting taken out of this browser by the user, or by the 30-meeting cap (`entry` given).
             * Recorded for the sync that synced it whoever is signed in now, or nobody: the library
             * is this browser's, and an unrecorded delete would come back on the next pass.
             */
            noteDelete(id, reason = 'user', entry = null) {
                const st = readState();
                drop(RESAVE, id);
                if (!st) return;
                if (reason === 'evicted' && entry && st.on) addRemoved([{ entry, reason: 'Over the 30-meeting limit' }], st.email).catch(() => {});
                if (!(st.base || {})[id]) return;
                flag(DEL, id, { at: Date.now(), reason });
                poke();
            },
            resave(ids) {
                const st = readState();
                if (!st) return;
                for (const id of ids) { drop(DEL, id); flag(RESAVE, id, { at: Date.now() }); }
                poke();
            },
            /** Whether turning sync on here would follow someone else's sync on this browser. */
            otherEmail() { const st = readState(), email = signedInEmail(); return st && st.email && email && st.email !== email ? st.email : null; },
            /** Meetings here that the synced copy (keyId; null when setting up a new one) doesn't have from this browser yet. */
            localCount(keyId) {
                const st = readState();
                const known = st && st.email === signedInEmail() && keyId && st.keyId === keyId ? st.base || {} : {};
                return deps.readLibrary().filter((e) => !(known[e.id] && !known[e.id].localOnly)).length;
            },
            account: () => account(mem.proof),
            prepareSetup, unlockWithPassphrase, openWithRecovery, finishRecovery, changePassphrase, prepareNewRecovery,
            forget, deleteFromServer, acknowledgeGone, requestReset, cancelReset, everything,
            listRemoved,
            /** 'ok', or why not: 'gone' (no such record), 'too_old' (30 newer meetings here), 'full' (no room). The record stays unless it really is back. */
            async restoreRemoved(localId) {
                const all = await listRemoved();
                const r = all.find((x) => x.localId === localId);
                if (!r) return 'gone';
                const next = [r.entry, ...deps.readLibrary().filter((e) => e.id !== localId)].sort(order);
                if (next.indexOf(r.entry) >= MAX) return 'too_old';
                if (deps.writeLibrary(next) === false) return 'full';
                if (!deps.readLibrary().some((e) => e.id === localId)) return 'full';
                await tx('removed', 'readwrite', (s) => { s.delete(localId); });
                this.resave([localId]);
                return 'ok';
            },
            async deleteRemovedNow() { await unRemove((await listRemoved()).map((r) => r.localId)); },
            closeDb,
            /**
             * Everything up to date first, then the synced copy goes; the caller then sets up anew.
             * Only after a pass that really finished: if it couldn't (offline, a question waiting,
             * storage full, a meeting live so nothing was pulled), the synced copy may hold the only
             * copy of another device's meetings, and nothing is deleted.
             */
            async startOver() {
                if (deps.isListening()) throw new SyncError('live');
                let ok = false;
                await navigator.locks.request('reverb-sync', async () => {
                    clearTimeout(retryTimer);
                    try { await doPass({}); ok = view.status === 'synced' && !deps.isListening(); } catch (err) { await onFailure(err); }
                });
                if (!ok) throw new SyncError('not_synced');
                await deleteFromServer();
            },
        };
    };
})();
