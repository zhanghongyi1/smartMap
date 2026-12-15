// Route overlays are built only after planning or restoring a verified route.
let points = [];
let pending;
function loadCameras() {
  if (!pending) {
    pending = Promise.resolve().then(() => require.async('../point-data/cameras.js'))
      .then(data => {
        if (!Array.isArray(data) || !data.length) throw Error('点位数据为空');
        points = data;
        return points;
      }).catch(() => {
        pending = null;
        throw Error('点位分包加载失败，请检查网络后重试。');
      });
  }
  return pending;
}
module.exports = {loadCameras, loadedCameras:() => points};
