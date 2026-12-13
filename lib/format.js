// SPDX-License-Identifier: GPL-2.0-or-later
//
// Display helpers. Pure JavaScript.

export function oneLine(text, max = 200) {
    const t = text.replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max)}…` : t;
}

export function mask(text) {
    const n = Math.min(Math.max(text.length, 8), 16);
    return '•'.repeat(n);
}

export function age(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60)
        return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60)
        return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24)
        return `${h}h`;
    return `${Math.floor(h / 24)}d`;
}

export function bytes(n) {
    if (n < 1024)
        return `${n} B`;
    if (n < 1024 * 1024)
        return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// "in 45s" / "in 3m"; null when `at` is null.
export function expiresIn(at, now) {
    return at === null ? null : `in ${age(at - now)}`;
}

// Local time of day for a Unix time in seconds: "14:35", or "2:35 PM" with
// `twelveHour`.
export function clockTime(unixSeconds, twelveHour = false) {
    const d = new Date(unixSeconds * 1000);
    const m = String(d.getMinutes()).padStart(2, '0');
    if (!twelveHour)
        return `${String(d.getHours()).padStart(2, '0')}:${m}`;
    const h = d.getHours() % 12 || 12;
    return `${h}:${m} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
}
