const {call} = require('./permissions');
const {verifyCameras} = require('./route-validation');
const url = 'https://api.cardududu.com/v3/maps';
const cachePath = () => wx.env.USER_DATA_PATH + '/cardududu-cameras.json';
const inRegion = p => p.longitude >= 115 && p.longitude <= 118 && p.latitude >= 39 && p.latitude <= 42;

function decodeCameras(response) {
  if (response?.code !== 200 || !Array.isArray(response.data)) throw Error('避让点服务返回异常。');
  const ids = new Set(), cameras = [];
  let outside = 0, duplicates = 0;
  for (const row of response.data) {
    const fields = typeof row === 'string' ? row.split('^') : [];
    const [id, name, tags, sourceCategory, x, y] = fields;
    if (fields.length !== 9 || !id.trim() || !x.trim() || !y.trim()
        || !Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) throw Error('避让点数据格式异常。');
    const point = {id, name, tags, sourceCategory, longitude:116 + Number(x)/1e6, latitude:40 + Number(y)/1e6};
    if (!inRegion(point)) {
      outside++;
      continue;
    }
    if (ids.has(id)) {
      duplicates++;
      continue;
    }
    ids.add(id);
    cameras.push(point);
  }
  if (!cameras.length) throw Error('未获取到有效的北京避让点。');
  verifyCameras(cameras);
  return {cameras, total:response.data.length, outside, duplicates};
}

function readCameras() {
  try {
    const snapshot = JSON.parse(wx.getFileSystemManager().readFileSync(cachePath(), 'utf8'));
    if (snapshot.coordinateSystem !== 'GCJ-02' || !Array.isArray(snapshot.cameras)
        || snapshot.count !== snapshot.cameras.length || !snapshot.cameras.every(inRegion)) return null;
    verifyCameras(snapshot.cameras);
    return snapshot.cameras;
  } catch (_) { return null; }
}

async function refreshCameras() {
  let response;
  try {
    response = await call('request', {url, method:'GET', timeout:25000, dataType:'json'});
  } catch (_) {
    throw Error('避让点下载失败，请检查网络和 request 合法域名配置。');
  }
  if (response.statusCode !== 200) throw Error('避让点服务请求失败。');
  const result = decodeCameras(response.data);
  const {cameras} = result;
  const path = cachePath(), temp = path + '.tmp';
  const fs = wx.getFileSystemManager();
  try {
    fs.writeFileSync(temp, JSON.stringify({coordinateSystem:'GCJ-02', count:cameras.length, cameras}), 'utf8');
    fs.renameSync(temp, path);
  } catch (_) {
    try { fs.unlinkSync(temp); } catch (_) {}
    throw Error('保存避让点失败，请检查存储空间。');
  }
  return result;
}
module.exports = {readCameras, refreshCameras};
