#!/bin/sh
# Publishes the owner's phylogeny figures for one platform (RFC-79 R8).
#
#   TREEREPRO_HOST=root@<server> scripts/phylogenies/publish.sh <source dir> <treerepro|plantrepro>
#
# <source dir> is the owner's phylogeny_figures/<TreeRepro|PlantRepro>/shares/:
# only its family-level figures (shares_<trait>_family.png,
# coverage_<category>_family.png) are published. Runs on macOS (display copies
# are made with `sips`). Copies the figures to
# /srv/phylogenies-staging/<platform>/ on the server, checks them there against
# the production trait dictionary (check:phylogenies), and only if the check
# passes replaces /srv/phylogenies/<platform>/ with them. Uses the caller's SSH
# agent. Procedure: docs/gotchas/infra.md "Phylogeny figures (private)".
set -eu

usage() {
  echo "usage: TREEREPRO_HOST=root@<server> $0 <source dir> <treerepro|plantrepro>" >&2
  exit 2
}
[ $# -eq 2 ] || usage
SRC=$1
PLATFORM=$2
case $PLATFORM in treerepro | plantrepro) ;; *) usage ;; esac
HOST=${TREEREPRO_HOST:?set TREEREPRO_HOST, e.g. root@<server>}
REMOTE_DIR=${TREEREPRO_DIR:-/srv/treerepro}
command -v sips >/dev/null || { echo "sips not found: run this on macOS" >&2; exit 1; }

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/display"
count=0
for f in "$SRC"/shares_*_family.png "$SRC"/coverage_*_family.png; do
  [ -e "$f" ] || continue
  name=$(basename "$f" .png)
  cp "$f" "$WORK/$name.png"
  sips -s format jpeg -s formatOptions 80 -Z 1600 "$f" --out "$WORK/display/$name.jpg" >/dev/null
  count=$((count + 1))
done
# The live directory is replaced whole, so a set missing either kind would
# take the other off the platform.
for kind in shares coverage; do
  ls "$WORK/${kind}"_*_family.png >/dev/null 2>&1 || { echo "no ${kind}_*_family.png in $SRC" >&2; exit 1; }
done
# Files from a OneDrive folder arrive as 700; the API container must read them.
chmod -R u=rwX,go=rX "$WORK"
echo "== $count figures prepared"

echo "== staging on $HOST"
ssh "$HOST" "mkdir -p /srv/phylogenies-staging/$PLATFORM /srv/phylogenies/$PLATFORM"
rsync -a --delete "$WORK/" "$HOST:/srv/phylogenies-staging/$PLATFORM/"

echo "== checking against the production trait dictionary"
ssh "$HOST" "cd '$REMOTE_DIR' && COMPOSE_FILE=compose.yml:compose.prod.yml docker compose run --rm --no-deps -T \
  -v /srv/phylogenies-staging:/staging:ro api node dist/cli/check-phylogenies.js \
  --dir /staging/$PLATFORM"

# A full copy beside the live directory, then two renames: readers see the old
# set or the new one, never a half-copied mix.
echo "== publishing"
ssh "$HOST" "set -e; cd /srv/phylogenies; rm -rf '$PLATFORM.new' '$PLATFORM.old'; \
  cp -a '/srv/phylogenies-staging/$PLATFORM' '$PLATFORM.new'; \
  mv '$PLATFORM' '$PLATFORM.old'; mv '$PLATFORM.new' '$PLATFORM'; rm -rf '$PLATFORM.old'"
echo "== done: $count figures live on $PLATFORM"
