const { call, locationPermission } = require('../../utils/permissions');
const { createNavigation, createSimulation } = require('../../utils/navigation');
const { createRouteReplay } = require('../../engine/route-planner');
const cameras = require('../../utils/cameras');
const { planRoute } = require('../../utils/local-planner');
const { parseCoordinates, searchPlaces, resolvePlace } = require('../../utils/place-search');
function previewMarkers(route, bounds) {
  const {south, north, west, east} = bounds;
  const replay = createRouteReplay(route.coordinates);
  const cameraMarkers = cameras.filter(point =>
    point.latitude >= south && point.latitude <= north && point.longitude >= west && point.longitude <= east
  ).slice(0, 180).map(({latitude, longitude}, index) => ({
    id:100 + index, latitude, longitude, iconPath:'/assets/map-camera.png', width:19, height:19,
    anchor:{x:0.5, y:0.5}, zIndex:1,
  }));
  const signals = (route.trafficSignals || []).map(distance => ({distance, icon:'signal'}));
  const turns = route.turns.map(({distance, direction}) => ({
    distance,
    icon:direction.includes('左') ? 'left' : direction.includes('右') ? 'right' : 'straight',
  }));
  const junctions = (route.junctions || []).filter(item => item.connection || item.fork)
    .map(({distance}) => ({distance, icon:'junction'}));
  const guidance = [...signals, ...turns, ...junctions].map(({distance, icon}, index) => ({
    id:1000 + index, ...replay.pointAt(distance), iconPath:`/assets/map-${icon}.png`,
    width:25, height:25, anchor:{x:0.5, y:0.5}, zIndex:2,
  }));
  return [...cameraMarkers, ...guidance];
}

