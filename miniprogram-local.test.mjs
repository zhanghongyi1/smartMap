import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,readdirSync,statSync} from 'node:fs';
import {inflateRawSync} from 'node:zlib';
import {runInNewContext} from 'node:vm';
const require=createRequire(import.meta.url);
const root=new URL('./miniprogram/',import.meta.url);
const extracted = new Map(), written = new Map();
let failedOnce=false;
const fs={
 mkdir(o){o.success({});},
 writeFile(o){
  assert.match(o.filePath, /^\/fake\/smartmap-tile-\d+-\d+\/tile\.zip$/);
  assert.equal(o.encoding, 'base64');
  written.set(o.filePath, Buffer.from(o.data, 'base64'));
  o.success({});
 },
 unzip(o){
  const zip = written.get(o.zipFilePath);
  if (!zip) return o.fail({errMsg: 'unzip:fail permission denied'});

  const start=30+zip.readUInt16LE(26)+zip.readUInt16LE(28),size=zip.readUInt32LE(18);
  extracted.set(o.targetPath,inflateRawSync(zip.subarray(start,start+size)).toString());o.success({});
 },
 readFile(o){const path=o.filePath.slice(0,o.filePath.lastIndexOf('/'));o.success({data:extracted.get(path)});},
 rmdir(o){extracted.delete(o.dirPath);written.delete(o.dirPath + '/tile.zip');o.success({});}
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

const input={origin:'116.272825,40.047479',destination:'116.347597,40.073371'};
test('in-app planner retries failed subpackage then solves real branch route locally',async()=>{
 await assert.rejects(planRoute(input),/路网分包加载失败/);
 const route=await planRoute(input);
 assert(route.coordinates.length>100);assert(route.distanceMeters>10000 && route.distanceMeters<15000);assert(route.turns.length>0);
 assert.equal(extracted.size,0);
 assert.equal(written.size,0);
});
test('all data tiles bundled and each package stays below 2 MiB, total below 30 MiB',()=>{
 const app=JSON.parse(readFileSync(new URL('app.json',root)));
 const index=require('./miniprogram/utils/road-index');
 assert.equal(loaderModule.exports.length, app.subPackages.filter(pkg => pkg.root.startsWith('road-data/')).length);
 const sum=dir=>readdirSync(dir,{withFileTypes:true}).reduce((n,e)=>n+(e.isDirectory()?sum(new URL(e.name+'/',dir)):statSync(new URL(e.name,dir)).size),0);
 let packagesSize=0;
 for(const pkg of app.subPackages){const size=sum(new URL(pkg.root+'/',root));assert(size<2*1024*1024);packagesSize+=size;}
 const total=sum(root);assert(total-packagesSize<2*1024*1024);assert(total<30*1024*1024);
 assert.equal(Object.keys(index).length,835);
 for (const [key, n] of Object.entries(index)) {
   const payload = require(`./miniprogram/road-data/p${n}/tiles.js`)[key];
   assert(typeof payload === 'string' && payload.length > 0);
 }
});
