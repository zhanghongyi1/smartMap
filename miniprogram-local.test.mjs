import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,readdirSync,statSync} from 'node:fs';
import {gunzipSync,inflateRawSync} from 'node:zlib';
import {runInNewContext} from 'node:vm';
const require=createRequire(import.meta.url);
// Provide WeChat's asynchronous subpackage import in Node.
const cameraLoaderURL = new URL('./miniprogram/utils/cameras.js',import.meta.url);
const cameraRequire = createRequire(cameraLoaderURL);
cameraRequire.async = async path => cameraRequire(path);
const cameraLoader = {exports:{}};
runInNewContext(readFileSync(cameraLoaderURL,'utf8'), {module:cameraLoader,require:cameraRequire});
require.cache[require.resolve('./miniprogram/utils/cameras')] = {exports:cameraLoader.exports};
const root=new URL('./miniprogram/',import.meta.url);
function unzipFiles(zip) {
  const files = new Map();
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const nameLength = zip.readUInt16LE(offset + 26);
    const nameStart = offset + 30;
    const start = nameStart + nameLength + zip.readUInt16LE(offset + 28);
    const end = start + zip.readUInt32LE(offset + 18);
    files.set(zip.toString('utf8', nameStart, nameStart + nameLength), inflateRawSync(zip.subarray(start, end)));
    offset = end;
  }
  return files;
}
const extracted = new Map(), written = new Map();
const directories = new Set();
let routeTile;
let failedOnce=false;
const fs={
 mkdir(o){
  if (directories.has(o.dirPath)) return o.fail({errMsg:'mkdir:fail file already exists ' + o.dirPath});
  if (o.dirPath.startsWith('/fake/smartmap-tile-')) routeTile=o.dirPath;
  directories.add(o.dirPath);
  o.success({});
 },
 writeFile(o){
  if (o.filePath !== '/fake/smartmap-place-index/places.zip') assert.match(o.filePath, /^\/fake\/smartmap-tile-\d+-\d+\/tile\.zip$/);
  assert.equal(o.encoding, 'base64');
  written.set(o.filePath, Buffer.from(o.data, 'base64'));
  o.success({});
 },
 unzip(o){
  const zip = written.get(o.zipFilePath);
  if (!zip) return o.fail({errMsg: 'unzip:fail permission denied'});

  extracted.set(o.targetPath, unzipFiles(zip));
  o.success({});
 },
 readFile(o) {
   const slash = o.filePath.lastIndexOf('/');
   const data = extracted.get(o.filePath.slice(0, slash)).get(o.filePath.slice(slash + 1));
   if (o.encoding) o.success({data:data.toString(o.encoding)});
   else o.success({data:data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)});
 },
 rmdir(o){directories.delete(o.dirPath);extracted.delete(o.dirPath);written.delete(o.dirPath + '/tile.zip');written.delete(o.dirPath + '/places.zip');o.success({});}
};
global.wx = {
  env: {USER_DATA_PATH: '/fake'},
  getFileSystemManager() { return fs; },
  request() { assert.fail('must never use a route server'); },
};
const loaderURL = new URL('utils/road-loaders.js', root);
const loaderModule = {exports: {}};
const asyncRequire = {
  async async(path) {
    if (!failedOnce) {
      failedOnce = true;
      throw {errMsg: 'test network failure'};
    }
    assert.match(path, /^\.\.\/road-data\/p\d+\/tiles\.js$/);
    return createRequire(loaderURL)(path);
  },
};
runInNewContext(readFileSync(loaderURL, 'utf8'), {module: loaderModule, require: asyncRequire});
require.cache[require.resolve('./miniprogram/utils/road-loaders')] = {
  exports: loaderModule.exports,
};
const {planRoute} = require('./miniprogram/utils/local-planner');