Page({
  data: { origin:'联想全球总部', destination:'', suggestions:[], searchHint:'', latitude:40.047479, longitude:116.272825, polylines:[], markers:[], busy:false, hasRoute:false, navigating:false, mode:'', starting:false, voice:true, status:'', routeOptions:[], recent:[], favorites:[], query:'', sheet:'', topInset:20, barHeight:44, traffic:true },
  onLoad() {
    this.visible=true;
    const menu = wx.getMenuButtonBoundingClientRect?.();
    const topInset = wx.getWindowInfo?.().statusBarHeight || 20;
    this.setData({
      topInset, barHeight:menu ? menu.height + 2 * Math.max(0, menu.top - topInset) : 44,
      voice:wx.getStorageSync?.('smartmap.voice') !== false,
      recent:wx.getStorageSync?.('smartmap.recent') || [],
      favorites:wx.getStorageSync?.('smartmap.favorites') || [],
    });
    this.audio=wx.createInnerAudioContext();
    this.audio.obeyMuteSwitch=true;
    this.audio.onError(()=>this.setData({status:'音频播放失败，请查看文字引导并检查音量。'}));
    this.locationListener=fix=>{
      if (this.data.mode !== 'live' || !this.navigate) return;
      const cue = this.navigate(fix);
      if (!cue) return;
      this.updateNavigation(fix, cue);
    };
  },
  openSearch(event) {
    const field = event.currentTarget.dataset.field;
    this.clearSuggestions();
    this.setData({sheet:field, query:'', addressSearchError:'', focusSearch:!event.currentTarget.dataset.history});
  },
  closeSheet() {
    const restorePreview = this.data.hasRoute && !this.data.navigating;
    this.clearSuggestions();
    this.setData({sheet:'', focusSearch:false}, () => {
      if (restorePreview) this.fitRoute();
    });
  },
  input(event) {
    const query = event.detail.value;
    this.setData({query});
    this.showSuggestions(query);
  },
  searchEndpoint() {
    const {sheet, query} = this.data;
    const point = parseCoordinates(query);
    if (!point) return this.showSuggestions(query);
    this.setEndpoint(sheet, query, point);
    this.closeSheet();
  },
  swapEndpoints() {
    const {origin, destination} = this.data;
    const points = {...this.selectedEndpoints};
    this.setEndpoint('origin', destination, points.destination);
    this.setEndpoint('destination', origin, points.origin);
  },
  pickOnMap(event) {
    if (this.data.busy || this.data.hasRoute || this.data.sheet) return;
    const {latitude, longitude} = event.detail;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
    wx.showActionSheet({itemList:['设为起点','设为终点'], success:({tapIndex}) => {
      this.setEndpoint(tapIndex === 0 ? 'origin' : 'destination',
        `${longitude.toFixed(6)},${latitude.toFixed(6)}`, {latitude, longitude});
    }});
  },
  selectRecent(event) {
    const place = this.data.recent[event.currentTarget.dataset.index];
    if (place) this.applyPlace(place);
  },
  applyPlace(place, field = this.data.sheet) {
    this.setEndpoint(field, place.name, place);
    this.closeSheet();
    if (field === 'destination' && this.data.origin) this.plan();
  },
  rememberDestination(point) {
    const place = {name:this.data.destination, longitude:point.longitude, latitude:point.latitude,
      address:point.address || '', kind:point.kind || ''};
    const key = `${place.longitude},${place.latitude}`;
    const recent = [{...place, key}, ...this.data.recent.filter(item => item.key !== key)].slice(0, 50);
    try {
      wx.setStorageSync('smartmap.recent', recent);
    } catch (error) {
      this.setData({storageStatus:'无法保存最近目的地。'});
    }
    this.setData({recent});
  },
  saveFavorite() {
    if (!this.lastEndpoints) return;
    const {origin, destination} = this.data;
    const key = this.lastEndpoints.join('→');
    const favorites = [{key, origin, destination, coordinates:this.lastEndpoints},
      ...this.data.favorites.filter(item => item.key !== key)].slice(0, 50);
    try {
      wx.setStorageSync('smartmap.favorites', favorites);
    } catch (error) {
      wx.showToast({title:'无法保存常用路线', icon:'none'});
      return;
    }
    this.setData({favorites});
    this.closeSheet();
    wx.showToast({title:'已加入常用路线'});
  },
  selectFavorite(event) {
    const favorite = this.data.favorites[event.currentTarget.dataset.index];
    if (!favorite) return;
    this.setEndpoint('origin', favorite.origin, parseCoordinates(favorite.coordinates[0]));
    this.setEndpoint('destination', favorite.destination, parseCoordinates(favorite.coordinates[1]));
    this.closeSheet();
    this.plan();
  },
  openSheet(event) {
    this.setData({sheet:event.currentTarget.dataset.sheet});
  },
  backToPlanning() {
    this.stop();
    this.resetRoute({status:'', zoom:16});
  },
  toggleTraffic() {
    this.setData({traffic:!this.data.traffic});
  },
  fitRoute() {
    if (!this.route) return;
    wx.createMapContext('routeMap',this).includePoints({points:this.route.coordinates,padding:[42,30,42,30]});
  },
  async showSuggestions(value) {
    if (!value.trim()) {
      this.clearSuggestions();
      return;
    }
    const token = this.searchToken = {};
    const coordinates = parseCoordinates(value);
    if (coordinates) {
      this.setData({suggestions:[], searchHint:'坐标已识别，可直接规划。'});
      return;
    }
    this.setData({suggestions:[], searchHint:'正在搜索…'});
    try {
      const suggestions = await searchPlaces(value);
      if (this.searchToken !== token) return;
      this.setData({
        suggestions,
        searchHint:suggestions.length ? '' : '本地未找到匹配结果，可用地图搜索门牌或入口。',
      });
    } catch (error) {
      if (this.searchToken === token) this.setData({searchHint:error.message});
    }
  },
  clearSuggestions() {
    this.searchToken = null;
    this.setData({suggestions:[], searchHint:''});
  },
  selectSuggestion(event) {
    if (this.data.busy || this.data.navigating || this.starting) return;
    const {sheet, suggestions} = this.data;
    if (sheet !== 'origin' && sheet !== 'destination') return;
    const result = suggestions[Number(event.currentTarget.dataset.index)];
    if (result) this.applyPlace(result);
  },
  setEndpoint(field, value, point = null) {
    this.selectedEndpoints ??= {};
    const previous = this.selectedEndpoints[field];
    if (this.data[field] === value && previous === point) return;
    this.selectedEndpoints[field] = point;
    this.resetRoute({[field]:value, status:'起终点已更新，请规划路线。'});
  },
  resetRoute(data) {
    this.route = null;
    this.routeAlternatives = null;
    this.routeMarkers = [];
    this.setData({hasRoute:false, routeOptions:[], laneText:'', polylines:[], markers:[], ...data});
  },
  error(e) { this.setData({navigationFeedback:true, status:e.message || e.errMsg || '操作失败，请检查权限或网络后重试。'}); },
  async locate() {
    if(this.data.busy || this.data.navigating || this.starting) return;
    try { await locationPermission(); if(!this.visible) return; const p=await call('getLocation',{type:'gcj02'}); if(!this.visible) return; this.setEndpoint('origin', '当前位置', p); this.clearSuggestions(); this.setData({latitude:p.latitude,longitude:p.longitude, markers:[{id:3, latitude:p.latitude, longitude:p.longitude, iconPath:'/assets/route-position.png', width:18, height:18, anchor:{x:0.5,y:0.5}}]}); }
    catch(e) { this.error(e); }
  },
  async choosePlaceFromSearch(event) {
    if (this.data.busy || this.data.navigating || this.starting || this.choosingAddress) return;
    const field = event.currentTarget.dataset.field;
    if (!['origin', 'destination'].includes(field)) return;
    this.choosingAddress = true;
    this.setData({addressSearchError:''});
    try {
      await locationPermission();
      if (!this.visible || this.data.sheet !== field) return;
      const place = await call('chooseLocation');
      if (!this.visible || this.data.sheet !== field) return;
      const {latitude, longitude, address} = place;
      this.applyPlace({
        name:place.name || address || `${longitude},${latitude}`,
        address, latitude, longitude,
      }, field);
    } catch (error) {
      const message = error.message || error.errMsg || '地图地点搜索失败，请重试。';
      if (!/cancel/i.test(message) && this.data.sheet === field) {
        this.setData({addressSearchError:message});
      }
    } finally {
      this.choosingAddress = false;
    }
  },
  async plan() {
    if(this.data.busy || this.starting || !this.data.origin || !this.data.destination) return;
    this.setData({busy:true, status:'正在解析起终点…'});
    try {
      const resolveEndpoint = field => this.selectedEndpoints?.[field] || resolvePlace(this.data[field]);
      const endpoints = await Promise.all([resolveEndpoint('origin'), resolveEndpoint('destination')]);
      const [origin, destination] = endpoints.map(point => `${point.longitude},${point.latitude}`);
      if (!this.visible) return;
      this.clearSuggestions();
      this.stop();
      this.resetRoute({status:'正在使用当前分支路网规划并复核点位…'});
      const route=await planRoute({origin, destination}, progress=>{
        if(this.visible) this.setData({status:`小程序本地规划中，已加载 ${progress.tiles || 0} 个路网瓦片…`});
      });
      if(!this.visible) return;
      if(!Array.isArray(route.coordinates) || route.coordinates.length<2) throw Error('路线数据不完整');
      this.lastEndpoints = [origin, destination];
      this.rememberDestination(endpoints[1]);
      this.routeAlternatives = route.alternatives;
      this.setData({routeOptions:route.alternatives.map(option =>
        `约 ${Math.max(1, Math.round(option.durationSeconds / 60))} 分钟 · ${(option.distanceMeters / 1000).toFixed(1)} 公里`)});
      this.showRoute(0);
    } catch(e) {this.error(e);} finally {this.setData({busy:false});}
  },
  selectRoute(event) {
    if (!this.data.hasRoute || this.data.busy || this.data.navigating || this.data.starting) return;
    this.showRoute(Number(event.currentTarget.dataset.index));
  },
  showRoute(index) {
    const route = this.routeAlternatives[index];
    if (!route) return;
    this.setData({selectedRoute:index, navigationFeedback:false, laneText:''});
    this.route=route;
    const points=route.coordinates;
    const bounds = points.reduce((box, point) => ({
      south:Math.min(box.south, point.latitude), north:Math.max(box.north, point.latitude),
      west:Math.min(box.west, point.longitude), east:Math.max(box.east, point.longitude),
    }), {south:90, north:-90, west:180, east:-180});
    bounds.south -= 0.004;
    bounds.north += 0.004;
    bounds.west -= 0.004;
    bounds.east += 0.004;
    const markerSize = {width:24, height:32, anchor:{x:0.5, y:0.97}, zIndex:3};
    this.routeMarkers = [
      ...previewMarkers(route, bounds),
      {id:1, ...points[0], ...markerSize, iconPath:'/assets/route-start.png', label:{content:'起点'}},
      {id:2, ...points[points.length-1], ...markerSize, iconPath:'/assets/route-end.png', label:{content:'终点'}},
    ];
    this.setData({
      hasRoute:true,
      polylines: [
        ...this.routeAlternatives.filter(item => item !== route).map(item =>
          ({points:item.coordinates, color:'#9cadd3', width:4, borderColor:'#ffffff', borderWidth:1})),
        {points, color:'#36cb97', width:8, borderColor:'#ffffff', borderWidth:2, arrowLine:true},
      ],
      routeTurns:route.turns.map(turn => ({
        distance:Math.round(turn.distance), direction:turn.direction, roadName:turn.roadName || '',
      })),
      markers: this.routeMarkers,
      status: `路线约 ${(route.distanceMeters/1000).toFixed(1)} 公里，已完成本地点位复核。`,
    });
    wx.nextTick(() => this.fitRoute());
  },
  startSimulation() {
    if (this.starting || this.data.busy || this.data.navigating || !this.route || !this.visible) return;
    const sample = createSimulation(this.route);
    const startedAt = Date.now();
    this.setData({mode:'simulation', navigating:true, navigationFeedback:false, zoom:17});
    const tick = () => {
      if (this.data.mode !== 'simulation') return;
      const frame = sample(Date.now() - startedAt);
      this.updateNavigation(frame.position, frame);
    };
    this.speak('start');
    this.simulationTimer = setInterval(tick, 250);
    tick();
  },
  async start() {
    if (this.starting || this.data.busy || this.data.navigating || !this.route || !this.visible) return;
    this.starting = true;
    this.setData({starting:true, navigationFeedback:false, status:'正在开启前台定位…'});
    const token = this.startToken = {};
    try {
      await locationPermission();
      if (this.startToken !== token) return;
      this.navigate = createNavigation(this.route);
      wx.onLocationChange(this.locationListener);
      this.locationRequested = true;
      await call('startLocationUpdate', {type:'gcj02'});
      if (this.startToken !== token) {
        wx.stopLocationUpdate({});
        return;
      }
      this.setData({mode:'live', navigating:true, zoom:17, status:'真实导航 · 等待可靠定位…'});
      this.speak('start');
    } catch (error) {
      if (this.startToken === token) {
        this.stop();
        this.error(error);
      }
    } finally {
      this.starting = false;
      if (!this.unloaded) this.setData({starting:false});
    }
  },
  updateNavigation(position, cue) {
    const mode = this.data.mode === 'simulation' ? '模拟导航' : '真实导航';
    const {latitude, longitude} = position;
    const marker = {
      id:3, latitude, longitude, iconPath:'/assets/route-position.png',
      width:20, height:20, anchor:{x:0.5, y:0.5}, zIndex:4,
    };
    this.setData({
      latitude, longitude,
      markers:[...this.routeMarkers, marker],
      status:`${mode} · ${cue.text}`,
      laneText:cue.laneText || '',
    });
    if (cue.arrived) {
      this.stop();
      this.setData({navigationFeedback:true});
    }
    if (cue.audio) this.speak(cue.audio);
  },
  stopNavigation() {
    this.stop();
    this.setData({status:'导航已停止', navigationFeedback:true});
  },
  stop() {
    this.startToken = null;
    clearInterval(this.simulationTimer);
    this.simulationTimer = null;
    if (this.locationRequested) {
      wx.offLocationChange(this.locationListener);
      wx.stopLocationUpdate({});
      this.locationRequested = false;
    }
    this.navigate = null;
    if (this.audio) this.audio.stop();
    this.setData({mode:'', navigating:false, laneText:'', markers:this.routeMarkers || []});
  },
  toggleVoice() {
    const voice = !this.data.voice;
    this.setData({voice}, () => {
      if (voice) this.speak('start');
      else this.audio.stop();
    });
    try {
      wx.setStorageSync('smartmap.voice', voice);
    } catch (error) {
      wx.showToast({title:'本次已生效，无法保存语音设置', icon:'none'});
    }
  },
  speak(name) {if(this.data.voice && this.audio){this.audio.stop();this.audio.src=`/audio/${name}.m4a`;this.audio.play();}},
  settings() {wx.openSetting({});},
  privacy() {wx.openPrivacyContract({fail:e=>this.error(e)});},
  onShow() {this.visible=true;},
  onHide() {
    this.visible = false;
    if (this.data.navigating || this.starting) {
      this.stop();
      this.setData({status:'导航已停止，回到前台后可重新开始。', navigationFeedback:true});
    } else if (this.audio) this.audio.stop();
  },
  onUnload() {this.searchToken=null;this.visible=false;this.unloaded=true;this.stop();this.audio.destroy();}
});
