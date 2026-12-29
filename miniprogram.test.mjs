import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {runInThisContext,runInNewContext} from 'node:vm';
const require=createRequire(import.meta.url);
// Provide WeChat's asynchronous subpackage import in Node.
const cameraLoaderURL = new URL('./miniprogram/utils/cameras.js',import.meta.url);
const cameraRequire = createRequire(cameraLoaderURL);
cameraRequire.async = async path => cameraRequire(path);
const cameraLoader = {exports:{}};
runInNewContext(readFileSync(cameraLoaderURL,'utf8'), {module:cameraLoader,require:cameraRequire});
require.cache[require.resolve('./miniprogram/utils/cameras')] = {exports:cameraLoader.exports};
const {createNavigation}=require('./miniprogram/utils/navigation.js');
const {locationPermission}=require('./miniprogram/utils/permissions.js');
test('denied location does not request location or silently open settings',async()=>{
  const calls=[];
  global.wx={requirePrivacyAuthorize(o){calls.push('privacy');o.success({});},getSetting(o){calls.push('settings');o.success({authSetting:{'scope.userLocation':false}});},authorize(){assert.fail('must not re-request denied permission');}};
  await assert.rejects(locationPermission,/定位权限已关闭/);
  assert.deepEqual(calls,['privacy','settings']);
});
test('start and continue actions share state dispatch and ignore pending or busy requests', () => {
  const {navigationAction} = require('./miniprogram/pages/map/navigation/session');
  let starts = 0, resumes = 0;
  const page = {
    data:{busy:false, navigating:false},
    start(){starts++;},
    resumeFollowing(){resumes++;},
  };
  navigationAction.call(page);
  assert.equal(starts, 1);
  assert.equal(resumes, 0);
  page.data.navigating = true;
  navigationAction.call(page);
  assert.equal(starts, 1);
  assert.equal(resumes, 1);
  page.starting = true;
  navigationAction.call(page);
  page.starting = false;
  page.data.busy = true;
  navigationAction.call(page);
  assert.equal(starts, 1);
  assert.equal(resumes, 1);
});
test('privacy denial stops permission chain',async()=>{
  global.wx={requirePrivacyAuthorize(o){o.fail(Error('拒绝隐私授权'));},getSetting(){assert.fail('must stop');}};
  await assert.rejects(locationPermission,/拒绝隐私授权/);
});
test('navigation rejects poor accuracy and deduplicates turns',()=>{
  const route={coordinates:[{longitude:116,latitude:40},{longitude:116,latitude:40.003}],turns:[{distance:90,direction:'左转'}]};
  const nav=createNavigation(route),now=Date.now();
  assert.equal(nav({longitude:116,latitude:40,accuracy:100,timestamp:now}),null);
  assert.equal(nav({longitude:116,latitude:40,accuracy:10,timestamp:now}).audio,'left');
  assert.equal(nav({longitude:116,latitude:40.0001,accuracy:10,timestamp:now+1}).audio,undefined);
});

test('left lane alert waits for the next junction and clears near the turn', () => {
  const {createSimulation} = require('./miniprogram/utils/navigation');
  const coordinates = [{longitude:116,latitude:40},{longitude:116,latitude:40.01}];
  const turns = [{direction:'左转',distance:300}];
  const simulate = createSimulation({coordinates, turns, junctions:[
    {distance:100, branches:[{direction:'直行',selected:true}]},
    {distance:300, lanes:[{directions:['左转'],selected:true}]},
  ]});
  const at = meters => simulate(meters * 72, 1);
  assert.equal(at(70).prepareLeft, false);
  const preview = at(110);
  assert.equal(preview.prepareLeft, true);
  assert.equal(preview.lanes[0].selected, true);
  assert.equal(preview.audio, 'left');
  assert.equal(at(130).audio, undefined);
  assert.equal(at(240).prepareLeft, false);
  assert.equal(at(310).prepareLeft, false);
  const branch = createSimulation({coordinates, turns:[], junctions:[
    {distance:300, branches:[{direction:'左转',selected:true}]},
  ]});
  assert.equal(branch(0,1).prepareLeft, false);
  assert.equal(branch(72 * 60,1).prepareLeft, true);
  assert.equal(createSimulation({coordinates, turns, trafficSignals:[150]})(72 * 60,1).prepareLeft, false);
  assert.equal(createSimulation({coordinates, turns:[{direction:'右转',distance:200}]})(0,1).prepareLeft, false);
});

test('turn prompts allow playback time at 1x, 5x and 15x and do not repeat', () => {
  const {createSimulation} = require('./miniprogram/utils/navigation');
  const route = {coordinates:[{longitude:116,latitude:40},{longitude:116,latitude:40.02}],
    turns:[{direction:'左转',distance:1400}]};
  for (const rate of [1,5,15]) {
    const simulate = createSimulation(route);
    const prompts = [];
    const speed = 50 / 3.6 * rate;
    for (let ms = 0; ms < 1450 / speed * 1000; ms += 100) {
      const frame = simulate(ms,rate);
      if (frame.audio) prompts.push([frame.audio, (1400 - frame.progress) / speed]);
    }
    assert.deepEqual(prompts.map(([audio]) => audio), ['left','now-left']);
    assert(prompts[0][1] >= 4.39);
    assert(prompts[1][1] >= 1.89);
  }
});

test('a short approach does not interrupt a preview with a second clip', () => {
  const {createSimulation} = require('./miniprogram/utils/navigation');
  const simulate = createSimulation({coordinates:[{longitude:116,latitude:40},{longitude:116,latitude:40.01}],
    turns:[{direction:'右转',distance:150}]});
  assert.equal(simulate(0,5).audio, 'right');
  assert.equal(simulate(200,5).audio, undefined);
  assert.equal(simulate(2000,5).audio, undefined);
});

test('live prompts use speed, accuracy and fix age and include turns from selected branches', t => {
  let now = 100000;
  t.mock.method(Date,'now', () => now);
  const route = {coordinates:[{longitude:116,latitude:40},{longitude:116,latitude:40.01}],
    turns:[{distance:355,direction:'左转'}],
    junctions:[{distance:300, branches:[{direction:'右转',selected:true}]}]};
  const navigate = createNavigation(route);
  const fix = (meters,speed,age = 0) => {
    now += 3000;
    return navigate({longitude:116,latitude:40+meters/111195,speed,accuracy:10,timestamp:now-age});
  };
  assert.equal(fix(0,20).audio, undefined);
  assert.equal(fix(35,20,1000).audio, 'right');
  assert.equal(fix(120,15).audio, undefined);
  assert.equal(fix(185,15).audio, undefined);
  assert.equal(fix(245,12,1000).audio, 'now-right');
  assert.equal(fix(285,8).audio, undefined);
  assert.equal(fix(302,6).audio, 'left');
  assert.equal(fix(332,5).audio, 'now-left');
  assert.equal(fix(356,5).audio, undefined);
});

test('live matching requests one reroute per confirmed deviation and computes remaining travel time', () => {
  const start = {longitude:116, latitude:40};
  const corner = {...start, latitude:40.001};
  const end = {...corner, latitude:40.002};
  const now = Date.now();
  const route = {coordinates:[start, corner, end], turns:[], segmentSeconds:[60, 20], roadNames:['', '测试路', '前方路']};
  const nav = createNavigation(route);
  const fix = (point, ms) => nav({...point, accuracy:10, timestamp:now + ms});
  const matched = fix(corner, -7000);
  assert(Math.abs(matched.remainingSeconds - 20) < 0.001);
  assert.equal(matched.currentRoad, '前方路');
  const away = {...corner, longitude:116.002};
  assert.equal(fix(away, -6500), null);
  assert.equal(fix(away, -3500).reroute, true);
  assert.equal(fix(away, -3000).reroute, false);
  assert.equal(fix(corner, -2500).offRoute, undefined);
  assert.equal(fix(away, -2000), null);
  assert.equal(fix(away, 1000).reroute, true);
});

test('coverage fence removes shared tile edges and announces a confirmed exit once', () => {
  const {createFence, monitorFence} = require('./miniprogram/utils/road-fence');
  const {toGcj02} = require('./miniprogram/engine/local-road-router');
  const fence = createFence({bounds:[116, 40, 116.1, 40.05], tileSize:0.05, tiles:['2320-800','2321-800']});
  const monitor = monitorFence(fence);
  const fix = lon => ({...toGcj02({lon, lat:40.025}), accuracy:10});
  assert.equal(fence.edges.length, 6);
  assert.equal(fence.contains(fix(116.05)), true);
  assert.equal(fence.contains(fix(116.1)), null);
  assert.deepEqual(monitor(fix(116.05)), {outside:false, exited:false});
  assert.deepEqual(monitor(fix(116.11)), {outside:false, exited:false});
  assert.deepEqual(monitor(fix(116.11)), {outside:true, exited:true});
  assert.deepEqual(monitor(fix(116.11)), {outside:true, exited:false});
});
test('hiding page cancels a pending permission request before tracking starts',async()=>{
  let page,grant,starts=0;
  global.Page=value=>{page=value;};
  global.wx={requirePrivacyAuthorize(o){grant=o.success;},getSetting(o){o.success({authSetting:{}});},authorize(o){o.success({});},stopLocationUpdate(){},offLocationChange(){},onLocationChange(){},startLocationUpdate(){starts++;}};
  require('./miniprogram/pages/map/index.js');
  page.visible=true;page.data={...page.data};page.setData=function(data){Object.assign(this.data,data);};page.activeRoute={};
  const pending=page.start();page.onHide();grant({});await pending;
  assert.equal(starts,0);assert.equal(page.data.navigating,false);
});

