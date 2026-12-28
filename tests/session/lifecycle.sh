#!/usr/bin/env bash
# Docker going away, denied access, leaks after disable, and main loop stalls.
cd "$(dirname "$0")" || exit 1
run=$XDG_RUNTIME_DIR/docker-panel-test; sock=$run/docker/docker.sock
js() { ./run.sh eval "$1"; }
pass=0; fail=0
is() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); printf 'FAIL %s\n  got      %s\n  expected %s\n' "$1" "$2" "$3"; fi; }
for p in $(pgrep -x gnome-shell); do grep -qz dp-test "/proc/$p/cmdline" && pid=$p; done
# Everything the Shell process holds open: sockets of all kinds, and child processes.
held() { echo "$(ss -xpn | grep -c "pid=$pid,") sockets, $(pgrep -P "$pid" -c) children"; }
./populate.sh >/dev/null
ok='T.menu.open(); await T.until(() => T.store.state === "ok" && T.store.containers.length);'

# Longest main loop stall while the panel is open and being used.
echo "  longest stall: $(js "$ok let worst = 0, last = T.GLib.get_monotonic_time(); const id = T.GLib.timeout_add(T.GLib.PRIORITY_HIGH, 2, () => { const n = T.GLib.get_monotonic_time(); worst = Math.max(worst, n - last); last = n; return true; });
  const steps = {}; const m = async (name, fn) => { worst = 0; fn(); await T.sleep(900); steps[name] = Math.round(worst / 1000) + ' ms'; };
  await m('idle', () => {}); T.panel.openProjects.clear(); await m('unfold 30', () => T.panel.toggleProject('batch')); const c = T.store.containers.find(c => c.live);
  await m('open container', () => T.panel.toggleContainer(c.id)); await m('refresh', () => T.panel._sync()); await m('search', () => { T.panel._search.text = 'b'; }); await m('clear', () => { T.panel._search.text = ''; });
  T.panel.toggleContainer(c.id); T.GLib.source_remove(id); return steps")"

is 'menu fits the screen' "$(js "$ok T.panel.openProjects.add('batch'); T.panel._sync(); await T.sleep(500); const [, y] = T.menu.actor.get_transformed_position(); const h = T.menu.actor.height; const a = T.panel._scroll.vadjustment; return [y + h <= T.Main.layoutManager.primaryMonitor.height, a.upper > a.page_size]")" '[true,true]'
is 'sampling stops when closed' "$(js "T.menu.close(); await T.sleep(300); let n = 0; const real = T.store.engine.request; T.store.engine.request = function (...a) { n++; return real.apply(this, a); }; await T.sleep(5000); delete T.store.engine.request; return n")" 0

# Docker stops and comes back.
js "$ok return 1" >/dev/null
docker exec docker-panel-test sh -c 'kill -STOP 1' ; docker exec docker-panel-test true
is 'frozen daemon keeps the shell alive' "$(js "let n = 0; const id = T.GLib.timeout_add(0, 20, () => { n++; return true; }); await T.sleep(2000); T.GLib.source_remove(id); return n > 50")" true
docker exec docker-panel-test sh -c 'kill -CONT 1'
docker stop -t 20 docker-panel-test >/dev/null
is 'stopped message' "$(js "await T.until(() => !['ok','connecting'].includes(T.store.state), 8000); await T.sleep(2500); return [T.texts()[1], T.obj._count.text]")" '["Docker is stopped","–"]'
./run.sh daemon
is 'comes back by itself' "$(js "await T.until(() => T.store.state === 'ok', 40000); return T.panel._scroll.visible")" true

set_socket() { js "T.obj._settings.set_string('socket-path', '$1'); await T.sleep(800); T.menu.open(); await T.sleep(800); return [T.store.state, T.texts()[1]]"; }
is 'denied' "$(set_socket /run/systemd/private)" '["denied","No access to Docker"]'
js "await T.shot('/tmp/claude-1000/-home-jainhardik120/13fdc3b0-4fbc-400e-ae99-45b1e0919b53/scratchpad/shots/denied.png'); return 1" >/dev/null
is 'missing' "$(set_socket /run/none/docker.sock)" '["missing","Docker was not found"]'
is 'back to normal' "$(set_socket "$sock")" "$(js 'return [T.store.state, T.texts()[1]]')"
is 'state ok' "$(js 'return T.store.state')" '"ok"'

# A user-stopped service must not be woken through its socket.
is 'stopped service is left alone' "$(js "const s = T.store; const S = s.constructor; s._serviceStopped = async () => true; s.state = 'error'; let calls = 0; const n = s.engine.negotiate; s.engine.negotiate = function () { calls++; return n.call(this); }; await s.connectDocker(); const r = [s.state, calls]; await s.connectDocker(true); return [...r, s.state, calls]")" '["stopped",0,"ok",1]'
is 'real service is seen as running' "$(js "const s = T.store; const p = s.socketPath; s.socketPath = '/var/run/docker.sock'; const r = await Object.getPrototypeOf(s)._serviceStopped.call(s); s.socketPath = p; delete s._serviceStopped; return r")" false

# Leaks: switch off and on 25 times, half of them with the panel busy.
toggle="const m = T.Main.extensionManager, u = 'docker-panel@jainhardik120'; for (let i = 0; i < 25; i++) { m.enableExtension(u); await T.sleep(i % 5 * 60); if (i % 2) { await T.until(() => T.ext.stateObj?._indicator); T.menu.open(); await T.sleep(i * 30); if (i > 9 && T.store.containers[0]) T.panel.toggleContainer(T.store.containers[0].id); await T.sleep(100); } m.disableExtension(u); await T.sleep(100); } await T.sleep(2500); return 1"
js "T.menu.close(); return 1" >/dev/null
on=$(held); js "$toggle" >/dev/null; first=$(held); js "$toggle" >/dev/null
echo "  held while enabled: $on"
is '25 more cycles hold nothing extra' "$(held)" "$first"
echo "  held when disabled: $first"
is 'indicator is gone' "$(js "return T.Main.panel.statusArea['docker-panel@jainhardik120'] === undefined")" true
is 'enables again' "$(js "T.Main.extensionManager.enableExtension('docker-panel@jainhardik120'); await T.until(() => T.ext.stateObj?._store?.state === 'ok'); return [T.ext.state, T.ext.error]")" '[1,""]'
echo "$pass passed, $fail failed"; [ $fail = 0 ]
