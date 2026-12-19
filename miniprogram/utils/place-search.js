const {withUnpackDirectory} = require('./unpack-directory');
// Named GCJ-02 anchors used by the local planner.
const places = [
  ['窦店服务区', 116.08072369518449, 39.62902784473903],
  ['联想全球总部', 116.272825, 40.047479],
  ['联想全球总部东区', 116.274666, 40.047574],
  ['龙跃苑四区', 116.347597, 40.073371],
  ['龙跃苑三区', 116.352470, 40.073428],
];
const normalize = value => value.normalize('NFKC').trim()
  .replace(/(^|[^0-9])([1-9])区/g, (_,prefix,digit) => prefix + '零一二三四五六七八九'[digit] + '区').replace(/^北京(?:市)?(?=.{2})/, '').replace(/[\s·－–—-]+/g, '').toLowerCase();
// Only fold qualifiers immediately before 检查站. Keep directional names distinct.
function stationKey(key) {
  if (!key.endsWith('检查站')) return '';
  const stem = key.replace(/(?:公安|综合)*检查站$/, '')
    .replace(/^(?:东城|西城|朝阳|海淀|丰台|石景山|门头沟|房山|通州|顺义|昌平|大兴|怀柔|平谷|密云|延庆)区/, '');
  return stem.length >= 2 ? stem : '';
}

function stationMatch(stem, key) {
  if (!stem) return false;
  const other = stationKey(key);
  if (!other) return false;
  const longer = stem.length > other.length ? stem : other;
  const shorter = stem.length > other.length ? other : stem;
  return longer === shorter || (longer.endsWith(shorter)
    && /(?:高速公路|高速|国道|省道)$/.test(longer.slice(0, -shorter.length)));
}

const stationPlaces = require('./checkpoints').map(([id,name,longitude,latitude]) =>
  ({id:'station-'+id, name, longitude, latitude, kind:'检查站', key:normalize(name)}));

const namedPlaces = places.map(([name, longitude, latitude], id) =>
  ({id, name, longitude, latitude, kind:'地点', key:normalize(name)}));
let roadIndex;
let placeIndex;
async function unpackPlaces() {
  const data = await require.async('../search-data/places.js');
  const dirPath = wx.env.USER_DATA_PATH + '/smartmap-place-index';
  const filePath = dirPath + '/places.zip';
  return withUnpackDirectory(dirPath, async run => {
    await run('writeFile',{filePath,data,encoding:'base64'});
    await run('unzip',{zipFilePath:filePath,targetPath:dirPath});
    const file = await run('readFile',{filePath:dirPath+'/places.json',encoding:'utf8'});
    const rows = JSON.parse(file.data);
    // Keep a compact array in memory. Materialize result objects only for matches.
    for (const row of rows) {
      row.push(normalize(row[0]),normalize(row[4]));
    }
    return rows;
  });
}

function loadPlaces() {
  if (typeof wx === 'undefined' || !wx.getFileSystemManager) return [];
  if (!placeIndex) placeIndex = unpackPlaces().catch(error => {
    placeIndex = null;
    throw error;
  });
  return placeIndex;
}


function loadRoadIndex() {
  if (!roadIndex) {
    roadIndex = require.async('../search-data/road-search-index.js').then(roads =>
      roads.map(([name, longitude, latitude, kind = '道路参考点', address = ''], index) => ({
        id:index + namedPlaces.length, name, longitude, latitude,
        kind, address, key:normalize(name), addressKey:normalize(address),
      }))
    ).catch(() => {
      roadIndex = null;
      throw Error('道路索引加载失败，请检查网络后重试。');
    });
  }
  return roadIndex;
}

function parseCoordinates(value) {
  const parts = value.trim().replace(/[，、]/g, ',').split(',');
  if (parts.length !== 2 || !parts.every(part => /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(part.trim()))) return null;
  const [longitude, latitude] = parts.map(Number);
  if (Math.abs(longitude) > 180 || Math.abs(latitude) > 85) return null;
  return {longitude, latitude};
}

async function searchPlaces(value) {
  const query = normalize(value);
  if (!query || parseCoordinates(value)) return [];
  const station = stationKey(query);
  const groups = [[],[],[],[],[]];
  const tokens = value.trim().split(/\s+/).map(normalize).filter(Boolean);
  function rank(key, address = '') {
    if (key === query) return 0;
    if (stationMatch(station, key)) return 1;
    if (key.startsWith(query)) return 1;
    if (key.includes(query)) return 2;
    if (address.includes(query)) return 3;
    if (tokens.length > 1 && tokens.every(t => key.includes(t) || address.includes(t))) return 4;
    return -1;
  }
  function addMatch(entry) {
    const group = rank(entry.key,entry.addressKey);
    if (group >= 0) groups[group].push(entry);
  }
  namedPlaces.forEach(addMatch);
  stationPlaces.forEach(addMatch);
  const [roads,places] = await Promise.allSettled([Promise.resolve().then(loadRoadIndex),loadPlaces()]);
  if (places.status === 'fulfilled') {
    places.value.forEach(([name,x,y,kind,address,key,addressKey],i) => {
      const group = rank(key,addressKey);
      if (group < 0) return;
      groups[group].push({id:'poi-'+i, name, longitude:x/1e5, latitude:y/1e5, kind, address, key, addressKey});
    });
  }
  if (roads.status === 'fulfilled') roads.value.forEach(addMatch);
  const matches = uniqueStationResults(groups.flat(), station);
  if (!matches.length && roads.status === 'rejected') throw Error('道路索引加载失败，请检查网络后重试。');
  if (!matches.length && places.status === 'rejected') throw Error('地点索引加载失败，请检查网络和存储空间后重试。');
  return matches;
}

