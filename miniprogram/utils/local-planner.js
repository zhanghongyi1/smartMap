const { decodeRoadTile } = require('./road-tile-codec');
const { routeFromTileFiles, routeOnLocalRoads } = require('../engine/local-road-router');
const {verifyCameras, verifiedRoutes} = require('./route-validation');
const {readNetwork} = require('./road-updates');
const manifest = require('./road-manifest');
const index = require('./road-index');
const cameras = require('./cameras');
const roadLoaders = require('./road-loaders');
const packages = new Map();
let planning = false;
const pendingTiles = new Set();
function point(value) {
  const parts = typeof value === 'string' ? value.split(/[,，]/).map(v => v.trim()) : [];
  const [longitude, latitude] = parts.map(Number);
  if (parts.length !== 2 || parts.some(v => !v) || !Number.isFinite(longitude) || !Number.isFinite(latitude)
      || Math.abs(longitude) > 180 || Math.abs(latitude) > 85) throw Error('请输入有效 GCJ-02 经度,纬度');
  return { longitude, latitude };
}
function loadPackage(n) {
  if (!packages.has(n)) {
    const loading = Promise.resolve().then(roadLoaders[n]).catch(error => {
      packages.delete(n);
      const detail = error?.errMsg || error?.message;
      throw Error(detail ? '路网分包加载失败，请重试。' + detail : '路网分包加载失败，请重试。');
    });
    packages.set(n, loading);
  }
  return packages.get(n);
}
function fsCall(fs, name, options) {
  return new Promise((resolve, reject) => fs[name]({...options,success:resolve,fail:reject}));
}
function fetchTile(path) {
  const task=readTile(path); pendingTiles.add(task);
  task.then(()=>pendingTiles.delete(task),()=>pendingTiles.delete(task));
  return task;
}
async function readTile(path) {
  if (path === './local-road-tiles/manifest.json') return {ok:true,json:async()=>manifest};
  const match = /^\.\/local-road-tiles\/(\d+-\d+)\.json$/.exec(path);
  if (!match || index[match[1]] === undefined) return {ok:false};
  const key=match[1], n=index[key];
  const tiles = await loadPackage(n);
  const fs = wx.getFileSystemManager();
  const target = `${wx.env.USER_DATA_PATH}/smartmap-tile-${key}`;
  const zipFilePath = `${target}/tile.zip`;
  await fsCall(fs, 'mkdir', {dirPath:target, recursive:true});
  try {
    // Write the bundled bytes into the mini-program sandbox before unzipping.
    await fsCall(fs, 'writeFile', {filePath:zipFilePath, data:tiles[key], encoding:'base64'});
    await fsCall(fs, 'unzip', {zipFilePath, targetPath:target});
    const binary = await fsCall(fs, 'readFile', {filePath:`${target}/${key}.bin`});
    const metadata = await fsCall(fs, 'readFile', {filePath:`${target}/${key}.json`, encoding:'utf8'});
    const elements = decodeRoadTile(binary.data, metadata.data);
    return {ok:true, json:async()=>({elements})};
  } finally {
    // At most six tiles are inflated concurrently; don't retain a second copy on disk.
    try {await fsCall(fs,'rmdir',{dirPath:target,recursive:true});} catch (_) {}
  }
}
async function planRoute(input, onProgress=()=>{}) {
  if(planning) throw Error('正在规划，请稍候');
  const origin=point(input.origin),destination=point(input.destination);
  if(origin.longitude===destination.longitude && origin.latitude===destination.latitude) throw Error('起终点不能相同');
  planning=true;
  try {
    // Yield before CPU work so the loading state renders.
    await new Promise(resolve=>setTimeout(resolve,30));
    const review = verifyCameras(cameras);
    const options = {onProgress, alternativeCount:2, originHeading:input.originHeading};
    const elements = readNetwork(origin, destination);
    let updated;
    if (elements) {
      try {
        updated = routeOnLocalRoads(elements, cameras, origin, destination, {...options, snapLimitMeters:240});
        const alternatives = verifiedRoutes(updated, review);
        if (alternatives.length) return {...alternatives[0], alternatives, source:'updated'};
      } catch (_) { /* A bad local update must not disable bundled planning. */ }
    }
    const result = await routeFromTileFiles(cameras,origin,destination,{...options,fetchTile});
    const alternatives = verifiedRoutes(result, review);
    if (alternatives.length) return {...alternatives[0], alternatives, source:'bundled'};
    const failure = result.reason === 'OUTSIDE_LOCAL_COVERAGE' && updated ? updated : result;
    if (failure.reason === 'ENDPOINT_NOT_ON_ROAD') {
      const message = ['origin','destination'].filter(key => failure[key+'NeedsRoad']).map(key => {
        const gap = failure[key+'GapMeters'];
        return (key === 'origin' ? '起点' : '终点') + (Number.isFinite(gap)
          ? '距可接入道路约' + Math.round(gap) + '米' : '附近缺少可接入道路');
      }).join('，');
      throw Object.assign(Error(message + '，请选择临街地点或停车场入口。'), {
        code:failure.reason, originNeedsRoad:failure.originNeedsRoad, destinationNeedsRoad:failure.destinationNeedsRoad,
      });
    }
    if (failure.reason === 'OUTSIDE_LOCAL_COVERAGE') throw Error('路网未覆盖全程，可在设置中更新起终点周边路网。');
    throw Error('未找到通过点位复核的路线，请调整道路入口。');
  } finally {await Promise.allSettled([...pendingTiles]);planning=false;}
}
module.exports={planRoute};
