#!/bin/sh
set -eu
sdk_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)/Vendor
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
download() {
    url=$1
    checksum=$2
    framework=$3
    if [ -d "$sdk_dir/$framework" ]; then return; fi
    curl --fail --location --silent --show-error "$url" -o "$staging/$framework.zip"
    printf '%s  %s\n' "$checksum" "$staging/$framework.zip" | shasum -a 256 -c
    unzip -q "$staging/$framework.zip" -d "$staging/$framework"
    mv "$staging/$framework/$framework" "$sdk_dir/"
}
mkdir -p "$sdk_dir"
download 'https://framework-70105.njc.vod.tencent-cloud.com/map/result/QMapKit_xc_6.15.2-1791864805.zip' 'ba12d9188c8fe767e4e1fd2658376030afa6537f01a77899ca1db51ef9a2376f' QMapKit.xcframework
download 'https://framework-70105.njc.vod.tencent-cloud.com/mapFoundation/result/QMapFoundationKit_xc_5.2.4-1787127874.zip' '9c1e06c56a0e1254d5d04945c2612a583cc5492e8824b85f1763c90c2df821a6' QMapFoundationKit.xcframework
