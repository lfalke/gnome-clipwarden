// SPDX-License-Identifier: GPL-2.0-or-later

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import * as Duration from './lib/duration.js';
import * as Filters from './lib/filters.js';
import * as Fmt from './lib/format.js';

// Connects to `settings` for as long as `widget` lives.
function connectWhileAlive(widget, settings, signal, fn) {
    const id = settings.connect(signal, fn);
    widget.connect('destroy', () => settings.disconnect(id));
}

function switchRow(settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function spinRow(settings, key, title, subtitle, lower, upper, step = 1) {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 10}),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

// A time setting. Steps by 5 s below a minute, then ever coarser (see
// Duration.ladder), shown as 45 s, 5 min, 1 h 15 min or 2 d. Typing "90 s",
// "5 min" or "2h" works; a bare number is taken in the unit shown.
// The key holds seconds, or minutes with `unit: 'min'`. 0 shows `zeroLabel`.
function durationRow(settings, key, title, subtitle, {max, unit = 's', zeroLabel = 'Never'}) {
    const scale = unit === 'min' ? 60 : 1;
    const steps = Duration.ladder(max * scale, unit === 'min' ? 60 : 5);
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({lower: 0, upper: steps.length - 1, step_increment: 1, page_increment: 10}),
    });
    // The spin button sizes itself for the index digits; make room for "1 h 45 min".
    const spin = findChild(row, c => c instanceof Gtk.SpinButton);
    if (spin)
        spin.width_chars = 10;
    const seconds = () => steps[Math.round(row.value)];

    row.connect('output', () => {
        row.text = Duration.format(seconds(), zeroLabel);
        return true;
    });
    // GJS cannot return the parsed value from this handler, so it replaces the
    // text with the index and lets the default handler parse that.
    row.connect('input', () => {
        const typed = Duration.parse(row.text, seconds(), zeroLabel);
        row.text = String(typed === null ? Math.round(row.value) : Duration.nearest(steps, typed));
        return false;
    });

    // The adjustment holds an index into `steps`.
    let loading = false;
    const load = () => {
        loading = true;
        row.value = Duration.nearest(steps, settings.get_int(key) * scale);
        row.text = Duration.format(seconds(), zeroLabel); // `output` only runs on a change
        loading = false;
    };
    load();
    row.connect('notify::value', () => {
        if (loading)
            return;
        const v = Math.round(seconds() / scale);
        if (v !== settings.get_int(key))
            settings.set_int(key, v);
    });
    connectWhileAlive(row, settings, `changed::${key}`, load);
    return row;
}

function findChild(widget, pred) {
    if (pred(widget))
        return widget;
    for (let c = widget.get_first_child(); c; c = c.get_next_sibling()) {
        const found = findChild(c, pred);
        if (found)
            return found;
    }
    return null;
}

// The pause switch; its subtitle says when a timed pause ends.
function pauseRow(settings) {
    const row = switchRow(settings, 'paused', 'Pause capturing');
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const update = () => {
        const until = settings.get_int64('paused-until');
        row.subtitle = settings.get_boolean('paused') && until > 0
            ? `New copies are not recorded until ${Fmt.clockTime(until, iface.get_string('clock-format') === '12h')}`
            : 'New copies are not recorded. The top bar menu can pause for a set time.';
    };
    update();
    // An end time left over from a pause that ran out while the extension was
    // off would end this pause at once.
    row.connect('notify::active', () => {
        const until = settings.get_int64('paused-until');
        if (row.active && until !== 0 && until <= Date.now() / 1000)
            settings.set_int64('paused-until', 0);
    });
    connectWhileAlive(row, settings, 'changed::paused', update);
    connectWhileAlive(row, settings, 'changed::paused-until', update);
    return row;
}

