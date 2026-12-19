const {readCameras, refreshCameras} = require('./camera-updates');
const checkpointPoints = require('./checkpoints').map(([id, name, longitude, latitude]) => ({
  id:'checkpoint:' + id, name, longitude, latitude, tags:'',
}));
let bundled, pending, updating;
let snapshot = {cameras:[], avoidance:[]};

function activate(updates) {
  let cameras = bundled;
  if (updates?.length) {
    const byId = new Map(bundled.map(point => [point.id, point]));
    for (const point of updates) byId.set(point.id, point);
    cameras = Array.from(byId.values());
  }
  snapshot = {cameras, avoidance:cameras.concat(checkpointPoints)};
  return snapshot;
}

function loadSnapshot() {
  if (updating) return updating.then(() => snapshot, () => loadSnapshot());
  if (bundled) return Promise.resolve(snapshot);
  if (!pending) {
    pending = Promise.resolve().then(() => require.async('../point-data/cameras.js'))
      .then(data => {
        if (!Array.isArray(data) || !data.length) throw Error('点位数据为空');
        bundled = data;
        return activate(readCameras());
      }).catch(() => {
        bundled = null;
        throw Error('点位分包加载失败，请检查网络后重试。');
      }).finally(() => {pending = null;});
  }
  return pending;
}

function updateCameras() {
  if (!updating) {
    updating = loadSnapshot().then(() => refreshCameras()).then(({cameras, total, outside, duplicates}) => {
      activate(cameras);
      return {total, outside, duplicates, count:cameras.length};
    }).finally(() => {updating = null;});
  }
  return updating;
}

const loadCameras = async () => (await loadSnapshot()).cameras;
const loadAvoidancePoints = async () => (await loadSnapshot()).avoidance;
module.exports = {loadAvoidancePoints, loadCameras, updateCameras, loadedCameras:() => snapshot.cameras};
