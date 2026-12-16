// SPDX-License-Identifier: GPL-2.0-or-later
//
// Capture helpers without Shell imports, so they can be unit-tested with
// plain `gjs -m`.

import GLib from 'gi://GLib';

// History key for clipboard content: `prefix` and a SHA-256 of the raw
// bytes. A hash, so the key does not keep the content alive after release;
// of the bytes, as the string checksum stops at the first NUL.
export function contentKey(prefix, bytes) {
    return `${prefix}:${GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, bytes)}`;
}

// Seconds until the clipboard is cleared, 0 for never. `normal` and
// `secret` are the two settings (0 = never). Secrets never stay longer than
// ordinary copies: they get the shorter of the two set values.
export function clearSeconds(normal, secret, sensitive) {
    if (!sensitive)
        return Math.max(0, normal);
    const set = [normal, secret].filter(v => v > 0);
    return set.length ? Math.min(...set) : 0;
}

export function pickTextMime(mimes) {
    const lower = mimes.map(m => m.toLowerCase());
    for (const want of ['text/plain;charset=utf-8', 'utf8_string', 'text/plain']) {
        const i = lower.indexOf(want);
        if (i !== -1)
            return mimes[i];
    }
    const i = lower.findIndex(m => m.startsWith('text/plain'));
    return i === -1 ? null : mimes[i];
}

// Only PNG is read: its size can be checked from the header before decoding
// (see png.js), and every common source (GTK, Qt, browsers, screenshots)
// offers it.
export function pickImageMime(mimes) {
    return mimes.find(m => m.toLowerCase() === 'image/png') ?? null;
}

// True for a copy that mutter's clipboard manager put back after a secret
// one: when the password manager clears its secret copy (or exits), mutter
// restores its saved copy as a text-only memory source, without the secret
// hint. `lastSecret`: the previous copy was secret; `foreignMemory`: the new
// source is an in-shell memory source that is not ours.
export function isRestoredSecret(lastSecret, foreignMemory, mimes) {
    return lastSecret && foreignMemory && pickTextMime(mimes) !== null &&
        !mimes.some(m => m.toLowerCase().startsWith('image/'));
}
