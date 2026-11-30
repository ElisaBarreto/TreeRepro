# syntax=docker/dockerfile:1
FROM postgres:18.7-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71
RUN apk add --no-cache age curl
COPY infra/docker/backup.sh /usr/local/bin/backup.sh
RUN chmod +x /usr/local/bin/backup.sh
# Pre-create the backup directory so a fresh named volume inherits postgres
# ownership; otherwise Docker creates the mount point root-owned and the
# non-root process cannot write (docs/gotchas/docker.md).
RUN mkdir -p /backups && chown postgres:postgres /backups
VOLUME ["/backups"]
USER postgres
# A failed backup exits the container non-zero so `docker compose ps` shows it
# (compose.prod.yml restarts it with `on-failure`).
ENTRYPOINT ["/bin/sh", "-c", "while /usr/local/bin/backup.sh; do sleep 86400; done; exit 1"]
