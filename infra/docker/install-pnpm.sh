#!/bin/sh
# Installs pnpm into /usr/local/bin for the api, web and dev images.
# pnpm 12 is a single executable, published on npm once per platform as
# @pnpm/exe.<platform> (without the node-gyp the `pnpm` package bundles).
# Node 26 no longer bundles corepack, and OpenSSF Scorecard reports every
# `npm install` in a Dockerfile as an unpinned dependency, so the musl build for
# the image's architecture is downloaded from the registry and refused unless it
# matches the sha512 the registry publishes for it (`dist.integrity`, as hex).
# Bump: docs/gotchas/docker.md "Bumping pnpm".
set -eu
version=12.29.0
case "$(uname -m)" in
  x86_64)
    platform=linux-x64-musl
    sha512=cd4040c7d408b60957b91d5db3a05808d8bf2be8d8cc8b217ce51971af30adb6ab56ff65e9db1c93b6034d5e4bbbf239b251b9f8df37c28eedc628fd6b3cdd9d
    ;;
  aarch64)
    platform=linux-arm64-musl
    sha512=40bc5341d22fe3c621103569aa38d63ced431ce6a5a3498729feb8cb1c05a48b5fd0cd68252f7e0dd1a3d8e281ea0eb964807d440b08995e2b3a5eba666fd5a9
    ;;
  *) echo "install-pnpm.sh: no pnpm build pinned for $(uname -m)" >&2; exit 1 ;;
esac
tarball=/tmp/pnpm.tgz
wget -qO "$tarball" "https://registry.npmjs.org/@pnpm/exe.${platform}/-/exe.${platform}-${version}.tgz"
echo "$sha512  $tarball" | sha512sum -c -
tar -xzf "$tarball" -C /tmp package/pnpm
mv /tmp/package/pnpm /usr/local/bin/pnpm
rm -r "$tarball" /tmp/package
pnpm --version