test('map keeps the screen awake only while visible, including after returning', async () => {
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  const calls = [];
  let page;
  global.Page = value => {page = value;};
  global.wx = {setKeepScreenOn({keepScreenOn}) {calls.push(keepScreenOn);}};
  require(pagePath);
  page.updateControlInsets = () => {};
  page.audio = {stop(){}, destroy(){}};
  page.setData = patch => Object.assign(page.data, patch);
  await page.onShow();
  page.onHide();
  await page.onShow();
  page.onUnload();
  assert.deepEqual(calls, [true, false, true, false]);
});

test('simulation pauses, resumes, arrives and replays without requesting location', t => {
  let page;
  let tick;
  let cleared = false;
  let clock = 0;
  let confirmOffset, confirmCenter;
  let center;
  const patches = [];
  const played = [], offsets = [];
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = definition => {page = definition;};
  global.wx = new Proxy({
    createMapContext() {
      return {
        setCenterOffset({offset, success}) {offsets.push(offset); confirmOffset = success;},
        moveToLocation({complete, ...position}) {center = position; confirmCenter = complete;},
      };
    },
    createSelectorQuery() {},
  }, {
    get(target, name) {
      if (name in target) return target[name];
      assert.fail('simulation must not call wx.' + String(name));
    },
  });
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(global, 'setInterval', (callback, delay) => {
    assert.equal(delay, 100);
    tick = callback;
    return 23;
  });
  t.mock.method(global, 'clearInterval', timer => {if (timer === 23) cleared = true;});
  require(pagePath);
  const start = {latitude:40, longitude:116};
  const end = {latitude:40, longitude:116.004};
  page.visible = true;
  page.data.simulationRate = 5; // This timing fixture explicitly exercises 5x.
  page.activeRoute = {coordinates:[start, end], turns:[{distance:330, direction:'左转'}]};
  page.routeMarkers = [];
  page.setData = (data, callback) => {patches.push(data); Object.assign(page.data, data); callback?.();};
  page.speak = name => played.push(name);

  page.startSimulation();
  assert.equal(page.data.mode, 'simulation');
  assert.deepEqual(offsets, [[0.5, 0.72]]);
  assert.equal(page.data.vehicleAnchor, 72);
  assert.equal(page.data.latitude, start.latitude);
  assert.equal(page.data.mapRotation, 270);
  assert.equal(page.data.zoom, 17.5);
  assert.equal(page.data.markers[0].rotate, 90);
  assert.equal(page.data.markers[0].longitude, start.longitude);
  assert.equal(patches[0].mode, 'simulation');
  assert.equal(patches[0].driverView, true);
  assert.equal(patches[0].mapRotation, 270);
  assert.equal(tick, undefined);
  confirmOffset();
  assert.deepEqual(center, start);
  assert.equal(tick, undefined);
  confirmCenter();
  clock = 100;
  tick();
  const step = patches.at(-1);
  assert(step.longitude > start.longitude && step.longitude - start.longitude < 0.00009);
  assert.equal(step['markers[0]'].longitude, step.longitude);
  assert.equal(Object.hasOwn(step, 'trip'), false);
  clock = 1100;
  tick();
  assert(page.data.longitude > start.longitude);
  assert.match(page.data.status, /模拟导航.*左转/);
  const pausedPoint = page.data.latitude;
  page.toggleSimulation();
  clock = 5000;
  tick();
  assert.equal(page.data.latitude, pausedPoint);
  assert.equal(page.data.simulationRunning, false);
  page.toggleSimulation();
  assert.equal(page.data.latitude, pausedPoint);
  clock = 7000;
  tick();
  clock = 14000;
  tick();
  assert.equal(page.data.longitude, end.longitude);
  assert.equal(page.data.navigating, true);
  assert.equal(page.data.arrived, true);
  assert.equal(page.data.trip.percent, 100);
  assert.equal(cleared, true);
  assert.deepEqual(played, ['start', 'left', 'now-left', 'arrived']);
  page.toggleSimulation();
  assert.equal(page.data.latitude, start.latitude);
  assert.equal(page.data.arrived, false);
});

test('live navigation authorizes before GPS, suspends on hide and resumes in foreground', async () => {
  const calls = [];
  let page;
  let onFix;
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = definition => {page = definition;};
  global.wx = {
    createInnerAudioContext() {return {onError() {}, stop() {}, play() {}};},
    requirePrivacyAuthorize(options) {calls.push('privacy'); options.success();},
    getSetting(options) {options.success({authSetting:{}});},
    authorize(options) {calls.push(options.scope); options.success();},
    onLocationChange(listener) {onFix = listener;},
    offLocationChange(listener) {assert.equal(listener, onFix); calls.push('unsubscribe');},
    startLocationUpdate(options) {calls.push(options.type); options.success();},
    stopLocationUpdate() {calls.push('stop');},
  };
  require(pagePath);
  page.setData = data => Object.assign(page.data, data);
  page.onLoad();
  const start = {latitude:40, longitude:116};
  page.activeRoute = {coordinates:[start, {latitude:40.003, longitude:116}], turns:[]};
  page.routeMarkers = [];
  await page.start();
  assert.deepEqual(calls, ['privacy', 'scope.userLocation', 'gcj02']);
  assert.equal(page.data.mode, 'live');
  onFix({...start, accuracy:10});
  assert.equal(page.data.latitude, start.latitude);
  assert.equal(page.data.markers[0].rotate, 0);
  page.onHide();
  assert.deepEqual(calls.slice(-2), ['unsubscribe', 'stop']);
  assert.equal(page.data.navigating, true);
  await page.onShow();
  assert.equal(calls.at(-1), 'gcj02');
  assert.equal(page.data.following, true);
  page.stop();
});

test('buffered startup fix stays unsnapped until motion enters driver view once', async () => {
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  let page, listener, finishOffset;
  const moves = [], cameraUpdates = [];
  const position = {latitude:40, longitude:116};
  global.Page = definition => {page = definition;};
  global.wx = {
    createInnerAudioContext:() => ({onError() {}, stop() {}, play() {}}),
    requirePrivacyAuthorize:options => options.success(),
    getSetting:options => options.success({authSetting:{}}),
    authorize:options => options.success(),
    onLocationChange:callback => {listener = callback;},
    offLocationChange() {},
    stopLocationUpdate() {},
    startLocationUpdate(options) {
      listener({...position, accuracy:8,speed:10, timestamp:Date.now()-2000});
      assert.equal(page.data.driverView, false);
      options.success();
    },
    createMapContext() {
      return {
        setCenterOffset(options) {finishOffset = options.success;},
        moveToLocation(coordinates) {moves.push(coordinates);},
      };
    },
  };
  require(pagePath);
  page.setData = (patch, complete) => {
    if (patch.driverView) cameraUpdates.push(patch);
    Object.assign(page.data, patch);
    complete?.();
  };
  page.onLoad();
  page.activeRoute = {coordinates:[position, {...position, longitude:116.005}], turns:[]};
  page.routeMarkers = [];
  await page.start();
  assert.equal(cameraUpdates.length,0);
  assert.equal(page.data.awaitingDeparture,true);
  const moving={...position,longitude:116.00025};
  listener({...moving,speed:10,accuracy:6,timestamp:Date.now()});
  assert.equal(page.data.awaitingDeparture,false);
  assert.equal(cameraUpdates.length, 1);
  const firstCamera = cameraUpdates[0];
  assert.equal(firstCamera.latitude, position.latitude);
  assert.equal(firstCamera.longitude, moving.longitude);
  assert.equal(firstCamera.zoom, 17.5);
  assert.equal(firstCamera.mapRotation, 270);
  assert.equal(firstCamera.markers[0].rotate, 90);
  assert.deepEqual(moves, []);
  finishOffset();
  assert.deepEqual(moves, [moving]);
  page.stop();
  assert.equal(page.data.driverView, false);
  assert.equal(page.data.zoom, 16);
});

