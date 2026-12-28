#!/usr/bin/env bash
# Retake the README screenshots with sample data. Needs ImageMagick, and `run.sh daemon` and `run.sh shell` first.
# Replaces everything in the throwaway daemon.
set -euo pipefail
cd "$(dirname "$0")"
out=$(cd ../../docs && pwd)
sock=${XDG_RUNTIME_DIR:?}/docker-panel-test/docker/docker.sock
d() { docker -H "unix://$sock" "$@"; }
js() { ./run.sh eval "$1" >&2; }

# Alpine's own ps has no CPU column.
docker exec docker-panel-test apk add -q procps
d ps -aq | xargs -r docker -H "unix://$sock" rm -f >/dev/null
d system prune -af --volumes >/dev/null; d volume prune -af >/dev/null
for i in nginx:alpine redis:alpine postgres:17-alpine python:3.14-alpine busybox:latest alpine:3 memcached:alpine; do d pull -q "$i" >/dev/null; done
d build -q -t shop/web:preview - >/dev/null <<< $'FROM nginx:alpine\nLABEL preview=1'
d network create shop >/dev/null
svc() { d run -d --name "shop-$1-1" --network shop --restart unless-stopped \
    --label com.docker.compose.project=shop --label com.docker.compose.service="$1" "${@:2}" >/dev/null; }
svc db -v shop_postgres:/var/lib/postgresql/data -e POSTGRES_PASSWORD=sample postgres:17-alpine
svc cache -v shop_redis:/data redis:alpine
svc web -p 8080:80 -p 127.0.0.1:8443:443 -v shop_assets:/usr/share/nginx/html --memory 256m nginx:alpine
svc worker --init python:3.14-alpine python -c '
import time, random
data = bytearray(40_000_000)
while True:
    end = time.time() + random.uniform(.02, .3)
    while time.time() < end: pass
    time.sleep(.6)'
d run -d --name docs-preview -p 8000:8000 python:3.14-alpine python -m http.server 8000 >/dev/null
d run -d --name metrics --init --memory 512m python:3.14-alpine python -c '
import time, random
keep = []
while True:
    keep = [bytearray(1_000_000) for _ in range(random.randint(20, 60))]
    end = time.time() + random.uniform(.05, .5)
    while time.time() < end: pass
    time.sleep(.5)' >/dev/null
d run --name nightly-backup -v backups:/backups busybox dd if=/dev/zero of=/backups/db.tar bs=1M count=64 2>/dev/null
d run --name migrate alpine:3 sh -c 'exit 1' >/dev/null || true
d volume create old-uploads >/dev/null

ready="T.menu.close(); await T.sleep(400); T.menu.open(); await T.until(() => T.store.state === 'ok' && T.store.containers.length === 8 && T.store.images && T.store.volumes);"
# Only the panel and the top bar above it.
shot() {
    js "await T.sleep(500); await T.shot('$out/$1.png'); return 1"
    local h; h=$(./run.sh eval "return Math.ceil(T.menu.actor.get_transformed_position()[1] + T.menu.actor.height)")
    magick "$out/$1.png" -crop "480x$((h + 12))+800+0" +repage -strip "$out/$1.png"
}

js "$ready T.click('project shop'); await T.sleep(8000); return 1"; shot containers
js "T.click('project shop'); T.click('metrics'); T.click('Top processes'); await T.sleep(62000); return 1"; shot details
js "T.click('metrics'); T.click('Containers'); T.click('Images'); T.click('Volumes'); await T.until(() => T.store.volumeSizes); return 1"; shot storage
js "T.click('Prune…'); return 1"; shot prune
js "T.click('Cancel'); T.click('Images'); T.click('Volumes'); T.click('Containers'); T.panel._search.text = 'shop'; return 1"; shot search
js "T.panel._search.text = ''; T.menu.close(); return 1"