function coordinateKey({latitude, longitude}) {
  return `${latitude.toFixed(5)},${longitude.toFixed(5)}`;
}

function uniquePlaces(places, coordinatesOnly = false) {
  if (!Array.isArray(places)) return [];
  const ids = new Set(), coordinates = new Set(), labels = new Set();
  return places.filter(place => {
    if (!place || typeof place.name !== 'string' || !place.name.trim()
        || !Number.isFinite(place.latitude) || Math.abs(place.latitude) > 85
        || !Number.isFinite(place.longitude) || Math.abs(place.longitude) > 180) return false;
    const key = coordinateKey(place);
    const id = coordinatesOnly ? undefined : place.id;
    const label = !coordinatesOnly && place.address && !place.address.startsWith('近') && JSON.stringify([place.name.replace(/\s/g,''), place.address.replace(/\s/g,'')]);
    if ((id != null && ids.has(id)) || coordinates.has(key) || (label && labels.has(label))) return false;
    if (id != null) ids.add(id);
    coordinates.add(key);
    if (label) labels.add(label);
    return true;
  });
}

function uniqueStationResults(places, station) {
  const results = uniquePlaces(places);
  if (!station) return results;
  // The POI index and map layer may label separate gates of the same facility.
  const accepted = [];
  return results.filter(place => {
    const key = normalize(place.name);
    if (!stationMatch(station, key)) return true;
    if (accepted.some(other => stationMatch(stationKey(key), other.key)
      && Math.hypot((place.latitude-other.latitude)*111195, (place.longitude-other.longitude)*85000) < 350)) return false;
    accepted.push({...place,key});
    return true;
  });
}

function searchHistory(recent, value) {
  const keyword = value.normalize('NFKC').trim().toLowerCase();
  const station = stationKey(normalize(value));
  return recent.filter(place => place.name.normalize('NFKC').toLowerCase().includes(keyword)
    || (station && stationMatch(station, normalize(place.name))));
}

function createSuggestionSearch({local = searchPlaces, remote, now = Date.now,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms))} = {}) {
  const cache = new Map();
  let requestAt = -Infinity;
  return async (value, isCurrent, retry = false) => {
    const key = value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!retry && cache.has(key)) return cache.get(key);
    if (!retry) await wait(350);
    if (!isCurrent()) return null;
    let remoteFailed = false;
    if (remote) {
      const delay = requestAt + 800 - now();
      if (delay > 0) await wait(delay);
      if (!isCurrent()) return null;
      requestAt = now();
      try {
        const station = stationKey(normalize(value));
        const candidates = uniqueStationResults(await remote(value), station);
        let includedLocal = false;
        if (station) {
          const score = place => stationMatch(station, normalize(place.name)) ? 1 : 0;
          candidates.sort((a,b) => score(b) - score(a));
          if (candidates.length && !score(candidates[0])) {
            const fallback = stationPlaces.filter(place => stationMatch(station, place.key));
            includedLocal = fallback.length > 0;
            candidates.unshift(...fallback);
          }
        }
        const online = (includedLocal ? uniquePlaces(candidates) : candidates).slice(0,8)
          .map(place => ({...place, id:place.id ?? coordinateKey(place)}));
        if (!isCurrent()) return null;
        if (online.length) {
          const result = {places:online, remoteFailed:false, ...(includedLocal ? {local:true} : {})};
          if (cache.size >= 20) cache.delete(cache.keys().next().value);
          cache.set(key, result);
          return result;
        }
      } catch (_) {
        remoteFailed = true;
      }
    }
    if (!isCurrent()) return null;
    let places;
    try {
      places = await local(value);
    } catch (error) {
      if (!remote) throw error;
      places = [];
    }
    if (!isCurrent()) return null;
    const result = {places, remoteFailed, local:true};
    if (places.length && !remote) {
      if (cache.size >= 20) cache.delete(cache.keys().next().value);
      cache.set(key, result);
    }
    return result;
  };
}

async function resolvePlace(value, resolveAddress) {
  const coordinates = parseCoordinates(value);
  if (coordinates) return coordinates;
  const name = normalize(value);
  if (!name) throw Error('请输入地点名、道路名或 GCJ-02 经纬度。');
  const anchor = namedPlaces.find(entry => entry.key === name);
  if (anchor) return anchor;
  if (resolveAddress) {
    const place = await resolveAddress(value);
    if (place) return place;
  }
  const results = await searchPlaces(value);
  const exact = results.filter(entry => entry.key === name || entry.addressKey === name);
  if (exact.length === 1) return exact[0];
  if (results.length) throw Error('请选择一个搜索结果，确认具体位置。');
  throw Error('本地未找到该地点，请补充道路门牌或输入 GCJ-02 经纬度。');
}

module.exports = {parseCoordinates, searchPlaces, resolvePlace, uniquePlaces, coordinateKey, searchHistory, createSuggestionSearch};