test('route overview and map gestures pause following while live fixes keep updating navigation', async () => {
  let page;
  let onFix;
  let locationReady;
  const overviews = [];
  const recenters = [];
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = definition => {page = definition;};
  global.wx = {
    createInnerAudioContext() {return {onError() {}, stop() {}, play() {}};},
    requirePrivacyAuthorize(options) {options.success();},
    getSetting(options) {options.success({authSetting:{'scope.userLocation':true}});},
    authorize(options) {options.success();},
    onLocationChange(listener) {onFix = listener;},
    offLocationChange() {},
    startLocationUpdate(options) {locationReady = options.success;},
    stopLocationUpdate() {},
    createMapContext() {
      return {
        includePoints(options) {overviews.push(options.points);},
        moveToLocation(position) {recenters.push(position);},
      };
    },
  };
  require(pagePath);
  page.setData = (data, callback) => {
    if (!page.data.following && data.status?.startsWith('真实导航 ·') && data.markers) {
      assert.equal(Object.hasOwn(data, 'latitude'), false);
      assert.equal(Object.hasOwn(data, 'longitude'), false);
      assert.equal(Object.hasOwn(data, 'mapRotation'), false);
    }
    if (data['markers[0]']) page.data.markers[0] = data['markers[0]'];
    Object.assign(page.data, data);
    callback?.();
  };
  page.onLoad();
  const start = {latitude:40, longitude:116};
  const next = {...start, longitude:116.0003};
  const corner = {...start, longitude:116.0005};
  const later = {...corner, latitude:40.0002};
  page.activeRoute = {coordinates:[start, corner, {...corner, latitude:40.003}], turns:[]};
  page.routeMarkers = [];

  const starting = page.start();
  await new Promise(resolve => setImmediate(resolve));
  page.fitRoute();
  locationReady();
  await starting;
  assert.deepEqual(overviews, [page.activeRoute.coordinates]);
  assert.equal(page.data.following, false);
  assert.equal(page.data.zoom, 16);

  const now = Date.now();
  onFix({...start,longitude:115.9998,accuracy:5,speed:15,timestamp:now - 2500});
  assert.equal(page.data.awaitingDeparture,true);
  onFix({...start, accuracy:10, speed:15,timestamp:now - 1500});
  assert.equal(page.data.markers[0].latitude, start.latitude);
  assert.equal(page.data.markers[0].iconPath, '/assets/route-vehicle.png');
  assert.equal(page.data.markers[0].rotate, 90);
  assert.equal(page.data.latitude, 39.9);
  page.navigationAction();
  assert.deepEqual(recenters, [start]);
  assert.equal(page.data.zoom, 17.5);
  assert.equal(page.data.mapRotation, 270);
  assert.equal(page.data.markers[0].rotate, 90);
  assert.equal(page.data.markers.length, 1);
  page.onMapRegionChange({detail:{causedBy:'update'}});
  assert.equal(page.data.following, true);
  onFix({...next, accuracy:10, timestamp:now - 1000});
  assert.equal(page.data.longitude, next.longitude);

  const rotationBeforeGesture = page.data.mapRotation;
  page.onMapRegionChange({detail:{causedBy:'gesture'}});
  assert.equal(page.data.markers[0].longitude, next.longitude);
  assert.equal(page.data.driverView, false);
  onFix({...later, accuracy:10, timestamp:now});
  assert.equal(page.data.following, false);
  assert.equal(page.data.longitude, next.longitude);
  assert.equal(page.data.mapRotation, rotationBeforeGesture);
  assert.equal(page.data.markers[0].latitude, later.latitude);
  assert.equal(page.data.markers[0].rotate, 0);
  page.onMapRegionChange({detail:{causedBy:'scale', rotate:180}});
  assert.equal(page.data.markers[0].rotate, 0);
  assert.match(page.data.status, /^真实导航/);
  page.fitRoute();
  assert.equal(overviews.length, 2);
  assert.equal(page.data.mapRotation, 0);
  page.navigationAction();
  assert.deepEqual(recenters, [start, later]);
  assert.equal(page.data.driverView, true);
  assert.equal(page.data.mapRotation, 0);
  page.onHide();
  assert.equal(page.data.following, true);
  page.stop();
  assert.equal(page.data.following, false);
});

test('camera ignores stationary heading drift and minor bends across north but turns immediately', () => {
  const guidance = require('./miniprogram/pages/map/navigation/guidance');
  const origin = {latitude:40, longitude:116};
  const page = {...guidance, navigationPosition:origin, followCenter:origin, vehicleBearing:359};
  const view = {following:true, mode:'live', driverView:true, mapRotation:1};
  const fix = {...origin, latitude:40.00004, speed:0, accuracy:10, heading:160};
  assert.deepEqual(page.followNavigationPosition(fix, {waitingForMatch:true, bearing:160}, view), {});
  assert.deepEqual(page.followNavigationPosition(fix, {offRoute:true}, view), {});
  assert.equal(page.vehicleBearing, 359);
  const forward = page.followNavigationPosition({...fix, speed:10}, {bearing:1}, view);
  assert.equal(forward.latitude, fix.latitude);
  assert.equal(forward.mapRotation, undefined);
  assert.equal(page.vehicleBearing, 1);
  const turn = page.followNavigationPosition(fix, {bearing:90}, view);
  assert.equal(turn.mapRotation, 270);
});

test('navigation filters low-speed jitter and updates the native vehicle marker and upright signs together', () => {
  let page;
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = definition => {page = definition;};
  require(pagePath);
  let patch;
  page.routeMarkers = [{id:1, latitude:40, longitude:116}, {id:1000, distance:100, latitude:40, longitude:116.001}];
  page.data = {...page.data, mode:'live', navigating:true, following:true};
  page.setData = data => {
    patch = data;
    for (const [key, value] of Object.entries(data)) {
      const marker = /^markers\[(\d+)\]$/.exec(key);
      if (marker) page.data.markers[Number(marker[1])] = value;
      else page.data[key] = value;
    }
  };
  const position = {latitude:40, longitude:116};
  const update = (point, bearing, progress) => {
    page.updateNavigation({...point, speed:0.4, accuracy:16}, {
      position:point, bearing, progress, length:100, remaining:100 - progress,
      remainingSeconds:20, text:'沿路线行驶',
    });
  };
  update(position, 90, 0);
  assert.equal(page.data.mapRotation, 270);
  assert.equal(page.data.markers[1].rotate, 90);
  assert.equal(page.data.markers.length, 2);
  assert.equal(page.data.markers[0].id, 1000);
  assert.equal(page.data.markers[0].rotate, 90);

  update({...position, longitude:116.00002}, 97, 2);
  assert.equal(Object.hasOwn(patch, 'longitude'), false);
  assert.equal(Object.hasOwn(patch, 'mapRotation'), false);
  assert.equal(Object.keys(patch).some(key => key.startsWith('markers')), false);

  update({...position, longitude:116.00009}, 35, 8);
  assert.equal(page.data.longitude, 116.00009);
  assert.equal(Object.hasOwn(patch, 'markers'), false);
  assert.equal(patch['markers[1]'].longitude, 116.00009);
  assert.equal(patch['markers[0].rotate'], 360 - page.data.mapRotation);
  assert.equal(page.data.mapRotation, 325);
  assert.equal(page.data.markers[1].rotate, 35);
});

test('return planning uses the original departure and discards a result after exiting navigation', async t => {
  let page;
  let finish;
  const requests = [];
  const localPlanner = require('./miniprogram/utils/local-planner.js');
  t.mock.method(localPlanner, 'planRoute', input => {
    requests.push(input);
    return new Promise(resolve => {finish = resolve;});
  });
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = definition => {page = definition;};
  global.wx = {nextTick(callback) {callback();}};
  require(pagePath);
  page.setData = (data, callback) => {Object.assign(page.data, data); callback?.();};
  const departure = {name:'出发点', longitude:116, latitude:40};
  const destination = {name:'目的地', longitude:116, latitude:40.002};
  const outward = {coordinates:[departure, destination], turns:[], durationSeconds:30, distanceMeters:222};
  const back = {...outward, coordinates:[destination, departure]};
  const setup = () => {
    page.departure = departure;
    page.tripDestination = destination;
    page.returnTrip = false;
    page.activeRoute = outward;
    page.routeMarkers = [];
    page.visible = true;
    page.setData({navigating:true, mode:'simulation', destination:destination.name});
  };
  setup();
  const canceled = page.returnToOrigin();
  assert.deepEqual(requests[0], {origin:'116,40.002', destination:'116,40', originHeading:undefined});
  page.stop();
  finish({...back, alternatives:[back]});
  await canceled;
  assert.equal(page.activeRoute, outward);

  setup();
  page.playSimulation = () => {};
  const reached = {longitude:116.0027, latitude:40.002};
  page.activeRoute = {...outward, coordinates:[departure, reached]};
  page.setData({arrived:true});
  const committed = page.returnToOrigin();
  assert.equal(requests[1].origin,'116.0027,40.002');
  assert.equal(requests[1].destination,'116,40');
  assert(requests[1].originHeading>40 && requests[1].originHeading<50);
  finish({...back, alternatives:[back]});
  await committed;
  assert.equal(page.data.destination, departure.name);
  assert.equal(page.data.canReturn, false);
  assert.equal(page.activeRoute, back);
});

test('endpoint search resolves branch entrance coordinates and requires selection for partial names', async () => {
  const url = new URL('./miniprogram/utils/place-search.js', import.meta.url);
  const module = {exports:{}};
  const localRequire = createRequire(url);
  let reads = 0;
  localRequire.async = async path => {reads++; return localRequire(path);};
  runInThisContext('(function(require,module){' + readFileSync(url, 'utf8') + '\n})')(localRequire, module);
  const {searchPlaces, resolvePlace} = module.exports;
  const address = {longitude:116.4,latitude:39.9};
  assert.equal(await resolvePlace('测试公园',async name=>name==='测试公园' && address),address);
  assert.deepEqual(await resolvePlace('116.4，39.9'), address);
  assert.equal(reads, 0);
  assert.deepEqual(await searchPlaces(''),[]);
  await assert.rejects(resolvePlace('百望山'), /请选择/);
  assert((await searchPlaces('来广营西路')).some(result => result.name === '来广营西路'));
  assert.equal((await resolvePlace('北京市百望山森林公园－东门')).kind, '入口');
  await assert.rejects(resolvePlace('东北门'), /请选择/);
  await assert.rejects(resolvePlace('999,40'), /未找到/);
  assert.equal(reads, 1);
});

test('simulation shows the recommended lane for a right-turn connector', () => {
  const {createSimulation} = require('./miniprogram/utils/navigation.js');
  const route = {
    coordinates: [{longitude:116, latitude:40}, {longitude:116, latitude:40.003}],
    turns: [],
    junctions: [{
      distance:80,
      connection:{direction:'走右转专用道', roadName:'测试路'},
      lanes:[{directions:['直行'], selected:false}, {directions:['右转'], selected:true}],
    }],
  };
  const frame = createSimulation(route)(0);
  assert.match(frame.text, /走右转专用道.*测试路/);
  assert.equal(frame.laneText, '1.直行 · 2.右转（推荐）');
  assert.deepEqual(frame.maneuver, {direction:'走右转专用道', instruction:'走右转专用道', road:'测试路', meters:80});
});

