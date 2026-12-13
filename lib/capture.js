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
