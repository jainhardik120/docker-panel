#!/usr/bin/env bash
# Click through every action in the throwaway session and check the result with the docker CLI.
cd "$(dirname "$0")" || exit 1
sock=$XDG_RUNTIME_DIR/docker-panel-test/docker/docker.sock
d() { docker -H "unix://$sock" "$@"; }
js() { ./run.sh eval "$1"; }
pass=0; fail=0
is() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); printf 'FAIL %s\n  got      %s\n  expected %s\n' "$1" "$2" "$3"; fi; }
state() { d inspect -f '{{.State.Status}}' "$1" 2>/dev/null | grep . || echo gone; }
settled='await T.until(() => !T.panel.busy.size && !T.panel._status.text.endsWith("…"), 40000); await T.sleep(400);'
open() { js "T.menu.open(); await T.until(() => T.store.state === 'ok' && T.store.containers.length && T.store.images && T.store.volumes); T.panel._search.text = ''; if (T.panel.openContainer) T.panel.toggleContainer(T.panel.openContainer); return 1" >/dev/null; }
detail="T.panel._rows.containers.get(T.panel.openContainer)"
open

is 'quick stop' "$(js "T.click('Stop web'); $settled return T.status")" '"web stopped"'; is 'cli: stopped' "$(state web)" exited
is 'quick start' "$(js "T.click('Start web'); $settled return T.status")" '"web started"'; is 'cli: started' "$(state web)" running
js "T.click('web'); await T.until(() => T.texts($detail).includes('Restart policy')); return 1" >/dev/null
is 'pause' "$(js "T.click('Pause'); $settled return T.status")" '"web paused"'; is 'cli: paused' "$(state web)" paused
is 'paused shows Resume' "$(js "await T.until(() => T.texts($detail).includes('Resume')); return T.texts($detail).includes('Pause')")" false
is 'shell while paused' "$(js "T.click('Shell'); await T.sleep(200); return T.status")" '"web is paused. Resume it first."'
is 'resume' "$(js "T.click('Resume'); $settled return T.status")" '"web resumed"'; is 'cli: resumed' "$(state web)" running
before=$(d inspect -f '{{.State.StartedAt}}' web)
is 'restart' "$(js "T.click('Restart'); $settled return T.status")" '"web restarted"'
[ "$before" != "$(d inspect -f '{{.State.StartedAt}}' web)" ]; is 'cli: restarted' $? 0
is 'pause then stop' "$(js "T.click('Pause'); $settled T.click('Stop'); $settled return T.status")" '"web stopped"'; is 'cli: stopped from paused' "$(state web)" exited
js "T.click('Start'); $settled return 1" >/dev/null

is 'copy container ID is full length' "$(js "T.click('Copy container id'); await T.sleep(300); return T.clipboard()" | tr -d '"')" "$(d inspect -f '{{.Id}}' web)"
is 'copy image ID is full length' "$(js "T.click('Copy image id'); await T.sleep(300); return T.clipboard()" | tr -d '"')" "$(d inspect -f '{{.Image}}' web)"
is 'copy inspect' "$(js "T.click('Copy inspect'); await T.until(() => T.status === 'Inspect JSON copied'); return JSON.parse(await T.clipboard())[0].Name")" '"/web"'
cmd=$(js "T.click('Copy run command'); await T.until(() => T.status === 'Run command copied'); return T.clipboard()" | jq -r .)
echo "  run command: $cmd"
want=$(d inspect -f '{{json .HostConfig.PortBindings}}{{json .HostConfig.Binds}}{{json .Config.Env}}{{json .Config.Cmd}}{{.HostConfig.Memory}}{{.HostConfig.Init}}{{.HostConfig.RestartPolicy.Name}}' web)
d rm -f web >/dev/null; DOCKER_HOST=unix://$sock bash -c "$cmd" >/dev/null
is 'run command recreates it' "$(d inspect -f '{{json .HostConfig.PortBindings}}{{json .HostConfig.Binds}}{{json .Config.Env}}{{json .Config.Cmd}}{{.HostConfig.Memory}}{{.HostConfig.Init}}{{.HostConfig.RestartPolicy.Name}}' web)" "$want"

open
is 'one container open at a time' "$(js "T.click('burner'); T.click('sleeper'); return T.find(T.panel, a => a.style_class?.includes('dp-open')).length")" 1
is 'top processes' "$(js "T.click('burner'); T.click('Top processes'); await T.sleep(2600); return T.texts($detail).some(t => t.startsWith('bash -c'))")" true
is 'remove asks, Cancel keeps' "$(js "T.click('Remove…'); const q = T.status; T.click('Cancel'); return q")" '"Stop and remove burner?"'; is 'cli: kept' "$(state burner)" running
is 'escape leaves the question' "$(js "T.click('Remove…'); const r = T.panel.escape(); return [r, !!T.panel._confirmation, T.menu.isOpen]")" '[true,false,true]'
is 'remove running' "$(js "T.click('Remove…'); T.click('Remove'); $settled return T.status")" '"burner removed"'; is 'cli: removed' "$(state burner)" gone
is 'shell missing' "$(d run -d --name tiny -v /bin noshell >/dev/null 2>&1; d run -d --name pausey --entrypoint /true noshell >/dev/null 2>&1; js "await T.until(() => T.store.containers.some(c => c.name === 'tiny')); const c = T.store.containers.find(c => c.name === 'tiny'); return T.panel._findShell(c.id, ['bash', 'sh'])")" null
d rm -f tiny pausey >/dev/null 2>&1

