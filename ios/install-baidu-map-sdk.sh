#!/bin/sh
set -eu

vendor_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)/Vendor
sdk_dir="$vendor_dir/BaiduMapKit"
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT

archive=${1:-"$staging/BaiduMapKitV8.0.0.zip"}
if [ "$#" -eq 0 ]; then
    curl --fail --location --silent --show-error \
        'https://lbsyun-baidu.cdn.bcebos.com/iossdk/map/8.0.0/BaiduMapKitV8.0.0.zip' \
        -o "$archive"
fi
printf '%s  %s\n' '2ec63183cf52d17df2ac2431cd2c24572795607ce06962d93cb2a7e2652151a0' "$archive" | shasum -a 256 -c
unzip -q "$archive" 'BaiduMapKit/BaiduMapAPI_Base.framework/*' \
    'BaiduMapKit/BaiduMapAPI_Map.framework/*' 'BaiduMapKit/BaiduMapAPI_Search.framework/*' \
    'BaiduMapKit/thirdlibs/*' -d "$staging"
mkdir -p "$vendor_dir"
if [ -e "$sdk_dir" ]; then
    printf 'BaiduMapKit already installed at %s\n' "$sdk_dir"
    exit 0
fi
mv "$staging/BaiduMapKit" "$sdk_dir"