test('top guidance shows a distant maneuver and independent nearby signal and junction', () => {
  const {createSimulation} = require('./miniprogram/utils/navigation.js');
  const route = {
    coordinates:[{longitude:116, latitude:40}, {longitude:116, latitude:40.03}],
    turns:[{distance:1200, direction:'左转', roadName:'测试路', roadTransition:'辅路'}],
    trafficSignals:[90],
    junctions:[{distance:110, branches:[
      {direction:'左转', selected:false}, {direction:'直行', selected:true}, {direction:'右转', selected:false},
    ]}],
  };
  const frame = createSimulation(route)(0);
  assert.deepEqual(frame.maneuver, {direction:'左转', instruction:'左转，驶入辅路', road:'测试路', meters:1200});
  assert.equal(frame.signalMeters, 90);
  assert.equal(frame.branches.find(branch => branch.selected).direction, '直行');
  assert.equal(frame.audio, undefined);
});

test('destination searches reopen with their address and distinguish selection from planning', async () => {
  let page;
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = definition => {page = definition;};
  global.wx = {};
  require(pagePath);
  page.setData = (patch, done) => {Object.assign(page.data, patch); done?.();};
  page.data.destination = '北京南站';
  const recent = {key:'39.86500,116.37800', name:'北京南站', address:'北京市丰台区', latitude:39.865, longitude:116.378};
  page.data.recent = [recent];
  let finish;
  page.searchSuggestions = () => new Promise(resolve => {finish = resolve;});
  let plans = 0;
  page.plan = () => {plans++;};
  const event = dataset => ({currentTarget:{dataset}});
  page.openSearch(event({field:'destination'}));
  assert.equal(page.data.query, recent.name);
  assert.deepEqual(page.data.recentMatches, [recent]);
  assert.equal(page.data.searchLoading, true);
  page.selectSearchResult(event({key:recent.key}));
  assert.equal(page.data.sheet, '');
  assert.equal(page.selectedEndpoints.destination, recent);
  assert.equal(plans, 0);
  finish({places:[{name:'已经关闭的搜索'}]});
  await Promise.resolve();
  assert.deepEqual(page.data.suggestions, []);

  page.openSearch(event({field:'destination', history:true}));
  assert.equal(page.data.query, '');
  page.selectSearchResult(event({key:recent.key, plan:true}));
  assert.equal(plans, 0);
  assert.equal(page.data.sheet,'origin');
  assert.equal(page.data.query,'');
  assert.equal(page.selectedEndpoints.destination,recent);
  page.setEndpoint('origin','示例起点',{latitude:39.9,longitude:116.4});
  page.openSearch(event({field:'destination', history:true}));
  page.selectSearchResult(event({key:recent.key, plan:true}));
  assert.equal(plans, 1);

  page.openSearch(event({field:'destination'}));
  page.input({detail:{value:'北京市丰台区某门牌'}});
  page.placeService = {resolve:async () => assert.fail('resolve only when planning')};
  await page.useTypedAddress();
  assert.equal(page.data.destination, '北京市丰台区某门牌');
  assert.equal(page.selectedEndpoints.destination, null);
  assert.equal(page.data.status, '已保留输入的目的地地址');
  assert.equal(plans, 1);
});

test('search retries in place and accepts typed addresses without map or location access', async t => {
  const previous = global.wx;
  t.after(() => {global.wx = previous;});
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  let page, requests = 0;
  global.Page = definition => {page = definition;};
  global.wx = new Proxy({}, {get(_,name){assert.fail('unexpected wx.' + String(name));}});
  require(pagePath);
  page.visible = true;
  page.setData = (patch, done) => {Object.assign(page.data, patch); done?.();};
  page.searchSuggestions = async () => ({places:[], remoteFailed:++requests === 1});
  page.openSearch({currentTarget:{dataset:{field:'destination', history:true}}});
  await page.searchEndpoint({detail:{value:'测试路12号'}});
  assert.equal(page.data.searchHint,'地点联想暂不可用');
  await page.searchEndpoint();
  assert.equal(requests,2);
  assert.equal(page.data.searchHint,'未找到匹配地点');
  assert.equal(page.data.sheet,'destination');
  page.useTypedAddress();
  assert.equal(page.data.sheet,'');
  assert.equal(page.data.destination,'测试路12号');
  assert.equal(page.selectedEndpoints.destination,null);
  const config = JSON.parse(readFileSync(new URL('./miniprogram/app.json',import.meta.url)));
  assert(!config.requiredPrivateInfos.includes('chooseLocation'));
  for (const template of ['search-sheet','map-viewport','planner-panel']) {
    const source = readFileSync(new URL('./miniprogram/pages/map/views/'+template+'.wxml',import.meta.url),'utf8');
    assert.doesNotMatch(source,/pickSearchLocation|pickOnMap|选点/);
  }
});

test('no preset fallback when indexes fail, manual coordinates still work', async () => {
  const url = new URL('./miniprogram/utils/place-search.js', import.meta.url);
  const module = {exports:{}};
  const localRequire = createRequire(url);
  localRequire.async = async () => {throw Error('分包加载失败');};
  runInThisContext('(function(require,module){' + readFileSync(url, 'utf8') + '\n})')(localRequire, module);
  assert.deepEqual(await module.exports.resolvePlace('116.4,39.9'),{longitude:116.4,latitude:39.9});
  await assert.rejects(module.exports.searchPlaces('示例园区'), /道路索引加载失败/);
  await assert.rejects(module.exports.searchPlaces('未知门牌'), /道路索引加载失败/);
});

test('Tencent suggestions debounce, deduplicate results and keep provider failures distinct from empty results', async () => {
  const {createSuggestionSearch} = require('./miniprogram/utils/place-search.js');
  const requests = [];
  const local = [{id:'local', name:'本地入口', longitude:116.3, latitude:40.1}];
  let clock = 0;
  const search = createSuggestionSearch({
    now:() => clock,
    wait:async delay => {clock += delay;},
    local:async () => local,
    remote:async query => {
      requests.push([query, clock]);
      if (query === '断线') throw Error('network');
      if (query === '无结果') return [];
      return [
        {id:'a', name:'北京南站', address:'南站路', longitude:116.378, latitude:39.865},
        {id:'b', name:'重复坐标', longitude:116.378001, latitude:39.865},
        {id:'c', name:'北京 南站', address:'南站 路', longitude:116.38, latitude:39.866},
        {id:'d', name:'北京南站南进站口', longitude:116.38, latitude:39.866},
        {id:'bad', name:'无坐标'},
      ];
    },
  });
  assert.deepEqual((await search('北京南站', () => true)).places.map(place => place.id), ['a', 'd']);
  await search('北京南站', () => true);
  assert.equal(await search('旧输入', () => false), null);
  assert.deepEqual(await search('断线', () => true), {places:local, remoteFailed:true, local:true});
  assert.deepEqual(await search('无结果', () => true), {places:local, remoteFailed:false, local:true});
  assert.deepEqual(requests, [['北京南站', 350], ['断线', 1150], ['无结果', 1950]]);
});

test('mini program can call Tencent suggestions and geocoding directly with an AppID-restricted key', async () => {
  const {createPlaceService} = require('./miniprogram/utils/place-service.js');
  const requests = [];
  global.wx = {request(options) {
    requests.push(options);
    const place = {title:'示例展览馆', location:{lat:39.9, lng:116.4}};
    const data = options.url.includes('suggestion') ? {status:0, data:[place]} : {status:0, result:place};
    options.success({statusCode:200, data});
  }};
  const service = createPlaceService({miniProgramKey:'test-key'});
  assert.equal((await service.suggest('示例展览'))[0].name, '示例展览馆');
  assert.equal((await service.resolve('北京示例展览馆')).longitude, 116.4);
  assert.deepEqual(requests.map(({url, data}) => [url, data.keyword || data.address, data.region]), [
    ['https://apis.map.qq.com/ws/place/v1/suggestion', '示例展览', undefined],
    ['https://apis.map.qq.com/ws/geocoder/v1/', '北京示例展览馆', undefined],
  ]);
});

test('Tencent Places proxy handles suggestions and address resolution without returning the provider key', async () => {
  const {createPlacesHandler} = await import('./scripts/tencent-place-server.mjs');
  const providerCalls = [];
  const handler = createPlacesHandler('test-server-key', async url => {
    providerCalls.push(url);
    const place = {title:'北京南站', address:'北京市丰台区', location:{lat:39.865,lng:116.378}};
    return {ok:true, json:async () => url.pathname.includes('suggestion')
      ? {status:0, data:[{...place, id:'station'}]} : {status:0, result:place}};
  });
  const request = async url => {
    let result;
    let status;
    await handler({method:'GET', url}, {writeHead(value) {status = value;}, end(body) {result = JSON.parse(body);}});
    return {status, result};
  };
  const suggestion = await request('/places?operation=suggest&keyword=北京南站');
  assert.equal(suggestion.status, 200);
  assert.equal(suggestion.result.places[0].id, 'station');
  assert.equal(providerCalls[0].searchParams.get('page_size'), '8');
  const resolved = await request('/places?operation=resolve&keyword=北京南站');
  assert.equal(resolved.result.places[0].latitude, 39.865);
  assert.equal(providerCalls[1].searchParams.get('policy'), '1');
  assert.equal(JSON.stringify(resolved).includes('test-server-key'), false);
  assert.equal((await request('/places?operation=unknown&keyword=北京南站')).status, 400);
  assert.equal(providerCalls.length, 2);
});

