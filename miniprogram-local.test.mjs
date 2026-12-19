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
let failedOnce=false;
const fs={
 mkdir(o){
  if (directories.has(o.dirPath)) return o.fail({errMsg:'mkdir:fail file already exists ' + o.dirPath});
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

let reference;
const input={origin:'116.272825,40.047479',destination:'116.347597,40.073371'};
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
 assert.equal(route.alternatives.length,2);
 for (const option of route.alternatives) {
   assert.equal(option.roadLaneCounts.length,option.coordinates.length);
   assert(option.roadSections.length > 0);
   assert(option.reviewPoints.every(point => !point.matched));
 }
 assert(route.coordinates.length>100);assert(route.distanceMeters>10000 && route.distanceMeters<15000);assert(route.turns.length>0);
 assert.equal(extracted.size,0);
 assert.equal(written.size,0);
});
test('replanning the same route recovers a leftover tile directory', async () => {
 directories.add('/fake/smartmap-tile-2324-800');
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
 let packagesSize=0;
 for(const pkg of app.subpackages){const size=sum(new URL(pkg.root+'/',root));assert(size<2*1024*1024);packagesSize+=size;}
 const total=sum(root);
 assert(total-packagesSize<1_500_000, 'main package: '+(total-packagesSize));
 assert(total<20_000_000);
 assert.equal(app.lazyCodeLoading,'requiredComponents');
 const media=sum(new URL('assets/',root))+sum(new URL('audio/',root));
 assert(media<200_000, 'image and audio bytes: '+media);
 assert.equal(Object.keys(index).length,835);
 const {decodeRoadTile} = require('./miniprogram/utils/road-tile-codec');
 for (const [key, n] of Object.entries(index)) {
   const payload = require(`./miniprogram/road-data/p${n}/tiles.js`)[key];
   assert(typeof payload === 'string' && payload.length > 0);
 }
 for (const key of ['2325-800', Object.keys(index)[0], Object.keys(index).at(-1)]) {
   const payload = require(`./miniprogram/road-data/p${index[key]}/tiles.js`)[key];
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
 for (const query of ['白庙南检查站','北京市通州区白庙南综合检查站','白庙南公安检查站']) {
   const results = await search(query);
   assert.equal(results.length, 1);
   assert.match(results[0].name, /白庙南/);
 }
 assert.equal((await search('窦店公安检查站')).some(p=>p.name==='窦店服务区'),false);
 assert.equal(directories.size, 0);
 assert.equal(station[0].name,'北京南站');
 assert.equal(station[0].kind,'车站');
 assert((await search('龙跃苑2区')).some(p=>p.kind==='住宅区'));
 assert((await search('腾讯')).some(p=>p.name==='腾讯园区'));
 assert((await search('医院')).length > 20);
 assert.equal(extracted.size,0);
 assert.equal(written.size,0);
});

import {Worker} from 'node:worker_threads';
test('worker returns the same verified alternatives while the page stays responsive',async t=>{
 let ticks = 0, completed = 0;
 const timer = setInterval(()=>ticks++,20);
 t.after(()=>{clearInterval(timer);delete wx.createWorker;});
 wx.createWorker = path => {
   const thread = new Worker(`
     const {parentPort} = require('node:worker_threads');
     global.worker = {onMessage:f=>parentPort.on('message',f),postMessage:m=>parentPort.postMessage(m)};
     require(${JSON.stringify(require.resolve('./miniprogram/'+path))});
   `,{eval:true});
   return {postMessage:m=>thread.postMessage(m),onMessage:f=>thread.on('message',m=>{
     if (m.type==='result') completed++;
     f(m);
   }),onError:f=>thread.on('error',f),terminate:()=>thread.terminate()};
 };
 const result=await planRoute(input);
 assert.equal(completed,1);
 assert(ticks>2);
 assert.deepEqual(result,reference);
 assert.equal(extracted.size,0);
 assert.equal(written.size,0);
});


test('compact routing metadata preserves every point, coordinate and signal direction', () => {
 const points = require('./cardududu-cameras.json').cameras;
 assert.deepEqual(require('./miniprogram/point-data/cameras'),points.map(
   ({id,name,longitude,latitude,tags,sourceCategory})=>({id,name,longitude,latitude,tags,sourceCategory})));
 assert.deepEqual(require('./miniprogram/utils/road-manifest'),require('./local-road-tiles/manifest.json'));
});

test('launch preloads the entire avoidance snapshot and immediate planning shares it', async () => {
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
 app.onLaunch();
 await Promise.resolve();
 assert.equal(calls,1);
 const planning = module.exports.loadAvoidancePoints();
 assert.equal(module.exports.loadedCameras().length,0);
 const bundled = cameraRequire('../point-data/cameras.js');
 release(bundled);
 const points = await planning;
 assert.equal(points.length,bundled.length + require('./checkpoints.json').count);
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
 const {loadCameras,loadedCameras} = module.exports;
 await assert.rejects(loadCameras(),/点位分包加载失败/);
 assert.equal(loadedCameras().length,0);
 const [first,second] = await Promise.all([loadCameras(),loadCameras()]);
 assert.equal(first,second);
 assert.equal(loadedCameras(),first);
 const all = await module.exports.loadAvoidancePoints();
 assert.equal(all.length, first.length + require('./checkpoints.json').count);
 assert.equal(await module.exports.loadAvoidancePoints(), all);
 assert.equal(calls,2);
});

test('avoidance updates merge with all bundled points, survive restart and retain good data on failure', async t => {
 const files = new Map();
 let requests = 0, failSave = false;
 const row = 'a^测试路^东向西^1^272825^47479^2026-12-15^0^0';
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
 assert.equal(points.at(-1).longitude,116.272825);
 assert.equal(points.at(-1).latitude,40.047479);
 assert.equal(manager.loadedCameras(), points);
 const stations = require('./checkpoints.json').checkpoints;
 const combined = await manager.loadAvoidancePoints();
 assert.equal(combined.length, points.length + stations.length);
 assert.equal(combined[0], points[0]);
 const review = require('./miniprogram/utils/route-validation').verifyCameras(combined);
 for (const {osmNodeId,longitude,latitude} of stations) {
   const id = 'checkpoint:' + osmNodeId;
   const point = combined.find(p => p.id === id);
   assert.equal(point.longitude,longitude);
   assert.equal(point.latitude,latitude);
   const coordinates = [longitude - 0.001, longitude + 0.001].map(longitude => ({longitude,latitude}));
   for (const path of [coordinates, coordinates.slice().reverse()]) {
     assert(review({coordinates:path,roadNames:[],roadClasses:[]}).some(p => p.id === id));
   }
 }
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
 const merged = await fresh().loadAvoidancePoints();
 assert.equal(merged.length, combined.length);
 assert.equal(merged[0].name,'测试路');
 files.set('/fake/cardududu-cameras.json','corrupt');
 assert.equal(await fresh().loadCameras(),bundled);
});
