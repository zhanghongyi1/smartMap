import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
test('actual Swift fence geometry and exit state reject internal seams and GPS jitter', {timeout: 120000}, () => {
  const source = readFileSync(new URL('./ios/RouteDataUpdates.swift', import.meta.url), 'utf8');
  const model = source.slice(source.indexOf('struct RoadFenceGeometry'), source.indexOf('@MainActor\nfinal class RoadFenceStore'));
  const folder = mkdtempSync(join(tmpdir(), 'smartmap-fence-'));
  try {
    const file = join(folder, 'check.swift');
    writeFileSync(file, 'import Foundation\nstruct CustomRoute { struct Point { let latitude: Double; let longitude: Double } }\n' + model + CHECKS);
    const result = spawnSync('xcrun', ['swift', '-module-cache-path', '/tmp/smartmap-swift-module-cache', file], {encoding:'utf8',timeout:110000});
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.match(result.stdout, /checks passed/);
  } finally { rmSync(folder, {recursive:true,force:true}); }
});
const CHECKS = "func point(_ x: Double, _ y: Double) -> CustomRoute.Point { .init(latitude: y, longitude: x) }\nlet fence = RoadFenceGeometry(bounds: [[116,40,116.1,40.1],[116.1,40,116.2,40.1]], convert: point)\nassert(fence.contains(point(116.05,40.05)) == true)\nassert(fence.contains(point(116.1,40.05)) == true) // Internal seam is not a fence.\nassert(fence.contains(point(115.99,40.05)) == false)\nassert(fence.contains(point(116,40.05)) == nil)\nlet hole = RoadFenceGeometry(bounds: [[116,40,116.1,40.1],[116.2,40,116.3,40.1]], convert: point)\nassert(hole.contains(point(116.15,40.05)) == false)\nvar monitor = RoadFenceMonitor()\nlet t = Date()\nassert(!monitor.update(inside: true,timestamp:t))\nassert(!monitor.update(inside: false,timestamp:t.addingTimeInterval(1)))\nassert(!monitor.update(inside: nil,timestamp:t.addingTimeInterval(2)))\nassert(!monitor.update(inside: false,timestamp:t.addingTimeInterval(3)))\nassert(monitor.update(inside: false,timestamp:t.addingTimeInterval(4)))\nassert(!monitor.update(inside: false,timestamp:t.addingTimeInterval(5)))\nassert(!monitor.update(inside: true,timestamp:t.addingTimeInterval(6)))\nassert(!monitor.update(inside: false,timestamp:t.addingTimeInterval(7)))\nassert(monitor.update(inside: false,timestamp:t.addingTimeInterval(8)))\nassert(!monitor.update(inside: true,timestamp:t)) // stale fix ignored\nprint(\"Fence union, holes, boundary jitter, repeat and re-entry checks passed\")\n";
