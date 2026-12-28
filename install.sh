#!/usr/bin/env bash
# Install or update the extension for the current user.
set -euo pipefail
cd "$(dirname "$0")"
uuid=docker-panel@jainhardik120
zip=$(mktemp -d)
trap 'rm -r "$zip"' EXIT
gnome-extensions pack extension --force --out-dir "$zip" \
    --extra-source=lib --extra-source=icons --extra-source=common.css \
    --extra-source=stylesheet-dark.css --extra-source=stylesheet-light.css
gnome-extensions install --force "$zip/$uuid.shell-extension.zip"

# `gnome-extensions enable` refuses extensions the running Shell has not seen yet.
if ! gnome-extensions enable "$uuid" 2>/dev/null; then
    gjs -c "
        const s = new imports.gi.Gio.Settings({schema_id: 'org.gnome.shell'});
        const on = s.get_strv('enabled-extensions');
        if (!on.includes('$uuid')) s.set_strv('enabled-extensions', [...on, '$uuid']);
        imports.gi.Gio.Settings.sync();"
fi
echo 'Installed. Log out and back in to load this version.'
