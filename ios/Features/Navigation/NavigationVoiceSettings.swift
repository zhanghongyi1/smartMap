import SwiftUI
import AVFoundation

struct NavigationVoiceSettings: View {
    @AppStorage(NavigationVoice.enabledKey) private var enabled = true
    @AppStorage(NavigationVoice.rateKey) private var rate = NavigationVoice.normalRate
    @AppStorage(NavigationVoice.preferenceKey) private var voiceIdentifier = ""
    @State private var voices = NavigationVoice.available
    @State private var preview = NavigationVoice.makeSynthesizer()

    private var selection: Binding<String> {
        Binding {
            voices.contains { $0.identifier == voiceIdentifier } ? voiceIdentifier : ""
        } set: { identifier in
            voiceIdentifier = identifier
            NavigationVoice.stop(preview)
        }
    }

    var body: some View {
        Section("导航语音") {
            Toggle("语音播报", isOn: $enabled)
            Picker("导航音色", selection: selection) {
                Text("自动选择普通话").tag("")
                ForEach(voices, id: \.identifier) { voice in
                    Text(label(for: voice)).tag(voice.identifier)
                }
            }
            Picker("播报语速", selection: $rate) {
                Text("慢").tag(0.80)
                Text("标准").tag(NavigationVoice.normalRate)
                Text("快").tag(1.06)
            }
            Button("试听导航语音", systemImage: "speaker.wave.2.fill") {
                NavigationVoice.play("前方一百米，右转。前方五十米，直行通过路口。",
                                     identifier: selection.wrappedValue, rate: rate, using: preview)
            }
        }
        .onChange(of: rate) { _, _ in NavigationVoice.stop(preview) }
        .onAppear { voices = NavigationVoice.available }
        .onDisappear { NavigationVoice.stop(preview) }
    }

    private func label(for voice: AVSpeechSynthesisVoice) -> String {
        let language = switch voice.language {
        case "zh-CN": "普通话"
        case "zh-TW": "台湾国语"
        case "zh-HK": "粤语"
        default: voice.language
        }
        let quality = switch voice.quality {
        case .premium: "优质"
        case .enhanced: "增强"
        default: ""
        }
        return [voice.name, language, quality].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}
