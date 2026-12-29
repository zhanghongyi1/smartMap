const {parseCoordinates, coordinateKey} = require('../../utils/place-search');
const {verifyCameras, verifiedRoutes} = require('../../utils/route-validation');
const {loadCameras} = require('../../utils/cameras');
const {call} = require('../../utils/permissions');

const storageKey = 'smartmap.favorites';
const routeKey = points => points.map(coordinateKey).join('→');
const path = file => wx.env.USER_DATA_PATH + '/' + file;
const validFile = file => /^smartmap-route-\d+-\d+\.json$/.test(file);

function loadFavorites() {
  const saved = wx.getStorageSync?.(storageKey);
  if (!Array.isArray(saved)) return [];
  const keys = new Set();
  const result = [];
  for (const item of saved) {
    const pair = item?.coordinates;
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(v => typeof v === 'string' && parseCoordinates(v))) continue;
    const key = routeKey(pair.map(parseCoordinates));
    if (keys.has(key)) continue;
    keys.add(key);
    result.push({...item, key});
  }
  return result;
}

function removeFile(item) {
  if (!validFile(item?.file)) return;
  try { wx.getFileSystemManager().unlinkSync(path(item.file)); } catch (_) {}
}

function restore(item, cameras) {
  if (!validFile(item.file)) throw Error('常用路线文件无效。');
  const saved = JSON.parse(wx.getFileSystemManager().readFileSync(path(item.file), 'utf8'));
  if (saved.key !== item.key || !saved.verified || !saved.route) throw Error('路线记录无效。');
  const review = verifyCameras(cameras);
  if (saved.route.weightsActive || Object.keys(require('../../utils/road-weights').weightSnapshot()).length) return null;
  if (!saved.route.directedEdges || saved.route.networkRevision !== review.revision || saved.source === 'updated') return null;
  const candidate = {...saved.route, route:saved.route, blockers:[]};
  const alternatives = verifiedRoutes({alternatives:[candidate]}, review);
  if (!alternatives.length) throw Error('该路线未通过当前点位复核，请重新规划。');
  return {alternatives, source:saved.source, fromFavorite:true};
}

module.exports = {
  initializeFavorites() {
    try { this.setData({favorites:loadFavorites(), favoriteError:''}); }
    catch (_) { this.setData({favoriteError:'无法读取常用路线。'}); }
  },
  saveFavorite() {
    if (!this.activeRoute || !this.lastEndpoints || this.data.replanning || !this.data.hasRoute) return;
    const {origin,destination,usingUpdatedRoads} = this.data;
    const coordinates = this.lastEndpoints;
    const key = routeKey(coordinates.map(parseCoordinates));
    const savedAt = Date.now();
    const date = new Date(savedAt);
    const file = 'smartmap-route-' + savedAt + '-' + Math.floor(Math.random()*1e9) + '.json';
    const item = {key, origin, destination, coordinates, savedAt, file,
      date:date.getFullYear() + '年' + (date.getMonth()+1) + '月' + date.getDate() + '日',
      distance:(this.activeRoute.distanceMeters / 1000).toFixed(1)};
    let previous, favorites;
    try {
      const existing = loadFavorites();
      previous = existing.find(entry => entry.key === key);
      favorites = [item, ...existing.filter(entry => entry.key !== key)];
      // Keep large polylines out of both setData and the storage index.
      const payload = {key, verified:true, source:usingUpdatedRoads ? 'updated' : 'bundled', route:this.activeRoute};
      wx.getFileSystemManager().writeFileSync(path(file), JSON.stringify(payload), 'utf8');
      wx.setStorageSync(storageKey, favorites);
    } catch (_) {
      removeFile(item);
      wx.showToast({title:'常用路线保存失败，请重试', icon:'none'});
      return;
    }
    removeFile(previous);
    this.setData({favorites, favoriteError:''});
    this.closeSheet();
    wx.showToast({title:previous ? '已更新常用路线' : '已加入常用路线'});
  },
  async deleteFavorite(event) {
    const key = event.currentTarget.dataset.key;
    const item = this.data.favorites.find(entry => entry.key === key);
    if (!item) return;
    try {
      const {confirm} = await call('showModal',{title:'删除常用路线',content:item.origin + ' → ' + item.destination});
      if (!confirm) return;
      const favorites = this.data.favorites.filter(entry => entry !== item);
      wx.setStorageSync(storageKey, favorites);
      removeFile(item);
      this.setData({favorites, favoriteError:''});
    } catch (_) { this.setData({favoriteError:'常用路线删除失败，请重试。'}); }
  },
  async selectFavorite(event) {
    const item = this.data.favorites[event.currentTarget.dataset.index];
    if (!item || this.data.busy || this.data.navigating) return;
    let saved;
    if (item.file) {
      const token = this.favoriteToken = {};
      try {
        const cameras = await loadCameras();
        if (this.favoriteToken !== token || this.unloaded || this.data.favorites[event.currentTarget.dataset.index] !== item) return;
        saved = restore(item, cameras);
      }
      catch (error) {
        this.setData({favoriteError:error.message || '读取失败，请重新规划该路线。'});
        return;
      }
    }
    const [start,end] = item.coordinates.map(parseCoordinates);
    this.setEndpoint('origin', item.origin, start);
    this.setEndpoint('destination', item.destination, end);
    this.closeSheet();
    // Replan missing paths and paths whose graph or exclusions may have changed.
    if (!saved) return this.plan();
    this.departure = {...start,name:item.origin};
    this.tripDestination = {...end,name:item.destination};
    this.plannedLiveOrigin = start;
    this.returnTrip = false;
    this.applyRoute(saved, ...item.coordinates);
  },
};