open
is 'group stop' "$(js "T.click('project shop'); T.click('Stop all'); $settled return T.status")" '"shop stopped"'; is 'cli: group stopped' "$(d ps -q --filter label=com.docker.compose.project=shop | wc -l)" 0
is 'group start' "$(js "T.click('Start all'); $settled return T.status")" '"shop started"'; is 'cli: group started' "$(d ps -q --filter label=com.docker.compose.project=shop | wc -l)" 5
is 'group remove' "$(js "T.click('project shop'); T.click('project batch'); T.click('Remove all…'); const q = T.status; T.click('Remove'); $settled return [q, T.status]")" '["Remove all 30 containers of batch?","30 containers of batch removed"]'
is 'cli: group removed' "$(d ps -aq --filter label=com.docker.compose.project=batch | wc -l)" 0

open
is 'image in use' "$(js "T.click('Images'); T.click('busybox:latest'); T.click('Remove…', T.panel._images); return [T.status.startsWith('In use by'), !!T.panel._confirmation]")" '[true,false]'
is 'image pull' "$(js "T.click('Pull latest'); await T.until(() => !T.status.startsWith('Pulling'), 60000); return T.status")" '"busybox:latest is already up to date"'
is 'image pull error is shown' "$(js "T.click('noshell:latest'); T.click('Pull latest'); await T.until(() => !T.status.startsWith('Pulling'), 60000); return /denied|not exist|not found/.test(T.status)")" true
js "return T.status"
alp=$(js "return T.store.images.find(i => i.RepoTags?.includes('spare:one')).RepoTags[0]" | tr -d '"')
is 'image with 3 tags' "$(js "T.click('$alp'); T.click('Remove…', T.panel._images); const q = T.status; T.click('Remove'); await T.until(() => T.status.endsWith('removed')); return q")" "\"Remove $alp and its 2 other tags?\""
is 'cli: image and tags gone' "$(d images -q spare | wc -l)$(d images -q alpine | wc -l)" 00

is 'volumes measured when opened' "$(js "const early = T.store.volumeSizes; T.click('Volumes'); await T.until(() => T.store.volumeSizes); await T.sleep(100); return [early, T.texts(T.panel._volumes).includes('21 MB')]")" '[null,true]'
is 'volume in use' "$(js "T.click('webdata'); T.click('Remove…', T.panel._volumes); return [T.status, !!T.panel._confirmation]")" '["In use by web. Remove that first.",false]'
is 'volume remove' "$(js "T.click('spare-volume'); T.click('Remove…', T.panel._volumes); const q = T.status; T.click('Remove'); await T.until(() => T.status.endsWith('removed')); return q")" '"Remove spare-volume and all data in it?"'
is 'cli: volume removed' "$(d volume ls -q | grep -c spare-volume)" 0

d volume create keep-me >/dev/null
used=$(d ps -aq | xargs docker -H "unix://$sock" inspect -f '{{.Image}}' | sort -u | wc -l)
is 'prune' "$(js "T.click('Prune…'); const q = T.status; T.click('Prune'); await T.until(() => T.status.startsWith('Unused images pruned')); return /^Delete \\d+ unused images\\? Volumes are kept\\.$/.test(q)")" true
is 'cli: only used images left' "$(d images -aq --no-trunc | sort -u | wc -l)" "$used"; is 'cli: volumes kept' "$(d volume ls -q | grep -c keep-me)" 1
is 'nothing to prune' "$(js "await T.sleep(800); T.click('Prune…'); return T.status")" '"Every image is in use, so there is nothing to prune"'

is 'search' "$(js "T.panel._search.text = 'WEB'; await T.sleep(100); return [T.texts(T.panel._containers.list).includes('web'), T.texts(T.panel._volumes.list).includes('webdata'), T.texts(T.panel._images)]")" '[true,true,["Images","0"]]'
is 'search finds project members' "$(js "T.panel._search.text = 'svc-3'; await T.sleep(100); return T.texts(T.panel._containers)[1]")" '"1 found"'
is 'no result' "$(js "T.panel._search.text = 'zzz'; await T.sleep(100); return T.texts().includes('Nothing matches your search')")" true
is 'leaving search' "$(js "T.panel._search.text = ''; await T.sleep(100); return T.texts(T.panel._containers.list).includes('shop')")" true
is 'external change' "$(d run -d --name outside busybox sleep 1000 >/dev/null; js "await T.until(() => T.texts().includes('outside'), 3000); return true")" true
is 'count while closed' "$(js "T.menu.close(); return 1" >/dev/null; d rm -f outside >/dev/null; n=$(d ps -q | wc -l); js "await T.sleep(1000); return Number(T.obj._count.text) === $n")" true
echo "$pass passed, $fail failed"; [ $fail = 0 ]