// Switches for the built-in sensitive text checks, stored as the ids turned
// off in `disabled-detectors`.
function detectorGroup(settings) {
    const key = 'disabled-detectors';
    const group = new Adw.PreferencesGroup({
        title: 'Recognized as sensitive',
        description: 'Built-in checks used by "Hide sensitive-looking text". Matching copies are still recorded, but masked, removed sooner and cleared from the clipboard sooner. To never record something, add it to excluded text below.',
    });
    settings.bind('conceal-sensitive', group, 'sensitive', Gio.SettingsBindFlags.GET);

    const detectorSwitch = (id, title, subtitle, tooltip) => {
        const row = new Adw.SwitchRow({title, subtitle, tooltip_text: tooltip ?? ''});
        const load = () => {
            row.active = !settings.get_strv(key).includes(id);
        };
        load();
        row.connect('notify::active', () => {
            const off = settings.get_strv(key);
            const want = row.active ? off.filter(x => x !== id) : [...new Set([...off, id])];
            if (want.length !== off.length)
                settings.set_strv(key, want);
        });
        connectWhileAlive(row, settings, `changed::${key}`, load);
        return row;
    };

    group.add(detectorSwitch(Filters.RANDOM_ID, 'Generated passwords',
        'Single words that look random, like q7#Lm2$vX9pR4!tZ or ADS798jh1jad. Also catches most tokens below when their own check is off.',
        'A single word without spaces: 16 to 256 characters using at least three of lower case, upper case, digits and symbols, with little repetition; or 12 to 15 characters mixing upper case, lower case and digits, with digits in more than one place. URLs, file paths and e-mail addresses are not counted.'));

    const formats = new Adw.ExpanderRow({
        title: 'Known key and token formats',
        subtitle: Filters.SECRET_FORMATS.map(f => f.name).join(', '),
    });
    for (const f of Filters.SECRET_FORMATS)
        formats.add_row(detectorSwitch(f.id, f.name, f.example, f.re.source));
    const updateCount = () => {
        const off = settings.get_strv(key);
        const on = Filters.SECRET_FORMATS.filter(f => !off.includes(f.id)).length;
        formats.subtitle = `${on} of ${Filters.SECRET_FORMATS.length} checked. Hover a format to see its pattern.`;
    };
    updateCount();
    connectWhileAlive(formats, settings, `changed::${key}`, updateCount);
    group.add(formats);
    return group;
}

// Accelerator string such as <Super><Shift>v; applied when valid.
function shortcutRow(settings, key) {
    const row = new Adw.EntryRow({
        title: 'Open history (e.g. <Super><Shift>v)',
        use_markup: false, // titles are markup by default; <Super> is not a tag
        show_apply_button: true,
        text: settings.get_strv(key)[0] ?? '',
    });
    row.connect('apply', () => {
        const text = row.text.trim();
        if (text === '') {
            settings.set_strv(key, []);
            row.remove_css_class('error');
            return;
        }
        const [ok, keyval, mods] = Gtk.accelerator_parse(text);
        if (!ok || keyval === 0) {
            row.add_css_class('error');
            return;
        }
        row.remove_css_class('error');
        const name = Gtk.accelerator_name(keyval, mods);
        settings.set_strv(key, [name]);
        row.text = name;
    });
    return row;
}

// One item per line, stored as a string array.
function listGroup(settings, key, title, description) {
    const group = new Adw.PreferencesGroup({title, description});
    const buffer = new Gtk.TextBuffer({text: settings.get_strv(key).join('\n')});
    buffer.connect('changed', () => {
        const items = buffer.text.split('\n').map(s => s.trim()).filter(Boolean);
        settings.set_strv(key, items);
    });
    const view = new Gtk.TextView({
        buffer,
        monospace: true,
        top_margin: 8, bottom_margin: 8, left_margin: 8, right_margin: 8,
        height_request: 110,
    });
    const frame = new Gtk.Frame({child: view});
    group.add(frame);
    return group;
}

