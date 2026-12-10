// ReVerb encrypted sync: the cryptography, and nothing else. Everything here runs in the browser
// with WebCrypto; the server only ever receives what these functions seal. UMD so Node can test it.
//
//   passphrase ─PBKDF2(600k)─► P ─HKDF(salt = server pepper)─► KEK_pass ─┐
//   recovery key (160 bits) ──HKDF(salt_r)──────────────────► KEK_rec  ─┴─ wrap ─► DEK (32 random bytes)
//   DEK (non-extractable HKDF key) ─► contentKey (AES-GCM) · idKey (HMAC, item ids) · authKey (HMAC, proof)
//
// Never logged, never sent: the passphrase, the recovery key, the DEK, P, the pepper.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory(globalThis);
    else root.REVERB_SYNC_CRYPTO = factory(root);
})(typeof self !== 'undefined' ? self : this, function (g) {
    'use strict';
    const subtle = g.crypto && g.crypto.subtle;
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    const ITERATIONS = 600000;
    const MAX_ITERATIONS = 10000000;
    const MIN_PAD = 16384;
    const TOMBSTONE_PAD = 512;
    const MAX_PLAIN = 4 * 1024 * 1024;
    const MAGIC = [0x52, 0x56, 0x53, 0x31];   // "RVS1"
    const FORMAT = 0x01;
    const FLAG_GZIP = 0x01, FLAG_TOMBSTONE = 0x02;

    const supported = () => Boolean(subtle && g.crypto.getRandomValues && typeof g.CompressionStream === 'function'
        && typeof g.DecompressionStream === 'function');

    // ---------- bytes ----------
    const rand = (n) => g.crypto.getRandomValues(new Uint8Array(n));
    const concat = (...parts) => {
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
    };
    function b64(bytes) {
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(s);
    }
    const b64url = (bytes) => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    function unb64(s) {
        if (typeof s !== 'string' || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(s)) throw new Error('bad_base64');
        let t = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
        while (t.length % 4) t += '=';
        const bin = atob(t);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }
    const sha256 = async (bytes) => new Uint8Array(await subtle.digest('SHA-256', typeof bytes === 'string' ? enc.encode(bytes) : bytes));
    const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

    // ---------- keys ----------
    async function hkdfKey(ikm, salt, info, algo, usages) {
        const base = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
        return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, base, algo, false, usages);
    }
    const AES = { name: 'AES-GCM', length: 256 };
    const HMAC = { name: 'HMAC', hash: 'SHA-256', length: 256 };

    /** A server-supplied KDF record is never trusted to weaken anything. */
    function checkKdf(kdf, pepper) {
        if (!kdf || kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256' || kdf.pepper !== 1) throw new Error('bad_kdf');
        if (!Number.isInteger(kdf.iterations) || kdf.iterations < ITERATIONS || kdf.iterations > MAX_ITERATIONS) throw new Error('bad_kdf');
        if (unb64(kdf.salt).length !== 16) throw new Error('bad_kdf');
        if (!pepper || pepper.length !== 32) throw new Error('bad_pepper');
    }

    async function passKek(passphrase, kdf, pepper) {
        checkKdf(kdf, pepper);
        const pw = await subtle.importKey('raw', enc.encode(String(passphrase).normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
        const p = new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(kdf.salt), iterations: kdf.iterations }, pw, 256));
        try { return await hkdfKey(p, pepper, 'reverb-sync pass v1', AES, ['encrypt', 'decrypt', 'unwrapKey']); }
        finally { p.fill(0); }
    }
    const recoveryKek = (bytes, salt) => hkdfKey(bytes, salt, 'reverb-sync recovery v1', AES, ['encrypt', 'decrypt', 'unwrapKey']);

    const wrapAad = (kind, keyId) => enc.encode(`reverb-sync wrap v1|${kind}|${keyId}`);
    async function wrapDek(kek, dekRaw, kind, keyId) {
        const iv = rand(12);
        const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: wrapAad(kind, keyId) }, kek, dekRaw));
        return concat(iv, ct);
    }
    /** The DEK lands as a non-extractable HKDF key: usable, never readable. */
    async function unwrapDek(kek, wrap, kind, keyId) {
        if (!wrap || wrap.length !== 60) throw new Error('bad_wrap');
        return subtle.unwrapKey('raw', wrap.subarray(12), kek, { name: 'AES-GCM', iv: wrap.subarray(0, 12), additionalData: wrapAad(kind, keyId) },
            'HKDF', false, ['deriveKey', 'deriveBits']);
    }
    /** Raw DEK bytes, only for a re-wrap; the caller zeroes them. */
    async function openWrap(kek, wrap, kind, keyId) {
        return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: wrap.subarray(0, 12), additionalData: wrapAad(kind, keyId) }, kek, wrap.subarray(12)));
    }

    async function subKeys(dek, keyId) {
        const salt = unb64(keyId);
        const derive = (info, algo, usages) => subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, dek, algo, false, usages);
        return {
            contentKey: await derive('reverb-sync content v1', AES, ['encrypt', 'decrypt']),
            idKey: await derive('reverb-sync item-id v1', HMAC, ['sign']),
            authKey: await derive('reverb-sync write v1', HMAC, ['sign']),
        };
    }
    const importDek = (raw) => subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey', 'deriveBits']);

    const KEY_CHECK = 'reverb-sync key check v1';
    async function makeKeyCheck(contentKey, keyId) {
        const iv = rand(12);
        return concat(iv, new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(keyId) }, contentKey, enc.encode(KEY_CHECK))));
    }
    async function verifyKeyCheck(contentKey, keyId, check) {
        try {
            const pt = await subtle.decrypt({ name: 'AES-GCM', iv: check.subarray(0, 12), additionalData: enc.encode(keyId) }, contentKey, check.subarray(12));
            return dec.decode(pt) === KEY_CHECK;
        } catch (err) { return false; }
    }
    const hmac = async (key, text) => new Uint8Array(await subtle.sign('HMAC', key, enc.encode(text)));
    const proofFor = async (keys, keyId) => b64url(await hmac(keys.authKey, `reverb-sync write v1|${keyId}`));
    const itemIdFor = async (keys, localId) => b64url(await hmac(keys.idKey, `reverb-item|${localId}`)).slice(0, 22);

    // ---------- recovery key: 20 bytes, Crockford Base32, a 4-character check group ----------
    const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    function base32(bytes, nChars) {
        let bits = 0, value = 0, out = '';
        for (const b of bytes) {
            value = (value << 8) | b; bits += 8;
            while (bits >= 5) { out += ALPHA[(value >>> (bits - 5)) & 31]; bits -= 5; }
        }
        if (bits > 0) out += ALPHA[(value << (5 - bits)) & 31];
        return out.slice(0, nChars);
    }
    async function checkGroup(bytes) {
        return base32(await sha256(concat(enc.encode('reverb-recovery-check'), bytes)), 4);
    }
    async function encodeRecovery(bytes) {
        const s = base32(bytes, 32) + await checkGroup(bytes);
        return s.match(/.{4}/g).join('-');
    }
    /** Returns the 20 bytes, or throws 'recovery_incomplete' / 'recovery_typo'. */
    async function decodeRecovery(text) {
        const s = String(text || '').toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
        if (s.length !== 36 || /[^0-9A-Z]/.test(s) || /U/.test(s)) throw new Error('recovery_incomplete');
        let bits = 0, value = 0;
        const out = [];
        for (const c of s.slice(0, 32)) {
            value = ((value << 5) | ALPHA.indexOf(c)) & 0xffff; bits += 5;
            if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
        }
        const bytes = new Uint8Array(out);
        if (await checkGroup(bytes) !== s.slice(32)) throw new Error('recovery_typo');
        return bytes;
    }

    // ---------- passphrase rules (local, no library) ----------
    const COMMON = ('password1234 password12345 password123456 passw0rd1234 qwertyuiop123 qwertyuiopasdf qwerty123456 1qaz2wsx3edc '
        + 'iloveyou1234 iloveyouforever letmein12345 welcome12345 administrator correcthorsebatterystaple trustno1trustno1 '
        + 'princess1234 sunshine1234 football1234 baseball1234 superman1234 starwars1234 dragon123456 monkey123456 '
        + 'abc123456789 123456789abc 1234567890qwerty qwertyuiop1234 asdfghjkl123 zxcvbnm12345 changeme1234 '
        + 'mypassword123 mysecretpassword secretpassword passwordpassword thisismypassword letmeinplease '
        + 'opensesame123 masterpassword hellohello123 helloworld123 whatever1234 nopassword123 '
        + 'q1w2e3r4t5y6 a1b2c3d4e5f6 1q2w3e4r5t6y 11111111111111 00000000000000 123123123123 '
        + 'michael12345 jennifer1234 jordan23jordan computer1234 internet1234 samsung12345 google123456 '
        + 'liverpool1234 chelsea12345 arsenal12345 pokemon12345 minecraft123 fortnite1234 batman123456 '
        + 'thequickbrownfox thequickbrownfoxjumps passphrase123 mypassphrase allyourbase iamthebest123 '
        + 'loveyoutoo123 freedom12345 shadow123456 master123456 killer123456 hunter123456 summer2024summer '
        + 'winter123456 spring123456 autumn123456 januaryfebruary qazwsxedcrfv qazwsxedc123 1234qwerasdf '
        + 'passwordqwerty qwertypassword adminadmin123 rootroot1234 testtest1234 guestguest123 '
        + 'mustang12345 harley123456 ranger123456 soccer123456 hockey123456 tigger123456 charlie12345').split(' ');
    const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1234567890', 'abcdefghijklmnopqrstuvwxyz'];

    /** null when acceptable, else a sentence saying why not. */
    function passphraseProblem(pass, email) {
        const p = String(pass || '').normalize('NFKC');
        const chars = Array.from(p);
        if (chars.length < 12) return 'Use at least 12 characters.';
        const low = p.toLowerCase();
        const local = String(email || '').split('@')[0].toLowerCase();
        if ((local.length >= 4 && low.includes(local)) || low.includes('reverb')) return 'Don’t use your email address or “ReVerb” in it.';
        if (new Set(chars).size < 6) return 'Too many repeated characters.';
        for (let u = 1; u <= 4; u++) {
            const unit = chars.slice(0, u).join('');
            if (low === unit.toLowerCase().repeat(Math.ceil(chars.length / u)).slice(0, low.length)) return 'Too many repeated characters.';
        }
        let run = 1, step = 0;
        for (let i = 1; i < chars.length; i++) {
            const d = chars[i].codePointAt(0) - chars[i - 1].codePointAt(0);
            if (Math.abs(d) !== 1) { run = 1; step = 0; } else if (d === step) run++; else { run = 2; step = d; }
            if (run >= 8) return 'That’s a sequence that’s easy to guess.';
        }
        const squashed = low.replace(/\s+/g, '');
        for (const row of ROWS) {
            for (let i = 0; i + 8 <= row.length; i++) {
                const seg = row.slice(i, i + 8);
                if (squashed.includes(seg) || squashed.includes([...seg].reverse().join(''))) return 'That’s a keyboard pattern that’s easy to guess.';
            }
        }
        const core = squashed.replace(/[\d\s!.?]+$/, '');
        if (COMMON.some((c) => c === squashed || c.replace(/\d+$/, '') === core)) return 'That’s one of the most common passwords.';
        return null;
    }

    // ---------- envelopes ----------
    function padBucket(len) {
        if (len <= MIN_PAD) return MIN_PAD;
        const step = 2 ** (Math.floor(Math.log2(len)) - 3);
        return Math.ceil(len / step) * step;
    }
    async function gzip(bytes) {
        const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
        return new Uint8Array(await new Response(s).arrayBuffer());
    }
    async function gunzipCapped(bytes, cap) {
        const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
        const parts = [];
        let n = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            n += value.length;
            if (n > cap) { reader.cancel().catch(() => {}); throw new Error('too_large'); }
            parts.push(value);
        }
        return concat(...parts);
    }
    const itemAad = (keyId, itemId, header) => enc.encode(`reverb-sync item v1|${keyId}|${itemId}|${hex(header)}`);

    /** obj = { schema:1, localId, editedAt, entry } or { schema:1, localId, editedAt, deleted:true }. */
    async function seal(keys, keyId, itemId, obj) {
        const tomb = obj.deleted === true;
        const json = enc.encode(JSON.stringify(obj));
        let body, flags;
        if (tomb) {
            if (json.length + 4 > TOMBSTONE_PAD) throw new Error('too_large');
            body = json; flags = FLAG_TOMBSTONE;
        } else { body = await gzip(json); flags = FLAG_GZIP; }
        const total = tomb ? TOMBSTONE_PAD : padBucket(4 + body.length);
        const plain = new Uint8Array(total);
        new DataView(plain.buffer).setUint32(0, body.length);
        plain.set(body, 4);
        const header = new Uint8Array([...MAGIC, FORMAT, flags]);
        const iv = rand(12);
        const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: itemAad(keyId, itemId, header) }, keys.contentKey, plain));
        return concat(header, iv, ct);
    }
    /** Opens and checks an envelope. Throws on anything not exactly as this browser would have sealed it. */
    async function open(keys, keyId, itemId, env) {
        if (!(env instanceof Uint8Array) || env.length < 34) throw new Error('bad_envelope');
        for (let i = 0; i < 4; i++) if (env[i] !== MAGIC[i]) throw new Error('bad_envelope');
        if (env[4] !== FORMAT || (env[5] !== FLAG_GZIP && env[5] !== FLAG_TOMBSTONE)) throw new Error('bad_envelope');
        const header = env.subarray(0, 6);
        const plain = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: env.subarray(6, 18), additionalData: itemAad(keyId, itemId, header) }, keys.contentKey, env.subarray(18)));
        const len = new DataView(plain.buffer).getUint32(0);
        if (len > plain.length - 4) throw new Error('bad_length');
        const body = plain.subarray(4, 4 + len);
        const tomb = env[5] === FLAG_TOMBSTONE;
        const json = tomb ? body : await gunzipCapped(body, MAX_PLAIN);
        const obj = JSON.parse(dec.decode(json));
        if (!obj || obj.schema !== 1 || typeof obj.localId !== 'string' || !Number.isFinite(obj.editedAt)) throw new Error('bad_item');
        if ((obj.deleted === true) !== tomb) throw new Error('bad_item');
        if (await itemIdFor(keys, obj.localId) !== itemId) throw new Error('bad_item');
        return obj;
    }

    // ---------- a meeting's fingerprint: what changed, without comparing transcripts byte by byte ----------
    function canonical(v) {
        if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
        if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
        return JSON.stringify(v === undefined ? null : v);
    }
    const transcriptHash = async (t) => b64(await sha256(String(t || '')));
    async function entryHash(entry, thash) {
        const t = thash !== undefined ? thash : await transcriptHash(entry.transcript);
        return b64(await sha256(canonical({ ...entry, transcript: t })));
    }

    return {
        ITERATIONS, supported, rand, b64, b64url, unb64, sha256, concat,
        passKek, recoveryKek, wrapDek, unwrapDek, openWrap, subKeys, importDek, checkKdf,
        makeKeyCheck, verifyKeyCheck, proofFor, itemIdFor,
        encodeRecovery, decodeRecovery, passphraseProblem,
        seal, open, padBucket, entryHash, transcriptHash, canonical,
    };
});
