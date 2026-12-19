const createPageState = require('./page-state');
const search = require('./search');
const favorites = require('./favorites');
const routePlanning = require('./route-planning');
const mapViewport = require('./map-viewport');
const navigationSession = require('./navigation/session');
const simulation = require('./navigation/simulation');
const replanning = require('./navigation/replanning');
const guidance = require('./navigation/guidance');
const voice = require('./navigation/voice');
const { checkpointMarkers, fenceLines } = require('./route-overlays');
const { routeDetails } = require('../../utils/navigation');

Page({
  data:createPageState(),
  ...search,
  ...favorites,
  ...routePlanning,
  ...mapViewport,
  ...navigationSession,
  ...simulation,
  ...replanning,
  ...guidance,
  ...voice,

  onLoad() {
    this.visible = true;
    this.initializeSearch();
    this.initializeNavigation();
    this.initializeVoice();
    this.updateControlInsets();
    this.setData({
      allowRuralRoads:wx.getStorageSync?.('smartmap.allowRuralRoads') !== false,
      traffic:wx.getStorageSync?.('smartmap.traffic') !== false,
      mapLines:fenceLines, markers:checkpointMarkers,
    });
  },
  setScreenAwake(keepScreenOn) {
    wx.setKeepScreenOn?.({
      keepScreenOn,
      fail:() => {
        if (keepScreenOn && this.visible) wx.showToast?.({title:'无法保持亮屏，请检查系统设置', icon:'none'});
      },
    });
  },
  onShow() {
    this.visible = true;
    this.syncCameraLayer();
    this.setScreenAwake(true);
    this.updateControlInsets();
    if (this.data.hasRoute && !this.data.navigating && !this.data.driverView && !this.data.overview) this.showDriverPreview();
    return this.resumeLiveNavigation();
  },
  onResize() {
    this.updateControlInsets();
    if (!this.data.driverView || this.data.sheet) return;
    if (this.data.following) this.setCameraOffset(true);
    else if (this.data.hasRoute && !this.data.navigating && !this.starting) {
      this.setCameraOffset(true, false, undefined, this.route);
    }
  },
  onHide() {
    this.visible = false;
    this.setScreenAwake(false);
    this.suspendNavigation();
  },
  onUnload() {
    if (this.visible) this.setScreenAwake(false);
    this.searchToken = null;
    this.visible = false;
    this.unloaded = true;
    this.stop();
    this.audio.destroy();
  },
  closeSheet() {
    const menu = this.data.sheet === 'options';
    this.favoriteToken = null;
    this.searchSession = null;
    this.clearSuggestions();
    this.setData({sheet:'', focusSearch:false}, () => {
      if (this.data.driverView && this.data.following) this.setCameraOffset(true, true);
      else if (!menu && this.data.hasRoute && !this.data.navigating && !this.starting) {
        if (this.data.overview) this.fitRoute();
        else this.showDriverPreview();
      }
    });
  },
  openOverview() {
    this.setData({sheet:''}, () => this.fitRoute());
  },
  closeDriverOverview() {
    this.setData({sheet:''}, () => this.showDriverPreview());
  },
  replanFromOptions() {
    this.closeSheet();
    this.rerouteFromFix();
  },
  openSheet(event) {
    const {sheet} = event.currentTarget.dataset;
    if (sheet === 'favorites') this.initializeFavorites();
    if (sheet === 'details') {
      this.setData({sheet, detailCue:routeDetails(this.route, this.navigationProgress ?? 0)});
      return;
    }
    this.setData({sheet});
  },
  error(e) { this.setData({navigationFeedback:true, status:e.message || e.errMsg || '操作失败，请检查权限或网络后重试。'}); },
  settings() {wx.openSetting({});},
  privacy() {wx.openPrivacyContract({fail:e=>this.error(e)});},
});
