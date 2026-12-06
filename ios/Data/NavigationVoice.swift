import AVFoundation

enum NavigationVoice {
    static let preferenceKey = "smartmap.navigationVoice"
    static let enabledKey = "smartmap.navigationVoiceEnabled"
    static let rateKey = "smartmap.navigationVoiceRate"
    static let normalRate = 0.92

    static var available: [AVSpeechSynthesisVoice] {
        AVSpeechSynthesisVoice.speechVoices()
            .filter { $0.language.hasPrefix("zh-") }
            .sorted {
                if $0.language != $1.language { return $0.language < $1.language }
                if $0.quality != $1.quality { return $0.quality.rawValue > $1.quality.rawValue }
                return $0.name.localizedStandardCompare($1.name) == .orderedAscending
            }
    }

    static func makeSynthesizer() -> AVSpeechSynthesizer {
        let synthesizer = AVSpeechSynthesizer()
        synthesizer.usesApplicationAudioSession = false
        return synthesizer
    }

    static func stop(_ synthesizer: AVSpeechSynthesizer) {
        guard synthesizer.isSpeaking || synthesizer.isPaused else { return }
        synthesizer.stopSpeaking(at: .immediate)
    }

    static func play(_ text: String, identifier: String, rate: Double, using synthesizer: AVSpeechSynthesizer, interrupt: Bool = true) {
        let voice = identifier.isEmpty ? nil : AVSpeechSynthesisVoice(identifier: identifier)
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice ?? available.first { $0.language == "zh-CN" }
            ?? AVSpeechSynthesisVoice(language: "zh-CN")
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate * Float(rate)
        if interrupt { stop(synthesizer) }
        synthesizer.speak(utterance)
    }
}
