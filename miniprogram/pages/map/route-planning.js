const { call, locationPermission } = require('../../utils/permissions');
const localPlanner = require('../../utils/local-planner');
const { parseCoordinates, resolvePlace } = require('../../utils/place-search');
const { fenceLines, routeMarkers, routeLines } = require('./route-overlays');

const {planningHeading, usableFix, withMotion} = require('../../utils/navigation');
const {roadBounds, updateRoads} = require('../../utils/road-updates');
const fields = ['origin','destination'];
const coordinate = p => p.longitude + ',' + p.latitude;

module.exports = {
  resolveEndpoints() {
    return Promise.all(fields.map(field => this.selectedEndpoints?.[field]
      || resolvePlace(this.data[field], this.placeService?.resolve)));
  },
  async updateRoadNetwork() {
    if (this.data.updatingRoads || this.data.busy || this.data.navigating) return;
    this.setData({updatingRoads:true, roadUpdateStatus:''});
    try {
      if (!this.data.origin || !this.data.destination) throw Error('请先选择起点和终点。');
      const endpoints = await this.resolveEndpoints();
      const bounds = roadBounds(...endpoints);
      if (!this.visible || this.data.sheet !== 'settings') return;
      const {confirm} = await call('showModal', {
        title:'更新局部路网',
        content:'将起终点周边的矩形范围发送至 maps.mail.ru，失败时尝试 overpass.nextgis.com。成功后替换上次下载的区域，保留内置路网。',
        confirmText:'下载',
      });
      if (!confirm || this.unloaded) return;
      this.setData({roadUpdateStatus:'正在下载并校验路网…'});
      const count = await updateRoads(bounds);
      if (!this.unloaded) this.setData({roadUpdateStatus:'已更新 ' + count + ' 条道路，下次规划时优先使用。'});
    } catch (error) {
      if (!this.unloaded) this.setData({roadUpdateStatus:error.message || '路网更新失败。'});
    } finally {
      if (!this.unloaded) this.setData({updatingRoads:false});
    }
  },
  swapEndpoints() {
    const {origin, destination} = this.data;
    const points = {...this.selectedEndpoints};
    this.setEndpoint('origin', destination, points.destination);
    this.setEndpoint('destination', origin, points.origin);
  },
  backToPlanning() {
    this.stop();
    this.resetRoute({status:'', zoom:16});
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
    this.setData({hasRoute:false, showVehicleOverlay:false, driverView:false, mapRotation:0, routeOptions:[], laneText:'', mapLines:fenceLines, markers:[], ...data});
  },
  async locate() {
    if(this.data.busy || this.data.navigating || this.starting) return;
    const {sheet} = this.data;
    const session = this.searchSession;
    const isCurrent = () => this.visible && this.data.sheet === sheet && this.searchSession === session;
    try {
      await locationPermission();
      if (!isCurrent()) return;
      const p = withMotion(await call('getLocation',{type:'gcj02'}), this.locatedOrigin);
      if (!isCurrent()) return;
      this.setEndpoint('origin', '当前位置', p);
      this.locatedOrigin = p;
      if (this.data.sheet === 'origin') this.closeSheet();
      this.setData({latitude:p.latitude,longitude:p.longitude, markers:[{id:3, latitude:p.latitude, longitude:p.longitude, iconPath:'/assets/route-position.png', width:18, height:18, anchor:{x:0.5,y:0.5}}]});
    }
    catch(e) { this.error(e); }
  },
  async plan() {
    if(this.data.busy || this.starting || !this.data.origin || !this.data.destination) return;
    this.setData({busy:true, status:'正在解析起终点…'});
    try {
      let endpoints = await this.resolveEndpoints();
      const start = endpoints[0];
      if (this.visible && start === this.locatedOrigin && (!usableFix(start)
          || (start.speed >= 1.39 && planningHeading(start) == null))) {
        // A single location sample may have speed but no travel direction.
        try {
          const fix = withMotion(await call('getLocation',{type:'gcj02'}), start);
          if (this.visible && usableFix(fix)) {
            this.selectedEndpoints.origin = this.locatedOrigin = endpoints[0] = fix;
          }
        } catch (_) { /* Keep the selected position without applying a stale heading. */ }
      }
      if (!this.visible) return;
      this.clearSuggestions();
      this.stop();
      this.resetRoute({status:'正在使用本地路网规划并复核点位…'});
      const solve = ([start,end]) => localPlanner.planRoute({
        origin:coordinate(start), destination:coordinate(end),
        originHeading:start === this.locatedOrigin ? planningHeading(start) : undefined,
      }, progress => {
        if (!this.visible) return;
        if (progress.tiles) this.setData({status:'正在构建路网，已加载 ' + progress.tiles + ' 块地图…'});
        if (progress.stage === 'graph') this.setData({status:'正在比较可行路线…'});
        if (progress.stage === 'review') this.setData({status:'正在复核路线点位…'});
      });
      let route;
      try {
        route = await solve(endpoints);
      } catch (error) {
        if (!this.visible || error.code !== 'ENDPOINT_NOT_ON_ROAD' || !this.placeService?.findExact) throw error;
        const corrected = await Promise.all(fields.map(async (field,i) => {
          const point = endpoints[i];
          if (!error[field+'NeedsRoad'] || point === this.locatedOrigin) return point;
          const name = !this.selectedEndpoints?.[field] && this.data[field];
          if (!name || parseCoordinates(name) || name === '当前位置') return point;
          try {
            const exact = await this.placeService.findExact(name);
            return exact && coordinate(exact) !== coordinate(point) ? exact : point;
          } catch (_) { return point; }
        }));
        if (!this.visible) return;
        if (corrected.every((p,i) => p === endpoints[i]) || coordinate(corrected[0]) === coordinate(corrected[1])) throw error;
        this.setData({status:'已找到唯一同名地点，正在重新规划…'});
        route = await solve(corrected);
        if (!this.visible) return;
        this.selectedEndpoints = {origin:corrected[0], destination:corrected[1]};
        endpoints = corrected;
      }
      const [origin, destination] = endpoints.map(coordinate);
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
    this.setData({usingUpdatedRoads:route.source === 'updated', fromFavorite:!!route.fromFavorite});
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
    this.routeMarkers = routeMarkers(route);
    this.markerWindow = null;
    this.setData({
      hasRoute:true,
      mapLines:routeLines(route, this.routeAlternatives),
      routeTurns:route.turns.map(turn => ({
        distance:Math.round(turn.distance), direction:turn.direction, roadName:turn.roadName || '',
      })),
      markers: this.routeMarkers,
      status: `路线约 ${(route.distanceMeters/1000).toFixed(1)} 公里，已完成本地点位复核。`,
    });
    wx.nextTick(() => {
      if (this.route === route && !this.data.navigating && !this.starting) this.showDriverPreview();
    });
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
};
