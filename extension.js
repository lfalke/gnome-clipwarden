// SPDX-License-Identifier: GPL-2.0-or-later
//
// ClipWarden: memory-only clipboard history for GNOME Shell that respects
// secrets and clears the clipboard after a timeout.
//
// Nothing is written to disk: text and images live only in gnome-shell's
// memory and are gone after logout, a shell restart or disabling the
// extension. Copies flagged secret by a password manager are never read.

import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {History} from './lib/history.js';
import * as Filters from './lib/filters.js';
import {
    contentKey, clearSeconds, pickTextMime, pickImageMime, isRestoredSecret,
} from './lib/capture.js';
import * as Images from './lib/images.js';
import * as Fmt from './lib/format.js';
import {fitSize} from './lib/png.js';
import {ClipboardMonitor} from './lib/clipboard.js';
import {Popup} from './lib/popup.js';

const THUMB_PX = 112;     // stored thumbnail, longest side (device pixels)
const PREVIEW_PX = 900;   // stored preview, longest side (device pixels)
const MENU_RECENT = 5;    // recent copies shown in the panel menu
const PAUSE_CHOICES = [[5, 'For 5 minutes'], [15, 'For 15 minutes'], [60, 'For 1 hour'], [0, 'Until resumed']];

// Looks like PopupSeparatorMenuItem, which the menu hides automatically
// when it follows a section that was empty when the menu was built.
function separatorItem() {
    const item = new PopupMenu.PopupBaseMenuItem({
        style_class: 'popup-separator-menu-item',
        reactive: false,
        can_focus: false,
    });
    item.add_child(new St.Widget({
        style_class: 'popup-separator-menu-item-separator',
        x_expand: true,
        y_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    }));
    return item;
}

