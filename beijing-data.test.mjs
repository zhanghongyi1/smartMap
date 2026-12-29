import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import manifest from './shared/utils/road-manifest.js';

const root = 'ios/Resources/local-road-tiles';
test('route validation and both road bundles describe the same Beijing snapshot', () => {
  const bundled = readFileSync(root + '/manifest.json','utf8');
  assert.equal(readFileSync('local-road-tiles/manifest.json','utf8'), bundled);
  assert.deepEqual(manifest, JSON.parse(bundled));
  assert.equal(manifest.skippedWaysMissingLocations, 0);
  assert.ok(manifest.overture.matchedWays > 0.90 * manifest.ways);
  assert.ok(manifest.overture.verifiedRouteWays > 0);
  assert.ok(manifest.junctions.numbered > 0);
});

test('Beijing tile samples retain ramp signs, route evidence and estimated widths', () => {
  function elements(tile) {
    return JSON.parse(gunzipSync(readFileSync(root + '/' + tile + '.json.gz'))).elements;
  }
  const exits = elements('2315-810');
  const ramp = exits.find(e => e.type === 'way' && e.id === 689603078);
  const start = exits.find(e => e.type === 'node' && e.id === ramp.nodes[0]);
  assert.equal(start.tags.highway, 'motorway_junction');
  assert.equal(ramp.tags['junction:ref'], start.tags.ref);
  assert.equal(ramp.tags['junction:ref'], '69');
  assert.equal(ramp.tags.destination, start.tags.destination || start.tags.exit_to);
  assert.equal(ramp.tags.layer, '2');
  assert.equal(ramp.tags.bridge, 'yes');
  const tunnel = elements('2307-799').find(e => e.type === 'way' && e.id === 1253924710);
  assert.equal(tunnel.tags.tunnel, 'yes');
  assert.ok(tunnel.routes.some(r => r.ref === 'S3701' && r.verifiedByOverture));
  const alley = elements('2333-798').find(e => e.type === 'way' && e.id === 907394816);
  assert.equal(alley.overture.estimatedWidthMeters, Number(alley.tags.est_width));
  assert.equal(alley.tags.width, undefined);
  assert.equal(alley.tags.maxwidth, undefined);
});