const correctedPointId='SDNhb79TAl5AixB1YaE4v5FWfuULknMyyQgLtipdwb9XuOcb';
const affectedEdges=new Set([
 '143752501:13822238176:13752849235', '1114943163:13752849234:13930172981',
 '1469248091:14131448763:13760653988','1469248092:13760653983:13474673563',
]);
let reference;
const input={origin:'116.277,40.0438',destination:'116.3398,40.0712'};
test('in-app planner retries failed subpackage then solves real branch route locally',async()=>{
 await assert.rejects(planRoute(input),/路网分包加载失败/);
 // A valid local snapshot with no connected route must fall back to the bundled tiles.
 fs.readFileSync = () => JSON.stringify({bounds:[116.25,40.02,116.37,40.1],elements:[
   {type:'node',id:1,lat:40.05,lon:116.3},{type:'node',id:2,lat:40.05,lon:116.31},
   {type:'way',id:3,nodes:[1,2],tags:{highway:'primary'}},
 ]});
 const route=await planRoute(input);
 reference=route;
 delete fs.readFileSync;
 assert.equal(route.source,'bundled');
 assert.equal(route.alternatives.length,4);
 assert(route.alternatives.every((r,i,a)=>!i||r.durationSeconds>=a[i-1].durationSeconds));
 assert.equal(new Set(route.alternatives.map(r=>r.directedEdges.join(','))).size,4);
 for (const option of route.alternatives) {
   assert.equal(option.roadLaneCounts.length,option.coordinates.length);
   assert(option.roadSections.length > 0);
   assert(option.reviewPoints.every(point => !point.matched));
   assert(!option.directedEdges.some(key=>affectedEdges.has(key)));
 }
 assert(route.coordinates.length>100);assert(route.distanceMeters>10700 && route.distanceMeters<10900);
 assert(route.directedEdges.length===route.coordinates.length-1);
 for (const option of route.alternatives) {
   assert(!option.directedEdges.includes('143752495:1419137256:1419137261'));
   assert(option.bindings.every(b=>b.mode==='双向'));
   assert.equal(option.baseSegmentSeconds.length,option.directedEdges.length);
 }
 assert(route.turns.length>0);
 assert.equal(extracted.size,0);
 assert.equal(written.size,0);
});
test('replanning the same route recovers a leftover tile directory', async () => {
 assert.ok(routeTile);
 directories.add(routeTile);
 const result = await planRoute(input);
 assert.deepEqual(result, reference);
 assert.equal(directories.size, 0);
 assert.equal(written.size, 0);
});

test('unpacking serializes access to each directory and propagates permission failures', async t => {
 const {withUnpackDirectory} = require('./miniprogram/utils/unpack-directory');
 const path = '/fake/smartmap-tile-2324-800';
 const events = [];
 await Promise.all([1,2].map(id => withUnpackDirectory(path, async () => {
   events.push('start'+id);
   await new Promise(resolve => setImmediate(resolve));
   assert(directories.has(path));
   events.push('finish'+id);
 })));
 assert.deepEqual(events, ['start1','finish1','start2','finish2']);
 assert.equal(directories.size, 0);
 t.mock.method(fs, 'mkdir', o => o.fail({errMsg:'mkdir:fail permission denied'}));
 const remove = t.mock.method(fs, 'rmdir');
 await assert.rejects(withUnpackDirectory(path, assert.fail), {errMsg:'mkdir:fail permission denied'});
 assert.equal(remove.mock.callCount(), 0);
});

