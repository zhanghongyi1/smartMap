const {withUnpackDirectory} = require('./unpack-directory');
const isDevTools = require('./is-devtools');
const { decodeRoadTile } = require('./road-tile-codec');
const { routeFromTileFiles, routeOnLocalRoads, maxRouteChoices } = require('../engine/local-road-router');
const {verifyCameras, verifiedRoutes} = require('./route-validation');
const {readNetwork} = require('./road-updates');
const manifest = require('./road-manifest');
const index = require('./road-index');
const {loadCameras} = require('./cameras');
const roadLoaders = require('./road-loaders');
const packages = new Map();
let planning = false;
// Only bundled tiles are immutable. Downloaded snapshots are rebuilt on use.
const graphCache = {};
let watchingMemory = false, idleWorker;
function disposeWorker(slot) {
  if (!slot || slot.disposed) return;
  slot.disposed = true;
  clearTimeout(slot.expiry);
  if (idleWorker === slot) idleWorker = null;
  try { slot.thread.terminate(); } catch (_) {}
}
function releaseGraphs() {
  graphCache.graph = null;
  disposeWorker(idleWorker);
}
function localCache() {
  if (!watchingMemory && typeof wx.onMemoryWarning === 'function') {
    watchingMemory = true;
    wx.onMemoryWarning(releaseGraphs);
  }
  return watchingMemory ? graphCache : undefined;
}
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
function fetchTile(path,packed=false) {
  const task=readTile(path,packed); pendingTiles.add(task);
  task.then(()=>pendingTiles.delete(task),()=>pendingTiles.delete(task));
  return task;
}
async function readTile(path,packed) {
  if (path === './local-road-tiles/manifest.json') return {ok:true,json:async()=>manifest};
  const match = /^\.\/local-road-tiles\/(\d+-\d+)\.json$/.exec(path);
  if (!match || index[match[1]] === undefined) return {ok:false};
  const key=match[1], n=index[key];
  const tiles = await loadPackage(n);
  const target = `${wx.env.USER_DATA_PATH}/smartmap-tile-${key}`;
  const zipFilePath = `${target}/tile.zip`;
  return withUnpackDirectory(target, async run => {
    // Write the bundled bytes into the mini-program sandbox before unzipping.
    await run('writeFile', {filePath:zipFilePath, data:tiles[key], encoding:'base64'});
    await run('unzip', {zipFilePath, targetPath:target});
    const binary = await run('readFile', {filePath:`${target}/${key}.bin`, ...(packed ? {encoding:'base64'} : {})});
    const metadata = await run('readFile', {filePath:`${target}/${key}.json`, encoding:'utf8'});
    if (packed) return {binary:binary.data, metadata:metadata.data};
    const elements = decodeRoadTile(binary.data, metadata.data);
    return {ok:true, json:async()=>({elements})};
  });
}
// Prefer the isolated worker, and retry with the same graph inputs on the page if needed.
async function compute(cameras,origin,destination,options,review,elements) {
  // Check each result once on the page, including worker replies.
  function checked(result) {
    const alternatives = verifiedRoutes(result, review);
    if (!alternatives.length) return {failure:result};
    return {plan:{...alternatives[0], alternatives, source:elements ? 'updated' : 'bundled'}};
  }
  const local = async () => checked(elements
    ? routeOnLocalRoads(elements,cameras,origin,destination,{...options,snapLimitMeters:240})
    : await routeFromTileFiles(cameras,origin,destination,{...options,fetchTile,cache:localCache()}));
  // The simulator exposes createWorker but rejects its own worker startup APIs.
  if (typeof wx.createWorker !== 'function' || isDevTools()) return local();
  const reusable = !elements && !!localCache();
  graphCache.graph = null;
  let slot, timer, closed = false, keep = false;
  try {
    if (!reusable) disposeWorker(idleWorker);
    const reused = !!idleWorker;
    slot = idleWorker || {thread:wx.createWorker('workers/planner.js')};
    idleWorker = null;
    clearTimeout(slot.expiry);
    const {thread} = slot;
    const result = await new Promise((resolve,reject) => {
      const unavailable = () => reject(Error('后台算路不可用'));
      timer = setTimeout(unavailable,4000);
      slot.fail = unavailable;
      slot.receive = async message => {
        if (closed) return;
        try {
          if (message.type === 'ready') {
            clearTimeout(timer);
            timer = setTimeout(()=>reject(Error('路线规划超时，请缩短路线后重试。')),120000);
            thread.postMessage({type:'plan',origin,destination,cameras,manifest,elements,originHeading:options.originHeading,edgeWeights:options.edgeWeights});
          } else if (message.type === 'tile') {
            const data = await fetchTile(message.path,true);
            if (!data.binary) throw Error('路网瓦片缺失');
            if (!closed) thread.postMessage({type:'tile',path:message.path,...data});
          } else if (message.type === 'progress') options.onProgress(message.progress);
          else if (message.type === 'result') resolve(message.result);
          else if (message.type === 'error') reject(Error(message.message));
        } catch (error) { reject(error); }
      };
      if (reused) slot.receive({type:'ready'});
      else {
        const failed = () => slot.fail ? slot.fail() : disposeWorker(slot);
        thread.onProcessKilled?.(failed);
        thread.onError?.(failed);
        thread.onMessage(message=>slot.receive?.(message));
      }
    });
    const reply = result && checked(result);
    if (reply?.plan) {
      keep = reusable && result.roadNodes <= 40000;
      return reply;
    }
    console.warn("后台算路没有返回可用路线，切换主线程重试。", result?.reason || "结果复核失败");
  } catch (error) {
    console.warn("后台算路异常，切换主线程重试。", error?.message || error);
  } finally {
    closed = true;
    clearTimeout(timer);
    if (slot) {
      slot.receive = slot.fail = null;
      if (keep) {
        idleWorker = slot;
        slot.expiry = setTimeout(()=>disposeWorker(slot),60000);
      } else disposeWorker(slot);
    }
    await Promise.allSettled([...pendingTiles]);
  }
  return local();
}
async function planRoute(input, onProgress=()=>{}) {
  if(planning) throw Error('正在规划，请稍候');
  const origin=point(input.origin),destination=point(input.destination);
  if(origin.longitude===destination.longitude && origin.latitude===destination.latitude) throw Error('起终点不能相同');
  planning=true;
  try {
    // Yield before CPU work so the loading state renders.
    await new Promise(resolve=>setTimeout(resolve,30));
    const cameras = await loadCameras();
    const review = verifyCameras(cameras);
    const edgeWeights = require('./road-weights').weightSnapshot(Date.now(), true);
    const options = {onProgress, alternativeCount:maxRouteChoices, originHeading:input.originHeading, edgeWeights};
    const elements = readNetwork(origin, destination);
    let updated;
    if (elements) {
      try {
        updated = await compute(cameras,origin,destination,options,review,elements);
        if (updated.plan) return updated.plan;
      } catch (_) { /* A bad local update must not disable bundled planning. */ }
    }
    const {plan, failure} = await compute(cameras,origin,destination,options,review);
    if (plan) return plan;
    throw planningError(failure.reason === 'OUTSIDE_LOCAL_COVERAGE' && updated ? updated.failure : failure);
  } finally {await Promise.allSettled([...pendingTiles]);planning=false;}
}

function planningError(failure) {
  if (failure.reason === 'ENDPOINT_NOT_ON_ROAD') {
    const message = ['origin','destination'].filter(key => failure[key+'NeedsRoad']).map(key => {
      const gap = failure[key+'GapMeters'];
      return (key === 'origin' ? '起点' : '终点') + (Number.isFinite(gap)
        ? '距可接入道路约' + Math.round(gap) + '米' : '附近缺少可接入道路');
    }).join('，');
    return Object.assign(Error(message + '，请选择临街地点或停车场入口。'), {
      code:failure.reason, originNeedsRoad:failure.originNeedsRoad, destinationNeedsRoad:failure.destinationNeedsRoad,
    });
  }
  if (failure.reason === 'OUTSIDE_LOCAL_COVERAGE') return Error('路网未覆盖全程，可在设置中更新起终点周边路网。');
  if (failure.reason === 'NO_CLEAR_CONNECTED_ROUTE') return Error('未找到连通的可用路线，请尝试附近道路入口。');
  return Error('路线复核未通过，请重新规划或调整道路入口。');
}
module.exports={planRoute,releaseGraphs};
