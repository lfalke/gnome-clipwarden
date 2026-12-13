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
        this._blank = null;
        this._current = null;
        this._changedId = this._selection.connect('owner-changed',
            (_sel, type, source) => {
                if (type !== CLIPBOARD)
                    return;
                // mutter's clipboard manager answers an emptied clipboard by
                // setting its saved copy from inside the same emission, so the
                // NULL can arrive after the source that replaced it. Ignore it
                // then: the clipboard is not empty.
                if (!source && this._current?.is_active())
                    return;
                this._current = source ?? null;
                // Drop our pasted-back content once it is no longer offered.
                if (this._own && source !== this._own)
                    this._own = null;
                if (this._blank && source !== this._blank)
                    this._blank = null;
                onChange(this._current);
            });
    }

    destroy() {
        if (this._changedId)
            this._selection.disconnect(this._changedId);
        this._changedId = 0;
        this._selection = null;
        this._own = null;
        this._blank = null;
        this._current = null;
    }

    isCurrent(source) {
        return source !== null && source === this._current;
    }

    isOwn(source) {
        return source !== null && source === this._own;
    }

    // True for the empty source clear() puts on the clipboard.
    isBlank(source) {
        return source !== null && source === this._blank;
    }

    // True for an in-shell memory source that is not ours: mutter's clipboard
    // manager restoring its saved copy, a screenshot, another extension.
    isForeignMemory(source) {
        return source instanceof Meta.SelectionSourceMemory &&
            !this.isOwn(source) && !this.isBlank(source);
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
    //
    // unset_owner() would not work: mutter's clipboard manager answers a
    // clipboard without owner by putting its saved copy of the content back.
    // An empty source of our own leaves nothing to restore, and mutter saves
    // the empty content in place of the old one.
    clear(source) {
        if (!this._selection || !this.isCurrent(source))
            return;
        this._own = null;
        const blank = Meta.SelectionSourceMemory.new('text/plain;charset=utf-8',
            new GLib.Bytes(new Uint8Array(0)));
        this._blank = blank; // before set_owner: owner-changed fires synchronously
        this._selection.set_owner(CLIPBOARD, blank);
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

// Only PNG is read: its size can be checked from the header before decoding
// (see png.js), and every common source (GTK, Qt, browsers, screenshots)
// offers it.
export function pickImageMime(mimes) {
    return mimes.find(m => m.toLowerCase() === 'image/png') ?? null;
}
