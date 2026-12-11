// Named GCJ-02 anchors used by the local planner.
const places = [
  ['窦店服务区', 116.08072369518449, 39.62902784473903],
  ['联想全球总部', 116.272825, 40.047479],
  ['联想全球总部东区', 116.274666, 40.047574],
  ['龙跃苑四区', 116.347597, 40.073371],
  ['龙跃苑三区', 116.352470, 40.073428],
];
const normalize = value => value.normalize('NFKC').trim().replace(/^北京(?:市)?(?=.{2})/, '').replace(/[\s·－–—-]+/g, '').toLowerCase();
const namedPlaces = places.map(([name, longitude, latitude], id) =>
  ({id, name, longitude, latitude, kind:'地点', key:normalize(name)}));
let roadIndex;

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
  const exact = [], prefix = [], partial = [];
  for (const entry of [...namedPlaces, ...await loadRoadIndex()]) {
    if (entry.key === query || entry.addressKey === query) exact.push(entry);
    else if (entry.key.startsWith(query) || entry.addressKey?.startsWith(query)) prefix.push(entry);
    else if (entry.key.includes(query) || entry.addressKey?.includes(query)) partial.push(entry);
  }
  return uniquePlaces([...exact, ...prefix, ...partial]).slice(0, 8);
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
    const label = !coordinatesOnly && place.address && JSON.stringify([normalize(place.name), normalize(place.address)]);
    if ((id != null && ids.has(id)) || coordinates.has(key) || (label && labels.has(label))) return false;
    if (id != null) ids.add(id);
    coordinates.add(key);
    if (label) labels.add(label);
    return true;
  });
}

function searchHistory(recent, value) {
  const keyword = normalize(value);
  return recent.filter(place => !keyword || normalize(place.name).includes(keyword)
    || (place.address && normalize(place.address).includes(keyword)));
}

function createSuggestionSearch({local = searchPlaces, remote, now = Date.now,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms))} = {}) {
  const cache = new Map();
  let requestAt = -Infinity;
  return async (value, isCurrent, retry = false) => {
    const key = value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!retry && cache.has(key)) return cache.get(key);
    await wait(350);
    if (!isCurrent()) return null;
    let remoteFailed = false;
    if (remote) {
      const delay = requestAt + 800 - now();
      if (delay > 0) await wait(delay);
      if (!isCurrent()) return null;
      requestAt = now();
      try {
        const places = uniquePlaces(await remote(value)).slice(0, 8)
          .map(place => ({...place, id:place.id ?? coordinateKey(place)}));
        if (places.length) {
          if (!isCurrent()) return null;
          if (cache.size >= 20) cache.delete(cache.keys().next().value);
          const result = {places, remoteFailed:false};
          cache.set(key, result);
          return result;
        }
      } catch (_) {
        remoteFailed = true;
      }
    }
    if (!isCurrent()) return null;
    const places = await local(value);
    const result = {places, remoteFailed};
    if (!remoteFailed && places.length && isCurrent()) {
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
  let results = [];
  try {
    results = await searchPlaces(value);
  } catch (error) {
    if (!resolveAddress) throw error;
    const place = await resolveAddress(value);
    if (place) return place;
    throw error;
  }
  const exact = results.filter(entry => entry.key === name || entry.addressKey === name);
  if (exact.length === 1) return exact[0];
  if (resolveAddress && exact.length === 0) {
    const place = await resolveAddress(value);
    if (place) return place;
  }
  if (results.length) throw Error('请选择一个搜索结果，确认具体位置。');
  throw Error('本地未找到该地点，请换个关键词、地图选点或输入 GCJ-02 经纬度。');
}

module.exports = {parseCoordinates, searchPlaces, resolvePlace, uniquePlaces, coordinateKey, searchHistory, createSuggestionSearch};
