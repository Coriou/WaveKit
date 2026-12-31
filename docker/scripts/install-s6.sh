#!/bin/sh
# SHA-256 files published beside the archives at
# https://github.com/just-containers/s6-overlay/releases/tag/v3.1.6.2
set -eu
version=3.1.6.2
noarch=05af2536ec4fb23f087a43ce305f8962512890d7c71572ed88852ab91d1434e3
case "$1" in
	amd64)
		arch=x86_64
		digest=95081f11c56e5a351e9ccab4e70c2b1c3d7d056d82b72502b942762112c03d1c
		;;
	arm64)
		arch=aarch64
		digest=3fc0bae418a0e3811b3deeadfca9cc2f0869fb2f4787ab8a53f6944067d140ee
		;;
	*) echo "Unsupported s6-overlay architecture $1" >&2; exit 1 ;;
esac

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cd "$dir"
for part in noarch "$arch"; do
	file="s6-overlay-$part.tar.xz"
	curl -fsSL --retry 3 -o "$file" "https://github.com/just-containers/s6-overlay/releases/download/v$version/$file"
done
# Verify both files before either archive can write to the root filesystem.
printf '%s  %s\n' "$noarch" s6-overlay-noarch.tar.xz "$digest" "s6-overlay-$arch.tar.xz" | sha256sum -c -
tar -xJf s6-overlay-noarch.tar.xz -C /
tar -xJf "s6-overlay-$arch.tar.xz" -C /
