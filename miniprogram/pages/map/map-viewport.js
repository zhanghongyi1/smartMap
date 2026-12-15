const { createRouteReplay } = require('../../engine/route-planner');

const { uprightMarkers } = require('./route-overlays');

const driverZoom = 17.5;

module.exports = {
  updateControlInsets() {
    const reportedStatusHeight = wx.getWindowInfo?.()?.statusBarHeight;
    const statusHeight = Number.isFinite(reportedStatusHeight) ? Math.max(0, reportedStatusHeight) : 20;
    const capsule = wx.getMenuButtonBoundingClientRect?.();
    const capsuleBottom = capsule?.bottom || (capsule?.top + capsule?.height);
    const controlsTop = Math.ceil(Math.max(statusHeight + 44, Number.isFinite(capsuleBottom) ? capsuleBottom : 0)) + 8;
    if (controlsTop !== this.data.controlsTop) this.setData({controlsTop});
  },
  toggleTraffic() {
    const traffic = !this.data.traffic;
    this.setData({traffic});
    wx.setStorageSync?.('smartmap.traffic', traffic);
  },
  setCameraOffset(driving, recenter = false, onPositioned, previewRoute) {
    const map = wx.createMapContext?.('routeMap', this);
    const token = this.cameraOffsetToken = {};
    const isCurrent = () => this.cameraOffsetToken === token && !this.unloaded && (!driving || (
      !this.data.sheet && (previewRoute
        ? this.route === previewRoute && this.data.driverView && !this.data.navigating && !this.starting
        : this.data.following)
    ));
    const setAnchor = anchor => {
      if (!isCurrent()) return;
      if (this.data.vehicleAnchor !== anchor) this.setData({vehicleAnchor:anchor});
      const centerOnVehicle = () => {
        const position = this.navigationPosition;
        if (recenter && isCurrent() && position && map?.moveToLocation) {
          map.moveToLocation(onPositioned ? {...position, complete:onPositioned} : position);
          return;
        }
        onPositioned?.();
      };
      if (map?.setCenterOffset) {
        map.setCenterOffset({offset:[0.5, anchor / 100], success:centerOnVehicle, fail:() => {
          if (!isCurrent()) return;
          this.setData({vehicleAnchor:50});
          centerOnVehicle();
        }});
      } else {
        centerOnVehicle();
      }
    };
    if (driving && map?.setCenterOffset) {
      this.getMapLayout((viewport, header, footer) => {
        if (previewRoute && viewport?.height > 0 && footer?.top > header?.bottom) {
          // Keep the vehicle at 72% of the visible road between the floating controls.
          const gap = footer.top - header.bottom;
          const y = header.bottom + Math.max(gap / 2, Math.min(gap * 0.72, gap - 30));
          return setAnchor(Math.round((y - viewport.top) / viewport.height * 100));
        }
        const available = viewport?.height > 0 && Number.isFinite(footer?.top)
          ? (footer.top - viewport.top - 30) / viewport.height * 100 : 72;
        setAnchor(Math.round(Math.max(50, Math.min(72, available))));
      });
    } else {
      setAnchor(50);
    }
    return map;
  },
  getMapLayout(callback) {
    const query = wx.createSelectorQuery?.();
    if (!query) {
      callback();
      return;
    }
    query.select('.map-viewport').boundingClientRect();
    query.select(this.data.navigating ? '.navigation-guidance' : '.header').boundingClientRect();
    query.select('.preview-bottom').boundingClientRect();
    query.exec(([viewport, header, footer]) => callback(viewport, header, footer));
  },
  showDriverPreview() {
    const route = this.route;
    if (!route || this.data.navigating || this.starting || this.unloaded) return;
    const replay = createRouteReplay(route.coordinates);
    const bearing = replay?.viewBearingAt(0);
    if (!Number.isFinite(bearing)) return this.fitRoute();
    this.cameraOffsetToken = null;
    // The native map can retain the camera set by includePoints when its bound center has not changed.
    const rotation = (360 - bearing) % 360;
    this.setData({overview:false, vehicleAnchor:50, showVehicleOverlay:true,
      markers:uprightMarkers((this.routeMarkers || []).filter(marker => marker.id !== 1), rotation),
      mapInstanceKey:this.data.mapInstanceKey + 1,
      ...this.driverViewAt(rotation), ...replay.pointAt(0),
    }, () => {
      if (this.route === route && this.data.driverView && !this.data.sheet && !this.data.navigating && !this.starting && !this.unloaded) {
        this.setCameraOffset(true, false, undefined, route);
      }
    });
  },
  fitRoute() {
    const route = this.route;
    if (!route) return;
    this.cameraOffsetToken = null;
    const canFit = () => this.route === route && this.data.overview && !this.data.following && !this.data.sheet && !this.unloaded;
    const fit = () => {
      if (!canFit()) return;
      const map = this.setCameraOffset(false);
      this.getMapLayout((viewport, header, footer) => {
        if (!canFit()) return;
        const top = viewport && header ? Math.max(42, Math.ceil(header.bottom - viewport.top) + 12) : 42;
        const bottom = viewport && footer ? Math.max(42, Math.ceil(viewport.bottom - footer.top) + 12) : 42;
        map?.includePoints({points:route.coordinates,padding:[top,30,bottom,30]});
      });
    };
    this.setData({following:false, overview:true, driverView:false, zoom:16, mapRotation:0,
      showVehicleOverlay:false,
      markers:(this.data.navigating || this.starting) ? this.navigationMarkers(true, false, 0) : this.routeMarkers,
    }, fit);
  },
  onMapRegionChange(event) {
    const cause = event.detail?.causedBy ?? event.causedBy;
    if (!['gesture', 'drag', 'scale'].includes(cause) || !this.route) return;
    if (cause === 'scale' && this.data.showVehicleOverlay) return;
    const rotation = event.detail?.rotate ?? this.data.mapRotation ?? 0;
    if (!this.data.following && !this.data.showVehicleOverlay && rotation === this.data.mapRotation) return;
    const markers = this.data.navigating
      ? this.navigationMarkers(this.data.overview, false, rotation)
      : uprightMarkers(this.routeMarkers, rotation);
    this.setData({following:false, showVehicleOverlay:false, mapRotation:rotation, markers});
  },
  resumeFollowing() {
    if ((!this.data.navigating && !this.starting) || this.data.following) return;
    const mapRotation = this.vehicleBearing == null ? 0 : (360 - this.vehicleBearing) % 360;
    this.followCenter = this.navigationPosition;
    const driverView = Number.isFinite(this.vehicleBearing) && !!this.navigationPosition;
    this.setData({
      following:true, overview:false, driverView, mapRotation,
      ...(driverView ? {zoom:driverZoom} : {}),
      showVehicleOverlay:Number.isFinite(this.vehicleBearing),
      ...this.navigationPosition, markers:this.navigationMarkers(false, true, mapRotation),
    }, () => {
      if (driverView) this.setCameraOffset(true, true);
    });
  },
  driverViewAt(mapRotation) {
    return {driverView:true, zoom:driverZoom, mapRotation};
  },
};