const Indicator = GObject.registerClass(
class ClipwardenIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'ClipWarden');
        this._ext = ext;
        this._icon = new St.Icon({style_class: 'system-status-icon'});
        this.add_child(this._icon);

        // Filled each time the menu opens, emptied when it closes, so the
        // menu holds no clipboard content while closed.
        this._recent = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._recent);
        this._menuOpenId = this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen)
                this._fillRecent();
            else
                this._recent.removeAll();
        });

        const open = new PopupMenu.PopupMenuItem('Show history');
        open.connect('activate', () => ext.popup.open());
        this.menu.addMenuItem(open);

        this._pause = new PopupMenu.PopupSubMenuMenuItem('Pause capturing');
        for (const [minutes, label] of PAUSE_CHOICES) {
            this._pause.menu.addAction(label, () => ext.setPaused(true, minutes));
        }
        this.menu.addMenuItem(this._pause);
        this._resume = new PopupMenu.PopupMenuItem('Resume capturing');
        this._resume.connect('activate', () => ext.setPaused(false));
        this.menu.addMenuItem(this._resume);

        const clear = new PopupMenu.PopupMenuItem('Clear history (keeps pinned)');
        clear.connect('activate', () => ext.clearHistory());
        this.menu.addMenuItem(clear);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const prefs = new PopupMenu.PopupMenuItem('Settings');
        prefs.connect('activate', () => ext.openPreferences());
        this.menu.addMenuItem(prefs);

        this.sync();
    }

    destroy() {
        this.menu.disconnect(this._menuOpenId);
        this._recent.destroy();
        this._recent = null;
        this._pause.destroy();
        this._pause = null;
        this._resume.destroy();
        this._resume = null;
        this._ext = null;
        super.destroy();
    }

    _fillRecent() {
        this._recent.removeAll();
        const recent = this._ext.entries()
            .slice() // list() puts pinned first; here only recency counts
            .sort((a, b) => b.lastUsed - a.lastUsed)
            .slice(0, MENU_RECENT);
        if (recent.length === 0) {
            const empty = new PopupMenu.PopupMenuItem('Clipboard history is empty');
            empty.sensitive = false;
            this._recent.addMenuItem(empty);
        } else {
            const now = Date.now();
            for (const entry of recent)
                this._recent.addMenuItem(this._recentItem(entry, now));
        }
        this._recent.addMenuItem(separatorItem());
    }

    _recentItem(entry, now) {
        const item = new PopupMenu.PopupBaseMenuItem();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        let text;
        if (entry.kind === 'image') {
            if (entry.thumb) {
                // Fit into 32×20 logical pixels.
                const fit = Math.min(1, 32 * scale / entry.thumb.width, 20 * scale / entry.thumb.height);
                item.add_child(new St.Widget({
                    style_class: 'clipwarden-menu-thumb',
                    content: entry.thumb.content,
                    width: Math.round(entry.thumb.width * fit),
                    height: Math.round(entry.thumb.height * fit),
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            } else {
                item.add_child(new St.Icon({
                    icon_name: 'image-x-generic-symbolic',
                    style_class: 'popup-menu-icon',
                }));
            }
            text = `Image ${entry.width}×${entry.height}`;
        } else {
            item.add_child(new St.Icon({
                icon_name: entry.concealed ? 'dialog-password-symbolic' : 'edit-paste-symbolic',
                style_class: 'popup-menu-icon',
            }));
            text = entry.concealed ? Fmt.mask(entry.text) : Fmt.oneLine(entry.text, 60);
        }
        const label = new St.Label({
            text,
            style_class: 'clipwarden-menu-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        item.add_child(label);
        item.label_actor = label;
        item.add_child(new St.Label({
            text: `${Fmt.age(now - entry.lastUsed)} ago`,
            style_class: 'clipwarden-menu-age',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        item.connect('activate', () => this._ext.activate(entry));
        return item;
    }

    sync() {
        const paused = this._ext.isPaused();
        this._icon.icon_name = paused ? 'media-playback-pause-symbolic' : 'edit-paste-symbolic';
        this._pause.visible = !paused;
        this._resume.visible = paused;
        const until = this._ext.pausedUntilText();
        this._resume.label.text = until ? `Resume capturing (paused until ${until})` : 'Resume capturing';
    }
});

export default class ClipwardenExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._history = new History();
        this._expiryId = 0;
        this._clearId = 0;
        this._pauseId = 0;
        this._clearSource = null;
        this._clearAt = 0;
        this._clearSensitive = false;
        this._ownSensitive = false;
        this._lastSecret = false;

        this.popup = new Popup(this);
        (Main.layoutManager.modalDialogGroup ?? Main.layoutManager.uiGroup)
            .add_child(this.popup);

        this._settingsIds = [
            this._settings.connect('changed', (_s, key) => this._onSettingChanged(key)),
        ];
        this._syncIndicator();
        this._syncPause();

        this._clipboard = new ClipboardMonitor(source => this._onOwnerChanged(source));

        this._keybindingAdded = false;
        this._syncKeybinding();
        this._sessionId = Main.sessionMode.connect('updated', () => this._onSessionUpdated());

        // GLib timers stop while the system sleeps, but expiry and clearing
        // are wall-clock deadlines: catch up on resume.
        this._sleepId = Gio.DBus.system.signal_subscribe('org.freedesktop.login1',
            'org.freedesktop.login1.Manager', 'PrepareForSleep', '/org/freedesktop/login1',
            null, Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _sig, params) => {
                const [sleeping] = params.deepUnpack();
                if (!sleeping)
                    this._onResume();
            });
    }

    // ClipWarden uses the unlock-dialog session mode so that locking the
    // screen does not call disable(), which would wipe the memory-only
    // history. While locked nothing is captured, the popup is closed, the
    // indicator is hidden and the keybinding is removed (_onSessionUpdated).
    disable() {
        this._removeKeybinding();
        Main.sessionMode.disconnect(this._sessionId);
        Gio.DBus.system.signal_unsubscribe(this._sleepId);
        this._settingsIds.forEach(id => this._settings.disconnect(id));
        // Nothing would clear a secret left on the clipboard: clear it now.
        if (this._clearSource && this._clearSensitive)
            this._clipboard.clear(this._clearSource);
        this._clipboard.destroy();
        if (this._expiryId) {
            GLib.Source.remove(this._expiryId);
            this._expiryId = 0;
        }
        if (this._pauseId) {
            GLib.Source.remove(this._pauseId);
            this._pauseId = 0;
        }
        this._cancelClear();

        this.popup.destroy();
        this.popup = null;
        this._indicator?.destroy();
        this._indicator = null;

        this._history.clear({includePinned: true}).forEach(e => this._release(e));
        this._history = null;
        this._clipboard = null;
        this._interface = null;
        this._settings = null;
    }

    // --- controller API used by the popup and indicator ---

    entries() {
        this._pruneExpired();
        return this._history.list();
    }

    expiresAt(entry) {
        return this._history.expiresAt(entry, this._limits());
    }

    activate(entry) {
        this._pruneExpired();
        if (!this._history.get(entry.id)) {
            this._changed(); // expired while the popup was open
            return;
        }
        this._history.touch(entry.id, Date.now());
        this._ownSensitive = entry.concealed;
        if (entry.kind === 'image')
            this._clipboard.set(entry.mime, entry.bytes);
        else
            this._clipboard.setText(entry.text);
        this._changed();
    }

    togglePin(entry) {
        this._history.togglePin(entry.id, Date.now());
        this._applyLimits();
    }

    remove(entry) {
        const removed = this._history.remove(entry.id);
        if (removed)
            this._release(removed);
        this._changed();
    }

    clearHistory() {
        this._history.clear().forEach(e => this._release(e));
        this._changed();
    }

    isPaused() {
        if (!this._settings.get_boolean('paused'))
            return false;
        const until = this._settings.get_int64('paused-until');
        return until === 0 || Date.now() / 1000 < until; // a missed timer still ends the pause
    }

    // Pauses for `minutes`, or until resumed when 0.
    setPaused(paused, minutes = 0) {
        const until = paused && minutes > 0 ? Math.round(Date.now() / 1000) + minutes * 60 : 0;
        // 'changed' fires on each write and _syncPause() resets the end time
        // while 'paused' is false, so set 'paused' first.
        this._settings.set_boolean('paused', paused);
        this._settings.set_int64('paused-until', until);
    }

    // "14:35" while a timed pause runs, else null.
    pausedUntilText() {
        const until = this._settings.get_int64('paused-until');
        if (!this.isPaused() || until === 0)
            return null;
        const twelveHour = this._interfaceSettings().get_string('clock-format') === '12h';
        return Fmt.clockTime(until, twelveHour);
    }

    _interfaceSettings() {
        this._interface ??= new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        return this._interface;
    }

    togglePaused() {
        this.setPaused(!this.isPaused());
    }

    // --- capture ---

    _onOwnerChanged(source) {
        this._cancelClear();
        if (!source)
            return; // keep _lastSecret: a restored copy may follow
        if (this._clipboard.isBlank(source)) {
            this._lastSecret = false; // our clear; nothing left to protect
            return;
        }

        const own = this._clipboard.isOwn(source);
        const mimes = own ? [] : this._clipboard.mimetypes(source);
        // The password manager cleared its secret copy or exited, and
        // mutter's clipboard manager put its saved copy back. Finish the
        // clear the password manager asked for.
        if (isRestoredSecret(this._lastSecret, this._clipboard.isForeignMemory(source), mimes)) {
            this._clearSoon(source);
            return;
        }
        const secret = Filters.hasSecretHint(mimes);
        const sensitive = secret || (own && this._ownSensitive);
        // Only a password manager's copy: mutter restores nothing of our own.
        this._lastSecret = secret;
        this._scheduleClear(source, sensitive);

        if (own || Main.sessionMode.isLocked || this.isPaused())
            return;
        if (secret && this._settings.get_boolean('honour-secret-hint'))
            return; // never read the content

        const app = this._focusedApp();
        if (Filters.isAppExcluded(app, this._settings.get_strv('excluded-apps')))
            return;

        const textMime = pickTextMime(mimes);
        if (textMime) {
            this._captureText(source, textMime, app, secret).catch(logError);
            return;
        }
        const imageMime = pickImageMime(mimes);
        if (imageMime && this._settings.get_boolean('capture-images'))
            this._captureImage(source, imageMime, app).catch(logError);
    }

    async _captureText(source, mime, app, secret) {
        const limit = this._settings.get_int('max-text-kb') * 1024;
        const bytes = await this._clipboard.read(source, mime, limit);
        if (!bytes || !this._history)
            return;
        const text = new TextDecoder().decode(bytes.toArray());
        if (!text.trim())
            return;
        if (Filters.matchesAnyPattern(text, this._settings.get_strv('exclusion-patterns')))
            return;

        const concealed = secret ||
            (this._settings.get_boolean('conceal-sensitive') &&
                Filters.looksSensitive(text, this._settings.get_strv('disabled-detectors')));
        if (concealed && !secret)
            this._scheduleClear(source, true); // shorter timeout now that we know

        this._add({
            kind: 'text',
            key: contentKey('t', bytes),
            text,
            size: bytes.get_size(),
            concealed,
            app: app?.name ?? '',
        });
    }

    async _captureImage(source, mime, app) {
        const limit = this._settings.get_int('max-image-mb') * 1024 * 1024;
        const bytes = await this._clipboard.read(source, mime, limit);
        if (!bytes || bytes.get_size() === 0 || !this._history)
            return;
        const budget = this._limits().imageBudgetBytes;
        if (budget > 0 && bytes.get_size() > budget)
            return; // could only be stored by evicting every other image

        // Check the dimensions before decoding anything.
        const size = Images.pngSize(bytes);
        if (!size || size.width * size.height > Images.MAX_PIXELS)
            return;
        const fit = fitSize(size.width, size.height, PREVIEW_PX, PREVIEW_PX);
        const pixbuf = await Images.decodeAsync(bytes, fit.width, fit.height);
        if (!pixbuf || !this._history)
            return;

        const preview = Images.toContent(pixbuf, PREVIEW_PX, PREVIEW_PX);
        const thumb = Images.toContent(pixbuf, THUMB_PX, THUMB_PX);
        this._add({
            kind: 'image',
            key: contentKey('i', bytes),
            mime,
            bytes,
            size: bytes.get_size(),
            // What the entry really holds, for the image budget.
            memSize: bytes.get_size() + (preview?.bytes ?? 0) + (thumb?.bytes ?? 0),
            width: size.width,
            height: size.height,
            thumb,
            preview,
            concealed: false,
            app: app?.name ?? '',
        });
    }

    _add(item) {
        const {entry, isNew, removed} = this._history.add(item, Date.now(), this._limits());
        if (!isNew)
            this._release(item); // keep the existing entry's content
        removed.forEach(e => this._release(e));
        this._changed();
    }

    _focusedApp() {
        const win = global.display.focus_window;
        if (!win)
            return null;
        const app = Shell.WindowTracker.get_default().get_window_app(win);
        return {
            id: app?.get_id() ?? '',
            name: app?.get_name() ?? win.get_wm_class() ?? '',
            wmClass: win.get_wm_class() ?? '',
        };
    }

    // --- timers ---

    // Empties the clipboard after the configured time, unless something else
    // was copied in the meantime. Does nothing if `source` no longer owns the
    // clipboard, so a late capture cannot replace a newer copy's timer.
    _scheduleClear(source, sensitive) {
        if (!this._clipboard.isCurrent(source))
            return;
        // Keep an earlier deadline already set for this copy.
        const secs = clearSeconds(this._settings.get_int('clipboard-clear-seconds'),
            this._settings.get_int('sensitive-clear-seconds'), sensitive);
        if (secs <= 0)
            return; // keep any timer this copy already has
        const at = Date.now() + secs * 1000;
        if (this._clearSource === source && this._clearId && this._clearAt <= at) {
            this._clearSensitive ||= sensitive;
            return;
        }
        this._cancelClear();
        this._clearSource = source;
        this._clearAt = at;
        this._clearSensitive = sensitive;
        this._armClear();
    }

    _armClear() {
        if (this._clearId) {
            GLib.Source.remove(this._clearId);
            this._clearId = 0;
        }
        const secs = Math.max(1, Math.ceil((this._clearAt - Date.now()) / 1000));
        this._clearId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._clearId = 0;
            this._clearNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Clears `source` right away, from the main loop rather than inside the
    // owner-changed emission. Counts as a pending secret clear, so disable()
    // still clears it.
    _clearSoon(source) {
        this._clearSource = source;
        this._clearAt = Date.now();
        this._clearSensitive = true;
        if (this._clearId)
            GLib.Source.remove(this._clearId);
        this._clearId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._clearId = 0;
            this._clearNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearNow() {
        const source = this._clearSource;
        this._cancelClear();
        this._clipboard.clear(source);
    }

    _cancelClear() {
        if (this._clearId) {
            GLib.Source.remove(this._clearId);
            this._clearId = 0;
        }
        this._clearSource = null;
        this._clearSensitive = false;
    }

    // Ends a timed pause at its time. Also clears a stale end time once the
    // pause is over, however it ended.
    _syncPause() {
        if (this._pauseId) {
            GLib.Source.remove(this._pauseId);
            this._pauseId = 0;
        }
        const paused = this._settings.get_boolean('paused');
        const until = this._settings.get_int64('paused-until');
        if (!paused) {
            if (until !== 0)
                this._settings.set_int64('paused-until', 0);
            return;
        }
        if (until === 0)
            return;
        const secs = Math.ceil(until - Date.now() / 1000);
        if (secs <= 0) {
            this._settings.set_boolean('paused', false);
            return;
        }
        this._pauseId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._pauseId = 0;
            this._syncPause(); // unpauses, or re-arms if woken early
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleExpiry() {
        if (this._expiryId) {
            GLib.Source.remove(this._expiryId);
            this._expiryId = 0;
        }
        const next = this._history.nextExpiry(this._limits());
        if (next === null)
            return;
        const secs = Math.max(1, Math.ceil((next - Date.now()) / 1000));
        this._expiryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._expiryId = 0;
            this._history.prune(Date.now(), this._limits()).forEach(e => this._release(e));
            this._changed();
            return GLib.SOURCE_REMOVE;
        });
    }

    // --- housekeeping ---

    _limits() {
        const s = this._settings;
        return {
            historySize: s.get_int('history-size'),
            ttlMs: s.get_int('history-ttl-minutes') * 60_000,
            sensitiveTtlMs: s.get_int('sensitive-ttl-seconds') * 1000,
            imageBudgetBytes: s.get_int('image-budget-mb') * 1024 * 1024,
        };
    }

    // Removes expired entries without refreshing the popup (safe to call from
    // entries()).
    _pruneExpired() {
        const removed = this._history.prune(Date.now(), this._limits());
        if (removed.length === 0)
            return;
        removed.forEach(e => this._release(e));
        this._scheduleExpiry();
    }

    _applyLimits() {
        const limits = this._limits();
        const now = Date.now();
        [...this._history.prune(now, limits), ...this._history.enforce(limits)]
            .forEach(e => this._release(e));
        this._changed();
    }

    // Drops references to an entry's content so it can be freed.
    _release(entry) {
        entry.key = '';
        entry.text = '';
        entry.bytes = null;
        entry.thumb = null;
        entry.preview = null;
    }

    _changed() {
        this._scheduleExpiry();
        this.popup?.refresh();
    }

    _onSettingChanged(key) {
        if (key === 'paused' || key === 'paused-until') {
            this._syncPause();
            this._indicator?.sync();
            this.popup?.syncPaused();
        } else if (key === 'show-indicator') {
            this._syncIndicator();
        } else if (['history-size', 'history-ttl-minutes', 'sensitive-ttl-seconds',
            'image-budget-mb'].includes(key)) {
            this._applyLimits();
        }
    }

    _syncIndicator() {
        const want = this._settings.get_boolean('show-indicator');
        if (want && !this._indicator) {
            this._indicator = new Indicator(this);
            Main.panel.addToStatusArea(this.uuid, this._indicator);
        } else if (!want && this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        if (this._indicator)
            this._indicator.visible = !Main.sessionMode.isLocked;
    }

    _onResume() {
        if (this._clearSource) {
            if (Date.now() >= this._clearAt)
                this._clearNow();
            else
                this._armClear();
        }
        this._applyLimits(); // prunes and reschedules expiry
        this._syncPause();
    }

    // Only while unlocked: no keyboard handling on the lock screen.
    _syncKeybinding() {
        if (Main.sessionMode.isLocked) {
            this._removeKeybinding();
            return;
        }
        if (this._keybindingAdded)
            return;
        // The popup is system-modal, so the binding does not fire while it is
        // open: it closes itself when it sees this action.
        this.popup.toggleAction = Main.wm.addKeybinding('toggle-popup', this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this.popup.toggle());
        this._keybindingAdded = true;
    }

    _removeKeybinding() {
        if (!this._keybindingAdded)
            return;
        Main.wm.removeKeybinding('toggle-popup');
        this._keybindingAdded = false;
        if (this.popup)
            this.popup.toggleAction = null;
    }

    _onSessionUpdated() {
        const locked = Main.sessionMode.isLocked;
        this._syncKeybinding();
        if (locked) {
            this.popup.close();
            if (this._settings.get_boolean('clear-on-lock'))
                this.clearHistory();
        }
        if (this._indicator)
            this._indicator.visible = !locked;
    }
}
