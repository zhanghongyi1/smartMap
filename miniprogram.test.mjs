import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {runInThisContext} from 'node:vm';
const require=createRequire(import.meta.url);
const {createNavigation}=require('./miniprogram/utils/navigation.js');
const {locationPermission}=require('./miniprogram/utils/permissions.js');
test('denied location does not request location or silently open settings',async()=>{
  const calls=[];
  global.wx={requirePrivacyAuthorize(o){calls.push('privacy');o.success({});},getSetting(o){calls.push('settings');o.success({authSetting:{'scope.userLocation':false}});},authorize(){assert.fail('must not re-request denied permission');}};
  await assert.rejects(locationPermission,/定位权限已关闭/);
  assert.deepEqual(calls,['privacy','settings']);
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
  page.visible=true;page.data={...page.data};page.setData=function(data){Object.assign(this.data,data);};page.route={};
  const pending=page.start();page.onHide();grant({});await pending;
  assert.equal(starts,0);assert.equal(page.data.navigating,false);
});

test('simulation pauses, resumes, arrives and replays without requesting location', t => {
  let page;
  let tick;
  let cleared = false;
  let clock = 0;
  const played = [], offsets = [];
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = definition => {page = definition;};
  global.wx = new Proxy({
    createMapContext() {return {setCenterOffset({offset}) {offsets.push(offset);}};},
  }, {
    get(target, name) {
      if (name in target) return target[name];
      assert.fail('simulation must not call wx.' + String(name));
    },
  });
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(global, 'setInterval', callback => {
    tick = callback;
    return 23;
  });
  t.mock.method(global, 'clearInterval', timer => {if (timer === 23) cleared = true;});
  require(pagePath);
  const start = {latitude:40, longitude:116};
  const end = {latitude:40.003, longitude:116};
  page.visible = true;
  page.route = {coordinates:[start, end], turns:[{distance:150, direction:'左转'}]};
  page.routeMarkers = [];
  page.setData = (data, callback) => {Object.assign(page.data, data); callback?.();};
  page.speak = name => played.push(name);

  page.startSimulation();
  assert.equal(page.data.mode, 'simulation');
  assert.deepEqual(offsets, [[0.5, 0.72]]);
  assert.equal(page.data.markers[0].latitude, start.latitude);
  clock = 1100;
  tick();
  assert(page.data.markers[0].latitude > start.latitude);
  assert.match(page.data.status, /模拟导航.*左转/);
  const pausedPoint = page.data.latitude;
  page.toggleSimulation();
  clock = 5000;
  tick();
  assert.equal(page.data.latitude, pausedPoint);
  assert.equal(page.data.simulationRunning, false);
  page.toggleSimulation();
  assert.equal(page.data.latitude, pausedPoint);
  clock = 5900;
  tick();
  clock = 14000;
  tick();
  assert.equal(page.data.latitude, end.latitude);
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
  page.route = {coordinates:[start, {latitude:40.003, longitude:116}], turns:[]};
  page.routeMarkers = [];
  await page.start();
  assert.deepEqual(calls, ['privacy', 'scope.userLocation', 'gcj02']);
  assert.equal(page.data.mode, 'live');
  onFix({...start, accuracy:10});
  assert.equal(page.data.markers[0].latitude, start.latitude);
  page.onHide();
  assert.deepEqual(calls.slice(-2), ['unsubscribe', 'stop']);
  assert.equal(page.data.navigating, true);
  await page.onShow();
  assert.equal(calls.at(-1), 'gcj02');
  assert.equal(page.data.following, true);
  page.stop();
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
    Object.assign(page.data, data);
    callback?.();
  };
  page.onLoad();
  const start = {latitude:40, longitude:116};
  const next = {...start, longitude:116.0003};
  const corner = {...start, longitude:116.0005};
  const later = {...corner, latitude:40.0002};
  page.route = {coordinates:[start, corner, {...corner, latitude:40.003}], turns:[]};
  page.routeMarkers = [];

  const starting = page.start();
  await new Promise(resolve => setImmediate(resolve));
  page.fitRoute();
  locationReady();
  await starting;
  assert.deepEqual(overviews, [page.route.coordinates]);
  assert.equal(page.data.following, false);
  assert.equal(page.data.zoom, 16);

  const now = Date.now();
  onFix({...start, accuracy:10, timestamp:now - 2000});
  assert.equal(page.data.markers[0].latitude, start.latitude);
  assert.equal(page.data.markers[0].iconPath, '/assets/route-vehicle.png');
  assert.equal(page.data.markers[0].rotate, 90);
  assert.equal(page.data.latitude, 40.047479);
  page.resumeFollowing();
  assert.deepEqual(recenters, [start]);
  assert.equal(page.data.zoom, 17);
  assert.equal(page.data.mapRotation, 270);
  assert.equal(page.data.markers[0].iconPath, '/assets/route-vehicle.png');
  assert.equal(page.data.markers[0].rotate, 90);
  assert.equal((page.data.mapRotation + page.data.markers[0].rotate) % 360, 0);
  page.onMapRegionChange({detail:{causedBy:'update'}});
  assert.equal(page.data.following, true);
  onFix({...next, accuracy:10, timestamp:now - 1000});
  assert.equal(page.data.longitude, next.longitude);

  const rotationBeforeGesture = page.data.mapRotation;
  page.onMapRegionChange({detail:{causedBy:'gesture'}});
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
  page.resumeFollowing();
  assert.deepEqual(recenters, [start, later]);
  assert.equal(page.data.mapRotation, 0);
  page.onHide();
  assert.equal(page.data.following, true);
  page.stop();
  assert.equal(page.data.following, false);
});

