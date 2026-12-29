const {call} = require('./permissions');

const bundledDate = Date.parse(require('./road-manifest').latestOSMBase);
const coverageKey = 'smartmap.roadCoverage';

const providers = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.nextgis.com/api/interpreter',
];
const cachePath = () => wx.env.USER_DATA_PATH + '/downloaded-road-network.json';

function roadBounds(a, b) {
  const west = Math.min(a.longitude,b.longitude) - .018;
  const south = Math.min(a.latitude,b.latitude) - .018;
  const east = Math.max(a.longitude,b.longitude) + .018;
  const north = Math.max(a.latitude,b.latitude) + .018;
  const bounds = [west,south,east,north];
  if (!bounds.every(Number.isFinite) || west < -180 || east > 180 || south < -85 || north > 85
      || east-west > .18 || north-south > .18) throw Error('更新区域过大，请选择距离更近的起终点。');
  return bounds;
}

function validateNetwork(network) {
  const {bounds,elements,remark} = network;
  if (remark != null || !Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
      || bounds[0] >= bounds[2] || bounds[1] >= bounds[3] || !Array.isArray(elements)) throw Error('路网数据不完整');
  const nodes = new Set(), roads = [];
  for (const item of elements) {
    if (!Number.isSafeInteger(item?.id)) throw Error('路网编号无效');
    if (item.type === 'node') {
      if (!Number.isFinite(item.lon) || !Number.isFinite(item.lat)
          || Math.abs(item.lon)>180 || Math.abs(item.lat)>90) throw Error('路网坐标无效');
      nodes.add(item.id);
    } else if (item.type === 'way' && item.tags?.highway) roads.push(item);
    else if (item.type === 'relation' && !Array.isArray(item.members)) throw Error('路网关系无效');
  }
  if (!roads.length || roads.some(way => !Array.isArray(way.nodes) || way.nodes.length < 2
      || !way.nodes.every(id => nodes.has(id)))) throw Error('路网缺少道路或节点');
  return roads.length;
}

function modifiedTime(fs) {
  const value = fs.statSync?.(cachePath())?.lastModifiedTime;
  return value < 1e12 ? value * 1000 : value;
}

function current(network, fs) {
  // Prefer the source timestamp. Legacy downloads only carry a file date.
  const stamp = network.latestOSMBase != null ? Date.parse(network.latestOSMBase)
    : network.downloadedAt ?? modifiedTime(fs);
  return Number.isFinite(stamp) && stamp > bundledDate;
}

function rememberCoverage(fs, {bounds, latestOSMBase, downloadedAt}) {
  try {
    wx.setStorageSync?.(coverageKey, {bounds, latestOSMBase, downloadedAt, modified:modifiedTime(fs)});
  } catch (_) { /* The validated file is sufficient if storage is full. */ }
}

function readCoverage() {
  try {
    const fs = wx.getFileSystemManager();
    const modified = modifiedTime(fs);
    if (!Number.isFinite(modified)) return null;
    const info = wx.getStorageSync?.(coverageKey);
    if (info?.modified === modified) return current(info, fs) ? info.bounds : null;
    // Upgrade existing downloads once. Never parse a large road file on
    // every launch just to draw the coverage rectangle.
    const network = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
    if (!current(network, fs)) return null;
    validateNetwork(network);
    rememberCoverage(fs, network);
    return network.bounds;
  } catch (_) { return null; }
}

function readNetwork(origin, destination) {
  try {
    const fs = wx.getFileSystemManager();
    if (!fs.readFileSync) return null;
    const network = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
    if (!current(network, fs)) return null;
    const [w,s,e,n] = network.bounds;
    if (![origin,destination].every(p => p.longitude >= w+.008 && p.longitude <= e-.008
        && p.latitude >= s+.008 && p.latitude <= n-.008)) return null;
    validateNetwork(network);
    return network.elements;
  } catch (_) { return null; }
}

async function updateRoads(bounds) {
  const [w,s,e,n] = bounds;
  const bbox = [s,w,n,e].map(v => v.toFixed(6)).join(',');
  const query = `[out:json][timeout:40];
way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$"](${bbox})->.roads;
rel(bw.roads)["type"~"^restriction"]->.restrictions;
(.roads; .restrictions;); (._; >>;); out body qt;`;
  let payload, count, snapshot, stale = false;
  for (const url of providers) {
    try {
      const response = await call('request',{url, data:{data:query}, timeout:55000, responseType:'text', dataType:'text'});
      if (response.statusCode !== 200 || typeof response.data !== 'string' || response.data.length > 30000000) continue;
      const {remark,elements,osm3s} = JSON.parse(response.data);
      const latestOSMBase = osm3s?.timestamp_osm_base;
      snapshot = {bounds, latestOSMBase, downloadedAt:Date.now()};
      if (latestOSMBase != null && (typeof latestOSMBase !== 'string' || !current(snapshot))) { stale = true; continue; }
      count = validateNetwork({bounds,remark,elements});
      payload = JSON.stringify({...snapshot,elements});
      if (payload.length <= 30000000) break;
      payload = null;
    } catch (_) { /* Try the second provider without touching the current cache. */ }
  }
  if (!payload && stale) throw Error('下载路网时间无效或未比内置路网更新，已保留原数据。');
  if (!payload) throw Error('路网下载失败或数据不完整，请检查网络、合法域名或缩小范围。');
  const fs = wx.getFileSystemManager();
  const path = cachePath(), temp = path + '.tmp';
  try {
    fs.writeFileSync(temp,payload,'utf8');
    fs.renameSync(temp,path);
  } catch (_) {
    try { fs.unlinkSync(temp); } catch (_) {}
    throw Error('路网保存失败，已保留原数据，请检查存储空间。');
  }
  rememberCoverage(fs,snapshot);
  return count;
}

module.exports = {roadBounds, readCoverage, readNetwork, updateRoads};
