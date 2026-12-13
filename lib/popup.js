// SPDX-License-Identifier: GPL-2.0-or-later
//
// The history popup: a modal overlay with a search field, the list on the
// left and a large preview on the right.

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Fmt from './format.js';

const PREVIEW_TEXT_MAX = 20000;
const HINTS = '↵ copy   ↑↓ select   Ctrl+P pin   Ctrl+R reveal   Shift+Del remove   Esc close';

const TOOLTIP_DELAY_MS = 500;

// Calls `callback` on a primary-button click (press and release on `actor`).
// The events stop here, so parents (the row, the backdrop) do not see them.
function onClicked(actor, callback) {
    let pressed = false;
    const setPressed = value => {
        pressed = value;
        if (value)
            actor.add_style_pseudo_class('active');
        else
            actor.remove_style_pseudo_class('active');
    };
    actor.connect('button-press-event', (_a, event) => {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        setPressed(true);
        return Clutter.EVENT_STOP;
    });
    actor.connect('button-release-event', (_a, event) => {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY || !pressed)
            return Clutter.EVENT_PROPAGATE;
        setPressed(false);
        callback();
        return Clutter.EVENT_STOP;
    });
    actor.connect('leave-event', () => {
        setPressed(false);
        return Clutter.EVENT_PROPAGATE;
    });
}

function wrappingLabel(text, styleClass) {
    const label = new St.Label({text, style_class: styleClass, x_expand: true});
    label.clutter_text.line_wrap = true;
    label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return label;
}

