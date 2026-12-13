// SPDX-License-Identifier: GPL-2.0-or-later
// Run with: gjs -m test/run.js
import System from 'system';
import {History} from '../lib/history.js';
import * as F from '../lib/filters.js';
import * as Fmt from '../lib/format.js';
import * as Png from '../lib/png.js';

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
