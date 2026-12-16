// SPDX-License-Identifier: GPL-2.0-or-later
// Run with: gjs -m test/run.js
import System from 'system';
import {History} from '../lib/history.js';
import * as F from '../lib/filters.js';
import * as Fmt from '../lib/format.js';
import * as Png from '../lib/png.js';
import * as D from '../lib/duration.js';
import GLib from 'gi://GLib';
import {
    contentKey, clearSeconds, pickTextMime, pickImageMime, isRestoredSecret,
} from '../lib/capture.js';

let failures = 0, count = 0;
function test(name, fn) {
    count++;
    try {
        fn();
    } catch (e) {
        failures++;
        print(`FAIL ${name}: ${e.message}`);
    }
}
function eq(a, b, msg = '') {
    const [ja, jb] = [JSON.stringify(a), JSON.stringify(b)];
    if (ja !== jb)
        throw new Error(`${msg} expected ${jb}, got ${ja}`);
}
const t = (text, extra = {}) => ({kind: 'text', key: `t:${text}`, text, size: text.length, ...extra});
const img = (name, size) => ({kind: 'image', key: `i:${name}`, size});
const texts = h => h.list().map(e => e.text ?? e.key);

// --- History ---
test('newest first, dedupe moves to top', () => {
    const h = new History();
    h.add(t('a'), 1); h.add(t('b'), 2); h.add(t('c'), 3);
    const r = h.add(t('a'), 4);
    eq(r.isNew, false);
    eq(texts(h), ['a', 'c', 'b']);
    eq(h.length, 3);
});

test('history size evicts least recently used, not pinned', () => {
    const h = new History();
    const a = h.add(t('a'), 1).entry;
    h.togglePin(a.id, 2);
    h.add(t('b'), 3); h.add(t('c'), 4);
    const r = h.add(t('d'), 5, {historySize: 2});
    eq(r.removed.map(e => e.text), ['b']);
    eq(texts(h), ['a', 'd', 'c']);
});

test('pinned entries listed first in pin order', () => {
    const h = new History();
    const a = h.add(t('a'), 1).entry, b = h.add(t('b'), 2).entry;
    h.add(t('c'), 3);
    h.togglePin(b.id, 4); h.togglePin(a.id, 5);
    eq(texts(h), ['b', 'a', 'c']);
    h.togglePin(b.id, 6);
    eq(texts(h), ['a', 'b', 'c']);
});

test('ttl expiry and sensitive ttl', () => {
    const h = new History();
    const limits = {ttlMs: 1000, sensitiveTtlMs: 100};
    h.add(t('plain'), 0);
    h.add(t('secret', {concealed: true}), 0);
    const p = h.add(t('pinned'), 0).entry;
    h.togglePin(p.id, 0);
    eq(h.nextExpiry(limits), 100);
    eq(h.prune(150, limits).map(e => e.text), ['secret']);
    eq(h.nextExpiry(limits), 1000);
    eq(h.prune(1000, limits).map(e => e.text), ['plain']);
    eq(texts(h), ['pinned']);
    eq(h.nextExpiry(limits), null);
});

test('sensitive ttl never longer than normal ttl', () => {
    const h = new History();
    const e = h.add(t('s', {concealed: true}), 0).entry;
    eq(h.expiresAt(e, {ttlMs: 50, sensitiveTtlMs: 100}), 50);
    eq(h.expiresAt(e, {ttlMs: 0, sensitiveTtlMs: 100}), 100);
    eq(h.expiresAt(e, {}), null);
});

test('touch refreshes ttl', () => {
    const h = new History();
    const e = h.add(t('a'), 0).entry;
    h.touch(e.id, 500);
    eq(h.prune(1200, {ttlMs: 1000}).length, 0);
    eq(h.prune(1500, {ttlMs: 1000}).length, 1);
});

