import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
test('actual Swift fence geometry and exit state reject internal seams and GPS jitter', {timeout: 120000}, () => {
  const source = readFileSync(new URL('./ios/RouteDataUpdates.swift', import.meta.url), 'utf8');
  const model = source.slice(source.indexOf('enum RouteDataUpdates'), source.indexOf('@MainActor\nfinal class RoadFenceStore'));
  const folder = mkdtempSync(join(tmpdir(), 'smartmap-fence-'));
  try {
    const file = join(folder, 'check.swift');
    writeFileSync(file, 'import Foundation\n#if canImport(FoundationNetworking)\nimport FoundationNetworking\n#endif\nstruct CustomRoute { struct Point { let latitude: Double; let longitude: Double } }\n' + model + CHECKS + SNAPSHOTS);
    const swift = process.platform === 'darwin' ? ['xcrun','swift'] : ['swift'];
    const result = spawnSync(swift[0], [...swift.slice(1), '-module-cache-path', join(folder,'cache'), file], {encoding:'utf8',timeout:110000});
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.match(result.stdout, /checks passed/);
  } finally { rmSync(folder, {recursive:true,force:true}); }
});
const CHECKS = "func point(_ x: Double, _ y: Double) -> CustomRoute.Point { .init(latitude: y, longitude: x) }\nlet fence = RoadFenceGeometry(bounds: [[116,40,116.1,40.1],[116.1,40,116.2,40.1]], convert: point)\nassert(fence.contains(point(116.05,40.05)) == true)\nassert(fence.contains(point(116.1,40.05)) == true) // Internal seam is not a fence.\nassert(fence.contains(point(115.99,40.05)) == false)\nassert(fence.contains(point(116,40.05)) == nil)\nlet hole = RoadFenceGeometry(bounds: [[116,40,116.1,40.1],[116.2,40,116.3,40.1]], convert: point)\nassert(hole.contains(point(116.15,40.05)) == false)\nvar monitor = RoadFenceMonitor()\nlet t = Date()\nassert(!monitor.update(inside: true,timestamp:t))\nassert(!monitor.update(inside: false,timestamp:t.addingTimeInterval(1)))\nassert(!monitor.update(inside: nil,timestamp:t.addingTimeInterval(2)))\nassert(!monitor.update(inside: false,timestamp:t.addingTimeInterval(3)))\nassert(monitor.update(inside: false,timestamp:t.addingTimeInterval(4)))\nassert(!monitor.update(inside: false,timestamp:t.addingTimeInterval(5)))\nassert(!monitor.update(inside: true,timestamp:t.addingTimeInterval(6)))\nassert(!monitor.update(inside: false,timestamp:t.addingTimeInterval(7)))\nassert(monitor.update(inside: false,timestamp:t.addingTimeInterval(8)))\nassert(!monitor.update(inside: true,timestamp:t)) // stale fix ignored\nprint(\"Fence union, holes, boundary jitter, repeat and re-entry checks passed\")\n";

const SNAPSHOTS = `
let bundled = ISO8601DateFormatter().date(from:"2026-12-27T21:21:36Z")!
let later = bundled.addingTimeInterval(30)
let legacy = Data("{}".utf8)
let equal = Data(#"{"latestOSMBase":"2026-12-27T21:21:36Z"}"#.utf8)
let older = Data(#"{"latestOSMBase":"2026-11-30T21:26:17Z"}"#.utf8)
assert(!RouteDataUpdates.currentRoads(older, modified: later, bundled: bundled))
assert(!RouteDataUpdates.currentRoads(equal, modified: later, bundled: bundled))
assert(!RouteDataUpdates.currentRoads(legacy, modified: bundled, bundled: bundled))
assert(RouteDataUpdates.currentRoads(legacy, modified: later, bundled: bundled))
let bounds = try RouteDataUpdates.Bounds(from:point(116,40),to:point(116.01,40.01))
let update = Data(#"{"osm3s":{"timestamp_osm_base":"2026-12-27T21:22:00Z"},"elements":[{"type":"node","id":1,"lon":116,"lat":40},{"type":"node","id":2,"lon":116.01,"lat":40.01},{"type":"way","id":3,"nodes":[1,2],"tags":{"highway":"residential"}}]}"#.utf8)
let fresh = try RouteDataUpdates.decodeRoads(update, bounds:bounds)
assert(fresh.count == 1 && RouteDataUpdates.currentRoads(fresh.data, modified:nil, bundled:bundled))
let invalid = Data(String(decoding:update, as:UTF8.self).replacingOccurrences(of:"2026-12-27T21:22:00Z", with:"invalid").utf8)
let result = try? RouteDataUpdates.decodeRoads(invalid, bounds:bounds)
assert(result == nil)
`;
