const { call, locationPermission } = require('../../utils/permissions');
const { createNavigation, createSimulation, usableFix, meters, maxFixAge } = require('../../utils/navigation');
const { createRouteReplay } = require('../../engine/route-planner');
const cameras = require('../../utils/cameras');
const { planRoute } = require('../../utils/local-planner');
const { parseCoordinates, resolvePlace, uniquePlaces, coordinateKey, searchHistory, createSuggestionSearch } = require('../../utils/place-search');
const { createPlaceService } = require('../../utils/place-service');
const { roadFence, monitorFence } = require('../../utils/road-fence');
const fenceLines = roadFence.edges.map(points => ({points, color:'#d6761b', width:3, dottedLine:true}));
function previewMarkers(route, bounds) {
  const {south, north, west, east} = bounds;
  const replay = createRouteReplay(route.coordinates);
  const cameraMarkers = cameras.filter(point =>
    point.latitude >= south && point.latitude <= north && point.longitude >= west && point.longitude <= east
  ).slice(0, 180).map(({latitude, longitude}, index) => ({
    id:100 + index, latitude, longitude, iconPath:'/assets/map-camera.png', width:19, height:19,
    anchor:{x:0.5, y:0.5}, zIndex:1,
  }));
  const signals = (route.trafficSignals || []).map(distance => ({distance, icon:'signal', title:'信号灯', priority:1}));
  const turns = route.turns.filter(turn => turn.direction !== '直行').map(({distance, direction, roadName}) => ({
    distance, title:[direction, roadName].filter(Boolean).join(' · '), priority:3,
    icon:direction.includes('左') ? 'left' : direction.includes('右') ? 'right' : 'straight',
  }));
  const junctions = (route.junctions || []).filter(item => item.connection || item.fork || item.lanes?.length)
    .map(({distance, connection, fork, name}) => ({
      distance, icon:'junction', title:[name, connection?.direction || fork || '路口'].filter(Boolean).join(' · '),
      priority:connection || fork ? 4 : 2,
    }));
  const landmarks = [];
  for (const item of [...signals, ...turns, ...junctions].sort((a, b) => a.distance - b.distance)) {
    const previous = landmarks[landmarks.length - 1];
    if (!previous || item.distance - previous.distance > 20) {
      landmarks.push(item);
      continue;
    }
    const [preferred, other] = item.priority > previous.priority ? [item, previous] : [previous, item];
    landmarks[landmarks.length - 1] = {...preferred,
      title:other.title.includes('信号灯') && !preferred.title.includes('信号灯')
        ? preferred.title + ' · 信号灯' : preferred.title,
    };
  }
  const guidance = landmarks.map(({distance, icon, title}, index) => ({
    id:1000 + index, ...replay.pointAt(distance), iconPath:`/assets/map-${icon}.png`,
    distance, callout:{content:title, display:'BYCLICK', padding:6},
    width:25, height:25, anchor:{x:0.5, y:0.5}, zIndex:2,
  }));
  return [...cameraMarkers, ...guidance];
}