test('all data tiles bundled and each package stays below 2 MiB, total below the 20 MB device-debug limit',()=>{
 const app=JSON.parse(readFileSync(new URL('app.json',root)));
 const index=require('./miniprogram/utils/road-index');
 assert.equal(loaderModule.exports.length, app.subpackages.filter(pkg => pkg.root.startsWith('road-data/')).length);
 const sum=dir=>readdirSync(dir,{withFileTypes:true}).reduce((n,e)=>n+(e.isDirectory()?sum(new URL(e.name+'/',dir)):statSync(new URL(e.name,dir)).size),0);
 const packageLimit=2*1024*1024;
 let packagesSize=0;
 for(const pkg of app.subpackages){const size=sum(new URL(pkg.root+'/',root));assert(size<packageLimit);packagesSize+=size;}
 const total=sum(root);
 assert(total-packagesSize<packageLimit, 'main package: '+(total-packagesSize));
 assert(total<20_000_000);
 assert.equal(app.lazyCodeLoading,'requiredComponents');
 const media=sum(new URL('assets/',root))+sum(new URL('audio/',root));
 assert(media<200_000, 'image and audio bytes: '+media);
 assert.equal(Object.keys(index).length,834);
 assert.deepEqual(Object.keys(index), require('./local-road-tiles/manifest.json').tiles);
 const {decodeRoadTile} = require('./miniprogram/utils/road-tile-codec');
 for (const [key, n] of Object.entries(index)) {
   const payload = require(`./miniprogram/road-data/p${n}/tiles.js`)[key];
   assert(typeof payload === 'string' && payload.length > 0);

   const files = unzipFiles(Buffer.from(payload, 'base64'));
   const source = JSON.parse(gunzipSync(readFileSync(new URL(`./local-road-tiles/${key}.json.gz`, import.meta.url))));
   assert.deepEqual(decodeRoadTile(files.get(`${key}.bin`), files.get(`${key}.json`).toString()), source.elements);
 }
});

test('bundled POI search includes stations, residential areas, business parks and later pages',async()=>{
 const url = new URL('utils/place-search.js',root);
 const loader = createRequire(url);
 loader.async = async path => loader(path);
 const module = {exports:{}};
 runInNewContext(readFileSync(url,'utf8'),{require:loader,module,wx:global.wx});
 const search = module.exports.searchPlaces;
 directories.add('/fake/smartmap-place-index');
 const station = await search('北京南站');
 assert.equal((await search('白庙南检查站')).length,0);
 assert.equal(directories.size, 0);
 assert.equal(station[0].name,'北京南站');
 assert.equal(station[0].kind,'车站');
 assert((await search('天通苑')).some(p=>p.kind==='住宅区'));
 assert((await search('公园')).some(p=>p.name.includes('公园')));
 assert((await search('医院')).length > 20);
 assert.equal(extracted.size,0);
 assert.equal(written.size,0);
});

import {Worker} from 'node:worker_threads';
function installPlannerWorker() {
 const stats={started:0,completed:0};
 wx.createWorker = path => {
   stats.started++;
   const thread = new Worker(`
     const {parentPort} = require('node:worker_threads');
     global.worker = {onMessage:f=>parentPort.on('message',f),postMessage:m=>parentPort.postMessage(m)};
     require(${JSON.stringify(require.resolve('./miniprogram/'+path))});
   `,{eval:true,execArgv:[]});
   return {postMessage:m=>thread.postMessage(m),onMessage:f=>thread.on('message',m=>{
     if (m.type==='result') stats.completed++;
     f(m);
   }),onError:f=>thread.on('error',f),terminate:()=>thread.terminate()};
 };
 return stats;
}

// Only intercept the expected warning during a deliberately failed request.
// Real worker errors in normal operation remain visible.
async function retryPlan(t, reply, expected, check=()=>{}) {
 let listener, attempts=0, terminated=0;
 wx.createWorker=()=>({
   onMessage(fn){listener=fn;queueMicrotask(()=>listener({type:'ready'}));},
   postMessage(message){attempts++;assert.equal(message.type,'plan');check(message);queueMicrotask(()=>listener(reply));},
   terminate(){terminated++;},
 });
 const warning=t.mock.method(console,'warn',()=>{});
 try {
   assert.deepEqual(await planRoute(input),expected);
   assert.equal(attempts,1);
   assert.equal(terminated,1);
   assert.deepEqual(warning.mock.calls.map(c=>c.arguments[1]),[reply.message??reply.result.reason]);
 } finally {
   warning.mock.restore();
   delete wx.createWorker;
 }
}

