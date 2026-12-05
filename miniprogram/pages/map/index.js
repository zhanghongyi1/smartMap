const { call, locationPermission } = require('../../utils/permissions');
const { createNavigation, createSimulation, simulationRate } = require('../../utils/navigation');
const { planRoute } = require('../../utils/local-planner');
const { parseCoordinates, searchPlaces, resolvePlace } = require('../../utils/place-search');
Page({
  data: { origin:'联想全球总部', destination:'龙跃苑四区', searchField:'', suggestions:[], searchHint:'', latitude:40.047479, longitude:116.272825, polylines:[], markers:[], busy:false, hasRoute:false, navigating:false, mode:'', starting:false, simulationRate, voice:false, status:'输入地点名、道路名或坐标，再规划路线。' },
  onLoad() {
    this.visible=true;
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
  input(event) {
    const field = event.currentTarget.dataset.field;
    const value = event.detail.value;
    this.setEndpoint(field, value);
    this.showSuggestions(field, value);
  },
  searchEndpoint(event) {
    const field = event.currentTarget.dataset.field;
    this.showSuggestions(field, this.data[field]);
  },
  async showSuggestions(field, value) {
    if (!value.trim()) {
      this.clearSuggestions();
      return;
    }
    const token = this.searchToken = {};
    const coordinates = parseCoordinates(value);
    if (coordinates) {
      this.setData({searchField:field, suggestions:[], searchHint:'坐标已识别，可直接规划。'});
      return;
    }
    this.setData({searchField:field, suggestions:[], searchHint:'正在搜索…'});
    try {
      const suggestions = await searchPlaces(value);
      if (this.searchToken !== token) return;
      this.setData({
        suggestions,
        searchHint:suggestions.length ? '' : '本地未找到匹配结果，可换关键词或地图选点。',
      });
    } catch (error) {
      if (this.searchToken === token) this.setData({searchHint:error.message});
    }
  },
  clearSuggestions() {
    this.searchToken = null;
    this.setData({searchField:'', suggestions:[], searchHint:''});
  },
  selectSuggestion(event) {
    if (this.data.busy || this.data.navigating || this.starting) return;
    const field = this.data.searchField;
    const result = this.data.suggestions[Number(event.currentTarget.dataset.index)];
    if (!field || !result) return;
    this.setEndpoint(field, result.name, result);
    this.clearSuggestions();
  },
  setEndpoint(field, value, point = null) {
    this.selectedEndpoints ??= {};
    const previous = this.selectedEndpoints[field];
    if (this.data[field] === value && previous === point) return;
    this.selectedEndpoints[field] = point;
    this.route = null;
    this.routeMarkers = [];
    this.setData({
      [field]:value, hasRoute:false, polylines:[], markers:[],
      status:'起终点已更新，请规划路线。',
    });
  },
  error(e) { this.setData({status:e.message || e.errMsg || '操作失败，请检查权限或网络后重试。'}); },
  async locate() {
    if(this.data.busy || this.data.navigating || this.starting) return;
    try { await locationPermission(); if(!this.visible) return; const p=await call('getLocation',{type:'gcj02'}); if(!this.visible) return; this.setEndpoint('origin', '当前位置', p); this.clearSuggestions(); this.setData({latitude:p.latitude,longitude:p.longitude}); }
    catch(e) { this.error(e); }
  },
  async choosePlace(e) {
    if(this.data.busy || this.data.navigating || this.starting) return;
    const field=e.currentTarget.dataset.field;
    if(!['origin','destination'].includes(field)) return;
    try {
      await locationPermission(); if(!this.visible) return;
      const p=await call('chooseLocation'); if(!this.visible) return;
      this.setEndpoint(field, p.name || p.address || `${p.longitude},${p.latitude}`, p);
      this.clearSuggestions();
      this.setData({status:`已选择${field==='origin'?'起点':'终点'}：${p.name || p.address || '地图位置'}`});
    } catch(e) {this.error(e);}
  },
  async plan() {
    if(this.data.busy || this.starting) return;
    this.setData({busy:true, status:'正在解析起终点…'});
    try {
      const resolveEndpoint = async field => {
        const point = this.selectedEndpoints?.[field] || await resolvePlace(this.data[field]);
        return `${point.longitude},${point.latitude}`;
      };
      const [origin, destination] = await Promise.all([
        resolveEndpoint('origin'), resolveEndpoint('destination'),
      ]);
      if (!this.visible) return;
      this.clearSuggestions();
      this.stop();
      this.route = null;
      this.routeMarkers = [];
      this.setData({hasRoute:false, polylines:[], markers:[], status:'正在使用当前分支路网规划并复核点位…'});
      const route=await planRoute({origin, destination}, progress=>{
        if(this.visible) this.setData({status:`小程序本地规划中，已加载 ${progress.tiles || 0} 个路网瓦片…`});
      });
      if(!this.visible) return;
      if(!Array.isArray(route.coordinates) || route.coordinates.length<2) throw Error('路线数据不完整');
      this.route=route;
      const points=route.coordinates;
      const markerSize = {width:24, height:32, anchor:{x:0.5, y:0.97}};
      this.routeMarkers = [
        {id:1, ...points[0], ...markerSize, iconPath:'/assets/route-start.png', label:{content:'起点'}},
        {id:2, ...points[points.length-1], ...markerSize, iconPath:'/assets/route-end.png', label:{content:'终点'}},
      ];
      this.setData({
        hasRoute:true,
        polylines: [{points, color:'#168d78', width:6}],
        markers: this.routeMarkers,
        status: `路线约 ${(route.distanceMeters/1000).toFixed(1)} 公里，已完成本地点位复核。`,
      });
      wx.createMapContext('routeMap',this).includePoints({points,padding:[50,30,50,30]});
    } catch(e) {this.error(e);} finally {this.setData({busy:false});}
  },
  startSimulation() {
    if (this.starting || this.data.busy || this.data.navigating || !this.route || !this.visible) return;
    const sample = createSimulation(this.route);
    const startedAt = Date.now();
    this.setData({mode:'simulation', navigating:true});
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
    this.setData({starting:true, status:'正在开启前台定位…'});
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
      this.setData({mode:'live', navigating:true, status:'真实导航 · 等待可靠定位…'});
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
      width:20, height:20, anchor:{x:0.5, y:0.5},
    };
    this.setData({
      latitude, longitude,
      markers:[...this.routeMarkers, marker],
      status:`${mode} · ${cue.text}`,
    });
    if (cue.arrived) this.stop();
    if (cue.audio) this.speak(cue.audio);
  },
  stopNavigation() {
    this.stop();
    this.setData({status:'导航已停止'});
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
    this.setData({mode:'', navigating:false, markers:this.routeMarkers || []});
  },
  toggleVoice() {const voice=!this.data.voice;this.setData({voice});if(voice)this.speak('start');else this.audio.stop();},
  speak(name) {if(this.data.voice && this.audio){this.audio.stop();this.audio.src=`/audio/${name}.m4a`;this.audio.play();}},
  settings() {wx.openSetting({});},
  privacy() {wx.openPrivacyContract({fail:e=>this.error(e)});},
  onShow() {this.visible=true;},
  onHide() {
    this.visible = false;
    if (this.data.navigating || this.starting) {
      this.stop();
      this.setData({status:'导航已停止，回到前台后可重新开始。'});
    } else if (this.audio) this.audio.stop();
  },
  onUnload() {this.searchToken=null;this.visible=false;this.unloaded=true;this.stop();this.audio.destroy();}
});
