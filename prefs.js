// SPDX-License-Identifier: GPL-2.0-or-later

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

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

// A row that only shows text; the subtitle wraps.
function infoRow(title, subtitle) {
    return new Adw.ActionRow({title, subtitle, subtitle_lines: 0, activatable: false});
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
        basics.add(switchRow(s, 'paused', 'Pause capturing', 'New copies are not recorded'));
        general.add(basics);

        const history = new Adw.PreferencesGroup({
            title: 'History',
            description: 'History lives in memory only and is gone after logout. Pinned entries are exempt from these limits.',
        });
        history.add(spinRow(s, 'history-size', 'Maximum entries', 'Unpinned entries kept', 1, 1000));
        history.add(spinRow(s, 'history-ttl-minutes', 'Expire after (minutes)',
            'Since last use; 0 = never', 0, 10080, 5));
        history.add(spinRow(s, 'max-text-kb', 'Largest text (KiB)',
            'Bigger copies are not recorded', 1, 16384, 64));
        general.add(history);

        const clearing = new Adw.PreferencesGroup({
            title: 'Clipboard clearing',
            description: 'Empties the clipboard itself, unless something new was copied in the meantime.',
        });
        clearing.add(spinRow(s, 'clipboard-clear-seconds', 'Clear after (seconds)',
            '0 = never', 0, 86400, 30));
        clearing.add(spinRow(s, 'sensitive-clear-seconds', 'Clear secrets after (seconds)',
            'Password manager copies and sensitive-looking text; 0 = never', 0, 3600, 5));
        general.add(clearing);

        window.add(general);

        // --- Privacy ---
        const privacy = new Adw.PreferencesPage({title: 'Privacy', icon_name: 'dialog-password-symbolic'});

        const secrets = new Adw.PreferencesGroup({title: 'Secrets'});
        secrets.add(switchRow(s, 'honour-secret-hint', 'Skip password manager copies',
            'Copies flagged secret (KeePassXC and others) are never read'));
        secrets.add(switchRow(s, 'conceal-sensitive', 'Hide sensitive-looking text',
            'Keys, tokens and random-looking strings are masked in the list'));
        secrets.add(spinRow(s, 'sensitive-ttl-seconds', 'Remove hidden entries after (seconds)',
            '0 = same as other entries', 0, 86400, 30));
        secrets.add(switchRow(s, 'clear-on-lock', 'Clear history on screen lock',
            'Pinned entries are kept'));
        privacy.add(secrets);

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

        const privacy = new Adw.PreferencesGroup({title: 'Privacy'});
        privacy.add(infoRow('No network access',
            'ClipWarden never makes a network request. Nothing is sent anywhere.'));
        privacy.add(infoRow('Memory only',
            'Text and images stay in gnome-shell\'s memory. Nothing is written to disk, not even a cache, so the history is gone after logout, a shell restart or disabling the extension.'));
        page.add(privacy);

        const detection = new Adw.PreferencesGroup({
            title: 'How sensitive text is recognized',
            description: 'Recognized text is masked in the list and removed and cleared from the clipboard sooner (times on the General and Privacy pages). It is still recorded: use excluded text or apps for things that must never be.',
        });
        detection.add(infoRow('Password managers',
            'Copies marked secret (x-kde-passwordManagerHint, set by KeePassXC and others) are never read or recorded, unless turned off on the Privacy page.'));
        detection.add(infoRow('Known key and token formats',
            'Private keys (PEM, OpenSSH, PGP), JSON Web Tokens, GitHub, GitLab, npm and Hugging Face tokens, OpenAI and Anthropic API keys, Stripe secret keys, Slack tokens, AWS access key IDs and Google API keys.'));
        detection.add(infoRow('Generated passwords',
            'A single word without spaces that looks random: 16 to 256 characters using at least three of lower case, upper case, digits and symbols, with little repetition; or 12 to 15 characters mixing upper case, lower case and digits, with digits in more than one place (like ADS798jh1jad). URLs, file paths and e-mail addresses are not counted.'));
        page.add(detection);
        return page;
    }
}