test('worker returns the same verified alternatives while the page stays responsive',async t=>{
 let ticks = 0;
 const timer = setInterval(()=>ticks++,20);
 t.after(()=>{clearInterval(timer);delete wx.createWorker;});
 const stats=installPlannerWorker();
 const result=await planRoute(input);
 assert.equal(stats.completed,1);
 assert(ticks>2);
 assert.deepEqual(result,reference);
 // Keep one snapshot through worker handoff and page fallback. Use a real
 // routed edge, so dropping the weight cannot pass as a matching ETA.
 const key=reference.directedEdges[0];
 const samples=require('./miniprogram/utils/road-weights');
 const sample={factor:1.6,remainingMs:600000};
 const snapshot=t.mock.method(samples,'weightSnapshot',(now,forecast)=>{
   assert.equal(forecast,true);
   return {[key]:sample};
 });
 const weighted=await planRoute(input);
 assert.equal(stats.completed,2);
 assert(weighted.weightsActive);
 for (const option of weighted.alternatives) {
   const index=option.directedEdges.indexOf(key);
   const delay=index<0 ? 0 : option.baseSegmentSeconds[index]*.6;
   assert(Math.abs(option.congestionSeconds-delay)<1e-6);
   assert(Math.abs(option.segmentSeconds.reduce((sum,x)=>sum+x,0)-option.durationSeconds)<1e-6);
 }
 assert(weighted.directedEdges[0]!==key || weighted.segmentSeconds[0]>reference.segmentSeconds[0]*1.59);
 delete wx.createWorker;
 assert.deepEqual(await planRoute(input),weighted);
 await retryPlan(t,{type:'error',message:'retry'},weighted,m=>assert.deepEqual(m.edgeWeights[key],sample));
 assert.equal(snapshot.mock.callCount(),3);
 assert.equal(extracted.size,0);
 assert.equal(written.size,0);
});


test('worker failure or unusable result retries with the same local planner and verifies the route', async t => {
 await retryPlan(t,{type:'result',result:{reason:'NO_CLEAR_CONNECTED_ROUTE'}},reference);
 await retryPlan(t,{type:'error',message:'worker error'},reference);
});

test('compact routing metadata preserves every point, coordinate and signal direction', () => {
 const points = require('./cardududu-cameras.json').cameras;
 assert.deepEqual(require('./miniprogram/point-data/cameras'),points.map(
   ({id,name,longitude,latitude,tags,sourceCategory})=>({id,name,longitude,latitude,tags,sourceCategory})));
 assert.deepEqual(require('./miniprogram/utils/road-manifest'),require('./local-road-tiles/manifest.json'));
});

test('north Yuzhi East point stays bidirectional across stale cache, feed refresh and restart',async t=>{
 const data=cameraRequire('../point-data/cameras.js');
 const north=data.find(p=>p.id===correctedPointId);
 const south=data.find(p=>p.id==='2d44d6c261664c7812bb0c7d5d8d0427');
 const east=data.find(p=>p.id==='fa24ce1a61712e4e0142b8f945070ba8');
 assert.equal(north.tags,'南北双向');
 assert.equal(south.tags,'南向北');
 assert.equal(east.tags,'东向西');
 const files=new Map([['/fake/cardududu-cameras.json',JSON.stringify({
  coordinateSystem:'GCJ-02',count:1,cameras:[{...north,tags:'北向南'}],
 })]]);
 t.mock.method(wx,'getFileSystemManager',()=>({
  readFileSync:path=>files.get(path),writeFileSync:(path,value)=>files.set(path,value),
  renameSync:(from,to)=>{files.set(to,files.get(from));files.delete(from)},
 }));
 t.mock.method(wx,'request',o=>o.success({statusCode:200,data:{code:200,data:[
   [north.id,'更新后的名称','北向南','1',334840,68836,'',0,0].join('^'),
 ]}}));
 const reload=()=>{
   const module={exports:{}};
   runInNewContext(readFileSync(cameraLoaderURL,'utf8'),{module,require:cameraRequire});
   return module.exports;
 };
 const manager=reload();
 const find=items=>items.find(p=>p.id===north.id);
 assert.equal(find(await manager.loadCameras()).tags,'南北双向');
 await manager.updateCameras();
 for(const list of [await manager.loadCameras(),await reload().loadCameras()]){
   assert.equal(find(list).tags,'南北双向');
   assert.equal(find(list).name,'更新后的名称');
   assert.equal(list.find(p=>p.id===south.id).tags,'南向北');
   assert.equal(list.find(p=>p.id===east.id).tags,'东向西');
 }
});

