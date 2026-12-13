// SPDX-License-Identifier: GPL-2.0-or-later
//
// Thin wrapper around Meta.Selection (the compositor's clipboard).
//
// St.Clipboard is deliberately not used: on GNOME 50 its get_content() can
// double-free the GBytes of in-shell sources (screenshots, our own
// paste-back). Meta.Selection.transfer_async avoids that.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';

const CLIPBOARD = Meta.SelectionType.SELECTION_CLIPBOARD;

export class ClipboardMonitor {
    // onChange(source) is called for every clipboard owner change; source
    // may be null when the clipboard was emptied.
    constructor(onChange) {
        this._selection = global.display.get_selection();
        this._own = null;
        this._current = null;
        this._changedId = this._selection.connect('owner-changed',
            (_sel, type, source) => {
                if (type !== CLIPBOARD)
                    return;
                this._current = source ?? null;
                onChange(this._current);
            });
    }

    destroy() {
        if (this._changedId)
            this._selection.disconnect(this._changedId);
        this._changedId = 0;
        this._selection = null;
        this._own = null;
        this._current = null;
    }

    isCurrent(source) {
        return source !== null && source === this._current;
    }

    isOwn(source) {
        return source !== null && source === this._own;
    }

    mimetypes(source) {
        try {
            return source?.get_mimetypes() ?? [];
        } catch {
            return [];
        }
    }

    // Reads up to `limit` bytes of `mime` from the current owner. Resolves to
    // null on error, if the content is larger than `limit`, or if the owner
    // changed while reading (so a read can never pick up a later copy, e.g.
    // a password copied right after).
    read(source, mime, limit) {
        return new Promise(resolve => {
            if (!this._selection || !this.isCurrent(source)) {
                resolve(null);
                return;
            }
            const stream = Gio.MemoryOutputStream.new_resizable();
            this._selection.transfer_async(CLIPBOARD, mime, limit + 1, stream, null,
                (sel, res) => {
                    try {
                        sel.transfer_finish(res);
                        stream.close(null);
                        const bytes = stream.steal_as_bytes();
                        if (!this.isCurrent(source) || bytes.get_size() > limit)
                            resolve(null);
                        else
                            resolve(bytes);
                    } catch {
                        resolve(null);
                    }
                });
        });
    }

    // Puts content on the clipboard. Returns the new source.
    set(mime, bytes) {
        const source = Meta.SelectionSourceMemory.new(mime, bytes);
        this._own = source; // before set_owner: owner-changed fires synchronously
        this._selection?.set_owner(CLIPBOARD, source);
        return source;
    }

    setText(text) {
        return this.set('text/plain;charset=utf-8',
            new GLib.Bytes(new TextEncoder().encode(text)));
    }

    // Empties the clipboard if `source` still owns it.
    clear(source) {
        if (this._selection && this.isCurrent(source))
            this._selection.unset_owner(CLIPBOARD, source);
    }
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

export function pickImageMime(mimes) {
    return mimes.find(m => m.toLowerCase() === 'image/png') ??
        mimes.find(m => m.toLowerCase().startsWith('image/')) ?? null;
}
