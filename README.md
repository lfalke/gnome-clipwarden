# <img src="assets/icon.png" width="48" height="48" alt="" align="top"> ClipWarden

Clipboard history for GNOME Shell 50 that keeps everything in memory, stays
away from secrets and cleans up after itself.

<img src="assets/history-screenshot.png" width="968" alt="The history popup">

- **Popup** (no shortcut by default: set one in the settings, e.g.
  `Super+Shift+V`): search, list on the left, full preview of text
  or image on the right. Keyboard driven: `↑↓` select, `↵` copy, `Ctrl+P` pin,
  `Ctrl+R` reveal a hidden entry, `Shift+Del` remove, `Esc` close.
- **Panel menu**: the 5 most recent copies, click one to copy it again.
- **Memory only**: text and images live in gnome-shell's memory and are gone
  after logout, a shell restart or disabling the extension. Nothing is written
  to disk, not even a cache.
- **Secrets**: copies a password manager flags as secret
  (`x-kde-passwordManagerHint`, set by KeePassXC and others) are never read.
  Text that looks like a key, token or generated password is masked in the
  list and removed sooner. Each built-in check can be turned off in the
  settings.
- **Clipboard auto-clear**: the clipboard itself is emptied N seconds after a
  copy (shorter for secrets), unless something new was copied since.
- **Limits**: maximum entries, expiry after last use, largest text/image,
  total memory for images. Pinned entries are exempt.
- **Pause**: stop recording until resumed, or for 5 minutes, 15 minutes or an
  hour from the panel menu.
- **Pinned entries**: kept at the top, never expire. Also memory only, so
  they do not survive a logout.
- **Excluded apps and patterns**: copies made while an excluded app has focus,
  or matching a regex, are not recorded.

## Limits worth knowing

- Wayland does not tell the shell which app owns a copy. Excluded apps are
  checked against the *focused* window when the copy happens, so a copy made
  by a background app slips through. The secret hint is the reliable path for
  password managers.
- Only PNG images are recorded (every common app offers PNG when copying an
  image), and none above 40 megapixels: the size is checked from the header
  before decoding.
- Clearing puts an empty text on the clipboard rather than removing it, as
  mutter's clipboard manager would otherwise restore the old content.
- JavaScript cannot wipe memory. Removed entries are dropped and freed by the
  garbage collector, not overwritten.
- The heuristic for sensitive-looking text guesses. It masks and shortens the
  lifetime; it does not prevent recording. Use exclusion patterns for things
  that must never be recorded.

## Development

```sh
make test     # unit tests for the pure logic (gjs)
make check    # syntax check
make link     # compile schemas, symlink into ~/.local/share/gnome-shell/extensions
```

On Wayland, GNOME Shell only loads new or changed extension code after you log
out and back in. Then:

```sh
gnome-extensions enable clipwarden@lfalke
journalctl --user -f -o cat /usr/bin/gnome-shell   # logs
```

To test without logging out, run a nested shell (needs `mutter-dev-bin`):

```sh
make nested
```

`make pack` builds a zip in `dist/`.

## License

GPL-2.0-or-later. Some approaches (reading the clipboard through
`Meta.Selection` rather than `St.Clipboard` on GNOME 50, and skipping copies
with the password-manager hint) were inspired by
[ClipSafe](https://github.com/piharpi/clipsafe).
