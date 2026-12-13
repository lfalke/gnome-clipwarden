// SPDX-License-Identifier: GPL-2.0-or-later
//
// In-memory clipboard history. Pure JavaScript (no GI imports) so it can be
// unit-tested with plain `gjs -m`.
//
// An entry is a plain object:
//   {id, key, kind: 'text'|'image', created, lastUsed, pinned, pinnedAt,
//    concealed, size, app, ...kind-specific fields}
// `key` identifies identical content (used for de-duplication).
//
// Limits (all optional, 0 or missing = unlimited):
//   historySize       max number of unpinned entries
//   ttlMs             unpinned entries expire this long after last use
//   sensitiveTtlMs    same, for concealed entries (0 = use ttlMs)
//   imageBudgetBytes  max total bytes of unpinned images (an entry's
//                     `memSize` if set, else its `size`)

export class History {
    constructor() {
        this._entries = [];
        this._nextId = 1;
    }

    get length() {
        return this._entries.length;
    }

    // Pinned entries first (oldest pin first, so they keep their place),
    // then the rest, most recently used first.
    list() {
        const pinned = this._entries.filter(e => e.pinned)
            .sort((a, b) => a.pinnedAt - b.pinnedAt);
        const rest = this._entries.filter(e => !e.pinned)
            .sort((a, b) => b.lastUsed - a.lastUsed);
        return [...pinned, ...rest];
    }

    get(id) {
        return this._entries.find(e => e.id === id) ?? null;
    }

    // Adds an item, or refreshes the existing entry with the same key.
    // Returns {entry, isNew, removed}; `removed` lists entries evicted by limits.
    add(item, now, limits = {}) {
        const existing = this._entries.find(e => e.key === item.key);
        if (existing) {
            existing.lastUsed = now;
            // A copy flagged sensitive stays concealed even if the earlier copy was not.
            existing.concealed ||= Boolean(item.concealed);
            if (item.app)
                existing.app = item.app;
            return {entry: existing, isNew: false, removed: this.enforce(limits)};
        }

        const entry = {
            ...item,
            id: this._nextId++,
            created: now,
            lastUsed: now,
            pinned: false,
            pinnedAt: 0,
            concealed: Boolean(item.concealed),
        };
        this._entries.push(entry);
        const removed = this.enforce(limits);
        return {entry, isNew: true, removed};
    }

    touch(id, now) {
        const e = this.get(id);
        if (e)
            e.lastUsed = now;
        return e;
    }

    remove(id) {
        const i = this._entries.findIndex(e => e.id === id);
        if (i === -1)
            return null;
        return this._entries.splice(i, 1)[0];
    }

    togglePin(id, now) {
        const e = this.get(id);
        if (!e)
            return null;
        e.pinned = !e.pinned;
        e.pinnedAt = e.pinned ? now : 0;
        // Unpinning counts as a use, so it does not expire right away.
        if (!e.pinned)
            e.lastUsed = now;
        return e;
    }

    // Removes unpinned entries (or all with {includePinned: true}).
    clear({includePinned = false} = {}) {
        const removed = this._entries.filter(e => includePinned || !e.pinned);
        this._entries = this._entries.filter(e => !removed.includes(e));
        return removed;
    }

    _ttlFor(entry, limits) {
        if (entry.pinned)
            return 0;
        if (entry.concealed && limits.sensitiveTtlMs > 0)
            return limits.ttlMs > 0
                ? Math.min(limits.sensitiveTtlMs, limits.ttlMs)
                : limits.sensitiveTtlMs;
        return limits.ttlMs > 0 ? limits.ttlMs : 0;
    }

    // Epoch ms at which the entry expires, or null if it does not.
    expiresAt(entry, limits = {}) {
        const ttl = this._ttlFor(entry, limits);
        return ttl > 0 ? entry.lastUsed + ttl : null;
    }

    // Removes expired entries. Returns them.
    prune(now, limits = {}) {
        const removed = this._entries.filter(e => {
            const at = this.expiresAt(e, limits);
            return at !== null && at <= now;
        });
        this._entries = this._entries.filter(e => !removed.includes(e));
        return removed;
    }

    // Earliest expiry time over all entries, or null.
    nextExpiry(limits = {}) {
        let next = null;
        for (const e of this._entries) {
            const at = this.expiresAt(e, limits);
            if (at !== null && (next === null || at < next))
                next = at;
        }
        return next;
    }

    // Applies count and image-size limits to unpinned entries, evicting the
    // least recently used first. Returns the evicted entries.
    enforce(limits = {}) {
        const removed = [];
        const unpinnedOldestFirst = () => this._entries
            .filter(e => !e.pinned)
            .sort((a, b) => a.lastUsed - b.lastUsed);

        if (limits.historySize > 0) {
            const unpinned = unpinnedOldestFirst();
            const excess = unpinned.length - limits.historySize;
            for (let i = 0; i < excess; i++)
                removed.push(unpinned[i]);
        }

        if (limits.imageBudgetBytes > 0) {
            const budget = limits.imageBudgetBytes;
            const cost = e => e.memSize ?? e.size ?? 0;
            const images = unpinnedOldestFirst()
                .filter(e => e.kind === 'image' && !removed.includes(e));
            // An image that alone exceeds the budget can never fit: drop it
            // instead of every image older than it.
            const fitting = [];
            for (const img of images)
                (cost(img) > budget ? removed : fitting).push(img);
            let total = fitting.reduce((sum, e) => sum + cost(e), 0);
            for (const img of fitting) {
                if (total <= budget)
                    break;
                removed.push(img);
                total -= cost(img);
            }
        }

        this._entries = this._entries.filter(e => !removed.includes(e));
        return removed;
    }
}
