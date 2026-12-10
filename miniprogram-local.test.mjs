import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,readdirSync,statSync} from 'node:fs';
import {gunzipSync,inflateRawSync} from 'node:zlib';
import {runInNewContext} from 'node:vm';
const require=createRequire(import.meta.url);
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

  extracted.set(o.targetPath, unzipFiles(zip));
  o.success({});
 },
 readFile(o) {
   const slash = o.filePath.lastIndexOf('/');
   const data = extracted.get(o.filePath.slice(0, slash)).get(o.filePath.slice(slash + 1));
   if (o.encoding === 'utf8') o.success({data:data.toString()});
   else o.success({data:data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)});
 },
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
test('all data tiles bundled and each package stays below 2 MiB, total below the 20 MB device-debug limit',()=>{
 const app=JSON.parse(readFileSync(new URL('app.json',root)));
 const index=require('./miniprogram/utils/road-index');
 assert.equal(loaderModule.exports.length, app.subPackages.filter(pkg => pkg.root.startsWith('road-data/')).length);
 const sum=dir=>readdirSync(dir,{withFileTypes:true}).reduce((n,e)=>n+(e.isDirectory()?sum(new URL(e.name+'/',dir)):statSync(new URL(e.name,dir)).size),0);
 let packagesSize=0;
 for(const pkg of app.subPackages){const size=sum(new URL(pkg.root+'/',root));assert(size<2*1024*1024);packagesSize+=size;}
 const total=sum(root);assert(total-packagesSize<2*1024*1024);assert(total<20_000_000);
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