test('navigation filters low-speed camera jitter and updates only the moving marker', () => {
  let page;
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = definition => {page = definition;};
  require(pagePath);
  let patch;
  page.routeMarkers = [{id:1, latitude:40, longitude:116}];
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

  update({...position, longitude:116.00002}, 97, 2);
  assert.equal(Object.hasOwn(patch, 'longitude'), false);
  assert.equal(Object.hasOwn(patch, 'mapRotation'), false);
  assert.equal(Object.keys(patch).some(key => key.startsWith('markers')), false);

  update({...position, longitude:116.00009}, 35, 8);
  assert.equal(page.data.longitude, 116.00009);
  assert.equal(Object.hasOwn(patch, 'markers'), false);
  assert.equal(patch['markers[1]'].longitude, 116.00009);
  assert(page.data.markers[1].rotate > 35 && page.data.markers[1].rotate < 90);
  assert.equal((page.data.mapRotation + page.data.markers[1].rotate) % 360, 0);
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
    page.route = outward;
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
  assert.equal(page.route, outward);

  setup();
  page.playSimulation = () => {};
  const committed = page.returnToOrigin();
  finish({...back, alternatives:[back]});
  await committed;
  assert.equal(page.data.destination, departure.name);
  assert.equal(page.data.canReturn, false);
  assert.equal(page.route, back);
});

test('endpoint search resolves branch entrance coordinates and requires selection for partial names', async () => {
  const url = new URL('./miniprogram/utils/place-search.js', import.meta.url);
  const module = {exports:{}};
  const localRequire = createRequire(url);
  let reads = 0;
  localRequire.async = async path => {reads++; return localRequire(path);};
  runInThisContext('(function(require,module){' + readFileSync(url, 'utf8') + '\n})')(localRequire, module);
  const {searchPlaces, resolvePlace} = module.exports;
  const entrance = await resolvePlace('北京市联想全球总部');
  assert.equal(entrance.longitude, 116.272825);
  assert.equal(entrance.latitude, 40.047479);
  assert.deepEqual(await resolvePlace('116.347597，40.073371'), {longitude:116.347597, latitude:40.073371});
  assert.equal(reads, 0);
  assert.equal((await searchPlaces('龙跃苑'))[0].kind, '地点');
  await assert.rejects(resolvePlace('龙跃苑'), /请选择/);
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
});

test('map address search keeps the detailed address and preserves search on cancellation', async () => {
  let page;
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = definition => {page = definition;};
  const place = {name:'测试入口', address:'北京市海淀区测试路12号', longitude:116.3, latitude:40};
  let cancel = true;
  global.wx = {
    requirePrivacyAuthorize(options) {options.success();},
    getSetting(options) {options.success({authSetting:{}});},
    authorize(options) {options.success();},
    chooseLocation(options) {
      if (cancel) options.fail({errMsg:'chooseLocation:fail cancel'});
      else options.success(place);
    },
    setStorageSync() {},
  };
  require(pagePath);
  page.visible = true;
  page.data.sheet = 'destination';
  page.data.query = '测试路12号';
  page.setData = (patch, done) => {Object.assign(page.data, patch); done?.();};
  let plans = 0;
  page.plan = () => {plans++;};
  const event = {currentTarget:{dataset:{field:'destination'}}};

  await page.choosePlaceFromSearch(event);
  assert.equal(page.data.sheet, 'destination');
  assert.equal(page.data.query, '测试路12号');
  assert.equal(plans, 0);

  cancel = false;
  await page.choosePlaceFromSearch(event);
  assert.equal(page.data.sheet, '');
  assert.deepEqual(page.selectedEndpoints.destination, place);
  assert.equal(plans, 0);
  page.rememberDestination(page.selectedEndpoints.destination);
  assert.equal(page.data.recent[0].address, place.address);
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
  assert.equal(plans, 1);

  page.openSearch(event({field:'destination'}));
  page.input({detail:{value:'北京市丰台区某门牌'}});
  page.useTypedAddress();
  assert.equal(page.data.destination, '北京市丰台区某门牌');
  assert.equal(page.selectedEndpoints.destination, null);
  assert.equal(plans, 1);
});

test('suggestions debounce, limit Tencent requests, deduplicate places and fall back to local results', async () => {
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
  assert.deepEqual(await search('断线', () => true), {places:local, remoteFailed:true});
  assert.deepEqual(requests, [['北京南站', 350], ['断线', 1150]]);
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

test('top controls clear the native capsule and use the status bar fallback after resize', () => {
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  let page;
  let capsule = {top:65, bottom:101, height:36};
  let statusBarHeight = 24;
  global.Page = definition => {page = definition;};
  global.wx = {
    getWindowInfo() {return {statusBarHeight};},
    getMenuButtonBoundingClientRect() {return capsule;},
  };
  require(pagePath);
  page.setData = data => Object.assign(page.data, data);
  page.updateControlInsets();
  assert.equal(page.data.controlsTop, capsule.bottom + 8);

  capsule = {top:50, height:32};
  page.onResize();
  assert.equal(page.data.controlsTop, 90);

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
