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
const { fenceLines } = require('./route-overlays');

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
      traffic:wx.getStorageSync?.('smartmap.traffic') !== false,
      mapLines:fenceLines,
    });
  },
  onShow() {
    this.visible = true;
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
    this.suspendNavigation();
  },
  onUnload() {
    this.searchToken = null;
    this.visible = false;
    this.unloaded = true;
    this.stop();
    this.audio.destroy();
  },
  closeSheet() {
    this.favoriteToken = null;
    this.searchSession = null;
    this.clearSuggestions();
    this.setData({sheet:'', focusSearch:false}, () => {
      if (this.data.driverView && this.data.following) this.setCameraOffset(true, true);
      else if (this.data.hasRoute && !this.data.navigating && !this.starting) {
        if (this.data.overview) this.fitRoute();
        else this.showDriverPreview();
      }
    });
  },
  openOverview() {
    this.setData({sheet:''}, () => this.fitRoute());
  },
  replanFromOptions() {
    this.closeSheet();
    this.rerouteFromFix();
  },
  openSheet(event) {
    if (event.currentTarget.dataset.sheet === 'favorites') this.initializeFavorites();
    this.setData({sheet:event.currentTarget.dataset.sheet});
  },
  error(e) { this.setData({navigationFeedback:true, status:e.message || e.errMsg || '操作失败，请检查权限或网络后重试。'}); },
  settings() {wx.openSetting({});},
  privacy() {wx.openPrivacyContract({fail:e=>this.error(e)});},
});