test('route preview faces the selected departure and can switch between driver view and overview', () => {
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  let page;
  const offsets = [], fits = [], layouts = [];
  global.Page = definition => {page = definition;};
  global.wx = {
    nextTick(callback) {callback();},
    createMapContext() {
      return {
        setCenterOffset({offset}) {offsets.push(offset);},
        includePoints({points}) {fits.push(points);},
      };
    },
  };
  require(pagePath);
  page.setData = (patch, done) => {Object.assign(page.data, patch); done?.();};
  page.getMapLayout = callback => layouts.push(callback);
  const east = {latitude:40, longitude:116};
  const north = {latitude:40, longitude:116.001};
  const destination = {latitude:40.001, longitude:116.001};
  const primary = {coordinates:[east, east, north, destination], turns:[], durationSeconds:30, distanceMeters:200};
  const alternate = {...primary, coordinates:[north, destination]};
  page.applyRoute({alternatives:[primary, alternate]}, '116,40', '116.001,40.001');
  assert.equal(page.data.driverView, true);
  assert.equal(page.data.navigating, false);
  assert.equal(page.data.zoom, 17.5);
  assert.equal(page.data.mapRotation, 270);
  assert.equal(page.data.longitude, east.longitude);
  assert.equal(page.data.markers.find(marker => marker.id === 3).rotate, 90);
  assert.equal(page.data.markers.some(marker => marker.id === 1), false);
  assert.equal(page.data.markers.find(marker => marker.id === 2).rotate, 90);
  page.onMapRegionChange({detail:{causedBy:'drag', rotate:270}});
  assert.equal(page.data.driverView, false);
  page.onMapRegionChange({detail:{causedBy:'gesture', rotate:45}});
  assert.equal(page.data.markers.find(marker => marker.id === 2).rotate, 315);
  const vehicle = page.data.markers.find(marker => marker.id === 3);
  assert.equal(vehicle.longitude, east.longitude);
  assert.equal(vehicle.rotate, 90);
  assert.equal(page.data.markers.some(marker => marker.id === 1), false);
  assert.equal(page.data.mapInstanceKey, 1);
  assert.deepEqual(fits, []);

  page.selectRoute({currentTarget:{dataset:{index:1}}});
  layouts.shift()();
  assert.deepEqual(offsets, []);
  layouts.shift()();
  assert.deepEqual(offsets, [[0.5, 0.72]]);
  assert.equal(page.data.mapInstanceKey, 2);
  assert.equal(page.data.mapRotation, 0);
  assert.equal(page.data.longitude, north.longitude);

  page.fitRoute();
  layouts.shift()();
  assert.equal(page.data.driverView, false);
  assert.equal(page.data.overview, true);
  assert.deepEqual(offsets.at(-1), [0.5, 0.5]);
  assert.deepEqual(fits, [alternate.coordinates]);
  assert.equal(page.data.markers.some(marker => marker.id === 3), false);
  assert.equal(page.data.markers.find(marker => marker.id === 1).rotate ?? 0, 0);
  page.showDriverPreview();
  assert.equal(page.data.driverView, true);
  assert.equal(page.data.overview, false);
  assert.equal(page.data.mapInstanceKey, 3);
  page.setData({sheet:'details'});
  page.closeSheet();
  layouts.shift()();
  layouts.shift()();
  assert.deepEqual(offsets.at(-1), [0.5, 0.72]);
  const westbound = {...primary,coordinates:[north,east]};
  page.applyRoute({alternatives:[westbound]}, '116.001,40', '116,40');
  assert.equal(page.data.mapRotation,90);
  assert.equal(page.data.markers.find(marker => marker.id === 3).rotate,270);
  page.backToPlanning();
  assert.equal(page.data.driverView, false);
  assert.equal(page.data.hasRoute, false);
});

test('full-screen preview positions the vehicle and overview between the header and route card', () => {
  const viewport = require('./miniprogram/pages/map/map-viewport');
  const route = {coordinates:[{latitude:40, longitude:116}, {latitude:40.01, longitude:116}]};
  const page = {...viewport, activeRoute:route, data:{driverView:true, navigating:false},
    setData(patch, done) {Object.assign(this.data, patch); done?.();}};
  const rects = {
    '.map-viewport':{top:0, height:800, bottom:800},
    '.header':{bottom:120},
    '.preview-bottom':{top:520},
  };
  let offset, padding;
  global.wx = {
    createSelectorQuery() {
      const results = [];
      return {
        select(selector) {return {boundingClientRect() {results.push(rects[selector]);}};},
        exec(callback) {callback(results);},
      };
    },
    createMapContext() {
      return {
        setCenterOffset(options) {offset = options.offset;},
        includePoints(options) {padding = options.padding;},
      };
    },
  };
  page.setCameraOffset(true, false, undefined, route);
  assert.deepEqual(offset, [0.5, 0.51]);
  page.fitRoute();
  assert.deepEqual(padding, [132,30,292,30]);
});

test('full-screen navigation keeps the anchor clear of the footer and fits overview between the cards', () => {
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  let page;
  const offsets = [], fits = [];
  global.Page = definition => {page = definition;};
  global.wx = {createMapContext() {
    return {setCenterOffset({offset}) {offsets.push(offset);}, includePoints(options) {fits.push(options);}};
  }};
  require(pagePath);
  page.data = {...page.data, navigating:true, following:true};
  page.setData = (patch, done) => {Object.assign(page.data, patch); done?.();};
  page.getMapLayout = callback => callback({top:0, bottom:650, height:650}, {bottom:185}, {top:455});
  const route = {coordinates:[{latitude:40, longitude:116}, {latitude:40.01, longitude:116}]};
  page.activeRoute = route;
  page.setCameraOffset(true);
  assert.equal(page.data.vehicleAnchor, 65);
  assert.deepEqual(offsets[0], [0.5, 0.65]);
  page.fitRoute();
  assert.deepEqual(offsets[1], [0.5, 0.5]);
  assert.deepEqual(fits[0], {points:route.coordinates, padding:[197,30,207,30]});
  assert.equal(page.data.following, false);
});

test('top controls clear the native capsule and use the status bar fallback after resize', () => {
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  let page;
  let capsule = {top:65, bottom:101, height:36, left:285};
  let statusBarHeight = 24;
  global.Page = definition => {page = definition;};
  global.wx = {
    getWindowInfo() {return {statusBarHeight,windowWidth:390};},
    getMenuButtonBoundingClientRect() {return capsule;},
  };
  require(pagePath);
  page.setData = data => Object.assign(page.data, data);
  page.updateControlInsets();
  assert.equal(page.data.controlsTop, capsule.bottom + 8);

  assert.equal(page.data.guidanceTop, 27);
  assert.equal(page.data.guidanceRight,105);
  assert.equal(page.data.guidanceRow,74);
  capsule = {top:50, height:32};
  page.onResize();
  assert.equal(page.data.controlsTop, 90);
  assert.equal(page.data.guidanceTop,85);
  assert.equal(page.data.guidanceRow,0);
  assert.equal(page.data.guidanceRight,0);

  capsule = {top:0, bottom:0, height:0};
  statusBarHeight = 0;
  page.onResize();
  assert.equal(page.data.controlsTop, 52);
});

test('voice defaults on without autoplay and keeps the manual mute after reopening', () => {
  let definition;
  let preference;
  let plays = 0;
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = value => {definition = value;};
  global.wx = {
    createInnerAudioContext() {return {onError() {}, stop() {}, play() {plays++;}};},
    getStorageSync(key) {return key === 'smartmap.voice' ? preference : undefined;},
    setStorageSync(key, value) {
      assert.equal(key, 'smartmap.voice');
      preference = value;
    },
  };
  require(pagePath);
  const open = () => {
    const page = {...definition, data:{...definition.data}};
    page.setData = (values, done) => {Object.assign(page.data, values); done?.();};
    page.onLoad();
    return page;
  };
  const page = open();
  assert.equal(page.data.voice, true);
  assert.equal(plays, 0);
  page.speak('start');
  assert.equal(plays, 1);
  page.toggleVoice();
  const reopened = open();
  assert.equal(reopened.data.voice, false);
  reopened.speak('start');
  assert.equal(plays, 1);
});

test('driver view aligns with each outgoing segment through short turns in simulation and live mode', () => {
  const {createSimulation} = require('./miniprogram/utils/navigation');
  const viewport = require('./miniprogram/pages/map/map-viewport');
  const guidance = require('./miniprogram/pages/map/navigation/guidance');
  const start = {longitude:116, latitude:40};
  const east = {...start, longitude:116.0001};
  const north = {...east, latitude:40.0001};
  const west = {...north, longitude:115.9999};
  const end = {...west, latitude:39.999};
  const route = {coordinates:[start, start, east, north, west, end], turns:[]};
  const simulate = createSimulation(route);
  const navigate = createNavigation(route);
  const now = Date.now();
  for (const mode of ['simulation', 'live']) {
    const page = {...viewport, ...guidance, activeRoute:route, routeMarkers:[],
      data:{mode, following:true, navigating:true, hasRoute:true},
      setData(patch) { Object.assign(this.data, patch); }};
    for (const [ms, rotation] of [[0,270], [550,270], [670,0], [1500,90], [2700,180]]) {
      const frame = simulate(ms, 1);
      const fix = {...frame.position, timestamp:now - 3000 + ms, accuracy:5, speed:12};
      const cue = mode === 'simulation' ? frame : navigate(fix);
      page.updateNavigation(fix, cue);
      assert.equal(page.data.mapRotation, rotation, mode + ' at ' + ms);
      const vehicle = page.data['markers[0]'] ?? page.data.markers[0];
      assert.equal(vehicle.rotate, (360 - rotation) % 360);
      assert.equal(vehicle.latitude, page.navigationPosition.latitude);
      assert.equal(vehicle.longitude, page.navigationPosition.longitude);
      assert.equal(page.data.driverView, true);
      page.onMapRegionChange({detail:{causedBy:'scale'}});
      assert.equal(page.data.following, true);
    }
  }
});

