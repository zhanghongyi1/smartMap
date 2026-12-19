const {readCameras, refreshCameras} = require('./camera-updates');
let bundled, pending, updating;
let snapshot = [];

function activate(updates) {
  let cameras = bundled;
  if (updates?.length) {
    const byId = new Map(bundled.map(point => [point.id, point]));
    for (const point of updates) byId.set(point.id, point);
    cameras = Array.from(byId.values());
  }
  snapshot = cameras;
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

module.exports = {loadCameras:loadSnapshot, updateCameras, loadedCameras:() => snapshot};