test('launch does not load points and concurrent first requests share the same snapshot', async () => {
 const module = {exports:{}};
 let calls = 0, release, app;
 const loader = path => cameraRequire(path);
 loader.async = () => {
   calls++;
   return new Promise(resolve => {release = resolve;});
 };
 runInNewContext(readFileSync(cameraLoaderURL,'utf8'),{module,require:loader});
 runInNewContext(readFileSync(new URL('app.js',root),'utf8'), {
   App:options => {app = options;}, require:() => module.exports,
 });
 const config=JSON.parse(readFileSync(new URL('app.json',root)));
 for(const rule of Object.values(config.preloadRule || {})) assert(!rule.packages?.includes('point-data'));
 app.onLaunch?.();
 await Promise.resolve();
 assert.equal(calls,0);
 const planning = module.exports.loadCameras();
 const second = module.exports.loadCameras();
 await Promise.resolve();
 assert.equal(calls,1);
 const bundled = cameraRequire('../point-data/cameras.js');
 release(bundled);
 const points = await planning;
 assert.equal(await second, points);
 assert.equal(points.length,bundled.length);
 assert.equal(new Set(points.map(point => point.id)).size,points.length);
 assert.equal(calls,1);
});

test('point subpackage retries a failure and shares one successful load', async () => {
 const module = {exports:{}};
 let calls = 0;
 const loader = path => cameraRequire(path);
 loader.async = async path => {
   calls++;
   if (calls === 1) throw Error('network unavailable');
   return cameraRequire(path);
 };
 runInNewContext(readFileSync(cameraLoaderURL,'utf8'),{module,require:loader});
 const {loadCameras} = module.exports;
 await assert.rejects(loadCameras(),/点位分包加载失败/);
 assert.equal(calls,1);
 const [first,second] = await Promise.all([loadCameras(),loadCameras()]);
 assert.equal(first,second);
 assert.equal(await loadCameras(),first);
 assert.equal(calls,2);
});

test('avoidance updates merge with all bundled points, survive restart and retain good data on failure', async t => {
 const files = new Map();
 let requests = 0, failSave = false;
 const row = 'a^测试路^东向西^1^400000^10000^2026-12-15^0^0';
 let response = {code:200, data:[row, row, 'b^无效^^1^-115000000^-40000000^^0^0']};
 const storage = {
   readFileSync:path => files.get(path),
   writeFileSync:(path, data) => files.set(path,data),
   renameSync(from,to) {
     if (failSave) throw Error('storage full');
     files.set(to,files.get(from));
     files.delete(from);
   },
   unlinkSync:path => files.delete(path),
 };
 t.mock.method(wx,'getFileSystemManager',()=>storage);
 t.mock.method(wx,'request',options=>{
   requests++;
   assert.equal(options.url,'https://api.cardududu.com/v3/maps');
   assert.equal(options.data,undefined);
   options.success({statusCode:200,data:response});
 });
 const fresh = () => {
   const module = {exports:{}};
   runInNewContext(readFileSync(cameraLoaderURL,'utf8'), {module,require:cameraRequire});
   return module.exports;
 };
 const manager = fresh();
 const bundled = await manager.loadCameras();
 assert(bundled.length > 1);
 const [stats, concurrent, points] = await Promise.all([manager.updateCameras(),manager.updateCameras(),manager.loadCameras()]);
 assert.equal(requests,1);
 assert.equal(stats,concurrent);
 assert.deepEqual({...stats},{total:3,count:1,outside:1,duplicates:1});
 assert.equal(points.length,bundled.length + 1);
 assert.deepEqual([...points.slice(0,-1)],bundled);
 assert.equal(points.at(-1).longitude,116.4);
 assert.equal(points.at(-1).latitude,40.01);
 assert.equal(await manager.loadCameras(),points);
 assert.deepEqual([...await fresh().loadCameras()],[...points]);
 for (const data of [[],['broken'],[row,'c^坏数据^^1^^100^^0^0']]) {
   response = {code:200,data};
   await assert.rejects(manager.updateCameras());
   assert.equal(await manager.loadCameras(),points);
 }
 response = {code:200,data:[row.replace('测试路','新路')]};
 failSave = true;
 await assert.rejects(manager.updateCameras(), /保存/);
 assert.equal(files.size,1);
 assert.deepEqual([...await fresh().loadCameras()],[...points]);
 failSave = false;
 await manager.updateCameras();
 assert.equal((await fresh().loadCameras()).at(-1).name,'新路');
 response.data.push(row.replace('a^', bundled[0].id + '^'));
 await manager.updateCameras();
 const merged = await fresh().loadCameras();
 assert.equal(merged.length, points.length);
 assert.equal(merged[0].name,'测试路');
 files.set('/fake/cardududu-cameras.json','corrupt');
 assert.equal(await fresh().loadCameras(),bundled);
});