test('planning only uses recent accurate motion at driving speed', () => {
  const {planningHeading} = require('./miniprogram/utils/navigation');
  const fix = {longitude:116, latitude:40, speed:1.39, heading:0, accuracy:30, timestamp:Date.now()};
  assert.equal(planningHeading(fix),0);
  for (const invalid of [{speed:1.38},{speed:NaN},{accuracy:31},{accuracy:0},{heading:-1},{heading:360},
    {headingAccuracy:31},{heading:NaN},{timestamp:Date.now()-20000}]) {
    assert.equal(planningHeading({...fix,...invalid}),undefined);
  }
});

test('live start keeps valid heading and retries only geocoded endpoints once', async t => {
  const planner = require('./miniprogram/utils/local-planner');
  const start = {longitude:116,latitude:40,accuracy:10,speed:8,heading:270};
  const pin = {longitude:116.2,latitude:40};
  const entrance = {longitude:116.21,latitude:40};
  const requests = [];
  const page = {
    ...require('./miniprogram/pages/map/route-planning'),
    data:{origin:'当前位置',destination:'停车场'}, visible:true, locatedOrigin:start,
    selectedEndpoints:{origin:start},
    async resolveEndpoints(){return [start,this.selectedEndpoints.destination || pin];},
    placeService:{async findExact(name) { assert.equal(name,'停车场'); return entrance; }},
    setData(patch){Object.assign(this.data,patch);}, clearSuggestions(){},stop(){},
    rememberDestination(point){this.saved=point;}, applyRoute(route,a,b){this.used=[a,b];},error(e){this.failure=e;},
  };
  t.mock.method(planner,'planRoute',async input => {
    requests.push(input);
    if (input.destination === '116.2,40') throw Object.assign(Error('道路不可达'),{
      code:'ENDPOINT_NOT_ON_ROAD', originNeedsRoad:true, destinationNeedsRoad:true,
    });
    return {coordinates:[start,entrance]};
  });
  await page.plan();
  assert.equal(requests.length,2);
  assert.deepEqual(requests.map(item=>item.originHeading),[270,270]);
  assert.deepEqual(page.used,['116,40','116.21,40']);
  assert.equal(page.saved,entrance);
  assert.equal(page.tripDestination.longitude,116.21);
  page.selectedEndpoints.destination = {...pin};
  await page.plan();
  assert.equal(requests.length,3);
  assert.match(page.failure.message,/道路不可达/);
});

test('exact place correction rejects duplicate names at different coordinates', async () => {
  const {createPlaceService} = require('./miniprogram/utils/place-service');
  const entry = {title:'停车场', city:'北京市', location:{lng:116,lat:40}};
  const data = [entry,entry,{...entry,title:'停车场北门'}];
  global.wx = {request(o){assert.equal(o.data.page_size,20);o.success({statusCode:200,data:{status:0,data}});}};
  const service = createPlaceService({miniProgramKey:'test'});
  assert.equal((await service.findExact('北京市 停车场')).longitude,116);
  data.push({...entry,location:{lng:116.01,lat:40}});
  assert.equal(await service.findExact('停车场'),null);
});

test('independent review rejects malformed points and blocked alternatives and preserves lane changes', () => {
  const {verifyCameras,verifiedRoutes} = require('./miniprogram/utils/route-validation');
  const camera = {id:'p',name:'测试',longitude:116.001,latitude:40};
  for (const data of [null,[],[null],[camera,camera],[{...camera,latitude:NaN}]]) assert.throws(()=>verifyCameras(data));
  const candidate = latitude => ({blockers:[],durationSeconds:30,route:{
    coordinates:[116,116.001,116.002].map(longitude=>({latitude,longitude})),
    roadNames:['','路','路'],roadClasses:['unknown','unknown','unknown'],roadLaneCounts:[undefined,2,3],
  }});
  const alternatives = [candidate(40),null,{...candidate(40.1),blockers:[camera]},candidate(40.2)];
  const routes = verifiedRoutes({alternatives},verifyCameras([camera]));
  assert.equal(routes.length,1);
  assert.equal(routes[0].coordinates[0].latitude,40.2);
  assert.deepEqual(routes[0].roadSections.map(x=>[x.startIndex,x.endIndex,x.laneCount]),[[0,1,2],[1,2,3]]);
});

test('road updates validate before replacement, retry providers and plan from a local corridor', async () => {
  const {roadBounds,updateRoads,readNetwork} = require('./miniprogram/utils/road-updates');
  const {toGcj02} = require('./miniprogram/engine/local-road-router');
  const {planRoute} = require('./miniprogram/utils/local-planner');
  const nodes = [1,2,3].map(id=>({type:'node',id,lat:36,lon:110+id*.001}));
  const elements = [...nodes,{type:'way',id:8,nodes:[1,2,3],tags:{highway:'primary',name:'测试路'}}];
  const a=toGcj02(nodes[0]), b=toGcj02(nodes[2]), bounds=roadBounds(a,b);
  assert.throws(()=>roadBounds(a,{...b,latitude:37}),/过大/);
  const files = new Map();
  const fs = {
    writeFileSync(path,data){files.set(path,data);},
    renameSync(from,to){files.set(to,files.get(from));files.delete(from);},
    readFileSync(path){return files.get(path);},
  };
  let calls=0;
  global.wx={env:{USER_DATA_PATH:'/fake'},getFileSystemManager:()=>fs,request(o){
    calls++;
    o.success({statusCode:200,data:JSON.stringify({elements:calls===2 ? elements : elements.slice(1)})});
  }};
  assert.equal(await updateRoads(bounds),1);
  assert.equal(calls,2);
  await assert.rejects(updateRoads(bounds),/数据不完整/);
  assert.deepEqual(readNetwork(a,b),elements);
  assert.equal(readNetwork(a,{...b,latitude:37}),null);
  const text = p => p.longitude+','+p.latitude;
  const result = await planRoute({origin:text(a),destination:text(b)});
  assert.equal(result.source,'updated');
  assert.equal(result.roadSections[0].name,'测试路');
});

test('live replanning drops unreliable bearings and uses a reliable inferred heading', async t => {
  const {withMotion} = require('./miniprogram/utils/navigation');
  const replan = require('./miniprogram/pages/map/navigation/replanning').replan;
  const planner = require('./miniprogram/utils/local-planner');
  const headings = [];
  t.mock.method(planner,'planRoute',async input => {
    headings.push(input.originHeading);
    throw Error('测试终止');
  });
  const page = {data:{mode:'live',navigating:true},speak(){},setData(patch){Object.assign(this.data,patch);}};
  const fix = {longitude:116,latitude:40,speed:10,accuracy:5,timestamp:Date.now()};
  const previous = {...fix,longitude:115.9998,timestamp:fix.timestamp-2000};
  const current = withMotion(fix,previous);
  for (const point of [current,{...current,speed:1},{...current,accuracy:40},{...current,heading:360}]) {
    await replan.call(page,point,{longitude:116.01,latitude:40});
  }
  assert.deepEqual(headings,[90,undefined,undefined,undefined]);
});

test('favorites reopen the selected alternative, replace by coordinate pair, and support legacy entries', async () => {
  const files = new Map();
  let index = [], failSave = false, replans = 0;
  const fs = {
    writeFileSync(path,data){files.set(path,data);},
    readFileSync(path){return files.get(path);},
    unlinkSync(path){files.delete(path);},
  };
  global.wx = {env:{USER_DATA_PATH:'/test'}, getFileSystemManager:()=>fs,
    getStorageSync:()=>index, setStorageSync(key,value){if (failSave) throw Error('quota');index=value;},
    showToast(){}, showModal(opts){opts.success({confirm:true});}, nextTick(callback){callback();}};
  const page = {
    ...require('./miniprogram/pages/map/route-planning'), ...require('./miniprogram/pages/map/favorites'),
    data:{origin:'甲',destination:'乙'},setData(data){Object.assign(this.data,data);},
    closeSheet(){},showDriverPreview(){},plan(){replans++;},
  };
  const route = latitude => ({
    coordinates:[{longitude:110,latitude:36},{longitude:110.001,latitude},{longitude:110.002,latitude:36}],
    roadNames:['','测试路','测试路'],roadClasses:['unknown','unknown','unknown'],roadLaneCounts:[null,2,3],
    turns:[],junctions:[],trafficSignals:[],reviewPoints:[],durationSeconds:60,distanceMeters:280,
  });
  const {verifyCameras} = require('./miniprogram/utils/route-validation');
  const revision = verifyCameras(await require('./miniprogram/utils/cameras').loadCameras()).revision;
  const alternatives = [route(36),route(36.001)].map(r=>({...r,
    directedEdges:['1:1:2','1:2:3'],bindings:[],networkRevision:revision}));
  page.applyRoute({alternatives},'110,36','110.002,36');
  page.selectRoute({currentTarget:{dataset:{index:1}}});
  page.saveFavorite();
  assert.equal(index.length,1);
  assert.equal(files.size,1);
  assert.equal(index[0].route,undefined);
  page.backToPlanning = () => page.resetRoute({});
  page.backToPlanning();
  page.initializeFavorites();
  const event = {currentTarget:{dataset:{index:0}}};
  await page.selectFavorite(event);
  assert.equal(replans,0);
  assert.equal(page.routeAlternatives.length,1);
  assert.deepEqual(page.activeRoute.coordinates,alternatives[1].coordinates);
  assert.deepEqual(page.activeRoute.roadLaneCounts,[null,2,3]);
  assert.equal(page.data.fromFavorite,true);
  const firstFile = index[0].file;
  page.lastEndpoints = ['110.000001,36','110.002,36'];
  failSave = true;
  page.saveFavorite();
  assert.equal(index[0].file,firstFile);
  assert.equal(files.size,1);
  failSave = false;
  page.saveFavorite();
  assert.notEqual(index[0].file,firstFile);
  assert.equal(index.length,1);
  assert.equal(files.size,1);
  const snapshot = [...files.keys()][0];
  const old = JSON.parse(files.get(snapshot));
  old.route.networkRevision = 'previous';
  files.set(snapshot,JSON.stringify(old));
  await page.selectFavorite(event);
  assert.equal(replans,1);
  delete old.route.directedEdges;
  delete old.route.bindings;
  files.set(snapshot,JSON.stringify(old));
  await page.selectFavorite(event);
  assert.equal(replans,2);
  await page.deleteFavorite({currentTarget:{dataset:{key:index[0].key}}});
  assert.equal(index.length,0);
  assert.equal(files.size,0);
  index = [{origin:'旧起点',destination:'旧终点',coordinates:['110,36','110.002,36']}];
  page.initializeFavorites();
  await page.selectFavorite(event);
  assert.equal(replans,3);
  assert.equal(page.data.destination,'旧终点');
});

