const {call} = require('../../../utils/permissions');
const {queryTraffic} = require('../../../utils/route-traffic');

module.exports = {
  async checkRouteTraffic() {
    const route = this.activeRoute;
    if (!route || this.data.checkingTraffic || this.data.replanning) return;
    const active = () => !this.unloaded && route === this.activeRoute;
    this.setData({checkingTraffic:true});
    try {
      const {confirm} = await call('showModal',{
        title:'查询所选路线拥堵',
        content:'仅本次将路线起终点和最多 24 个沿途坐标发送到腾讯地图查询路况。3 分钟内提示前方拥堵，不改变本地规划路线。',
        confirmText:'查询',
      });
      if (!confirm || !active()) return;
      const traffic = await queryTraffic(route);
      if (!active()) return;
      this.routeTraffic = traffic;
      this.setData({trafficNotice:!traffic ? '未找到匹配的同向路况' :
        '本次查询匹配到 ' + traffic.runs.length + ' 段连续拥堵，提醒有效期 3 分钟'});
    } catch (error) {
      if (active()) this.setData({trafficNotice:error.message || '暂时无法查询路况。'});
    } finally {
      if (active()) this.setData({checkingTraffic:false});
    }
  },
};
