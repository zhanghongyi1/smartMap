const { call } = require('../../utils/permissions');
const { parseCoordinates, uniquePlaces, coordinateKey, searchHistory, createSuggestionSearch } = require('../../utils/place-search');
const { createPlaceService } = require('../../utils/place-service');

const pageSize = 8;

module.exports = {
  initializeSearch() {
    this.placeService = createPlaceService();
    const remote = this.placeService?.suggest;
    this.searchSuggestions = createSuggestionSearch({remote});
    this.originSuggestions = createSuggestionSearch({remote});
    const recent = uniquePlaces(wx.getStorageSync?.('smartmap.recent'), true)
      .map(place => ({...place, key:coordinateKey(place)})).slice(0, 50);
    this.setData({recent});
  },
  clearDestination() {
    this.setEndpoint('destination','');
    this.openSearch({currentTarget:{dataset:{field:'destination'}}});
  },
  chooseExit() {
    if (!this.data.hasRoute || this.data.navigating || this.data.busy || this.starting) return;
    this.searchSession = {exit:true};
    this.clearSuggestions();
    this.setData({sheet:'origin',choosingExit:true,query:'',focusSearch:true});
  },
  openSearch(event) {
    const {field, history, parking} = event.currentTarget.dataset;
    if (field !== 'origin' && field !== 'destination') return;
    const query = history ? '' : parking ? `${this.data.destination} 停车场` : this.data[field];
    this.searchSession = {};
    this.clearSuggestions();
    this.setData({sheet:field, query, focusSearch:!history});
    this.showSuggestions(query);
  },
  input(event) {
    const query = event.detail.value;
    this.setData({query});
    this.showSuggestions(query);
  },
  async searchEndpoint(event) {
    const {sheet} = this.data;
    const entered = event?.detail?.value;
    const query = (typeof entered === 'string' ? entered : this.data.query).trim();
    if (!query || !['origin', 'destination'].includes(sheet)) return;
    const same = this.data.query.trim() === query;
    this.setData({query, focusSearch:false});
    if (parseCoordinates(query)) return this.useTypedAddress();
    if (same && this.data.suggestions.length) return;
    return this.showSuggestions(query, true);
  },
  clearSearchInput() {
    this.setData({query:'', focusSearch:true});
    this.showSuggestions('');
  },
  useTypedAddress() {
    const {sheet, query} = this.data;
    const value = query.trim();
    if (!value || !['origin', 'destination'].includes(sheet)) return;
    const exit = sheet==='origin' && this.searchSession?.exit;
    this.setEndpoint(sheet, value, parseCoordinates(value));
    this.setData({status:sheet === 'origin' ? '已保留输入的起点地址' : '已保留输入的目的地地址'});
    this.closeSheet();
    if (exit) return this.plan();
  },
  selectRecent(event) {
    if (this.data.sheet !== 'destination' || this.data.busy || this.data.navigating || this.starting) return;
    const {key, plan} = event.currentTarget.dataset;
    const place = this.data.recent.find(item => item.key === key);
    if (place) this.applyPlace(place, 'destination', plan === true);
  },
  selectSearchResult(event) {
    if (event.currentTarget.dataset.key) this.selectRecent(event);
    else this.selectSuggestion(event);
  },
  applyPlace(place, field = this.data.sheet, planNow = false) {
    const exit = field==='origin' && this.searchSession?.exit;
    this.setEndpoint(field, place.name, place);
    this.closeSheet();
    if (exit) return this.plan();
    if (planNow && field === 'destination') {
      if (this.data.origin) this.plan();
      else this.openSearch({currentTarget:{dataset:{field:'origin'}}});
    }
  },
  async clearRecent() {
    if (!this.data.recent.length) return;
    try {
      const {confirm} = await call('showModal', {title:'清空最近目的地', content:'将删除本机的最近目的地记录。'});
      if (!confirm) return;
      wx.setStorageSync('smartmap.recent', []);
      this.setData({recent:[], recentMatches:[], storageStatus:''});
    } catch (_) {
      this.setData({storageStatus:'无法清空最近目的地。'});
    }
  },
  rememberDestination(point) {
    const name = this.data.destination === '当前位置'
      ? point.longitude.toFixed(6) + ',' + point.latitude.toFixed(6) : this.data.destination;
    const place = {name, longitude:point.longitude, latitude:point.latitude,
      address:point.address || '', kind:point.kind || ''};
    const key = coordinateKey(place);
    const recent = uniquePlaces([{...place, key}, ...this.data.recent], true).slice(0, 50);
    try {
      wx.setStorageSync('smartmap.recent', recent);
    } catch (error) {
      this.setData({storageStatus:'无法保存最近目的地。'});
    }
    this.setData({recent});
  },
  async showSuggestions(value, retry = false) {
    const query = value.trim();
    const field = this.data.sheet;
    if (!query) {
      this.clearSuggestions();
      return null;
    }
    this.searchResults = [];
    const token = this.searchToken = {};
    const isCurrent = () => this.searchToken === token && this.data.sheet === field && !this.unloaded;
    const coordinates = parseCoordinates(query);
    this.setData({coordinateQuery:!!coordinates, localResults:false});
    const recentMatches = field === 'destination' ? searchHistory(this.data.recent, query).slice(0, 4) : [];
    if (coordinates) {
      this.setData({hasSearchQuery:true, suggestions:[], recentMatches:[], searchLoading:false, searchHint:'已识别 GCJ-02 坐标'});
      return null;
    }
    const search = field === 'origin' ? this.originSuggestions : this.searchSuggestions;
    if (!search) {
      this.setData({hasSearchQuery:true, suggestions:[], recentMatches, searchLoading:false,
        searchHint:'搜索尚未就绪，请重试。'});
      return [];
    }
    this.setData({hasSearchQuery:true, suggestions:[], recentMatches, searchLoading:true, searchHint:'正在搜索…'});
    try {
      const result = await search(query, isCurrent, retry);
      if (!result || !isCurrent()) return null;
      const {places:suggestions, remoteFailed} = result;
      this.searchResults = suggestions;
      this.setData({
        suggestions:suggestions.slice(0,pageSize), searchLoading:false,
        localResults:!!result.local && suggestions.length > 0,
        searchHint:suggestions.length ? '' : remoteFailed ? '地点联想暂不可用' : '未找到匹配地点',
      });
      return suggestions;
    } catch (error) {
      if (isCurrent()) this.setData({searchLoading:false, searchHint:error.message});
      return isCurrent() ? [] : null;
    }
  },
  loadMorePlaces() {
    const results = this.searchResults;
    if (!results || this.data.searchLoading || this.data.suggestions.length >= results.length) return;
    this.setData({suggestions:results.slice(0,this.data.suggestions.length + pageSize)});
  },
  clearSuggestions() {
    this.searchResults = [];
    this.searchToken = null;
    this.setData({hasSearchQuery:false, localResults:false, coordinateQuery:false, suggestions:[], recentMatches:[], searchLoading:false, searchHint:''});
  },
  selectSuggestion(event) {
    if (this.data.busy || this.data.navigating || this.starting) return;
    const {sheet, suggestions} = this.data;
    if (sheet !== 'origin' && sheet !== 'destination') return;
    const {index, plan} = event.currentTarget.dataset;
    const result = suggestions[Number(index)];
    if (result) this.applyPlace(result, sheet, plan === true);
  },
};
