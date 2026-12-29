import {createRequire} from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url);
// Spy before Page imports its dependencies, including destructured loaders.
const cameraManager=require('./miniprogram/utils/cameras');
let updates=0;
cameraManager.updateCameras=async()=>{updates++;return {total:2,count:2,outside:0,duplicates:0}};
let pointLoads=0;
cameraManager.loadCameras=async()=>{pointLoads++;return []};
let definition;
global.Page=page=>{definition=page};
require('./miniprogram/pages/map/index');
delete global.Page;
const state=require('./miniprogram/pages/map/page-state');
function start(t, api={}){
  const page={...definition,route:'pages/map/index',data:state(),setData(p,cb){Object.assign(this.data,p);cb?.()}};
  const saved=[{name:'历史地点',longitude:116.3,latitude:39.94}];
  const calls=[];
  global.wx={
    getStorageSync(key){if(key==='smartmap.recent')return saved},
    createInnerAudioContext(){return {onError(){},stop(){},destroy(){}}},
    requirePrivacyAuthorize(o){calls.push('privacy');o.success()},
    getSetting(o){o.success({authSetting:{}})},
    authorize(o){calls.push('permission');o.success()},
    getLocation(o){calls.push('location');o.fail(Error('定位失败'))},
    request(){calls.push('request')},
    ...api,
  };
  t.after(()=>{page.onUnload();delete global.wx});
  page.onLoad();
  return {page,calls};
}
test('start with an unselected city view even if a destination was recently used',async t=>{
  const {page,calls}=start(t);
  assert.equal(page.data.recent.length,1);
  assert.equal(page.data.origin,'');
  assert.equal(page.data.destination,'');
  assert.equal(page.data.zoom,11);
  assert.equal(page.selectedEndpoints,undefined);
  assert.deepEqual(page.data.markers,[]);
  page.openSearch({currentTarget:{dataset:{field:'origin'}}});
  assert.equal(page.data.query,'');
  assert.deepEqual(page.data.suggestions,[]);
  await page.plan();
  assert.deepEqual(calls,[]);
});
test('failed location does not fill either endpoint, success uses the returned position',async t=>{
  const {page,calls}=start(t);
  await page.locate();
  assert.deepEqual(calls,['privacy','permission','location']);
  assert.equal(page.data.origin,'');
  assert.equal(page.data.destination,'');
  assert.equal(page.data.zoom,11);
  assert.deepEqual(page.data.markers,[]);
  wx.getLocation=o=>o.success({longitude:116.38,latitude:39.96,accuracy:6});
  await page.locate();
  assert.equal(page.data.origin,'当前位置');
  assert.equal(page.data.zoom,16);
  assert.equal(page.data.latitude,39.96);
  assert.equal(page.selectedEndpoints.origin.longitude,116.38);
  assert.equal(page.data.markers.length,1);
  assert.equal(state().origin,'');
});
test('denied permission keeps manual departure available without location access',async t=>{
  const {page,calls}=start(t);
  wx.getSetting=o=>o.success({authSetting:{'scope.userLocation':false}});
  await page.locate();
  assert.deepEqual(calls,['privacy']);
  assert.equal(page.data.origin,'');
  page.setEndpoint('origin','116.4,39.9');
  page.setEndpoint('destination','116.5,39.95');
  assert.deepEqual(await page.resolveEndpoints(),[{longitude:116.4,latitude:39.9},{longitude:116.5,latitude:39.95}]);
  assert.deepEqual(calls,['privacy']);
});

test('opening or resuming the map never reads the point package or draws all points',async t=>{
  const {page}=start(t);
  await page.onShow();
  page.onHide();
  await page.onShow();
  assert.equal(pointLoads,0);
  assert.deepEqual(page.data.cameraCoordinates,[]);
  assert.equal(page.data.cameraRevision,0);
});

test('manual point refresh updates the status without installing a map layer',async t=>{
  const {page}=start(t);
  await page.updateAvoidancePoints();
  assert.equal(updates,1);
  assert.equal(pointLoads,0);
  assert.deepEqual(page.data.cameraCoordinates,[]);
  assert.equal(page.data.cameraRevision,0);
  assert.equal(page.data.busy,false);
  assert.match(page.data.pointUpdateStatus,/已更新 2 个避让点/);
});

