#!/usr/bin/env bash
# Throwaway Docker daemon + headless GNOME session for testing the panel.
#   run.sh daemon | shell [WxH] | eval 'JS' | env CMD | log | stop [shell]
#   run.sh window         interactive, in a window, using your REAL Docker
# Nothing here touches the real session or the real Docker data.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
run=${XDG_RUNTIME_DIR:?}/docker-panel-test
export SOCK=$run/docker/docker.sock
mkdir -p "$run"

case ${1:-} in
daemon)
    mkdir -p "$run/docker"
    docker run -d --rm --privileged --name docker-panel-test --memory 1500m \
        -v "$run/docker:/var/run" docker:dind \
        dockerd -H unix:///var/run/docker.sock --group "$(id -g)" >/dev/null
    for _ in $(seq 60); do docker -H "unix://$SOCK" info >/dev/null 2>&1 && exit 0; sleep 0.5; done
    echo 'daemon did not start' >&2; exit 1 ;;
shell)
    size=${2:-1280x1000}
    mkdir -p "$run"/{data/gnome-shell/extensions,config,cache,state,rt}
    chmod 700 "$run/rt"
    # Ptyxis starts its commands through the user systemd.
    ln -sfn "$XDG_RUNTIME_DIR/systemd" "$run/rt/systemd"; ln -sfn "$XDG_RUNTIME_DIR/bus" "$run/rt/bus"
    ln -sfn "$root/extension" "$run/data/gnome-shell/extensions/docker-panel@jainhardik120"
    ln -sfn "$here/driver@docker-panel.test" "$run/data/gnome-shell/extensions/driver@docker-panel.test"
    glib-compile-schemas "$root/extension/schemas"
    export XDG_DATA_HOME=$run/data XDG_CONFIG_HOME=$run/config XDG_CACHE_HOME=$run/cache XDG_STATE_HOME=$run/state
    export GSETTINGS_BACKEND=keyfile
    unset DISPLAY WAYLAND_DISPLAY
    mkdir -p "$run/data/applications" "$run/rt/keyring"
    cp ~/.local/share/applications/dev.warp.*.desktop "$run/data/applications/" 2>/dev/null || true
    cat > "$run/start.sh" <<IN
export XDG_RUNTIME_DIR=$run/rt
echo "\$DBUS_SESSION_BUS_ADDRESS" > $run/bus
s=$root/extension/schemas
gsettings set org.gnome.shell enabled-extensions "['docker-panel@jainhardik120','driver@docker-panel.test']"
gsettings set org.gnome.shell welcome-dialog-last-shown-version 99
gsettings set org.gnome.desktop.interface color-scheme prefer-dark
gsettings set org.gnome.desktop.interface accent-color red
gsettings --schemadir \$s set org.gnome.shell.extensions.docker-panel socket-path "${DP_SOCKET:-$SOCK}"
# An empty keyring of its own; Warp waits for one at startup.
echo -n test | gnome-keyring-daemon --unlock --components=secrets --control-directory=$run/rt/keyring >/dev/null
exec gnome-shell --headless --mode=ubuntu --virtual-monitor $size --wayland-display dp-test
IN
    systemd-run --user --quiet --unit docker-panel-test-shell --collect -p MemoryMax=2000M -p KillMode=control-group \
        -E XDG_DATA_HOME -E XDG_CONFIG_HOME -E XDG_CACHE_HOME -E XDG_STATE_HOME -E GSETTINGS_BACKEND -E PATH \
        dbus-run-session -- bash "$run/start.sh"
    for _ in $(seq 60); do
        "$0" eval 'return 1' >/dev/null 2>&1 && exit 0; sleep 0.5
    done
    echo 'shell did not start' >&2; "$0" log | tail -30; exit 1 ;;
window) # interactive session in a window, against the REAL Docker, without the test driver
    mkdir -p "$run"/{data/gnome-shell/extensions,data/applications,config,cache,state,rt/keyring}
    chmod 700 "$run/rt"
    glib-compile-schemas "$root/extension/schemas"
    ln -sfn "$root/extension" "$run/data/gnome-shell/extensions/docker-panel@jainhardik120"
    for f in systemd bus pipewire-0 pipewire-0-manager; do ln -sfn "$XDG_RUNTIME_DIR/$f" "$run/rt/$f"; done
    cp ~/.local/share/applications/dev.warp.*.desktop "$run/data/applications/" 2>/dev/null || true
    # Skip the welcome screen of the self-built Warp.
    mkdir -p "$run/config/warp-oss"
    cp ~/.config/warp-oss/{settings.toml,user_preferences.json} "$run/config/warp-oss/" 2>/dev/null || true
    display=$(systemctl --user show-environment | sed -n 's/^WAYLAND_DISPLAY=//p')
    cat > "$run/window.sh" <<IN
export XDG_RUNTIME_DIR=$run/rt
gsettings set org.gnome.shell enabled-extensions "['docker-panel@jainhardik120']"
gsettings set org.gnome.shell welcome-dialog-last-shown-version 99
gsettings set org.gnome.desktop.interface color-scheme "$(gsettings get org.gnome.desktop.interface color-scheme | tr -d "'")"
gsettings set org.gnome.desktop.interface accent-color "$(gsettings get org.gnome.desktop.interface accent-color | tr -d "'")"
gsettings --schemadir $root/extension/schemas reset org.gnome.shell.extensions.docker-panel socket-path
echo -n test | gnome-keyring-daemon --unlock --components=secrets --control-directory=$run/rt/keyring >/dev/null
# The viewer adds its own monitor; a --virtual-monitor would get the top bar, out of sight.
exec gnome-shell --devkit --mode=ubuntu --wayland-display dp-window
IN
    systemd-run --user --quiet --unit docker-panel-window --collect -p MemoryMax=2000M \
        -E XDG_DATA_HOME="$run/data" -E XDG_CONFIG_HOME="$run/config" -E XDG_CACHE_HOME="$run/cache" \
        -E XDG_STATE_HOME="$run/state" -E GSETTINGS_BACKEND=keyfile -E PATH \
        -E WAYLAND_DISPLAY="$XDG_RUNTIME_DIR/$display" \
        dbus-run-session -- bash "$run/window.sh" ;;
eval)
    DBUS_SESSION_BUS_ADDRESS=$(cat "$run/bus") gjs -m "$here/eval.js" "$2" ;;
env) # run a program inside the test session
    shift
    env DBUS_SESSION_BUS_ADDRESS="$(cat "$run/bus")" XDG_RUNTIME_DIR="$run/rt" WAYLAND_DISPLAY=dp-test GSETTINGS_BACKEND=keyfile \
        XDG_DATA_HOME="$run/data" XDG_CONFIG_HOME="$run/config" "$@" ;;
log) journalctl --user -u docker-panel-test-shell -o cat --no-pager --since "${2:--30min}" ;;
stop)
    systemctl --user stop docker-panel-window 2>/dev/null || true
    systemctl --user stop docker-panel-test-shell 2>/dev/null || true
    systemctl --user reset-failed docker-panel-test-shell 2>/dev/null || true
    sleep 1
    [ "${2:-}" = shell ] && exit 0
    docker exec docker-panel-test sh -c 'rm -rf /var/run/*' >/dev/null 2>&1 || true
    docker rm -f -v docker-panel-test >/dev/null 2>&1 || true
    rm -rf "$run" ;;
*) sed -n '2,5p' "$0"; exit 1 ;;
esac