export default class ClipwardenPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const s = this.getSettings();
        window.set_default_size(640, 760);

        // --- General ---
        const general = new Adw.PreferencesPage({title: 'General', icon_name: 'edit-paste-symbolic'});

        const basics = new Adw.PreferencesGroup({title: 'General'});
        basics.add(shortcutRow(s, 'toggle-popup'));
        basics.add(switchRow(s, 'show-indicator', 'Top bar icon'));
        basics.add(pauseRow(s));
        general.add(basics);

        const history = new Adw.PreferencesGroup({
            title: 'History',
            description: 'History lives in memory only and is gone after logout. Pinned entries are exempt from these limits.',
        });
        history.add(spinRow(s, 'history-size', 'Maximum entries', 'Unpinned entries kept', 1, 1000));
        history.add(durationRow(s, 'history-ttl-minutes', 'Expire after',
            'Since last use', {max: 10080, unit: 'min'}));
        history.add(spinRow(s, 'max-text-kb', 'Largest text (KiB)',
            'Bigger copies are not recorded', 1, 16384, 64));
        general.add(history);

        const clearing = new Adw.PreferencesGroup({
            title: 'Clipboard clearing',
            description: 'Empties the clipboard itself, unless something new was copied in the meantime.',
        });
        clearing.add(durationRow(s, 'clipboard-clear-seconds', 'Clear after',
            'Since the copy', {max: 86400}));
        clearing.add(durationRow(s, 'sensitive-clear-seconds', 'Clear secrets after',
            'Password manager copies and sensitive-looking text', {max: 3600}));
        general.add(clearing);

        window.add(general);

        // --- Privacy ---
        const privacy = new Adw.PreferencesPage({
            title: 'Privacy',
            icon_name: 'dialog-password-symbolic',
            description: 'The history lives in memory only: nothing is written to disk, and nothing is ever sent over the network. It is gone after logout, a shell restart or disabling the extension.',
        });

        const secrets = new Adw.PreferencesGroup({title: 'Secrets'});
        secrets.add(switchRow(s, 'honour-secret-hint', 'Skip password manager copies',
            'Copies flagged secret (KeePassXC and others) are never read'));
        secrets.add(switchRow(s, 'conceal-sensitive', 'Hide sensitive-looking text',
            'Keys, tokens and random-looking strings are masked in the list'));
        secrets.add(durationRow(s, 'sensitive-ttl-seconds', 'Remove hidden entries after',
            'Since last use', {max: 86400, zeroLabel: 'Like others'}));
        secrets.add(switchRow(s, 'clear-on-lock', 'Clear history on screen lock',
            'Pinned entries are kept'));
        privacy.add(secrets);
        privacy.add(detectorGroup(s));

        privacy.add(listGroup(s, 'excluded-apps', 'Excluded apps',
            'One per line: app id (org.gnome.Ptyxis), WM class or name. Checked against the focused window when the copy happens, so a copy made from a background app is not caught.'));
        privacy.add(listGroup(s, 'exclusion-patterns', 'Excluded text',
            'One regular expression per line; matching copies are not recorded.'));

        window.add(privacy);

        // --- Images ---
        const imagesPage = new Adw.PreferencesPage({title: 'Images', icon_name: 'image-x-generic-symbolic'});
        const images = new Adw.PreferencesGroup({title: 'Images'});
        images.add(switchRow(s, 'capture-images', 'Record images'));
        images.add(spinRow(s, 'max-image-mb', 'Largest image (MiB)', 'Bigger images are not recorded', 1, 32));
        images.add(spinRow(s, 'image-budget-mb', 'Memory for images (MiB)',
            'Oldest unpinned images are dropped when exceeded', 1, 4096, 16));
        imagesPage.add(images);
        window.add(imagesPage);

        // --- About ---
        window.add(this._aboutPage(window));
    }

    _aboutPage(window) {
        const page = new Adw.PreferencesPage({title: 'About', icon_name: 'help-about-symbolic'});
        const group = new Adw.PreferencesGroup({
            title: this.metadata.name,
            description: this.metadata.description,
        });
        group.add(new Adw.ActionRow({
            title: 'Version',
            subtitle: this.metadata['version-name'] ?? String(this.metadata.version ?? ''),
            subtitle_selectable: true,
        }));
        group.add(new Adw.ActionRow({title: 'Author', subtitle: 'Lukas Falke'}));
        const url = this.metadata.url;
        if (url) {
            const source = new Adw.ActionRow({
                title: 'Source code and issues',
                subtitle: url,
                activatable: true,
            });
            source.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
            source.connect('activated', () =>
                new Gtk.UriLauncher({uri: url}).launch(window, null, null));
            group.add(source);
        }
        group.add(new Adw.ActionRow({title: 'License', subtitle: 'GPL-2.0-or-later'}));
        page.add(group);
        return page;
    }
}