// `controller` provides:
//   entries()            list of history entries (pinned first)
//   activate(entry)      put entry on the clipboard
//   togglePin(entry), remove(entry), clearHistory()
//   isPaused(), pausedUntilText(), togglePaused(), openPreferences()
//   expiresAt(entry)     epoch ms or null
export const Popup = GObject.registerClass(
class ClipwardenPopup extends St.Widget {
    _init(controller) {
        super._init({
            style_class: 'clipwarden-backdrop',
            reactive: true,
            visible: false,
        });
        // Cover the whole stage, like the shell's ModalDialog, so a click
        // anywhere outside the panel closes the popup.
        this.add_constraint(new Clutter.BindConstraint({
            source: global.stage,
            coordinate: Clutter.BindCoordinate.ALL,
        }));
        this._controller = controller;
        this._grab = null;
        this._query = '';
        this._shown = [];
        this._rows = [];
        this._selected = 0;
        this._revealed = new Set();

        // Click outside the panel closes; the panel swallows its own clicks.
        this.connect('button-press-event', () => {
            this.close();
            return Clutter.EVENT_STOP;
        });

        this._panel = new St.BoxLayout({
            style_class: 'clipwarden-panel',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
        });
        this._panel.connect('button-press-event', () => Clutter.EVENT_STOP);
        this.add_child(this._panel);

        this._buildHeader();
        this._buildBody();

        this._footer = new St.Label({style_class: 'clipwarden-footer', text: HINTS});
        this._panel.add_child(this._footer);

        // St has no tooltips; one label above everything, moved to the
        // hovered button.
        this._tooltip = new St.Label({style_class: 'clipwarden-tooltip', visible: false});
        this.add_child(this._tooltip);
        this._tooltipId = 0;
        this._tooltipActor = null;
    }

    // Icon button. Clicks are taken from the raw press and release events:
    // St.Button's click gesture did not fire inside the list rows on GNOME 50.
    _iconButton(iconName, tooltip, onClick, extraClass = '') {
        const button = new St.Bin({
            style_class: `clipwarden-icon-button ${extraClass}`,
            reactive: true,
            track_hover: true,
            can_focus: false,
            accessible_name: tooltip,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: iconName, style_class: 'clipwarden-icon'}),
        });
        button.connect('notify::hover', () => {
            if (button.hover)
                this._scheduleTooltip(button, tooltip);
            else
                this._hideTooltip();
        });
        // refresh() rebuilds the rows, possibly under the pointer.
        button.connect('destroy', () => {
            if (this._tooltipActor === button)
                this._hideTooltip();
        });
        onClicked(button, () => {
            this._hideTooltip();
            onClick();
        });
        return button;
    }

    _scheduleTooltip(actor, text) {
        this._hideTooltip();
        this._tooltipActor = actor;
        this._tooltipId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOOLTIP_DELAY_MS, () => {
            this._tooltipId = 0;
            if (!this.isOpen || this._tooltipActor !== actor)
                return GLib.SOURCE_REMOVE;
            this._tooltip.text = text;
            this._tooltip.show();
            // The backdrop covers the stage, so stage coordinates apply.
            const [x, y] = actor.get_transformed_position();
            const [w, h] = actor.get_transformed_size();
            const [, tw] = this._tooltip.get_preferred_width(-1);
            const [, th] = this._tooltip.get_preferred_height(-1);
            const gap = 6 * (this._scale ?? 1);
            let tx = Math.round(x + (w - tw) / 2);
            tx = Math.max(0, Math.min(tx, global.stage.width - tw));
            let ty = Math.round(y + h + gap);
            if (ty + th > global.stage.height)
                ty = Math.round(y - th - gap);
            this._tooltip.set_position(tx, ty);
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideTooltip() {
        if (this._tooltipId)
            GLib.source_remove(this._tooltipId);
        this._tooltipId = 0;
        this._tooltipActor = null;
        this._tooltip.hide();
    }

    _buildHeader() {
        const header = new St.BoxLayout({style_class: 'clipwarden-header'});

        this._search = new St.Entry({
            style_class: 'clipwarden-search',
            hint_text: 'Search clipboard history…',
            can_focus: true,
            x_expand: true,
        });
        this._search.set_primary_icon(new St.Icon({
            icon_name: 'edit-find-symbolic',
            style_class: 'clipwarden-search-icon',
        }));
        this._search.clutter_text.connect('text-changed', () => {
            this._query = this._search.get_text().trim().toLowerCase();
            this._selected = 0;
            this.refresh();
        });
        this._search.clutter_text.connect('key-press-event',
            (_actor, event) => this._onKeyPress(event));
        header.add_child(this._search);

        this._pausedLabel = new St.Label({
            text: 'Paused',
            style_class: 'clipwarden-paused-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._pausedLabel);

        this._pauseButton = this._iconButton('media-playback-pause-symbolic',
            'Pause capturing', () => {
                this._controller.togglePaused(); // syncPaused() follows via the settings
            });
        header.add_child(this._pauseButton);
        header.add_child(this._iconButton('edit-clear-all-symbolic',
            'Clear history (keeps pinned)', () => this._controller.clearHistory()));
        header.add_child(this._iconButton('emblem-system-symbolic', 'Settings', () => {
            this.close();
            this._controller.openPreferences();
        }));

        this._panel.add_child(header);
    }

    _buildBody() {
        const body = new St.BoxLayout({style_class: 'clipwarden-body', y_expand: true});
        // List and preview get half each, whatever their content, so the
        // preview does not change width with the selected entry.
        body.layout_manager.homogeneous = true;

        this._list = new St.BoxLayout({
            style_class: 'clipwarden-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._listScroll = new St.ScrollView({
            style_class: 'clipwarden-list-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
        });
        this._listScroll.child = this._list;
        body.add_child(this._listScroll);

        const preview = new St.BoxLayout({
            style_class: 'clipwarden-preview',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
        });
        this._previewBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._previewScroll = new St.ScrollView({
            style_class: 'clipwarden-preview-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            y_expand: true,
        });
        this._previewScroll.child = this._previewBox;
        preview.add_child(this._previewScroll);
        this._previewMeta = wrappingLabel('', 'clipwarden-preview-meta');
        preview.add_child(this._previewMeta);
        body.add_child(preview);

        this._panel.add_child(body);
    }

    get isOpen() {
        return this._grab !== null;
    }

    toggle() {
        if (this.isOpen)
            this.close();
        else
            this.open();
    }

    open() {
        if (this.isOpen)
            return;

        // Centre the panel on the monitor with the pointer.
        const mon = Main.layoutManager.currentMonitor;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const w = Math.round(Math.min(960 * scale, mon.width * 0.92));
        const h = Math.round(Math.min(580 * scale, mon.height * 0.8));
        this._panel.set_size(w, h);
        this._panel.set_position(
            mon.x + Math.round((mon.width - w) / 2),
            mon.y + Math.round((mon.height - h) / 3));
        // Half the panel's inner width, minus the preview's padding.
        this._previewWidth = Math.round((w - 40 * scale) / 2) - 24 * scale;
        this._previewHeight = h - 160 * scale;
        this._scale = scale;

        this.show();
        // GNOME 50 removed Clutter.Grab.get_seat_state(); the grab is assumed
        // to succeed, as the shell's own switcher popups do.
        this._grab = Main.pushModal(this, {actionMode: Shell.ActionMode.SYSTEM_MODAL});

        this._selected = 0;
        this._search.set_text(''); // triggers refresh() if it was not empty
        this.syncPaused();
        this.refresh();
        global.stage.set_key_focus(this._search.clutter_text);
    }

    close() {
        if (!this.isOpen)
            return;
        Main.popModal(this._grab);
        this._grab = null;
        this._hideTooltip();
        this.hide();
        this._revealed.clear();
        // Drop references to clipboard content held by the UI.
        this._list.destroy_all_children();
        this._previewBox.destroy_all_children();
        this._previewMeta.text = '';
        this._rows = [];
        this._shown = [];
    }

    vfunc_key_press_event(event) {
        // Keys that reach the overlay itself (focus outside the entry).
        return this._onKeyPress(event);
    }

    syncPaused() {
        const paused = this._controller.isPaused();
        const until = this._controller.pausedUntilText();
        this._pausedLabel.text = until ? `Paused until ${until}` : 'Paused';
        this._pausedLabel.visible = paused;
        if (paused)
            this._pauseButton.add_style_pseudo_class('checked');
        else
            this._pauseButton.remove_style_pseudo_class('checked');
    }

    _matches(entry) {
        if (!this._query)
            return true;
        const hay = entry.kind === 'image'
            ? `image ${entry.width}x${entry.height} ${entry.app ?? ''}`
            : `${entry.text} ${entry.app ?? ''}`;
        return hay.toLowerCase().includes(this._query);
    }

    // Rebuilds the list from the controller's entries. Cheap enough for a
    // few hundred entries; only runs while open.
    refresh() {
        if (!this.isOpen)
            return;

        const selectedId = this._shown[this._selected]?.id;
        this._list.destroy_all_children();
        this._rows = [];
        this._shown = this._controller.entries().filter(e => this._matches(e));

        if (this._shown.length === 0) {
            this._list.add_child(new St.Label({
                text: this._query ? 'No matches' : 'Clipboard history is empty',
                style_class: 'clipwarden-empty',
                x_align: Clutter.ActorAlign.CENTER,
            }));
            this._showPreview(null);
            return;
        }

        const now = Date.now();
        const hasPinned = this._shown[0].pinned;
        let headerDone = false;
        this._shown.forEach((entry, i) => {
            if (i === 0 && hasPinned)
                this._list.add_child(this._sectionHeader('Pinned'));
            if (hasPinned && !entry.pinned && !headerDone) {
                this._list.add_child(this._sectionHeader('History'));
                headerDone = true;
            }
            const row = this._buildRow(entry, i, now);
            this._rows.push(row);
            this._list.add_child(row);
        });

        // Keep the selection on the same entry if it is still there.
        const keep = this._shown.findIndex(e => e.id === selectedId);
        if (keep !== -1 && this._query === this._lastQuery)
            this._selected = keep;
        this._lastQuery = this._query;
        this._selected = Math.min(this._selected, this._shown.length - 1);
        this._updateSelection();
    }

    _sectionHeader(text) {
        return new St.Label({text, style_class: 'clipwarden-section'});
    }

    // A row: thumbnail or icon, text and age, then the action buttons.
    // Clicking the row outside the buttons copies the entry.
    _buildRow(entry, index, now) {
        const box = new St.BoxLayout({style_class: 'clipwarden-row-box', x_expand: true});

        if (entry.kind === 'image' && entry.thumb) {
            // Fit into 56×36 logical pixels.
            const s = this._scale;
            const fit = Math.min(1, 56 * s / entry.thumb.width, 36 * s / entry.thumb.height);
            box.add_child(new St.Widget({
                style_class: 'clipwarden-thumb',
                content: entry.thumb.content,
                width: Math.round(entry.thumb.width * fit),
                height: Math.round(entry.thumb.height * fit),
                y_align: Clutter.ActorAlign.CENTER,
            }));
        } else if (entry.concealed) {
            box.add_child(new St.Icon({
                icon_name: 'dialog-password-symbolic',
                style_class: 'clipwarden-icon clipwarden-concealed-icon',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        let text;
        if (entry.kind === 'image')
            text = `Image ${entry.width}×${entry.height}`;
        else if (entry.concealed && !this._revealed.has(entry.id))
            text = Fmt.mask(entry.text);
        else
            text = Fmt.oneLine(entry.text);
        const label = new St.Label({
            text,
            style_class: 'clipwarden-row-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(label);

        box.add_child(new St.Label({
            text: Fmt.age(now - entry.lastUsed),
            style_class: 'clipwarden-row-age',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const row = new St.BoxLayout({
            style_class: 'clipwarden-row',
            reactive: true,
            track_hover: true,
            x_expand: true,
        });
        row.add_child(box);
        // The icon buttons stop their own clicks, so this only sees clicks on
        // the rest of the row.
        onClicked(row, () => this._activate(entry));
        row.add_child(this._iconButton('edit-copy-symbolic', 'Copy',
            () => this._activate(entry)));
        row.add_child(this._iconButton('view-pin-symbolic',
            entry.pinned ? 'Unpin' : 'Pin', () => this._controller.togglePin(entry),
            entry.pinned ? 'clipwarden-pinned' : 'clipwarden-unpinned'));
        row.add_child(this._iconButton('edit-delete-symbolic', 'Remove',
            () => this._controller.remove(entry)));

        // Motion (not enter) so rows scrolling under a still pointer do not
        // steal the keyboard selection.
        row.connect('motion-event', () => {
            if (this._selected !== index) {
                this._selected = index;
                this._updateSelection(false);
            }
            return Clutter.EVENT_PROPAGATE;
        });
        return row;
    }

    _updateSelection(scroll = true) {
        this._rows.forEach((row, i) => {
            if (i === this._selected)
                row.add_style_pseudo_class('selected');
            else
                row.remove_style_pseudo_class('selected');
        });
        const row = this._rows[this._selected];
        if (scroll && row)
            this._scrollTo(row);
        this._showPreview(this._shown[this._selected] ?? null);
    }

    _scrollTo(row) {
        const adj = this._listScroll.vadjustment;
        if (!adj || !row.has_allocation())
            return;
        const box = row.get_allocation_box();
        if (this._selected === 0)
            adj.value = 0;
        else if (box.y1 < adj.value)
            adj.value = box.y1;
        else if (box.y2 > adj.value + adj.page_size)
            adj.value = box.y2 - adj.page_size;
    }

    _showPreview(entry) {
        this._previewBox.destroy_all_children();
        if (!entry) {
            this._previewMeta.text = '';
            return;
        }

        if (entry.kind === 'image') {
            if (entry.preview) {
                const fit = Math.min(1,
                    this._previewWidth / entry.preview.width,
                    this._previewHeight / entry.preview.height);
                this._previewBox.add_child(new St.Widget({
                    style_class: 'clipwarden-preview-image',
                    content: entry.preview.content,
                    width: Math.round(entry.preview.width * fit),
                    height: Math.round(entry.preview.height * fit),
                    x_align: Clutter.ActorAlign.CENTER,
                }));
            }
        } else if (entry.concealed && !this._revealed.has(entry.id)) {
            this._previewBox.add_child(wrappingLabel(
                `${Fmt.mask(entry.text)}\n\nHidden: looks like a secret. Ctrl+R to reveal.`,
                'clipwarden-preview-text clipwarden-preview-hidden'));
        } else {
            let text = entry.text;
            if (text.length > PREVIEW_TEXT_MAX)
                text = `${text.slice(0, PREVIEW_TEXT_MAX)}\n… (${text.length - PREVIEW_TEXT_MAX} more characters)`;
            this._previewBox.add_child(wrappingLabel(text, 'clipwarden-preview-text'));
        }
        if (this._previewScroll.vadjustment)
            this._previewScroll.vadjustment.value = 0;

        const now = Date.now();
        const parts = [];
        parts.push(entry.kind === 'image'
            ? `${entry.width}×${entry.height} ${entry.mime}`
            : `${entry.text.length} characters`);
        parts.push(Fmt.bytes(entry.size));
        if (entry.app)
            parts.push(`from ${entry.app}`);
        parts.push(`copied ${Fmt.age(now - entry.created)} ago`);
        if (entry.pinned) {
            parts.push('pinned');
        } else {
            const exp = Fmt.expiresIn(this._controller.expiresAt(entry), now);
            if (exp)
                parts.push(`expires ${exp}`);
        }
        if (entry.concealed)
            parts.push('sensitive');
        this._previewMeta.text = parts.join(' · ');
    }

    _activate(entry) {
        this._controller.activate(entry);
        this.close();
    }

    _move(delta) {
        if (this._shown.length === 0)
            return;
        this._selected = Math.max(0, Math.min(this._shown.length - 1, this._selected + delta));
        this._updateSelection();
    }

    _onKeyPress(event) {
        // The toggle shortcut closes the popup (set by the extension).
        if (this.toggleAction && global.display.get_keybinding_action(
            event.get_key_code(), event.get_state()) === this.toggleAction) {
            this.close();
            return Clutter.EVENT_STOP;
        }

        const sym = event.get_key_symbol();
        const state = event.get_state();
        const ctrl = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const shift = (state & Clutter.ModifierType.SHIFT_MASK) !== 0;
        const entry = this._shown[this._selected] ?? null;

        switch (sym) {
        case Clutter.KEY_Escape:
            if (this._query)
                this._search.set_text('');
            else
                this.close();
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Up:
        case Clutter.KEY_KP_Up:
            this._move(-1);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Down:
        case Clutter.KEY_KP_Down:
            this._move(1);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Up:
            this._move(-8);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Down:
            this._move(8);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
        case Clutter.KEY_ISO_Enter:
            if (entry)
                this._activate(entry);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Delete:
        case Clutter.KEY_KP_Delete:
            if (shift && entry) {
                this._controller.remove(entry);
                return Clutter.EVENT_STOP;
            }
            break;
        case Clutter.KEY_p:
        case Clutter.KEY_P:
            if (ctrl && entry) {
                this._controller.togglePin(entry);
                return Clutter.EVENT_STOP;
            }
            break;
        case Clutter.KEY_r:
        case Clutter.KEY_R:
            if (ctrl && entry?.concealed) {
                if (this._revealed.has(entry.id))
                    this._revealed.delete(entry.id);
                else
                    this._revealed.add(entry.id);
                this.refresh();
                return Clutter.EVENT_STOP;
            }
            break;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    destroy() {
        this.close();
        this._hideTooltip();
        super.destroy();
    }
});