test('recent destinations prioritize the latest successful coordinate and filter by name', async () => {
  const page = {...require('./miniprogram/pages/map/search'),data:{recent:[],sheet:'destination'},
    setData(patch){Object.assign(this.data,patch);}};
  let saved;
  global.wx = {setStorageSync(key,items){saved=items;},showModal(o){o.success({confirm:true});}};
  for (let i=0;i<55;i++) {
    page.data.destination = '车站'+i;
    page.rememberDestination({latitude:40,longitude:116+i*.001,address:'机场'});
  }
  page.data.destination = '新车站';
  page.rememberDestination({latitude:40,longitude:116.051001});
  assert.equal(saved.length,50);
  assert.equal(saved[0].name,'新车站');
  assert(!saved.some(p=>p.name==='车站51'));
  await page.showSuggestions('车站');
  assert.equal(page.data.recentMatches.length,4);
  await page.showSuggestions('机场');
  assert.equal(page.data.recentMatches.length,0);
  await page.clearRecent();
  assert.deepEqual(saved,[]);
});

test('origin and destination can search local places and roads directly without a service key', async () => {
  const url = new URL('./miniprogram/utils/place-search.js', import.meta.url);
  const localRequire = createRequire(url);
  localRequire.async = async path => localRequire(path);
  const lib = {exports:{}};
  runInThisContext('(function(require,module){' + readFileSync(url,'utf8') + '\n})')(localRequire,lib);
  const search = {exports:{}};
  const load = path => path.endsWith('/place-search') ? lib.exports
    : path.endsWith('/place-service') ? {createPlaceService:()=>null} : require('./miniprogram/utils/permissions');
  runInThisContext('(function(require,module){' + readFileSync(new URL('./miniprogram/pages/map/search.js',import.meta.url),'utf8') + '\n})')(load,search);
  global.wx = {request(){assert.fail('unexpected request');}};
  const page = {...search.exports,data:{sheet:'destination',query:'百望山森林公园－东门',suggestions:[]},
    setData(patch){Object.assign(this.data,patch);}};
  page.initializeSearch();
  await page.searchEndpoint();
  assert.equal(page.data.suggestions[0].name,'百望山森林公园东门');
  page.data.sheet='origin';
  await page.searchEndpoint({detail:{value:'软件园北街'}});
  assert.equal(page.data.suggestions[0].name,'软件园北街');
});

test('reset clears route pins and previews only include route markers', () => {
  const {routeMarkers} = require('./miniprogram/pages/map/route-overlays');
  const {resetRoute} = require('./miniprogram/pages/map/route-planning');
  const page = {setData(patch) {this.data = patch;}};
  resetRoute.call(page, {});
  assert.deepEqual(page.data.markers, []);
  const markers = routeMarkers({coordinates:[{latitude:39.937,longitude:116.766},
    {latitude:39.937,longitude:116.770}], turns:[]});
  assert.deepEqual(markers.map(pin => pin.id), [1,2]);
  assert.equal(new Set(markers.map(pin => pin.id)).size, markers.length);
});

test('station aliases match district and highway prefixes without inventing missing POIs', async () => {
  const {searchHistory, createSuggestionSearch} = require('./miniprogram/utils/place-search');
  const entry = {name:'北京市房山区京港澳高速窦店公安检查站'};
  const recent = [entry, {name:'窦店服务区'}, {name:'窦店公安检查站停车场'}];
  for (const query of ['窦店检查站','窦店综合检查站','北京市房山区窦店 公安检查站']) {
    assert.deepEqual(searchHistory(recent,query), [entry]);
  }
  const search = createSuggestionSearch({wait:async()=>{},remote:async()=>[
    {name:'测试服务区',latitude:40,longitude:116},
    {name:'测试综合检查站',latitude:40.01,longitude:116},
    {name:'测试检查站',latitude:40.0101,longitude:116},
  ]});
  const result = await search('测试公安检查站',()=>true);
  assert.deepEqual(result.places.map(p=>p.name), ['测试综合检查站','测试服务区']);
});

test('only the selected route supplies pins, including during navigation, replacement and reset',t=>{
  const planning = require('./miniprogram/pages/map/route-planning');
  const {routeMarkers} = require('./miniprogram/pages/map/route-overlays');
  const previous=global.wx;
  global.wx={nextTick:fn=>fn()};
  t.after(()=>{global.wx=previous;});
  const page = {...planning, data:{cameraRevision:0},showDriverPreview(){},
    setData(patch){Object.assign(this.data,patch)}};
  const cameras = [{id:'one',longitude:116.4,latitude:40},{id:'two',longitude:116.401,latitude:40}];
  const primary = {coordinates:cameras,turns:[],durationSeconds:10,distanceMeters:100,reviewPoints:cameras};
  const alternate = {...primary,reviewPoints:[cameras[1]]};
  page.applyRoute({alternatives:[primary,alternate]},'a','b');
  const {cameraCoordinates, cameraRevision} = page.data;
  assert.equal(cameraRevision,1);
  assert.deepEqual(cameraCoordinates,cameras.map(p=>[p.longitude,p.latitude]));
  assert.equal(page.data.reviewCount,cameras.length);
  const module = {exports:{}};
  runInNewContext(readFileSync(new URL('./miniprogram/pages/map/camera-layer.wxs',import.meta.url),'utf8'),{module});
  const {combine} = module.exports;
  const route = routeMarkers({coordinates:[{longitude:116.4,latitude:40},{longitude:116.401,latitude:40}],turns:[]});
  const vehicle = {id:3,longitude:116.4,latitude:40};
  for (const dynamic of [[],route,[vehicle],[]]) {
    const markers = combine(cameraCoordinates,cameraRevision,dynamic);
    assert.equal(markers.length,cameras.length + dynamic.length);
    assert.equal(new Set(markers.map(p=>p.id)).size,markers.length);
    assert(markers.slice(0,cameras.length).every(p => p.iconPath === '/assets/route-end.png'
      && p.width === 14 && p.height === 20 && p.anchor.x === 0.5 && p.anchor.y === 0.97));
    assert(cameras.every((c,i)=>markers[i].latitude === c.latitude && markers[i].longitude === c.longitude));
  }
  page.commentToken={};
  page.data.commentPanel={name:'old'};
  page.selectRoute({currentTarget:{dataset:{index:1}}});
  const refreshed = combine(page.data.cameraCoordinates,page.data.cameraRevision,[vehicle]);
  assert.equal(refreshed.length,2);
  assert.equal(refreshed[0].longitude,cameras[1].longitude);
  assert.equal(refreshed[1],vehicle);
  assert.equal(page.commentToken,null);
  assert.equal(page.data.commentPanel,null);
  let tapped;
  page.loadPointComments=()=>{tapped=page.commentPoint};
  page.onMarkerTap({detail:{markerId:1000000}});
  assert.equal(tapped,cameras[1]);
  page.applyRoute({alternatives:[{...primary,reviewPoints:[]}]},'b','a');
  assert.equal(combine(page.data.cameraCoordinates,page.data.cameraRevision,[vehicle]).length,1);
  page.applyRoute({alternatives:[primary]},'a','b');
  page.resetRoute({});
  assert.deepEqual(page.data.cameraCoordinates,[]);
  assert.equal(page.data.reviewCount,0);
  assert.equal(combine(page.data.cameraCoordinates,page.data.cameraRevision,[]).length,0);
  tapped=null;
  page.onMarkerTap({detail:{markerId:1000000}});
  assert.equal(tapped,null);
});

