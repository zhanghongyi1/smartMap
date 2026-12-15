const { meters } = require('../../../utils/navigation');
const { uprightMarkers } = require('../route-overlays');
const directionSymbols = {
  左转:'turn-left', 右转:'turn-right', 走右转专用道:'turn-right', 掉头:'turn-back', 调头:'turn-back', 进入环岛:'turn-circle',
  偏左转:'slight-left', 靠左:'slight-left', 走左侧分岔:'slight-left',
  偏右转:'slight-right', 靠右:'slight-right', 走右侧分岔:'slight-right',
  左后转:'back-left', 右后转:'back-right', 向左并道:'merge-left', 向右并道:'merge-right',
  驶入匝道:'turn-sign', 匝道:'turn-sign', 汇入主路:'turn-sign', 汇入辅路:'turn-sign',
};
const directionSymbol = direction => directionSymbols[direction] || 'turn-up';

module.exports = {
  visibleNavigationLandmarks(overview) {
    const fullRoute = this.routeMarkers || [];
    if (!overview && Number.isFinite(this.navigationProgress)) {
      const start = Math.floor(this.navigationProgress / 40) * 40;
      if (this.markerWindow?.start !== start) {
        this.markerWindow = {start, markers:fullRoute.filter(marker =>
          marker.id !== 1 && (marker.distance === undefined || (marker.distance >= start && marker.distance <= start + 650)))};
      }
      return this.markerWindow.markers;
    }
    return fullRoute;
  },
  vehicleMarker(following = this.data.following) {
    if (!this.navigationPosition) return null;
    const arrow = Number.isFinite(this.vehicleBearing);
    if (following && arrow) return null;
    return {
      // The native marker rotates with the map. Supply its heading relative to north.
      id:3, ...this.navigationPosition, rotate:this.vehicleBearing ?? 0,
      iconPath:arrow ? '/assets/route-vehicle.png' : '/assets/route-position.png',
      width:arrow ? 36 : 20, height:arrow ? 36 : 20, anchor:{x:0.5, y:0.5}, zIndex:4,
    };
  },
  navigationMarkers(overview = this.data.overview, following = this.data.following, rotation = this.data.mapRotation) {
    const landmarks = this.visibleNavigationLandmarks(overview);
    const vehicle = this.vehicleMarker(following);
    this.renderedLandmarks = landmarks;
    this.renderedVehicle = vehicle;
    const signs = uprightMarkers(landmarks, rotation);
    return vehicle ? [...signs, vehicle] : signs;
  },
  navigationMarkerPatch(rotation = this.data.mapRotation) {
    const landmarks = this.visibleNavigationLandmarks(this.data.overview);
    const previous = this.renderedVehicle;
    const vehicle = this.vehicleMarker();
    if (landmarks !== this.renderedLandmarks || !!previous !== !!vehicle) {
      return {markers:this.navigationMarkers(this.data.overview, this.data.following, rotation)};
    }
    if (!vehicle) {
      const patch = {};
      if (rotation !== this.data.mapRotation) {
        landmarks.forEach((_, index) => { patch[`markers[${index}].rotate`] = (360 - rotation) % 360; });
      }
      return patch;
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
    this.followCenter = null;
    this.renderedLandmarks = null;
    this.renderedVehicle = null;
  },
  followNavigationPosition(position, cue, view) {
    const {latitude, longitude} = cue.position || position;
    const target = {latitude, longitude};
    const displacement = this.navigationPosition ? meters(target, this.navigationPosition) : Infinity;
    const simulation = view.mode === 'simulation';
    const lowSpeed = !Number.isFinite(position.speed) || position.speed < 2;
    const minimumMovement = lowSpeed ? Math.max(1.5, Math.min(5, (position.accuracy || 0) / 4)) : 1.5;
    const bearing = cue.offRoute ? position.heading : cue.bearing;
    const heading = Number.isFinite(bearing) ? (360 + bearing) % 360 : null;
    // Cross the corner in the same frame as the heading change, even at low speed.
    const corner = !cue.offRoute && heading != null && this.vehicleBearing != null
      && Math.abs((heading - this.vehicleBearing + 540) % 360 - 180) >= 30;
    const moved = simulation || displacement >= minimumMovement || cue.arrived || corner;
    if (moved) this.navigationPosition = target;
    if (heading != null && (moved || this.vehicleBearing == null)) {
      this.vehicleBearing = heading;
    }
    if (!view.following) return {};
    const patch = {};
    if (this.followCenter !== this.navigationPosition) {
      this.followCenter = this.navigationPosition;
      Object.assign(patch, this.followCenter);
    }
    if (this.vehicleBearing != null) {
      const mapRotation = (360 - this.vehicleBearing) % 360;
      if (!view.driverView) Object.assign(patch, this.driverViewAt(mapRotation));
      else if (mapRotation !== this.data.mapRotation) patch.mapRotation = mapRotation;
    }
    return patch;
  },
  updateNavigation(position, cue, {initialView, onRendered} = {}) {
    const view = initialView ? {...this.data, ...initialView} : this.data;
    const mode = view.mode === 'simulation' ? '模拟导航' : '真实导航';
    this.navigationProgress = cue.progress;
    const camera = this.followNavigationPosition(position, cue, view);
    const lanes = (cue.lanes || []).map((lane, index) => ({
      ...lane, number:index + 1, arrows:lane.directions.length ? lane.directions.map(directionSymbol) : ['turn-none'],
    }));
    const recommended = lanes.filter(lane => lane.selected).map(lane => lane.number).join('、');
    const guidance = {
      lanes, recommended, laneText:cue.laneText || '', signalMeters:cue.signalMeters || 0,
      branches:(cue.branches || []).map((branch, index) => ({
        ...branch, id:index, arrow:directionSymbol(branch.direction),
      })),
      maneuver:cue.maneuver ? {
        ...cue.maneuver, arrow:directionSymbol(cue.maneuver.direction),
        distance:cue.maneuver.meters < 1000 ? String(cue.maneuver.meters)
          : String(Math.round(cue.maneuver.meters / 100) / 10),
        unit:cue.maneuver.meters < 1000 ? '米' : '公里',
      } : null,
    };
    const speed = view.mode === 'simulation' ? (cue.arrived ? 0 : 50)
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
      ...initialView, ...camera,
      ...(initialView ? {markers:this.navigationMarkers(view.overview, view.following, camera.mapRotation ?? view.mapRotation)} : this.navigationMarkerPatch(camera.mapRotation)),
      status:`${mode} · ${cue.text}`,
      guidanceStatus:cue.arrived ? '已到达' : cue.offRoute ? '已偏航' : cue.waitingForMatch ? cue.text
        : view.mode === 'simulation' ? '继续直行' : '沿路线行驶',
      arrivalNotice:cue.arrived && this.route?.destinationGapMeters >= 80 ? cue.text : '',
      guidance, showVehicleOverlay:view.following && Number.isFinite(this.vehicleBearing),
      trip, speedLabel:String(speed), currentRoad:cue.currentRoad || '', offRoute:!!cue.offRoute,
    }, camera.driverView || onRendered ? () => {
      if (!camera.driverView || !this.data.following || !this.data.navigating) {
        onRendered?.();
        return;
      }
      if (!onRendered) {
        this.setCameraOffset(true, true);
        return;
      }
      // Some map runtimes do not acknowledge camera operations.
      let positioned = false;
      const finish = () => {
        if (positioned) return;
        positioned = true;
        clearTimeout(timeout);
        onRendered();
      };
      const timeout = setTimeout(finish, 350);
      this.setCameraOffset(true, true, finish);
    } : undefined);
    if (cue.arrived) {
      if (this.data.mode === 'simulation') this.pauseSimulation();
      else this.stopLocation();
      this.setData({arrived:true, navigationFeedback:true});
    }
    if (cue.audio) this.speak(cue.audio);
  },
};
