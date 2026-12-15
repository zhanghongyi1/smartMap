module.exports = {
  initializeVoice() {
    this.setData({
      voice:wx.getStorageSync?.('smartmap.voice') !== false,
      voiceRate:wx.getStorageSync?.('smartmap.voiceRate') || 1,
    });
    this.audio = wx.createInnerAudioContext();
    this.audio.obeyMuteSwitch = true;
    this.audio.onError(() => this.setData({status:'音频播放失败，请查看文字引导并检查音量。'}));
  },
  toggleVoice() {
    const voice = !this.data.voice;
    this.setData({voice}, () => {
      if (voice) this.speak('start');
      else this.audio.stop();
    });
    try {
      wx.setStorageSync('smartmap.voice', voice);
    } catch (error) {
      wx.showToast({title:'本次已生效，无法保存语音设置', icon:'none'});
    }
  },
  setVoiceRate(event) {
    const voiceRate = [0.8, 1, 1.2][Number(event.detail.value)];
    if (!voiceRate) return;
    this.setData({voiceRate});
    wx.setStorageSync?.('smartmap.voiceRate', voiceRate);
    this.speak('start');
  },
  speak(name) {if(this.data.voice && this.audio){this.audio.stop();this.audio.playbackRate=this.data.voiceRate;this.audio.src=`/audio/${name}.m4a`;this.audio.play();}},
};