test('first render defers the road cache and leaves the WeChat page path intact',t=>{
  let probes=0;
  const {page,calls}=start(t,{
    env:{USER_DATA_PATH:'/test'},
    getFileSystemManager(){return {statSync(){probes++;throw Error('no download')}}},
    nextTick(cb){cb()},
  });
  assert.equal(probes,0);
  assert.deepEqual(page.data.mapLines,[]);
  page.onReady();
  assert.equal(probes,1);
  assert(page.data.mapLines.length>0);
  assert.equal(page.data.mapLines,page.fenceLines);
  const route={coordinates:[{latitude:40,longitude:116},{latitude:40,longitude:116.01}],
    distanceMeters:850,durationSeconds:120,turns:[]};
  page.applyRoute({alternatives:[route]},'116,40','116.01,40');
  assert.equal(page.activeRoute,route);
  assert.equal(page.route,'pages/map/index');
  page.resetRoute();
  assert.equal(page.route,'pages/map/index');
  assert.deepEqual(calls,[]);
});

test('DevTools follows the road through turns and resume without native moveToLocation',t=>{
  let moves=0, rendered=0;
  const {page}=start(t,{
    getDeviceInfo(){return {platform:'devtools'}},
    createMapContext(){return {
      setCenterOffset({success}){success()},
      moveToLocation(){moves++},
    }},
  });
  page.onReady();
  const a={latitude:40,longitude:116}, b={...a,longitude:116.002};
  const route={coordinates:[a,b,{...b,latitude:39.999}],turns:[]};
  page.activeRoute=route;
  page.routeMarkers=[];
  const view=page.departureView();
  assert.equal(view.mapRotation,270);
  Object.assign(page.data,view,{mode:'simulation',following:true,navigating:true,hasRoute:true});
  const update=(position,bearing)=>page.updateNavigation(position,{position,bearing,text:'直行'},
    {onRendered:()=>rendered++});
  update(a,90);
  assert.equal(page.data.driverView,true);
  assert.equal(page.data.mapRotation,270);
  page.onMapRegionChange({type:'begin',detail:{causedBy:'gesture'}});
  page.onMapRegionChange({type:'end',detail:{causedBy:'scale',rotate:0}});
  assert.equal(page.data.following,true);
  assert.equal(page.data.driverView,true);
  update({...a,longitude:116.001},91);
  assert.equal(page.data.mapRotation,269);
  update(b,180);
  assert.equal(page.data.mapRotation,180);
  page.onMapRegionChange({detail:{causedBy:'drag',rotate:0}});
  assert.equal(page.data.following,false);
  page.resumeFollowing();
  assert.equal(page.data.driverView,true);
  assert.equal(page.data.mapRotation,180);
  assert.equal(page.data.longitude,b.longitude);
  assert.equal(page.data.latitude,b.latitude);
  assert.equal(rendered,3);
  assert.equal(moves,0);
});

test('turn finishes before the latest center is applied, even when native end is missing',t=>{
  const {page}=start(t);
  let expire;
  t.mock.method(global,'setTimeout',fn=>{expire=fn;return 101});
  t.mock.method(global,'clearTimeout',()=>{expire=null});
  Object.assign(page.data,{mode:'simulation',navigating:true,following:true,driverView:true,mapRotation:270});
  page.routeMarkers=[];
  const frame=(latitude,bearing=180)=>{
    const position={latitude,longitude:116};
    page.updateNavigation(position,{position,bearing},{poseOnly:true});
  };
  frame(40);
  assert.equal(page.data.mapRotation,180);
  frame(39.99999);
  page.onMapRegionChange({type:'end',detail:{causedBy:'update',rotate:242}});
  frame(39.99998);
  assert.equal(page.data.latitude,40);
  assert.equal(page.navigationPosition.latitude,39.99998);
  page.onMapRegionChange({type:'end',detail:{causedBy:'update',rotate:180}});
  assert.equal(expire,null);
  assert.equal(page.data.latitude,39.99998);
  frame(39.99997,135);
  frame(39.99996,135);
  assert.equal(page.data.latitude,39.99997);
  expire();
  assert.equal(page.data.latitude,39.99996);
  frame(39.99995,180);
  frame(39.99994,180);
  page.resetNavigationPose();
  assert.equal(expire,null);
});
