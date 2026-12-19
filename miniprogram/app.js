const {loadAvoidancePoints} = require('./utils/cameras');

App({
  onLaunch() {
    // Planning retries a failed preload and waits for the full snapshot.
    loadAvoidancePoints().catch(error => console.warn(error.message));
  },
});
