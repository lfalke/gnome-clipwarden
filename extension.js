// SPDX-License-Identifier: GPL-2.0-or-later
//
// ClipWarden: memory-only clipboard history for GNOME Shell that respects
// secrets and clears the clipboard after a timeout.
//
// Nothing is written to disk: text and images live only in gnome-shell's
// memory and are gone after logout, a shell restart or disabling the
// extension. Copies flagged secret by a password manager are never read.

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {History} from './lib/history.js';
import * as Filters from './lib/filters.js';
import * as Images from './lib/images.js';
import {ClipboardMonitor, pickTextMime, pickImageMime} from './lib/clipboard.js';
import {Popup} from './lib/popup.js';

const THUMB_PX = 112;     // stored thumbnail, longest side (device pixels)
const PREVIEW_PX = 900;   // stored preview, longest side (device pixels)

const Indicator = GObject.registerClass(
class ClipwardenIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'ClipWarden');
        this._ext = ext;
        this._icon = new St.Icon({style_class: 'system-status-icon'});
        this.add_child(this._icon);

        const open = new PopupMenu.PopupMenuItem('Show history');
        open.connect('activate', () => ext.popup.open());
        this.menu.addMenuItem(open);

        this._pause = new PopupMenu.PopupSwitchMenuItem('Pause capturing', false);
        this._pause.connect('toggled', (_item, state) => ext.setPaused(state));
        this.menu.addMenuItem(this._pause);

        const clear = new PopupMenu.PopupMenuItem('Clear history (keeps pinned)');
        clear.connect('activate', () => ext.clearHistory());
        this.menu.addMenuItem(clear);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const prefs = new PopupMenu.PopupMenuItem('Settings');
        prefs.connect('activate', () => ext.openPreferences());
        this.menu.addMenuItem(prefs);

        this.sync();
    }

    sync() {
        const paused = this._ext.isPaused();
        this._icon.icon_name = paused ? 'media-playback-pause-symbolic' : 'edit-paste-symbolic';
        this._pause.setToggleState(paused);
    }
});

export default class ClipwardenExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._history = new History();
        this._expiryId = 0;
        this._clearId = 0;
        this._ownSensitive = false;

        this.popup = new Popup(this);
        (Main.layoutManager.modalDialogGroup ?? Main.layoutManager.uiGroup)
            .add_child(this.popup);

        this._settingsIds = [
            this._settings.connect('changed', (_s, key) => this._onSettingChanged(key)),
        ];
        this._syncIndicator();

        this._clipboard = new ClipboardMonitor(source => this._onOwnerChanged(source));

        Main.wm.addKeybinding('toggle-popup', this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this.popup.toggle());

        // unlock-dialog session mode keeps the history across a screen lock
        // (otherwise disable() would wipe it). While locked nothing is
        // captured and the UI is hidden.
        this._sessionId = Main.sessionMode.connect('updated', () => this._onSessionUpdated());
    }

    disable() {
        Main.wm.removeKeybinding('toggle-popup');
        Main.sessionMode.disconnect(this._sessionId);
        this._settingsIds.forEach(id => this._settings.disconnect(id));
        this._clipboard.destroy();
        this._removeSource('_expiryId');
        this._removeSource('_clearId');

        this.popup.destroy();
        this.popup = null;
        this._indicator?.destroy();
        this._indicator = null;

        this._history.clear({includePinned: true}).forEach(e => this._release(e));
        this._history = null;
        this._clipboard = null;
        this._settings = null;
    }

    // --- controller API used by the popup and indicator ---

    entries() {
        return this._history.list();
    }

    expiresAt(entry) {
        return this._history.expiresAt(entry, this._limits());
    }

    activate(entry) {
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
        return this._settings.get_boolean('paused');
    }

    setPaused(paused) {
        this._settings.set_boolean('paused', paused);
    }

    togglePaused() {
        this.setPaused(!this.isPaused());
    }

    // --- capture ---

    _onOwnerChanged(source) {
        this._removeSource('_clearId');
        if (!source)
            return;

        const own = this._clipboard.isOwn(source);
        const mimes = own ? [] : this._clipboard.mimetypes(source);
        const secret = Filters.hasSecretHint(mimes);
        const sensitive = secret || (own && this._ownSensitive);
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
            (this._settings.get_boolean('conceal-sensitive') && Filters.looksSensitive(text));
        if (concealed && !secret)
            this._scheduleClear(source, true); // shorter timeout now that we know

        this._add({
            kind: 'text',
            key: `t:${text}`,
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
        const hash = GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, bytes);
        const pixbuf = Images.decode(bytes);
        if (!pixbuf)
            return;

        this._add({
            kind: 'image',
            key: `i:${hash}`,
            mime,
            bytes,
            size: bytes.get_size(),
            width: pixbuf.get_width(),
            height: pixbuf.get_height(),
            thumb: Images.toContent(pixbuf, THUMB_PX, THUMB_PX),
            preview: Images.toContent(pixbuf, PREVIEW_PX, PREVIEW_PX),
            concealed: false,
            app: app?.name ?? '',
        });
    }

    _add(item) {
        const {entry, isNew, removed} = this._history.add(item, Date.now(), this._limits());
        if (!isNew)
            this._release(item); // keep the existing entry's content
        removed.filter(e => e !== entry).forEach(e => this._release(e));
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
    // was copied in the meantime.
    _scheduleClear(source, sensitive) {
        this._removeSource('_clearId');
        const secs = this._settings.get_int(
            sensitive ? 'sensitive-clear-seconds' : 'clipboard-clear-seconds');
        if (secs <= 0)
            return;
        this._clearId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._clearId = 0;
            this._clipboard.clear(source);
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleExpiry() {
        this._removeSource('_expiryId');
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

    _removeSource(field) {
        if (this[field])
            GLib.source_remove(this[field]);
        this[field] = 0;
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

    _applyLimits() {
        const limits = this._limits();
        const now = Date.now();
        [...this._history.prune(now, limits), ...this._history.enforce(limits)]
            .forEach(e => this._release(e));
        this._changed();
    }

    // Drops references to an entry's content so it can be freed.
    _release(entry) {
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
        if (key === 'paused') {
            this._indicator?.sync();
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

    _onSessionUpdated() {
        const locked = Main.sessionMode.isLocked;
        if (locked) {
            this.popup.close();
            if (this._settings.get_boolean('clear-on-lock'))
                this.clearHistory();
        }
        if (this._indicator)
            this._indicator.visible = !locked;
    }
}
