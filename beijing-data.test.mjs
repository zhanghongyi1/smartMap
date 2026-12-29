import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import manifest from './miniprogram/utils/road-manifest.js';

const root = 'local-road-tiles';
test('route validation and bundled tiles describe the same Beijing snapshot', () => {
  const bundled = readFileSync(root + '/manifest.json','utf8');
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

test('overlapping downloads extend the fence without an internal exit warning',async()=>{
  const {createFence,monitorFence} = await import('./miniprogram/utils/road-fence.js');
  const {toGcj02} = await import('./miniprogram/engine/local-road-router.js');
  const fence = createFence({bounds:[116,40,116.05,40.05],tileSize:.05,tiles:['2320-800']},
    [116.04,40.01,116.08,40.04]);
  const fix = (lon,time,accuracy=5) => ({...toGcj02({lon,lat:40.025}),accuracy,timestamp:time});
  assert.equal(fence.contains(fix(116.04)),true);
  assert.equal(fence.contains(fix(116.05)),true);
  assert.equal(fence.contains(fix(116.08)),null);
  const monitor = monitorFence(fence);
  assert.equal(monitor(fix(116.07,1)).outside,false);
  assert.equal(monitor(fix(116.09,2)).outside,false);
  assert.equal(monitor(fix(116.09,2)).outside,false);
  assert.equal(monitor(fix(116.09,3,60)).outside,false);
  assert.equal(monitor(fix(116.09,4)).outside,false);
  assert.equal(monitor(fix(116.09,5)).exited,true);
  assert.equal(monitor(fix(116.09,6)).exited,false);
  assert.equal(monitor(fix(116.01,7)).outside,false);
});

test('old downloads do not replace the newer bundled network or its fence',async t=>{
  const {readNetwork,readCoverage,updateRoads} = await import('./miniprogram/utils/road-updates.js');
  const stamp = Date.parse(manifest.latestOSMBase);
  const bounds = [116,40,116.08,40.05], a = {longitude:116.03,latitude:40.02};
  const elements = [{type:'node',id:1,lon:116.03,lat:40.02},{type:'node',id:2,lon:116.04,lat:40.02},
    {type:'way',id:3,nodes:[1,2],tags:{highway:'primary'}}];
  const legacy = JSON.stringify({bounds,elements});
  let data = legacy, date = stamp - 1000, info, writes = 0;
  const fs = {readFileSync:()=>data,statSync:()=>({lastModifiedTime:date/1000}),
    writeFileSync:(_,text)=>{data=text;writes++},renameSync(){}};
  global.wx = {env:{USER_DATA_PATH:'/test'},getFileSystemManager:()=>fs,
    setStorageSync:(_,value)=>{info=value},getStorageSync:()=>info,
    request:o=>o.success({statusCode:200,data:JSON.stringify({elements,osm3s:{timestamp_osm_base:manifest.latestOSMBase}})})};
  t.after(()=>{delete global.wx});
  assert.equal(readNetwork(a,a),null);
  assert.equal(readCoverage(),null);
  date = stamp + 1000;
  assert.deepEqual(readNetwork(a,a),elements);
  assert.deepEqual(readCoverage(),bounds);
  date += 1000;
  data = JSON.stringify({bounds,elements,latestOSMBase:manifest.latestOSMBase});
  assert.equal(readCoverage(),null);
  assert.equal(readNetwork(a,a),null);
  await assert.rejects(updateRoads(bounds),/未比内置路网更新/);
  assert.equal(writes,0);
  wx.request = o=>o.success({statusCode:200,data:JSON.stringify({elements,
    osm3s:{timestamp_osm_base:new Date(stamp+1000).toISOString()}})});
  assert.equal(await updateRoads(bounds),1);
  assert.deepEqual(readNetwork(a,a),elements);
  assert.deepEqual(readCoverage(),bounds);
  assert.equal(writes,1);
});
