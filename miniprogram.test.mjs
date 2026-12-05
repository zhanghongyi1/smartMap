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
test('hiding page cancels a pending permission request before tracking starts',async()=>{
  let page,grant,starts=0;
  global.Page=value=>{page=value;};
  global.wx={requirePrivacyAuthorize(o){grant=o.success;},getSetting(o){o.success({authSetting:{}});},authorize(o){o.success({});},stopLocationUpdate(){},offLocationChange(){},onLocationChange(){},startLocationUpdate(){starts++;}};
  require('./miniprogram/pages/map/index.js');
  page.visible=true;page.data={...page.data};page.setData=function(data){Object.assign(this.data,data);};page.route={};
  const pending=page.start();page.onHide();grant({});await pending;
  assert.equal(starts,0);assert.equal(page.data.navigating,false);
});

test('simulation uses the planned route, plays turn and arrival cues and never requests location', t => {
  let page;
  let tick;
  let cleared = false;
  let clock = 0;
  const played = [];
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = definition => {page = definition;};
  global.wx = new Proxy({}, {
    get(_, name) {assert.fail('simulation must not call wx.' + String(name));},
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
  page.setData = data => Object.assign(page.data, data);
  page.speak = name => played.push(name);

  page.startSimulation();
  assert.equal(page.data.mode, 'simulation');
  assert.equal(page.data.markers[0].latitude, start.latitude);
  clock = 1100;
  tick();
  assert(page.data.markers[0].latitude > start.latitude);
  assert.match(page.data.status, /模拟导航.*左转/);
  clock = 2000;
  tick();
  clock = 10000;
  tick();
  assert.equal(page.data.latitude, end.latitude);
  assert.equal(page.data.navigating, false);
  assert.equal(cleared, true);
  assert.deepEqual(played, ['start', 'left', 'arrived']);
});

test('live navigation authorizes before GPS and stops tracking on hide', async () => {
  const calls = [];
  let page;
  let onFix;
  const pagePath = require.resolve('./miniprogram/pages/map/index.js');
  delete require.cache[pagePath];
  global.Page = definition => {page = definition;};
  global.wx = {
    createInnerAudioContext() {return {onError() {}, stop() {}};},
    requirePrivacyAuthorize(options) {calls.push('privacy'); options.success();},
    getSetting(options) {options.success({authSetting:{}});},
    authorize(options) {calls.push(options.scope); options.success();},
    onLocationChange(listener) {onFix = listener;},
    offLocationChange(listener) {assert.equal(listener, onFix); calls.push('unsubscribe');},
    startLocationUpdate(options) {calls.push(options.type); options.success();},
    stopLocationUpdate() {calls.push('stop');},
  };
  require(pagePath);
  page.onLoad();
  page.setData = data => Object.assign(page.data, data);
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
  assert.equal(page.data.navigating, false);
  assert.equal(page.data.markers.length, 0);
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
  await assert.rejects(resolvePlace('999,40'), /未找到/);
  assert.equal(reads, 1);
});
