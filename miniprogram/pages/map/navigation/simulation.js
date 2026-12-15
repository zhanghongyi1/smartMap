const { createSimulation } = require('../../../utils/navigation');

module.exports = {
  startSimulation() {
    if (this.starting || this.data.busy || this.data.navigating || !this.route || !this.visible) return;
    try {
      this.simulation = createSimulation(this.route);
    } catch (error) {
      this.error(error);
      return;
    }
    this.simulationElapsed = 0;
    this.resetNavigationPose();
    this.playSimulation({
      mode:'simulation', navigating:true, following:true, overview:false, driverView:false,
      navigationFeedback:false,
    });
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
  playSimulation(initialView = {}) {
    if (!this.simulation || !this.visible) return;
    clearInterval(this.simulationTimer);
    this.simulationTimer = null;
    const playback = this.simulationPlayback = {};
    const frame = this.simulation(this.simulationElapsed, 1);
    if (!this.simulationElapsed) this.speak('start');
    this.updateNavigation(frame.position, frame, {
      initialView:{...initialView, simulationRunning:true, arrived:false},
      onRendered:() => {
        if (playback !== this.simulationPlayback || !this.data.simulationRunning || !this.visible || frame.arrived) return;
        let previous = Date.now();
        this.simulationTimer = setInterval(() => {
          if (playback !== this.simulationPlayback || !this.data.simulationRunning) return;
          const now = Date.now();
          this.simulationElapsed += Math.max(0, now - previous) * this.data.simulationRate;
          previous = now;
          const next = this.simulation(this.simulationElapsed, 1);
          this.updateNavigation(next.position, next);
        // Let the native map finish rotating before the next center update.
        // Playback distance still follows elapsed time and the selected rate.
        }, 500);
      },
    });
  },
  pauseSimulation() {
    this.simulationPlayback = null;
    clearInterval(this.simulationTimer);
    this.simulationTimer = null;
    this.audio?.stop();
    this.setData({simulationRunning:false, speedLabel:'0'});
  },
  setSimulationRate(event) {
    const rate = [1, 5, 15][Number(event.detail.value)];
    if (rate) this.setData({simulationRate:rate});
  },
};