test('image budget evicts oldest unpinned images', () => {
    const h = new History();
    const i1 = h.add(img('1', 40), 1).entry;
    h.add(img('2', 40), 2);
    h.add(t('x'), 3);
    h.togglePin(i1.id, 3);
    const r = h.add(img('3', 40), 4, {imageBudgetBytes: 50});
    eq(r.removed.map(e => e.key), ['i:2']);
    eq(texts(h), ['i:1', 'i:3', 'x']);
});

test('image larger than the budget evicts only itself', () => {
    const h = new History();
    h.add(img('1', 40), 1, {imageBudgetBytes: 100});
    h.add(img('2', 40), 2, {imageBudgetBytes: 100});
    const r = h.add(img('3', 160), 3, {imageBudgetBytes: 100});
    eq(r.removed.map(e => e.key), ['i:3']);
    eq(texts(h), ['i:2', 'i:1']);
});

test('image budget counts memSize when set', () => {
    const h = new History();
    h.add({...img('1', 10), memSize: 60}, 1);
    const r = h.add({...img('2', 10), memSize: 60}, 2, {imageBudgetBytes: 100});
    eq(r.removed.map(e => e.key), ['i:1']);
});

test('re-copy keeps concealed flag sticky', () => {
    const h = new History();
    h.add(t('a', {concealed: true}), 1);
    eq(h.add(t('a'), 2).entry.concealed, true);
    eq(h.add(t('b'), 3).entry.concealed, false);
    eq(h.add(t('b', {concealed: true}), 4).entry.concealed, true);
});

test('clear keeps pinned unless asked', () => {
    const h = new History();
    const a = h.add(t('a'), 1).entry;
    h.add(t('b'), 2);
    h.togglePin(a.id, 3);
    eq(h.clear().map(e => e.text), ['b']);
    eq(h.clear({includePinned: true}).map(e => e.text), ['a']);
    eq(h.length, 0);
});

// --- Filters ---
test('secret hint', () => {
    eq(F.hasSecretHint(['text/plain', 'x-kde-passwordManagerHint']), true);
    eq(F.hasSecretHint(['text/plain;charset=utf-8', 'UTF8_STRING']), false);
});

test('sensitive detection: positives', () => {
    for (const s of [
        'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
        'sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
        'AKIAIOSFODNN7EXAMPLE',
        '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
        'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
        'q7#Lm2$vX9pR4!tZw8Kd',
        'glpat-xxxxxxxxxxxxxxxxxxxx',
        '/Xk9#mP2qL!vR7$w4',
        '.q7#Lm2$vX9pR4!tZ',
        '~q7#Lm2$vX9pR4!tZ',
        'q7#Lm2@vX9pR4.tZw',
        'ADS798jh1jad',
        'k3Rt9pQ2xW7z',
        '/K7MDENGbPxRfiCYEXAMPLEKEYwJalrXUtnFEMI+a',
        '/K7MDENGb/PxRfiCYEXAMPLEKEYwJalrXUtnFEMI+a',
    ])
        eq(F.looksSensitive(s), true, s);
});

test('sensitive detection: negatives', () => {
    for (const s of [
        'hello world',
        'https://example.com/Some/Path?x=1&y=2',
        '/home/lukas/workspaces/private/Thing2.txt',
        'someone@example.com',
        'getUserName2()',
        'Lorem ipsum dolor sit amet, consectetur adipiscing elit',
        'aaaaaaaaaaaaaaaaaaaaAAAAAAAA1111',
        'git commit --amend --no-edit',
        '~/.config/Some-App/settings2.json',
        './build/Release/app-x86_64.AppImage',
        'first.Last+tag2@sub.example.org',
        'getUserName2',
        'getHTTP2Client',
        'fc54c7f3abe4',
        '2026-12-11T14',
        'Windows11Pro',
        'iPhone15ProMax',
        '/usr/include/c++/12/bits/stl_vector.h',
        '/home/user/.local/share/gnome-shell/extensions/clipwarden@example.org',
    ])
        eq(F.looksSensitive(s), false, s);
});

test('user patterns, invalid regex ignored', () => {
    eq(F.matchesAnyPattern('IBAN DE12 3456', ['(', '^IBAN']), true);
    eq(F.matchesAnyPattern('hello', ['(', '', '^x']), false);
});

