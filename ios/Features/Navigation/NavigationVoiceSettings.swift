import SwiftUI

struct NavigationVoiceSettings: View {
    @AppStorage(NavigationVoice.enabledKey) private var enabled = true
    @AppStorage(NavigationVoice.rateKey) private var rate = NavigationVoice.normalRate
    @State private var preview = NavigationVoice.makeSynthesizer()

    var body: some View {
        Group {
            voiceControls
            previewControl
        }
        .onChange(of: rate) { _, _ in NavigationVoice.stop(preview) }
        .onDisappear { NavigationVoice.stop(preview) }
    }

    private var voiceControls: some View {
        Section("导航语音") {
            Toggle(isOn: $enabled) { Label("语音播报", systemImage: "speaker.wave.2") }
            Picker("播报语速", selection: $rate) {
                Text("慢").tag(0.80)
                Text("标准").tag(NavigationVoice.normalRate)
                Text("快").tag(1.06)
            }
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
