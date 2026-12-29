#!/bin/zsh
# Run from the repository root on a Mac with Xcode. No Tencent SDK, key or signing required.
set -eu
files=(ios/*.swift ios/Data/*.swift ios/Domain/*.swift ios/UI/*.swift ios/Features/*/*.swift)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
ln -s "$PWD/shared" "$PWD/ios/Resources/local-road-tiles" "$PWD"/{cardududu-cameras.json,ios-routing.mjs,route-export.mjs} "$out/"
# Use the app's actual Fix type with injected coordinates, without starting CLLocationManager.
{
  echo 'import Foundation'
  echo 'enum CurrentLocation {'
  sed -n '/    struct Fix {/,/^    }/p; /static let liveFixMaximumAge/p' ios/CurrentLocation.swift
  echo '}'
} > "$out/Fix.swift"
swiftc=$(xcrun --find swiftc)
"$swiftc" -module-cache-path "$out/mac-cache" -sdk "$(xcrun --sdk macosx --show-sdk-path)" \
  -parse-as-library ios/{CustomRoute,RouteDataUpdates,RouteEngine,LiveRouteNavigation}.swift \
  ios/Domain/*.swift ios/Data/{TencentPlaces,RouteTraffic}.swift ios/Features/Planning/PlaceSearchModel.swift \
  "$out/Fix.swift" scripts/Verify{PlaceSearch,Directions,Navigation}.swift -o "$out/test"
"$out/test"
"$swiftc" -sdk "$(xcrun --sdk iphoneos --show-sdk-path)" -target arm64-apple-ios17.0 \
  -module-cache-path "$out/ios-cache" -typecheck -import-objc-header ios/SmartMap-Bridging-Header.h \
  -D DEBUG "${(@)files:#ios/SmartMapUITests.swift}"
echo "Swift type check passed."