Page({
  data: { origin:'联想全球总部', destination:'', suggestions:[], searchHint:'', latitude:40.047479, longitude:116.272825, polylines:[], markers:[], busy:false, hasRoute:false, navigating:false, following:false, mode:'', starting:false, voice:true, voiceRate:1, simulationRate:5, status:'', routeOptions:[], recent:[], favorites:[], query:'', sheet:'', controlsTop:72, headerHeight:48, traffic:true },
  onLoad() {
    this.visible=true;
    this.placeService = createPlaceService();
    this.searchSuggestions = createSuggestionSearch({remote:this.placeService?.suggest});
    this.checkFence = monitorFence(roadFence);
    this.updateControlInsets();
    this.setData({
      voice:wx.getStorageSync?.('smartmap.voice') !== false,
      voiceRate:wx.getStorageSync?.('smartmap.voiceRate') || 1,
      traffic:wx.getStorageSync?.('smartmap.traffic') !== false,
      recent:uniquePlaces(wx.getStorageSync?.('smartmap.recent'), true)
        .map(place => ({...place, key:coordinateKey(place)})).slice(0, 50),
      favorites:wx.getStorageSync?.('smartmap.favorites') || [],
      mapLines:fenceLines,
    });
    this.audio=wx.createInnerAudioContext();
    this.audio.obeyMuteSwitch=true;
    this.audio.onError(()=>this.setData({status:'音频播放失败，请查看文字引导并检查音量。'}));
    this.locationListener=fix=>{
      if (this.data.mode !== 'live' || !this.navigate || this.replanToken || !usableFix(fix)) return;
      if (fix.timestamp && fix.timestamp <= this.latestFix?.timestamp) return;
      const previousFix = this.latestFix;
      const timestamp = fix.timestamp ?? Date.now();
      const canInferHeading = previousFix && timestamp - previousFix.timestamp <= 6000
        && fix.accuracy <= 20 && previousFix.accuracy <= 20
        && meters(fix, previousFix) >= Math.max(12, fix.accuracy + previousFix.accuracy);
      const heading = Number.isFinite(fix.heading) && fix.heading >= 0 && fix.heading < 360 ? fix.heading
        : canInferHeading ? (360 + Math.atan2(
          (fix.longitude - previousFix.longitude) * Math.cos(fix.latitude * Math.PI / 180),
          fix.latitude - previousFix.latitude,
        ) * 180 / Math.PI) % 360 : undefined;
      this.latestFix = {...fix, heading, timestamp};
      const {outside, exited} = this.checkFence(fix);
      if (this.data.outsideFence !== outside) this.setData({outsideFence:outside});
      if (exited) this.speak('outside');
      this.watchForFix();
      if (this.data.returnWaiting) {
        this.returnToOrigin();
        return;
      }
      const plannedOrigin = this.checkLiveOrigin;
      this.checkLiveOrigin = null;
      if (!outside && plannedOrigin && fix.accuracy <= 30 && meters(fix, plannedOrigin) >= 35) {
        this.replan(this.latestFix, this.tripDestination);
        return;
      }
      const cue = this.navigate(this.latestFix);
      if (!cue) return;
      this.updateNavigation(this.latestFix, outside && cue.offRoute ? {...cue, audio:undefined} : cue);
      if (cue.reroute && this.tripDestination && !outside) this.replan(this.latestFix, this.tripDestination);
    };
  },
  updateControlInsets() {
    const reportedStatusHeight = wx.getWindowInfo?.()?.statusBarHeight;
    const statusHeight = Number.isFinite(reportedStatusHeight) ? Math.max(0, reportedStatusHeight) : 20;
    const capsule = wx.getMenuButtonBoundingClientRect?.();
    const capsuleBottom = capsule?.bottom || (capsule?.top + capsule?.height);
    const controlsTop = Math.ceil(Math.max(statusHeight + 44, Number.isFinite(capsuleBottom) ? capsuleBottom : 0)) + 8;
    if (controlsTop !== this.data.controlsTop) this.setData({controlsTop});
  },
  openSearch(event) {
    const {field, history, parking} = event.currentTarget.dataset;
    if (field !== 'origin' && field !== 'destination') return;
    const query = history ? '' : parking ? `${this.data.destination} 停车场` : this.data[field];
    this.searchSession = {};
    this.clearSuggestions();
    this.setData({sheet:field, query, addressSearchError:'', focusSearch:!history});
    this.showSuggestions(query);
  },
  closeSheet() {
    this.searchSession = null;
    this.clearSuggestions();
    this.setData({sheet:'', focusSearch:false}, () => {
      if (this.data.hasRoute && !this.data.navigating && !this.starting) this.fitRoute();
    });
  },
  input(event) {
    const query = event.detail.value;
    this.setData({query, addressSearchError:''});
    this.showSuggestions(query);
  },
  searchEndpoint() {
    const {query} = this.data;
    if (!query.trim()) return;
    this.setData({focusSearch:false});
    if (parseCoordinates(query)) return this.useTypedAddress();
    if (!this.data.searchLoading && !this.data.suggestions.length) return this.showSuggestions(query, true);
  },
  clearSearchInput() {
    this.setData({query:'', focusSearch:true, addressSearchError:''});
    this.showSuggestions('');
  },
  useTypedAddress() {
    const {sheet, query} = this.data;
    const value = query.trim();
    if (!value || !['origin', 'destination'].includes(sheet)) return;
    this.setEndpoint(sheet, value, parseCoordinates(value));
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
    if (this.data.sheet !== 'destination' || this.data.busy || this.data.navigating || this.starting) return;
    const {key, plan} = event.currentTarget.dataset;
    const place = this.data.recent.find(item => item.key === key);
    if (place) this.applyPlace(place, 'destination', plan === true);
  },
  selectSearchResult(event) {
    if (event.currentTarget.dataset.key) this.selectRecent(event);
    else this.selectSuggestion(event);
  },
  applyPlace(place, field = this.data.sheet, planNow = false) {
    this.setEndpoint(field, place.name, place);
    this.closeSheet();
    if (planNow && field === 'destination' && this.data.origin) this.plan();
  },
  async clearRecent() {
    if (!this.data.recent.length) return;
    try {
      const {confirm} = await call('showModal', {title:'清空最近目的地', content:'将删除本机的最近目的地记录。'});
      if (!confirm) return;
      wx.setStorageSync('smartmap.recent', []);
      this.setData({recent:[], recentMatches:[], storageStatus:''});
    } catch (_) {
      this.setData({storageStatus:'无法清空最近目的地。'});
    }
  },
  rememberDestination(point) {
    const place = {name:this.data.destination, longitude:point.longitude, latitude:point.latitude,
      address:point.address || '', kind:point.kind || ''};
    const key = coordinateKey(place);
    const recent = uniquePlaces([{...place, key}, ...this.data.recent], true).slice(0, 50);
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
    const traffic = !this.data.traffic;
    this.setData({traffic});
    wx.setStorageSync?.('smartmap.traffic', traffic);
  },
  setCameraOffset(driving) {
    const map = wx.createMapContext?.('routeMap', this);
    map?.setCenterOffset?.({offset:[0.5, driving ? 0.72 : 0.5]});
    return map;
  },
  fitRoute() {
    const route = this.route;
    if (!route) return;
    const fit = () => {
      if (this.route !== route || this.data.following || this.data.sheet || this.unloaded) return;
      this.setCameraOffset(false).includePoints({points:route.coordinates,padding:[42,30,42,30]});
    };
    if (this.data.navigating || this.starting) {
      this.setData({following:false, overview:true, zoom:16, mapRotation:0, markers:this.navigationMarkers(true)}, fit);
    } else {
      fit();
    }
  },
  onMapRegionChange(event) {
    const cause = event.detail?.causedBy ?? event.causedBy;
    if (this.data.following && (cause === 'gesture' || cause === 'drag')) {
      this.setData({following:false});
    }
  },
  resumeFollowing() {
    if ((!this.data.navigating && !this.starting) || this.data.following) return;
    this.vehicleBearing = this.targetVehicleBearing;
    const mapRotation = this.vehicleBearing == null ? 0 : (360 - this.vehicleBearing) % 360;
    this.followCenter = this.navigationPosition;
    this.setData({
      following:true, overview:false, zoom:17, mapRotation,
      ...this.navigationPosition, markers:this.navigationMarkers(false),
    }, () => {
      if (this.data.following && !this.data.sheet) {
        const map = this.setCameraOffset(true);
        // The bound coordinates can already equal the fix even if the native map has been dragged.
        if (this.navigationPosition) map?.moveToLocation(this.navigationPosition);
      }
    });
  },
  async showSuggestions(value, retry = false) {
    const query = value.trim();
    const field = this.data.sheet;
    if (!query) {
      this.clearSuggestions();
      return;
    }
    const token = this.searchToken = {};
    const isCurrent = () => this.searchToken === token && this.data.sheet === field && !this.unloaded;
    const coordinates = parseCoordinates(query);
    const recentMatches = field === 'destination' ? searchHistory(this.data.recent, query).slice(0, 4) : [];
    if (coordinates) {
      this.setData({hasSearchQuery:true, suggestions:[], recentMatches:[], searchLoading:false, searchHint:'已识别 GCJ-02 坐标'});
      return;
    }
    this.setData({hasSearchQuery:true, suggestions:[], recentMatches, searchLoading:true, searchHint:'正在搜索…'});
    try {
      const result = await this.searchSuggestions(query, isCurrent, retry);
      if (!result || !isCurrent()) return;
      const {places:suggestions, remoteFailed} = result;
      this.setData({
        suggestions, searchLoading:false,
        searchHint:suggestions.length ? (remoteFailed ? '腾讯地点联想暂不可用，已显示本地结果。' : '')
          : remoteFailed ? '地点联想暂不可用，可打开地图搜索。' : '未找到匹配地点，可补充区县、道路门牌，或搜索附近的入口、停车场。',
      });
    } catch (error) {
      if (isCurrent()) this.setData({searchLoading:false, searchHint:error.message});
    }
  },
  clearSuggestions() {
    this.searchToken = null;
    this.setData({hasSearchQuery:false, suggestions:[], recentMatches:[], searchLoading:false, searchHint:''});
  },
  selectSuggestion(event) {
    if (this.data.busy || this.data.navigating || this.starting) return;
    const {sheet, suggestions} = this.data;
    if (sheet !== 'origin' && sheet !== 'destination') return;
    const {index, plan} = event.currentTarget.dataset;
    const result = suggestions[Number(index)];
    if (result) this.applyPlace(result, sheet, plan === true);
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
    this.setData({hasRoute:false, routeOptions:[], laneText:'', mapLines:fenceLines, markers:[], ...data});
  },
  error(e) { this.setData({navigationFeedback:true, status:e.message || e.errMsg || '操作失败，请检查权限或网络后重试。'}); },
  async locate() {
    if(this.data.busy || this.data.navigating || this.starting) return;
    const {sheet} = this.data;
    const session = this.searchSession;
    const isCurrent = () => this.visible && this.data.sheet === sheet && this.searchSession === session;
    try {
      await locationPermission();
      if (!isCurrent()) return;
      const p = await call('getLocation',{type:'gcj02'});
      if (!isCurrent()) return;
      this.setEndpoint('origin', '当前位置', p);
      this.locatedOrigin = p;
      if (this.data.sheet === 'origin') this.closeSheet();
      this.setData({latitude:p.latitude,longitude:p.longitude, markers:[{id:3, latitude:p.latitude, longitude:p.longitude, iconPath:'/assets/route-position.png', width:18, height:18, anchor:{x:0.5,y:0.5}}]});
    }
    catch(e) { this.error(e); }
  },
  async choosePlaceFromSearch(event) {
    if (this.data.busy || this.data.navigating || this.starting || this.choosingAddress) return;
    const field = event.currentTarget.dataset.field;
    if (!['origin', 'destination'].includes(field)) return;
    const session = this.searchSession;
    const isCurrent = () => !this.unloaded && this.searchSession === session && this.data.sheet === field;
    this.choosingAddress = true;
    this.setData({addressSearchError:''});
    try {
      await locationPermission();
      if (!this.visible || !isCurrent()) return;
      const place = await call('chooseLocation');
      if (!isCurrent()) return;
      const {latitude, longitude, address} = place;
      this.applyPlace({
        name:place.name || address || `${longitude},${latitude}`,
        address, latitude, longitude,
      }, field);
    } catch (error) {
      const message = error.message || error.errMsg || '地图地点搜索失败，请重试。';
      if (!/cancel/i.test(message) && isCurrent()) {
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
      const resolveEndpoint = field => this.selectedEndpoints?.[field] || resolvePlace(this.data[field], this.placeService?.resolve);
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
      this.departure = {...endpoints[0], name:this.data.origin};
      this.returnTrip = false;
      this.tripDestination = {...endpoints[1], name:this.data.destination};
      this.plannedLiveOrigin = endpoints[0] === this.locatedOrigin ? endpoints[0] : null;
      this.rememberDestination(endpoints[1]);
      this.applyRoute(route, origin, destination);
    } catch(e) {this.error(e);} finally {this.setData({busy:false});}
  },
  applyRoute(route, origin, destination) {
    this.lastEndpoints = [origin, destination];
    this.routeAlternatives = route.alternatives;
    this.setData({routeOptions:route.alternatives.map(option =>
      `约 ${Math.max(1, Math.round(option.durationSeconds / 60))} 分钟 · ${(option.distanceMeters / 1000).toFixed(1)} 公里`)});
    this.showRoute(0);
  },
  selectRoute(event) {
    if (!this.data.hasRoute || this.data.busy || this.data.navigating || this.data.starting) return;
    this.showRoute(Number(event.currentTarget.dataset.index));
  },
  showRoute(index) {
    const route = this.routeAlternatives[index];
    if (!route) return;
    this.setData({
      selectedRoute:index, navigationFeedback:false, laneText:'',
      canReturn:!!this.departure && !this.returnTrip,
      reviewCount:route.reviewPoints?.length || 0,
      originGap:route.originGapMeters >= 80 ? Math.round(route.originGapMeters) : 0,
      destinationGap:route.destinationGapMeters >= 80 ? Math.round(route.destinationGapMeters) : 0,
    });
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
    this.markerWindow = null;
    this.setData({
      hasRoute:true,
      mapLines: [
        ...fenceLines,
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
    wx.nextTick(() => {
      if (this.route === route && !this.data.navigating && !this.starting) this.fitRoute();
    });
  },
  startSimulation() {
    if (this.starting || this.data.busy || this.data.navigating || !this.route || !this.visible) return;
    this.simulation = createSimulation(this.route);
    this.simulationElapsed = 0;
    this.setData({
      mode:'simulation', navigating:true, following:true, overview:false,
      navigationFeedback:false, zoom:17, arrived:false, trip:null,
    }, () => { if (this.data.following) this.setCameraOffset(true); });
    this.playSimulation();
  },
  toggleSimulation() {
    if (this.data.mode !== 'simulation' || this.replanToken) return;
    if (this.data.simulationRunning) {
      this.pauseSimulation();
      return;
    }
    if (this.data.arrived) {
      this.simulation = createSimulation(this.route);
      this.simulationElapsed = 0;
      this.resetNavigationPose();
    }
    this.playSimulation();
  },
  playSimulation() {
    if (!this.simulation || !this.visible) return;
    let previous = Date.now();
    if (!this.simulationElapsed) this.speak('start');
    this.setData({simulationRunning:true, arrived:false});
    clearInterval(this.simulationTimer);
    const tick = () => {
      if (!this.data.simulationRunning) return;
      const now = Date.now();
      this.simulationElapsed += Math.max(0, now - previous) * this.data.simulationRate;
      previous = now;
      const frame = this.simulation(this.simulationElapsed, 1);
      this.updateNavigation(frame.position, frame);
    };
    this.simulationTimer = setInterval(tick, 100);
    tick();
  },
  pauseSimulation() {
    clearInterval(this.simulationTimer);
    this.simulationTimer = null;
    this.audio?.stop();
    this.setData({simulationRunning:false, speedLabel:'0'});
  },
  setSimulationRate(event) {
    const rate = [1, 5, 15][Number(event.detail.value)];
    if (rate) this.setData({simulationRate:rate});
  },
  async start() {
    if (this.starting || this.data.busy || this.data.navigating || !this.route || !this.visible) return;
    this.starting = true;
    this.setData({starting:true, following:true, navigationFeedback:false, status:'正在开启前台定位…'});
    const token = this.startToken = {};
    try {
      await locationPermission();
      if (this.startToken !== token) return;
      this.navigate = createNavigation(this.route);
      if (!await this.activateLocation(() => this.startToken === token)) return;
      this.setData({
        mode:'live', navigating:true, status:'真实导航 · 等待可靠定位…', arrived:false,
        trip:null, speedLabel:'—', offRoute:false,
        ...(this.data.following ? {zoom:17} : {}),
      }, () => { if (this.data.following) this.setCameraOffset(true); });
      this.checkLiveOrigin = this.plannedLiveOrigin;
      this.watchForFix();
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
  async activateLocation(isCurrent) {
    while (this.pendingLocationStart) {
      await this.pendingLocationStart.catch(() => {});
    }
    if (!isCurrent()) return false;
    wx.onLocationChange(this.locationListener);
    this.locationRequested = true;
    this.pendingLocationStart = call('startLocationUpdate', {type:'gcj02'});
    try {
      await this.pendingLocationStart;
      if (isCurrent()) return true;
      wx.stopLocationUpdate({});
      return false;
    } catch (error) {
      if (isCurrent()) this.stopLocation();
      throw error;
    } finally {
      this.pendingLocationStart = null;
    }
  },
  watchForFix() {
    clearTimeout(this.fixTimer);
    this.fixTimer = setTimeout(() => {
      if (this.data.mode === 'live' && !this.data.arrived && !this.replanToken) {
        this.setData({status:'真实导航 · 等待可靠定位…', trip:null, speedLabel:'—'});
      }
    }, maxFixAge);
  },
  rerouteFromFix() {
    if (this.data.mode !== 'live' || this.data.arrived || this.data.outsideFence || !this.tripDestination) return;
    if (usableFix(this.latestFix)) this.replan(this.latestFix, this.tripDestination);
    else this.setData({status:'真实导航 · 等待可靠定位后重新规划。'});
  },
  async returnToOrigin() {
    if (!this.departure || this.returnTrip || this.replanToken || !this.data.navigating) return;
    if (this.data.mode === 'live' && !usableFix(this.latestFix)) {
      if (this.data.returnWaiting) {
        this.returnFixToken = null;
        this.setData({returnWaiting:false});
        return;
      }
      this.setData({returnWaiting:true});
      if (!this.data.arrived) return;
      const token = this.returnFixToken = {};
      try {
        const fix = await call('getLocation', {type:'gcj02'});
        if (this.returnFixToken !== token) return;
        if (!usableFix(fix)) throw Error('定位信号较弱，请稍后重试返航。');
        await this.replan({...fix, timestamp:Date.now()}, this.departure, true);
      } catch (error) {
        if (this.returnFixToken === token) this.setData({replanError:error.message || error.errMsg || '获取返航起点失败。'});
      } finally {
        if (this.returnFixToken === token) {
          this.returnFixToken = null;
          this.setData({returnWaiting:false});
        }
      }
      return;
    }
    const from = this.data.mode === 'live' ? this.latestFix : this.tripDestination;
    if (from) this.replan(from, this.departure, true);
  },
  async replan(from, to, returning = false) {
    if (!to || this.replanToken || !this.data.navigating) return;
    const token = this.replanToken = {};
    const live = this.data.mode === 'live';
    const wasRunning = this.data.simulationRunning;
    if (!live) this.pauseSimulation();
    const origin = `${from.longitude},${from.latitude}`;
    const destination = `${to.longitude},${to.latitude}`;
    const originName = live ? '当前位置' : this.data.destination;
    this.setData({replanning:true, returnWaiting:false, replanError:'',
      status:returning ? '正在规划返航路线…' : '正在从当前位置重新规划避让路线…'});
    try {
      if (live && !returning) this.speak('reroute');
      const route = await planRoute({origin, destination, originHeading:live ? from.heading : undefined});
      if (this.replanToken !== token) return;
      if (live && !this.locationRequested && !await this.activateLocation(() => this.replanToken === token)) return;
      this.returnTrip ||= returning;
      this.tripDestination = to;
      this.plannedLiveOrigin = live ? from : null;
      this.selectedEndpoints = {origin:from, destination:to};
      this.resetNavigationPose();
      this.setData({origin:originName, destination:to.name, trip:null, offRoute:false, arrived:false});
      this.applyRoute(route, origin, destination);
      if (live) {
        this.navigate = createNavigation(this.route);
        const cue = this.navigate(from);
        if (cue) this.updateNavigation(from, cue);
        if (!this.data.arrived) this.watchForFix();
        if (this.data.overview) this.fitRoute();
      } else {
        this.simulation = createSimulation(this.route);
        this.simulationElapsed = 0;
        this.playSimulation();
        if (this.data.overview) this.fitRoute();
      }
    } catch (error) {
      if (this.replanToken !== token) return;
      this.setData({replanError:error.message || error.errMsg || '重新规划失败，请重试。',
        status:returning ? '返航路线规划失败' : '重新规划失败，可从当前位置重试'});
      if (wasRunning) this.playSimulation();
    } finally {
      if (this.replanToken === token) {
        this.replanToken = null;
        this.setData({replanning:false});
      }
    }
  },
  showReview() {
    const review = (this.route?.reviewPoints || []).map((point, index) => ({
      id:index, name:point.name || '点位',
      reason:point.reviewReason || point.reasons?.join('、') || '供复核',
    }));
    this.setData({sheet:'review', review});
  },
  async exportRoute() {
    if (!this.route || typeof wx.shareFileMessage !== 'function') {
      this.setData({replanError:'当前微信版本不支持分享路线文件。'});
      return;
    }
    try {
      const filePath = `${wx.env.USER_DATA_PATH}/SmartMap-路线.json`;
      await new Promise((success, fail) => wx.getFileSystemManager().writeFile({
        filePath, data:JSON.stringify(this.route, null, 2), encoding:'utf8', success, fail,
      }));
      await call('shareFileMessage', {filePath, fileName:'SmartMap-路线.json'});
    } catch (error) {
      if (!/cancel/i.test(error.errMsg || '')) this.setData({replanError:error.message || error.errMsg || '导出失败。'});
    }
  },
  visibleNavigationLandmarks(overview) {
    const fullRoute = this.routeMarkers || [];
    if (!overview && Number.isFinite(this.navigationProgress)) {
      const start = Math.floor(this.navigationProgress / 40) * 40;
      if (this.markerWindow?.start !== start) {
        this.markerWindow = {start, markers:fullRoute.filter(marker =>
          marker.distance === undefined || (marker.distance >= start && marker.distance <= start + 650))};
      }
      return this.markerWindow.markers;
    }
    return fullRoute;
  },
  vehicleMarker() {
    if (!this.navigationPosition) return null;
    const arrow = Number.isFinite(this.vehicleBearing);
    return {
      // The native marker rotates with the map. Supply its heading relative to north.
      id:3, ...this.navigationPosition, rotate:this.vehicleBearing ?? 0,
      iconPath:arrow ? '/assets/route-vehicle.png' : '/assets/route-position.png',
      width:arrow ? 36 : 20, height:arrow ? 36 : 20, anchor:{x:0.5, y:0.5}, zIndex:4,
    };
  },
  navigationMarkers(overview = this.data.overview) {
    const landmarks = this.visibleNavigationLandmarks(overview);
    const vehicle = this.vehicleMarker();
    this.renderedLandmarks = landmarks;
    this.renderedVehicle = vehicle;
    return vehicle ? [...landmarks, vehicle] : landmarks;
  },
  navigationMarkerPatch() {
    const landmarks = this.visibleNavigationLandmarks(this.data.overview);
    const previous = this.renderedVehicle;
    const vehicle = this.vehicleMarker();
    if (landmarks !== this.renderedLandmarks || !previous || !vehicle) {
      return {markers:this.navigationMarkers()};
    }
    if (vehicle.latitude === previous.latitude && vehicle.longitude === previous.longitude
        && vehicle.rotate === previous.rotate && vehicle.iconPath === previous.iconPath) return {};
    this.renderedVehicle = vehicle;
    return {[`markers[${landmarks.length}]`]:vehicle};
  },
  resetNavigationPose() {
    this.navigationPosition = null;
    this.navigationProgress = null;
    this.vehicleBearing = null;
    this.targetVehicleBearing = null;
    this.followCenter = null;
    this.renderedLandmarks = null;
    this.renderedVehicle = null;
  },
  followNavigationPosition(position, cue) {
    const {latitude, longitude} = cue.position || position;
    const target = {latitude, longitude};
    const displacement = this.navigationPosition ? meters(target, this.navigationPosition) : Infinity;
    const simulation = this.data.mode === 'simulation';
    const lowSpeed = !Number.isFinite(position.speed) || position.speed < 2;
    const minimumMovement = simulation ? 0.5 : lowSpeed ? Math.max(1.5, Math.min(5, (position.accuracy || 0) / 4)) : 1.5;
    const moved = displacement >= minimumMovement || cue.arrived;
    if (moved) this.navigationPosition = target;
    if (Number.isFinite(cue.bearing) && (moved || this.targetVehicleBearing == null)) {
      this.targetVehicleBearing = (360 + cue.bearing) % 360;
    }
    if (this.targetVehicleBearing != null) {
      const targetBearing = this.targetVehicleBearing;
      const previous = this.vehicleBearing ?? targetBearing;
      const turn = (targetBearing - previous + 540) % 360 - 180;
      if (!this.data.following || cue.arrived) {
        this.vehicleBearing = targetBearing;
      } else if (Math.abs(turn) >= 4) {
        this.vehicleBearing = (previous + turn * 0.65 + 360) % 360;
      } else {
        this.vehicleBearing = previous;
      }
    }
    if (!this.data.following) return {};
    const patch = {};
    if (this.followCenter !== this.navigationPosition) {
      this.followCenter = this.navigationPosition;
      Object.assign(patch, this.followCenter);
    }
    if (this.vehicleBearing != null) {
      const mapRotation = (360 - this.vehicleBearing) % 360;
      if (mapRotation !== this.data.mapRotation) patch.mapRotation = mapRotation;
    }
    return patch;
  },
  updateNavigation(position, cue) {
    const mode = this.data.mode === 'simulation' ? '模拟导航' : '真实导航';
    this.navigationProgress = cue.progress;
    const camera = this.followNavigationPosition(position, cue);
    const speed = this.data.mode === 'simulation' ? (cue.arrived ? 0 : 50)
      : Number.isFinite(position.speed) && position.speed >= 0 ? Math.round(position.speed * 3.6) : '—';
    let trip = null;
    if (Number.isFinite(cue.progress)) {
      const eta = new Date(Date.now() + cue.remainingSeconds * 1000);
      trip = {
        percent:Math.min(100, Math.round(100 * cue.progress / Math.max(1, cue.length))),
        distance:cue.remaining < 1000 ? `${Math.ceil(cue.remaining)} 米` : `${(cue.remaining / 1000).toFixed(1)} 公里`,
        minutes:Math.ceil(cue.remainingSeconds / 60),
        eta:cue.remainingSeconds > 0 ? `${eta.getHours()}:${String(eta.getMinutes()).padStart(2, '0')}` : '',
      };
    }
    this.setData({
      ...camera, ...this.navigationMarkerPatch(),
      status:`${mode} · ${cue.text}`,
      laneText:cue.laneText || '', lanes:(cue.lanes || []).map((lane, index) => ({
        ...lane, number:index + 1,
      })),
      trip, speedLabel:String(speed), currentRoad:cue.currentRoad || '', offRoute:!!cue.offRoute,
    });
    if (cue.arrived) {
      if (this.data.mode === 'simulation') this.pauseSimulation();
      else this.stopLocation();
      this.setData({arrived:true, navigationFeedback:true});
    }
    if (cue.audio) this.speak(cue.audio);
  },
  stopNavigation() {
    this.stop();
    this.setData({status:'导航已停止', navigationFeedback:true}, () => this.fitRoute());
  },
  stopLocation() {
    clearTimeout(this.fixTimer);
    if (this.locationRequested) {
      wx.offLocationChange(this.locationListener);
      wx.stopLocationUpdate({});
      this.locationRequested = false;
    }
  },
  stop() {
    this.startToken = null;
    this.suspendedLive = false;
    this.replanToken = null;
    this.returnFixToken = null;
    clearInterval(this.simulationTimer);
    this.simulationTimer = null;
    this.stopLocation();
    this.navigate = null;
    this.simulation = null;
    this.latestFix = null;
    this.resetNavigationPose();
    if (this.audio) this.audio.stop();
    this.setData({mode:'', navigating:false, following:false, overview:false, mapRotation:0, laneText:'',
      markers:this.routeMarkers || [], arrived:false, offRoute:false, replanning:false, replanError:'', trip:null,
      simulationRunning:false, outsideFence:false,
      returnWaiting:false, lanes:[]});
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
  setVoiceRate(event) {
    const voiceRate = [0.8, 1, 1.2][Number(event.detail.value)];
    if (!voiceRate) return;
    this.setData({voiceRate});
    wx.setStorageSync?.('smartmap.voiceRate', voiceRate);
    this.speak('start');
  },
  speak(name) {if(this.data.voice && this.audio){this.audio.stop();this.audio.playbackRate=this.data.voiceRate;this.audio.src=`/audio/${name}.m4a`;this.audio.play();}},
  settings() {wx.openSetting({});},
  privacy() {wx.openPrivacyContract({fail:e=>this.error(e)});},
  async onShow() {
    this.visible = true;
    this.updateControlInsets();
    if (!this.suspendedLive) return;
    this.suspendedLive = false;
    const token = this.startToken = {};
    try {
      if (await this.activateLocation(() => this.startToken === token)) this.watchForFix();
    } catch (error) {
      if (this.startToken !== token) return;
      this.stop();
      this.error(error);
    }
  },
  onResize() {this.updateControlInsets();},
  onHide() {
    this.visible = false;
    if (this.data.mode === 'simulation' && !this.replanToken) {
      this.pauseSimulation();
      return;
    }
    if (this.data.mode === 'live' && !this.starting) {
      if (this.data.arrived) {
        this.returnFixToken = null;
        this.replanToken = null;
        this.stopLocation();
        this.setData({returnWaiting:false, replanning:false});
        this.audio?.stop();
        return;
      }
      this.startToken = null;
      this.replanToken = null;
      this.suspendedLive = true;
      this.stopLocation();
      this.audio?.stop();
      this.latestFix = null;
      this.setData({status:'真实导航 · 等待可靠定位…', trip:null, speedLabel:'—', replanning:false, returnWaiting:false});
      return;
    }
    if (this.data.navigating || this.starting) {
      this.stop();
      this.setData({status:'导航已停止，回到前台后可重新开始。', navigationFeedback:true});
    } else if (this.audio) this.audio.stop();
  },
  onUnload() {this.searchToken=null;this.visible=false;this.unloaded=true;this.stop();this.audio.destroy();}
});