test('app exclusion', () => {
    const snap = {id: 'keepassxc_keepassxc.desktop', wmClass: 'KeePassXC', name: 'KeePassXC'};
    const flat = {id: 'org.keepassxc.KeePassXC.desktop', wmClass: 'org.keepassxc.KeePassXC', name: 'KeePassXC'};
    const term = {id: 'org.gnome.Ptyxis.desktop', wmClass: 'org.gnome.Ptyxis', name: 'Terminal'};
    eq(F.isAppExcluded(snap, ['keepassxc']), true);
    eq(F.isAppExcluded(flat, ['KeePassXC']), true);
    eq(F.isAppExcluded(term, ['keepassxc', ' ']), false);
    eq(F.isAppExcluded(term, ['org.gnome.Ptyxis']), true);
    eq(F.isAppExcluded(term, ['ptyx']), false);
    eq(F.isAppExcluded(null, ['x']), false);
});

test('disabled detectors', () => {
    const gh = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    eq(F.looksSensitive(gh, ['github']), true, 'still looks random');
    eq(F.looksSensitive(gh, ['github', F.RANDOM_ID]), false);
    eq(F.looksSensitive('glpat-xxxxxxxxxxxxxxxxxxxx', ['gitlab']), false);
    eq(F.looksSensitive(gh, ['gitlab']), true);
    eq(F.looksSensitive('q7#Lm2$vX9pR4!tZw8Kd', [F.RANDOM_ID]), false);
    eq(F.looksSensitive('github_pat_' + 'a'.repeat(40), []), true);
    eq(new Set(F.SECRET_FORMATS.map(f => f.id)).size, F.SECRET_FORMATS.length, 'unique ids');
});

// --- Durations ---
// --- Capture ---
const bytesOf = str => new GLib.Bytes(new TextEncoder().encode(str));

test('content key hashes all bytes, past a NUL', () => {
    eq(contentKey('t', bytesOf('a\0b')) === contentKey('t', bytesOf('a\0c')), false);
    eq(contentKey('t', bytesOf('a\0b')), contentKey('t', bytesOf('a\0b')));
    eq(contentKey('t', bytesOf('x')) === contentKey('i', bytesOf('x')), false, 'prefix');
});

test('clear timeout: secrets never longer than normal copies', () => {
    eq(clearSeconds(300, 30, false), 300, 'normal copy');
    eq(clearSeconds(0, 30, false), 0, 'normal never');
    eq(clearSeconds(300, 30, true), 30, 'secret shorter');
    eq(clearSeconds(10, 30, true), 10, 'normal shorter');
    eq(clearSeconds(300, 0, true), 300, 'secret never falls back');
    eq(clearSeconds(0, 30, true), 30, 'only secret set');
    eq(clearSeconds(0, 0, true), 0, 'both never');
});

test('text and image mime choice', () => {
    eq(pickTextMime(['TEXT', 'text/plain', 'text/plain;charset=utf-8']), 'text/plain;charset=utf-8');
    eq(pickTextMime(['UTF8_STRING', 'text/plain']), 'UTF8_STRING');
    eq(pickTextMime(['text/plain;charset=iso-8859-1']), 'text/plain;charset=iso-8859-1');
    eq(pickTextMime(['image/png', 'text/html']), null);
    eq(pickImageMime(['image/jpeg', 'IMAGE/PNG']), 'IMAGE/PNG');
    eq(pickImageMime(['image/jpeg']), null);
});

test('restored copy after a secret one', () => {
    const text = ['text/plain;charset=utf-8'];
    eq(isRestoredSecret(true, true, text), true, 'restored text');
    eq(isRestoredSecret(false, true, text), false, 'previous copy not secret');
    eq(isRestoredSecret(true, false, text), false, 'not a foreign memory source');
    eq(isRestoredSecret(true, true, ['image/png']), false, 'image only');
    eq(isRestoredSecret(true, true, [...text, 'image/png']), false, 'text with image');
    eq(isRestoredSecret(true, true, []), false, 'no mimetypes');
});

