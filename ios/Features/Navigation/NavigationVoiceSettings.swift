import SwiftUI

struct NavigationSoundPicker: View {
    @Binding var mode: NavigationSoundMode

    var body: some View {
        Picker("语音播报", selection: $mode) {
            ForEach(NavigationSoundMode.allCases, id: \.self) { option in
                Text(option.rawValue).tag(option)
            }
        }
    }
}

struct NavigationVoiceSettings: View {
    @AppStorage(NavigationVoice.modeKey) private var mode = NavigationVoice.defaultMode
    @AppStorage("smartmap.backgroundNavigation") private var backgroundNavigation = true
    @AppStorage(NavigationVoice.backgroundKey) private var backgroundVoice = false
    @AppStorage(NavigationVoice.remindersKey) private var reminders = true
    @AppStorage(NavigationVoice.rateKey) private var rate = NavigationVoice.normalRate
    @State private var preview = NavigationVoice.makeSynthesizer()

    var body: some View {
        Group {
            voiceControls
            previewControl
        }
        .onChange(of: rate) { _, _ in NavigationVoice.stop(preview) }
        .onChange(of: mode) { _, _ in NavigationVoice.stop(preview) }
        .onDisappear { NavigationVoice.stop(preview) }
    }

    private var voiceControls: some View {
        Section {
            NavigationSoundPicker(mode: $mode).pickerStyle(.segmented)
            Toggle("沿途提醒", isOn: $reminders).disabled(mode != .guidance)
            Toggle("锁屏及后台继续播报", isOn: $backgroundVoice)
                .disabled(!backgroundNavigation || mode == .muted)
            Picker("播报语速", selection: $rate) {
                Text("慢").tag(0.80)
                Text("标准").tag(NavigationVoice.normalRate)
                Text("快").tag(1.06)
            }
        } header: {
            Text("导航语音")
        } footer: {
            Text(mode == .alerts ? "仅提醒会播报拥堵、定位、路线变化和到达，省略转向与车道指引。" :
                 mode == .muted ? "导航期间不自动播报，路线提示仍会显示。" :
                 "沿途提醒会补充当前道路、直行路口和终点预告。关闭后仍会播报关键转向与变道提示。")
            if !backgroundNavigation { Text("后台播报需要先在设置中开启锁屏时继续更新导航进度。") }
        }
    }

    private var previewControl: some View {
        Section {
            Button("试听导航语音", systemImage: "play.circle.fill") {
                NavigationVoice.play("前方一百米，右转。前方五十米，直行通过路口。",
                                     rate: rate, using: preview)
            }
        }
    }
}
