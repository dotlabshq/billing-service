#!/bin/sh
# Does the image say who it is? Starts it and asks for what it serves about itself:
# the version in /.well-known/service must be package.json's, and /openapi.yaml must be there.
# Both answer without auth, org or foldbase. The service reads them from files
# beside dist: an image built without them still starts, and says 0.0.0.
#
#   check-image.sh <image> [docker run options, e.g. -e NAME=value]
set -eu
image=$1; shift
want=$(node -p "require('./package.json').version")
id=$(docker run -d -p 127.0.0.1::3000 "$@" "$image")
trap 'docker rm -f "$id" >/dev/null' EXIT
at=$(docker port "$id" 3000/tcp | head -n 1)

i=0
until curl -fsS -o /dev/null "http://$at/healthz" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 30 ]; then
    echo "::error::$image did not answer /healthz in 30 s"
    docker logs "$id" 2>&1 | tail -n 20
    exit 1
  fi
  sleep 1
done

got=$(curl -fsS "http://$at/.well-known/service" | node -p "JSON.parse(require('fs').readFileSync(0, 'utf8')).version")
if [ "$got" != "$want" ]; then
  echo "::error::$image says version $got, package.json says $want"
  exit 1
fi
if ! curl -fsS "http://$at/openapi.yaml" | grep -q '^openapi:'; then
  echo "::error::$image does not serve /openapi.yaml"
  exit 1
fi
echo "$image says $got and serves its contract"
