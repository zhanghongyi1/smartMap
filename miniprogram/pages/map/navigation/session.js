const { call, locationPermission } = require('../../../utils/permissions');
const { createNavigation, usableFix, withMotion, maxFixAge } = require('../../../utils/navigation');
const {readCoverage} = require('../../../utils/road-updates');
const {coverageLines, fenceLines, routeLines} = require('../route-overlays');
const { activeFence, monitorFence } = require('../../../utils/road-fence');

module.exports = {
  navigationAction() {
    if (this.starting || this.data.busy) return;
    if (this.data.navigating) {
      this.resumeFollowing();
      return;
    }
    return this.start();
  },
  setCoverage(bounds) {
    const fence = activeFence(bounds);
    this.fenceLines = bounds ? coverageLines(fence) : fenceLines;
    this.checkFence = monitorFence(fence);
  },
  initializeNavigation() {
    this.setCoverage();
    this.locationListener = fix => this.handleLocationFix(fix);
  },
  restoreCoverage() {
    // Let the first render finish before checking for a downloaded road file.
    const bounds = readCoverage();
    if (bounds) this.setCoverage(bounds);
    this.setData({mapLines:this.data.hasRoute ? routeLines(this.activeRoute, this.routeAlternatives, this.fenceLines) : this.fenceLines});
  },
  handleLocationFix(fix) {
    if (!usableFix(fix)) return;
    if (this.starting && this.startToken && this.data.mode !== 'live') {
      if (!this.pendingLiveFix || (fix.timestamp ?? Date.now()) >= (this.pendingLiveFix.timestamp ?? 0)) {
        this.pendingLiveFix = {...fix, timestamp:fix.timestamp ?? Date.now()};
      }
      return;
    }
    if (this.data.mode !== 'live' || !this.navigate || this.replanToken) return;
    if (fix.timestamp && fix.timestamp <= this.latestFix?.timestamp) return;
    this.latestFix = withMotion(fix, this.latestFix);
    const {heading} = this.latestFix;
    const {outside, exited} = this.checkFence(fix);
    if (this.data.outsideFence !== outside) this.setData({outsideFence:outside});
    if (exited) this.speak('outside');
    this.watchForFix();
    if (this.data.returnWaiting) {
      this.returnToOrigin();
      return;
    }
    const cue = this.navigate(this.latestFix, this.data.voiceRate);
    if (!cue) {
      if (!this.navigationPosition || !Number.isFinite(this.navigationProgress)) {
        this.updateNavigation(this.latestFix, {text:'正在匹配当前位置…', bearing:heading, waitingForMatch:true});
      }
      return;
    }
    this.updateNavigation(this.latestFix, outside && cue.offRoute ? {...cue, audio:undefined} : cue);
    if (cue.reroute && this.tripDestination && !outside) {
      if (cue.awaitingDeparture) {
        if (Date.now() < this.departureRetryAt) return;
        this.departureRetryAt=Date.now()+15000;
      }
      this.replan(cue.departureFix || this.latestFix, this.tripDestination);
    }
  },
  async start() {
    if (this.starting || this.data.busy || this.data.navigating || this.replanToken || !this.activeRoute || !this.visible) return;
    this.starting = true;
    const token = this.startToken = {};
    this.resetNavigationPose();
    this.setCameraOffset(false);
    this.departureRetryAt=0;
    this.latestPrompt=null;
    this.setData({starting:true, navigating:true, following:true, overview:false,
      awaitingDeparture:true, ...this.departureView(),
      navigationFeedback:false, speedLabel:'—', trip:null, status:'正在开启前台定位…'});
    try {
      await locationPermission();
      if (this.startToken !== token) return;
      this.navigate = createNavigation(this.activeRoute,{confirmDeparture:true, live:true});
      if (!await this.activateLocation(() => this.startToken === token)) return;
      this.setData({
        mode:'live', status:'真实导航 · 等待可靠定位…', arrived:false, offRoute:false,
      });
      this.watchForFix();
      this.speak('start');
      const firstFix = this.pendingLiveFix;
      this.pendingLiveFix = null;
      if (firstFix) this.handleLocationFix(firstFix);
    } catch (error) {
      if (this.startToken === token) {
        this.stop();
        this.error(error);
        this.showDriverPreview();
      }
    } finally {
      if (this.startToken === token) {
        this.starting = false;
        this.setData({starting:false});
      }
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
        this.stopVoice();
        this.latestPrompt = null;
        this.setData({status:'真实导航 · 等待可靠定位…', guidance:null, trip:null, speedLabel:'—'});
      }
    }, maxFixAge);
  },
  stopNavigation() {
    if (this.replanToken) return this.backToPlanning();
    this.stop();
    this.setData({status:'导航已停止', navigationFeedback:true}, () => this.showDriverPreview());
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
    this.starting = false;
    this.startToken = null;
    this.pendingLiveFix = null;
    this.suspendedLive = false;
    this.replanToken = null;
    this.returnFixToken = null;
    this.simulationPlayback = null;
    clearInterval(this.simulationTimer);
    this.simulationTimer = null;
    this.stopLocation();
    this.navigate = null;
    this.simulation = null;
    this.latestFix = null;
    this.resetNavigationPose();
    this.stopVoice();
    this.setData({mode:'', awaitingDeparture:false, starting:false, navigating:false, following:false, overview:false, driverView:false, zoom:16, mapRotation:0,
      currentRoad:'', ...(this.data.sheet === 'options' ? {sheet:''} : {}),
      markers:this.routeMarkers || [], arrived:false, offRoute:false, replanning:false, replanError:'', trip:null,
      simulationRunning:false, outsideFence:false,
      returnWaiting:false, guidance:null, guidanceStatus:'', arrivalNotice:''});
  },
  async resumeLiveNavigation() {
    if (!this.suspendedLive) return;
    this.suspendedLive = false;
    const token = this.startToken = {};
    try {
      if (await this.activateLocation(() => this.startToken === token)) this.watchForFix();
    } catch (error) {
      if (this.startToken !== token) return;
      this.stop();
      this.error(error);
      this.showDriverPreview();
    }
  },
  suspendNavigation() {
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
        this.stopVoice();
        return;
      }
      this.startToken = null;
      this.replanToken = null;
      this.suspendedLive = true;
      this.stopLocation();
      this.stopVoice();
      this.latestFix = null;
      this.setData({status:'真实导航 · 等待可靠定位…', guidance:null, trip:null, speedLabel:'—', replanning:false, returnWaiting:false});
      return;
    }
    if (this.data.navigating || this.starting) {
      this.stop();
      this.setData({status:'导航已停止，回到前台后可重新开始。', navigationFeedback:true});
    } else this.stopVoice();
  },
};