// Drive the page entry points with the existing offline fixture. No location or network access.
test('all four routes reach arrival in live GPS replay and simulation, including return trips',async t=>{
 const originalWx=global.wx, originalPage=global.Page;
 global.wx={...originalWx};
 let dropGraphs;
 t.after(()=>{
   dropGraphs?.();
   global.wx=originalWx;
   if (originalPage) global.Page=originalPage;
   else delete global.Page;
 });
 const pair=[input.origin,input.destination].map(value=>{
   const [longitude,latitude]=value.split(',').map(Number);
   return {longitude,latitude};
 });
 wx.onMemoryWarning=fn=>{dropGraphs=fn};
 const stats=installPlannerWorker();
 const {createRouteReplay}=require('./miniprogram/engine/route-planner');
 const {existsSync}=require('node:fs');
 let page,listener,now=2000000,tick,ended,clips=[],starts=0,stops=0;
 const files=new Map(),storage=new Map();
 const emit=()=>{let n=0;while(ended){assert(++n<80);ended()}};
 t.mock.method(Date,'now',()=>now);
 global.Page=x=>page=x;
 t.mock.method(global,'setInterval',(fn,delay)=>{assert.equal(delay,100);tick=fn;return 51});
 t.mock.method(global,'clearInterval',id=>{if(id===51)tick=null});
 const storeFS=Object.assign({},fs,{writeFileSync:(f,v)=>files.set(f,v),readFileSync:f=>files.get(f),unlinkSync:f=>files.delete(f)});
 global.wx={...wx,getFileSystemManager:()=>storeFS,nextTick:fn=>fn(),getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),
  showToast(){},createInnerAudioContext:()=>({onError(){},onEnded(fn){ended=fn},offEnded(){ended=null},play(){assert(existsSync('./miniprogram'+this.src),this.src);clips.push(this.src)},stop(){}}),
  requirePrivacyAuthorize:o=>o.success(),getSetting:o=>o.success({authSetting:{}}),authorize:o=>o.success(),
  startLocationUpdate:o=>{starts++;o.success()},stopLocationUpdate(){stops++},onLocationChange(fn){listener=fn},offLocationChange(){listener=null}};
 require('./miniprogram/pages/map/index');
 page.setData=(patch,done)=>{Object.assign(page.data,patch);done?.()};
 page.error=err=>{throw err};
 page.onLoad();
 assert.deepEqual(page.data.cameraCoordinates,[]);
 page.setEndpoint('origin','出发地',pair[0]);page.setEndpoint('destination','目的地',pair[1]);
 await page.plan();
 assert(page.activeRoute);
 function verifyRoute(r){
  assert.deepEqual(page.data.cameraCoordinates,r.reviewPoints.map(p=>[p.longitude,p.latitude]));
  assert.equal(page.data.reviewCount,r.reviewPoints.length);
  assert(r.directedEdges.length===r.coordinates.length-1);
  assert(!r.directedEdges.some(key=>affectedEdges.has(key)));
  assert(r.reviewPoints.every(p=>!p.matched));
  assert(!r.bindings.some(b=>b.keys.some(k=>r.directedEdges.includes(k))));
 }
 async function run(which,idx,mode,started=false){
  const r=page.activeRoute;verifyRoute(r);
  const trace=createRouteReplay(r.coordinates);
  const point=d=>trace.pointAt(Math.min(trace.length,d));
  const base=starts;clips=[];
  if(mode==='live'){
   if(!started)await page.navigationAction();
   assert.equal(page.data.mode,'live');
   assert(listener);assert.equal(starts-base,started?0:1);
   const fix=(p,speed,heading)=>{listener({...p,speed,heading,timestamp:(now+=1000),accuracy:5});emit()};
   for(let j=0;j<=12;j++){
    const p=pair[which],q=point(0);
    fix({latitude:p.latitude+(q.latitude-p.latitude)*j/12,longitude:p.longitude+(q.longitude-p.longitude)*j/12},j?1.2:0);
    assert(page.data.awaitingDeparture && !page.data.guidance.maneuver&&!page.data.offRoute&&!page.data.replanning);
   }
   assert(!clips.some(c=>c.includes('do-')||c.includes('reroute')||c.includes('offroute')));
   let last=0;
   for(let d=0;d<trace.length+30&&!page.data.arrived;d+=10){
     fix(point(d),10,(trace.viewBearingAt(Math.min(d,trace.length))+360)%360);
     assert(!page.data.offRoute&&!page.data.replanning,mode+' '+d);
     if(d>=30&&!page.data.arrived){assert(page.data.driverView&&!page.data.awaitingDeparture);assert(page.navigationProgress>=last);last=page.navigationProgress}
   }
   assert(!listener);
  }else{
   if(started)page.toggleSimulation();else page.startSimulation();
   assert.equal(page.data.mode,'simulation');assert(!listener);
   for(let n=0;n<20000&&!page.data.arrived;n++){assert(tick);now+=100;tick();emit()}
   assert.equal(starts,base);
  }
  assert(page.data.arrived,mode+' '+idx);assert.equal(page.activeRoute,r);
  assert(clips.some(x=>x.includes('arrived')));assert(clips.some(x=>x.includes('/guide-voice/')));
 }
 for(const i of [0,1]){
  if(i){await page.returnToOrigin();assert(page.returnTrip&&!page.data.replanError)}
  assert.equal(page.routeAlternatives.length,4);
  assert.deepEqual(page.data.routeOptions.map(x=>x.label),['推荐路线','备选 1','备选 2','备选 3']);
  for(const j of [0,1,2,3]){
    page.selectRoute({currentTarget:{dataset:{index:j}}});
    assert.equal(page.activeRoute,page.routeAlternatives[j]);
    const orig=page.activeRoute;
    for(const mode of ['live','simulation']){await run(i,j,mode);page.stop()}
    if(j===3){page.saveFavorite();page.initializeFavorites();
      await page.selectFavorite({currentTarget:{dataset:{index:0}}});
      assert(!page.data.favoriteError,page.data.favoriteError);
      assert(page.data.fromFavorite);assert.deepEqual(page.activeRoute.coordinates,orig.coordinates);

    }
  }
 }
 for(const mode of ['live','simulation']){
  page.stop();page.setEndpoint('origin','出发地',pair[0]);page.setEndpoint('destination','目的地',pair[1]);
  await page.plan();await run(0,0,mode);
  const reached=page.activeRoute.coordinates.at(-1);
  await page.returnToOrigin();assert(page.returnTrip&&!page.data.replanError,page.data.replanError);
  if(mode==='simulation') assert.deepEqual(page.selectedEndpoints.origin, reached);
  await run(1,0,mode,true);
 }
 page.stop();assert.equal(starts,stops);assert.equal(starts,10);
 assert.equal(stats.completed,6);
 assert(stats.started>=1 && stats.started<=stats.completed);
});

test('DevTools skips unsupported worker startup and verifies the same routes',async t=>{
  const original=global.wx;
  let workers=0;
  global.wx={...original,getDeviceInfo:()=>({platform:'devtools'}),createWorker(){workers++}};
  t.after(()=>{global.wx=original});
  const result=await planRoute(input);
  assert.equal(workers,0);
  assert.deepEqual(result,reference);
});
