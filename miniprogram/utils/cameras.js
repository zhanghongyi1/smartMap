const {readCameras, refreshCameras} = require('./camera-updates');
// Confirmed local direction corrections win over stale cache and feed tags.
// Match by ID, never by intersection name. Keep all other feed fields.
const correctedDirections = new Set([
  'SDNhb79TAl5AixB1YaE4v5FWfuULknMyyQgLtipdwb9XuOcb', // 育知东路与黄土村路交叉口北侧
]);
let bundled, pending, updating, snapshot;

function mergeCameras(updates) {
  if (!updates?.length) return bundled;
  const byId = new Map(bundled.map(point => [point.id, point]));
  for (const point of updates) {
    const local = correctedDirections.has(point.id) && byId.get(point.id);
    byId.set(point.id, local ? {...point,tags:local.tags} : point);
  }
  return Array.from(byId.values());
}

function loadCameras() {
  if (updating) return updating.then(() => snapshot, () => loadCameras());
  if (snapshot) return Promise.resolve(snapshot);
  if (!pending) {
    pending = Promise.resolve().then(() => require.async('../point-data/cameras.js'))
      .then(data => {
        if (!Array.isArray(data) || !data.length) throw Error('点位数据为空');
        bundled = data;
        snapshot = mergeCameras(readCameras());
        return snapshot;
      }).catch(() => {
        bundled = null;
        throw Error('点位分包加载失败，请检查网络后重试。');
      }).finally(() => {pending = null;});
  }
  return pending;
}

function updateCameras() {
  if (!updating) {
    updating = loadCameras().then(() => refreshCameras()).then(({cameras, total, outside, duplicates}) => {
      snapshot = mergeCameras(cameras);
      return {total, outside, duplicates, count:cameras.length};
    }).finally(() => {updating = null;});
  }
  return updating;
}

module.exports = {loadCameras, updateCameras};