test('duration ladder', () => {
    const s = D.ladder(86400);
    eq(s.slice(0, 3), [0, 5, 10]);
    eq(s.slice(11, 15), [55, 60, 120, 180]);
    const after = v => s[s.indexOf(v) + 1];
    eq(after(540), 600, '9 → 10 min');
    eq(after(600), 900, '10 → 15 min');
    eq(after(3300), 3600, '55 → 60 min');
    eq(after(3600), 4500, '1 h → 1 h 15');
    eq(after(9900), 10800, '2 h 45 → 3 h');
    eq(after(10800), 14400, '3 h → 4 h');
    eq(s[s.length - 1], 86400);
    const m = D.ladder(10080 * 60, 60);
    eq(m.slice(0, 3), [0, 60, 120]);
    eq(m.includes(43200), true, '12 h default');
    eq(m.includes(86400 + 43200), true, '1 d 12 h');
    eq(m[m.length - 1], 604800);
    eq(D.ladder(100).slice(-2), [60, 100]);
    eq(s[D.nearest(s, 42)], 40);
    eq(s[D.nearest(s, 89)], 60);
    eq(s[D.nearest(s, 1000)], 900, '17 min → 15 min');
});

test('duration format', () => {
    eq(D.format(0, 'Never'), 'Never');
    eq(D.format(45), '45 s');
    eq(D.format(300), '5 min');
    eq(D.format(3600), '1 h');
    eq(D.format(4500), '1 h 15 min');
    eq(D.format(86400), '1 d');
    eq(D.format(93600), '1 d 2 h');
});

test('duration parse', () => {
    eq(D.parse('90 s'), 90);
    eq(D.parse('5 min'), 300);
    eq(D.parse('5m'), 300);
    eq(D.parse('1h30'), 5400);
    eq(D.parse('1 h 15 min'), 4500);
    eq(D.parse('2 d'), 172800);
    eq(D.parse('1,5h'), 5400);
    eq(D.parse('Never', 0, 'Never'), 0);
    eq(D.parse('Same as others', 30, 'Same as others'), 0);
    eq(D.parse('20', 45), 20, 'bare number in seconds');
    eq(D.parse('20', 300), 1200, 'bare number in minutes');
    eq(D.parse('2', 7200), 7200, 'bare number in hours');
    eq(D.parse('5 parsecs'), null);
    eq(D.parse('abc'), null);
    eq(D.parse('5 min x'), null);
});

test('clock time', () => {
    const t = new Date(2026, 11, 12, 14, 5).getTime() / 1000;
    eq(Fmt.clockTime(t), '14:05');
    eq(Fmt.clockTime(t, true), '2:05 PM');
    eq(Fmt.clockTime(new Date(2026, 11, 12, 0, 30).getTime() / 1000, true), '12:30 AM');
});

// --- PNG ---
test('png header', () => {
    const head = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0x4e, 0x20, 0, 0, 0x04, 0x38]);
    eq(JSON.stringify(Png.pngSize(head)), '{"width":20000,"height":1080}');
    eq(Png.pngSize(head.slice(0, 20)), null);
    eq(Png.pngSize(new Uint8Array(24)), null);
    eq(JSON.stringify(Png.fitSize(1800, 900, 900, 900)), '{"width":900,"height":450}');
    eq(JSON.stringify(Png.fitSize(100, 50, 900, 900)), '{"width":100,"height":50}');
});

// --- Format ---
test('format helpers', () => {
    eq(Fmt.oneLine('  a\n\tb  c '), 'a b c');
    eq(Fmt.oneLine('abcdef', 3), 'abc…');
    eq(Fmt.age(59_000), '59s');
    eq(Fmt.age(3_600_000), '1h');
    eq(Fmt.bytes(2048), '2.0 KB');
    eq(Fmt.mask('ab'), '••••••••');
});

print(`${count - failures}/${count} passed`);
if (failures)
    System.exit(1);
