const { decodeRoadTile } = require('./road-tile-codec');
const { routeFromTileFiles } = require('../engine/local-road-router');
const { createRouteReplay } = require('../engine/route-planner');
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
    const result=await routeFromTileFiles(cameras,origin,destination,{
      fetchTile,onProgress,alternativeCount:2,originHeading:input.originHeading,
    });
    if(!result.route || result.blockers?.length) throw Error(`未找到通过点位复核的路线：${result.reason || '请调整道路入口'}`);
    const alternatives = (result.alternatives ?? [result]).map(candidate => {
      const {coordinates, roadNames, roadClasses} = candidate.route;
      const replay = createRouteReplay(coordinates, roadNames, roadClasses);
      if (!replay) throw Error('路线数据不完整');
      return {
        coordinates, roadNames, roadClasses, turns:replay.turns, distanceMeters:replay.length,
        durationSeconds:candidate.durationSeconds, junctions:candidate.junctions,
        trafficSignals:candidate.trafficSignals, segmentSeconds:candidate.segmentSeconds,
        originGapMeters:candidate.originGapMeters, destinationGapMeters:candidate.destinationGapMeters,
        reviewPoints:candidate.points,
      };
    });
    return {...alternatives[0], alternatives};
  } finally {await Promise.allSettled([...pendingTiles]);planning=false;}
}
module.exports={planRoute};