test('camera comments distinguish empty pages from failed parsing', () => {
  const {parseComments} = require('./miniprogram/utils/camera-comments');
  assert.deepEqual(parseComments('<p>还没有评论，快来抢个沙发吧</p>文明发帖 和谐交流'),[]);
  assert.throws(()=>parseComments('<p>请求失败</p>'));
  assert.throws(()=>parseComments('格式异常 文明发帖 和谐交流'));
  const html = '<div>2025-01-01 12:00:00</div><div>甲 <span>2025-01-03 14:30:01</span></div>'
    + '<p>第一行<br>第二行 &amp; &#128512;</p><div>乙</div><div>2025-01-02 01:02:03</div>'
    + '<p>第二条</p><div>文明发帖 和谐交流</div>';
  assert.deepEqual(parseComments(html),[
    {author:'甲',time:'2025-01-03 14:30:01',body:'第一行\n第二行 & 😀'},
    {author:'乙',time:'2025-01-02 01:02:03',body:'第二条'},
  ]);
});

test('camera taps request only the selected ID and stale comments never reopen the panel', async t => {
  const actions = require('./miniprogram/pages/map/route-planning');
  const previous = global.wx, requests = [];
  t.after(() => {global.wx = previous;});
  global.wx = {request(options) {requests.push(options);}};
  const page = {...actions, data:{following:true,navigating:true},setData(patch){Object.assign(this.data,patch);},
    activeRoute:{reviewPoints:require('./miniprogram/point-data/cameras').slice(0,2)}};
  for (const markerId of [1,2,3,300,1000,undefined,1000000+page.activeRoute.reviewPoints.length]) page.onMarkerTap({detail:{markerId}});
  assert.equal(requests.length,0);
  const first = page.onMarkerTap({detail:{markerId:1000000}});
  assert.equal(requests[0].url,require('./cardududu-cameras.json').cameras[0].detailUrl);
  assert.equal(requests[0].data,undefined);
  assert(page.data.commentPanel.loading);
  const second = page.onMarkerTap({markerId:'1000001'});
  requests[1].fail({errMsg:'request:fail url not in domain list'});
  await second;
  assert.match(page.data.commentPanel.error,/合法域名/);
  assert(page.data.commentPanel.failed);
  requests[0].success({statusCode:200,data:'还没有评论\n文明发帖 和谐交流'});
  await first;
  assert.equal(page.data.commentPanel.name,page.activeRoute.reviewPoints[1].name);
  assert(page.data.commentPanel.failed);
  const retry = page.loadPointComments();
  page.closePointComments();
  requests[2].success({statusCode:200,data:'还没有评论\n文明发帖 和谐交流'});
  await retry;
  assert.deepEqual(page.data,{following:true,navigating:true,commentPanel:null});
});

test('live continue recenters a stationary fix before a heading becomes available', () => {
  const position = {latitude:40,longitude:116};
  const offsets = [];
  const page = {
    ...require('./miniprogram/pages/map/map-viewport'),
    ...require('./miniprogram/pages/map/navigation/session'),
    data:{navigating:true,mode:'live',following:false,overview:true,zoom:16},
    navigationPosition:position,vehicleBearing:null,
    navigationMarkers(){return [];},
    setCameraOffset(...args){offsets.push(args);},
    setData(patch,done){Object.assign(this.data,patch);done?.();},
  };
  page.navigationAction();
  assert.equal(page.data.following,true);
  assert.equal(page.data.overview,false);
  assert.equal(page.data.driverView,false);
  assert.equal(page.data.zoom,17.5);
  assert.equal(page.data.latitude,position.latitude);
  assert.equal(page.data.longitude,position.longitude);
  assert.deepEqual(offsets,[[true,true]]);
});

test('vehicle arrow uses valid clockwise map angles for forward and reverse route previews', () => {
  const {vehicleMarker, normalizeRotation} = require('./miniprogram/pages/map/route-overlays');
  const {createRouteReplay} = require('./miniprogram/engine/route-planner');
  const origin={longitude:116,latitude:40};
  const cases = [
    [{longitude:116,latitude:40.001},0],
    [{longitude:116.001,latitude:40},90],
    [{longitude:116,latitude:39.999},180],
    [{longitude:115.999,latitude:40},270],
  ];
  for (const [destination, expected] of cases) {
    const bearing = createRouteReplay([origin,destination]).viewBearingAt(0);
    const vehicle=vehicleMarker(origin,bearing);
    assert.equal(vehicle.rotate,expected);
    assert.equal(normalizeRotation(vehicle.rotate+normalizeRotation(-bearing)),0);
    const reverse = createRouteReplay([destination,origin]).viewBearingAt(0);
    assert.equal(vehicleMarker(destination,reverse).rotate,(expected+180)%360);
  }
  assert.equal(vehicleMarker(origin,undefined).rotate,0);
  assert.equal(vehicleMarker(origin,-450).rotate,270);
});

test('reliable reverse travel immediately displays the actual heading and confirms deviation before rerouting', () => {
  const now = Date.now();
  const route = {coordinates:[{latitude:40,longitude:116},{latitude:40.003,longitude:116}],turns:[]};
  const navigate = createNavigation(route);
  const at = (latitude,heading,ms,speed=10) => navigate({latitude,longitude:116,heading,speed,
    accuracy:5,timestamp:now+ms});
  const forward = at(40.001,0,-7000);
  assert.equal(forward.bearing,0);
  const reverse = at(40.00096,180,-6000);
  assert.equal(reverse.waitingForMatch,true);
  assert.equal(reverse.bearing,180);
  assert.equal(reverse.reroute,undefined);
  const guidance = require('./miniprogram/pages/map/navigation/guidance');
  const viewport = require('./miniprogram/pages/map/map-viewport');
  const page = {...viewport,...guidance,data:{mode:'live',following:true,navigating:true,mapRotation:0,driverView:true},
    navigationPosition:forward.position,vehicleBearing:0};
  const fix = {latitude:40.00096,longitude:116,heading:180,speed:10,accuracy:5};
  const patch = page.followNavigationPosition(fix,reverse,page.data);
  assert.equal(page.vehicleBearing,180);
  assert.equal(patch.mapRotation,180);
  assert.equal(page.navigationMarkers(false,patch.mapRotation).at(-1).rotate,180);
  assert.equal(at(40.00092,180,-3000).reroute,true);
  assert.equal(at(40.00088,180,-2000).reroute,false);
  assert.equal(at(40.001,180,-1000,0).offRoute,undefined);
});

test('driver view renders one fixed arrow, restoring the map marker when detached', () => {
  const module = {exports:{}};
  runInNewContext(readFileSync(new URL('./miniprogram/pages/map/camera-layer.wxs', import.meta.url),'utf8'), {module});
  const {combine, hasDriverArrow} = module.exports;
  const {vehicleMarker} = require('./miniprogram/pages/map/route-overlays');
  const point = {latitude:40, longitude:116};
  const sign = {id:2};
  const cameras = [[116,40]];
  const ids = pins => Array.from(pins, pin => pin.id);
  for (const bearing of [0, 1, 45, 90, 180, 270, 359]) {
    const markers = [sign, vehicleMarker(point, bearing)];
    assert.equal(hasDriverArrow(markers, true), true);
    assert.deepEqual(ids(combine(cameras, 1, markers, true)), [1000000, 2]);
    assert.equal(hasDriverArrow(markers, false), false);
    const detached = combine(cameras, 1, markers, false);
    assert.deepEqual(ids(detached), [1000000, 2, 3]);
    assert.equal(detached.at(-1).rotate, bearing);
  }
  for (const markers of [[], [sign], [vehicleMarker(point, null)]]) {
    assert.equal(hasDriverArrow(markers, true), false);
    assert.deepEqual(ids(combine(cameras, 1, markers, true)), [1000000, ...ids(markers)]);
  }
});

test('avoidance pin tips stay down at the same coordinates across camera rotations and refreshes', () => {
  const module = {exports:{}};
  runInNewContext(readFileSync(new URL('./miniprogram/pages/map/camera-layer.wxs', import.meta.url),'utf8'), {module});
  const {combine} = module.exports;
  const points = [[116.3,40.1], [116.4,40.2]];
  const sign = {id:1001, rotate:25};
  for (const [mapAngle, expected] of [[0,0],[180,180],[90,270],[270,90],[-45,45],[22.5,337.5],[360,0]]) {
    const result = combine(points, 1, [sign], false, mapAngle);
    assert.equal(result.length, 3);
    assert.equal(result[2], sign);
    assert.equal(sign.rotate, 25);
    points.forEach(([longitude,latitude], i) => {
      const pin = result[i];
      assert.equal(pin.rotate, expected);
      assert.equal(pin.id, 1000000+i);
      assert.equal(pin.anchor.x, 0.5);
      assert.equal(pin.anchor.y, 0.97);
      assert.equal(pin.longitude, longitude);
      assert.equal(pin.latitude, latitude);
    });
  }
  const refreshed = combine([[117,41]], 2, [], false, 180);
  assert.equal(refreshed[0].rotate, 180);
  assert.equal(refreshed[0].longitude, 117);
  assert.equal(combine([[117,41]], 2, [sign], false)[0].rotate, 0);
});

test('rotation before route planning updates avoidance pins without replacing the location marker', () => {
  const {onMapRegionChange} = require('./miniprogram/pages/map/map-viewport');
  const patches = [];
  const page = {data:{markers:[{id:3}]},setData(patch){patches.push(patch);Object.assign(this.data,patch);}};
  onMapRegionChange.call(page, {detail:{causedBy:'gesture',rotate:-90}});
  onMapRegionChange.call(page, {detail:{causedBy:'drag',rotate:270}});
  onMapRegionChange.call(page, {detail:{causedBy:'scale',rotate:0}});
  assert.deepEqual(patches, [{mapRotation:270}, {mapRotation:0}]);
});
