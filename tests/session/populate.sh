#!/usr/bin/env bash
# Fill the throwaway daemon with 40 containers, spare images and volumes.
set -euo pipefail
sock=${XDG_RUNTIME_DIR:?}/docker-panel-test/docker/docker.sock
d() { docker -H "unix://$sock" "$@"; }
# Start clean, so this can run again.
d ps -aq | xargs -r docker -H "unix://$sock" rm -f >/dev/null
d system prune -af --volumes >/dev/null; d volume prune -af >/dev/null
for i in busybox:latest debian:trixie-slim alpine:3; do d pull -q "$i" >/dev/null; done
d tag alpine:3 spare:one; d tag alpine:3 spare:two
echo 'FROM busybox
RUN echo hi > /x' | d build -q - >/dev/null # untagged
echo 'FROM scratch
COPY --from=busybox:latest /bin/true /true
CMD ["/true"]' | d build -q -t noshell - >/dev/null
d network create appnet >/dev/null
d run -d --name web --restart unless-stopped -p 8080:80 -p 127.0.0.1:5432:5432 -v webdata:/data -e "GREETING=it's me" --memory 64m --init \
    busybox sh -c 'mkdir -p /www; echo hello > /www/index.html; echo started; httpd -f -p 80 -h /www' >/dev/null
d run -d --name burner --init debian:trixie-slim bash -c 'while :; do for i in $(seq 20000); do :; done; sleep 0.2; done' >/dev/null
d run -d --name sleeper --network appnet busybox sleep 1000000 >/dev/null
d run --name crashed busybox sh -c 'echo oops; exit 137' >/dev/null || true
d create --name never-started busybox true >/dev/null
for i in $(seq 1 5); do d run -d --name "shop-svc-$i" --label com.docker.compose.project=shop --label com.docker.compose.service="svc$i" busybox sleep 1000000 >/dev/null; done
for i in $(seq 1 30); do d run --name "$(printf 'batch-job-%02d' "$i")" --label com.docker.compose.project=batch busybox true >/dev/null; done
d volume create spare-volume >/dev/null
d run --rm -v spare-volume:/v busybox dd if=/dev/zero of=/v/f bs=1M count=20 2>/dev/null
d ps -aq | wc -l
