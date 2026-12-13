UUID := clipwarden@lfalke
EXT_DIR := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
SOURCES := metadata.json extension.js prefs.js stylesheet.css lib/*.js LICENSE

.PHONY: all schemas test check link unlink pack nested clean

all: schemas

schemas: schemas/gschemas.compiled
schemas/gschemas.compiled: schemas/*.gschema.xml
	glib-compile-schemas --strict schemas/

test:
	gjs -m test/run.js

# Syntax check of all modules (resolves nothing, just parses).
check:
	@for f in extension.js prefs.js lib/*.js; do \
		node --input-type=module --check < $$f || exit 1; \
	done; echo "syntax ok"

# Development install: symlink this checkout into the extensions dir.
link: schemas
	mkdir -p $(dir $(EXT_DIR))
	ln -sfn $(CURDIR) $(EXT_DIR)
	@echo "Linked. Log out and back in (Wayland), then: gnome-extensions enable $(UUID)"

unlink:
	rm -f $(EXT_DIR)

pack:
	mkdir -p dist
	gnome-extensions pack --force --out-dir=dist \
		--extra-source=lib --extra-source=LICENSE --schema=schemas/org.gnome.shell.extensions.clipwarden.gschema.xml .

# Nested GNOME Shell for testing without logging out (needs mutter-dev-bin
# for the devkit viewer). Logs go to the terminal.
nested: schemas
	dbus-run-session gnome-shell --devkit --wayland

clean:
	rm -rf dist schemas/gschemas.compiled
