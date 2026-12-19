const { call } = require('../../../utils/permissions');
const localPlanner = require('../../../utils/local-planner');
const { createNavigation, createSimulation, usableFix, planningHeading } = require('../../../utils/navigation');

module.exports = {
  rerouteFromFix() {
    if (this.data.mode !== 'live' || this.data.arrived || this.data.outsideFence || !this.tripDestination) return;
    if (usableFix(this.latestFix)) this.replan(this.latestFix, this.tripDestination);
    else this.setData({status:'真实导航 · 等待可靠定位后重新规划。'});
  },
  async returnToOrigin() {
    if (!this.departure || this.returnTrip || this.replanToken || this.starting || this.data.busy || !this.route) return;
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
    if (from) return this.replan(from, this.departure, true);
  },
  async replan(from, to, returning = false) {
    const preview = !this.data.navigating;
    if (!to || this.replanToken || (preview && (!returning || !this.data.hasRoute))) return;
    const token = this.replanToken = {};
    const live = this.data.mode === 'live';
    const wasRunning = this.data.simulationRunning;
    if (this.data.mode === 'simulation') this.pauseSimulation();
    if (live && returning) this.audio?.stop();
    const origin = `${from.longitude},${from.latitude}`;
    const destination = `${to.longitude},${to.latitude}`;
    const originName = live ? '当前位置' : this.data.destination;
    this.setData({replanning:true, returnWaiting:false, replanError:'',
      status:returning ? '正在规划返航路线…' : '正在从当前位置重新规划避让路线…'});
    try {
      if (live && !returning) this.speak('reroute');
      const route = await localPlanner.planRoute({origin, destination, allowRuralRoads:this.data.allowRuralRoads !== false,
        originHeading:live ? planningHeading(from) : undefined});
      if (this.replanToken !== token) return;
      if (live && !this.locationRequested && !await this.activateLocation(() => this.replanToken === token)) return;
      this.returnTrip ||= returning;
      this.tripDestination = to;
      this.plannedLiveOrigin = live ? from : null;
      this.selectedEndpoints = {origin:from, destination:to};
      this.resetNavigationPose();
      this.setData({origin:originName, destination:to.name, trip:null, offRoute:false, arrived:false});
      this.applyRoute(route, origin, destination);
      if (preview) return;
      if (live) {
        this.navigate = createNavigation(this.route);
        const cue = this.navigate(from);
        if (cue) this.updateNavigation(from, cue);
        if (!this.data.arrived) this.watchForFix();
        if (this.data.overview) this.fitRoute();
      } else {
        this.simulation = createSimulation(this.route);
        this.simulationElapsed = 0;
        const frame = createSimulation(this.route)(0, 1);
        this.updateNavigation(frame.position, {...frame, audio:undefined}, {initialView:{simulationRunning:false}});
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
};
