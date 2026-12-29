// Run the real mini-program local planner using its own test shim for wx file APIs.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import assert from 'node:assert/strict';
import {planForIOS} from '../ios-routing.mjs';

const rev = readFileSync('shared/revision.txt','utf8').trim();
assert.match(rev, /^[a-f0-9]{40}$/);
const dir = mkdtempSync(join(tmpdir(),'smartmap-compare-'));
try {
  execFileSync('git',['archive','-o',join(dir,'source.tar'), rev,'miniprogram','miniprogram-local.test.mjs']);
  execFileSync('tar',['xf','source.tar'],{cwd:dir});
  const setup = readFileSync(join(dir,'miniprogram-local.test.mjs'),'utf8').split('const correctedPointId=')[0];
  writeFileSync(join(dir,'app.mjs'),setup+'\nfailedOnce=true; export {planRoute};\n');
  globalThis.__smartMapAsset = path => {
    if(path.includes('downloaded-')) return null;
    if(path.includes('cardududu-')) return readFileSync(path,'utf8');
    return path.endsWith('manifest.json') ? readFileSync('ios/Resources/'+path,'utf8')
      : gunzipSync(readFileSync('ios/Resources/'+path+'.gz')).toString();
  };
  // The two branches can ship snapshots of different dates. In this explicit
  // mode substitute only the input tiles, retaining both engines and all assertions.
  if (process.argv.includes('--same-network')) {
    const require = createRequire(join(dir,'app.mjs'));
    const engine = require('./miniprogram/engine/local-road-router');
    const solve = engine.routeFromTileFiles;
    engine.routeFromTileFiles = (cameras,origin,destination,options) =>
      solve(cameras,origin,destination,{...options,fetchTile:async path=>({
        ok:true,json:async()=>JSON.parse(globalThis.__smartMapAsset(path))
      })});
    console.log('Using iOS tiles as input to both planners');
  }
  const {planRoute} = await import(pathToFileURL(join(dir,'app.mjs')));
  for(const [origin,destination] of [
    ['116.272825,40.047479','116.347597,40.073371'],
    ['116.347597,40.073371','116.274666,40.047574'],
    ['116.277,40.0438','116.3398,40.0712']
  ]) {
    const input={origin,destination};
    const app = await planRoute(input);
    const ios = await planForIOS(input,'');
    assert.equal(ios.alternatives.length,app.alternatives.length);
    for(const [index,route] of app.alternatives.entries()){
      const other = ios.alternatives[index];
      console.log(origin,destination,index,other.distanceMeters.toFixed(2),other.durationSeconds.toFixed(2));
      for(const key of ['coordinates','directedEdges','roadNames','roadClasses','roadLaneCounts','turns','junctions',
        'trafficSignals','segmentSeconds','durationSeconds','distanceMeters','congestionSeconds','networkRevision','guidanceSteps']) {
        const value = key === 'coordinates' ? other.route.coordinates : other[key];
        assert.equal(JSON.stringify(value)===JSON.stringify(route[key]),true,origin+' #'+index+' '+key);
      }
      assert.deepEqual(other.points.map(p=>[p.id,p.matched]),route.reviewPoints.map(p=>[p.id,p.matched]));
    }
  }
} finally {
  rmSync(dir,{recursive:true,force:true});
}
