import AVFoundation
#if DEBUG
import OSLog
#endif

enum NavigationVoice {
    static let enabledKey = "smartmap.navigationVoiceEnabled"
    static let rateKey = "smartmap.navigationVoiceRate"
    static let normalRate = 0.92

    private static let mandarinVoice = AVSpeechSynthesisVoice.speechVoices()
        .filter { $0.language == "zh-CN" }
        .sorted {
            if $0.quality != $1.quality { return $0.quality.rawValue > $1.quality.rawValue }
            return $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
        .first ?? AVSpeechSynthesisVoice(language: "zh-CN")

    #if DEBUG
    static let trace = Logger(subsystem: "com.smartmap.ios", category: "NavigationTiming")
    private static let playbackTrace = PlaybackTrace()

    private final class PlaybackTrace: NSObject, AVSpeechSynthesizerDelegate {
        func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
            NavigationVoice.trace.debug("Speech started=\(Date().timeIntervalSince1970)")
        }
    }
    #endif

    static func makeSynthesizer(tracePlayback: Bool = false) -> AVSpeechSynthesizer {
        let synthesizer = AVSpeechSynthesizer()
        synthesizer.usesApplicationAudioSession = false
        #if DEBUG
        if tracePlayback { synthesizer.delegate = playbackTrace }
        #endif
        return synthesizer
    }

    static func stop(_ synthesizer: AVSpeechSynthesizer) {
        guard synthesizer.isSpeaking || synthesizer.isPaused else { return }
        synthesizer.stopSpeaking(at: .immediate)
    }

    static func play(_ text: String, rate: Double, using synthesizer: AVSpeechSynthesizer, interrupt: Bool = true) {
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = mandarinVoice
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate * Float(rate)
        if interrupt { stop(synthesizer) }
        synthesizer.speak(utterance)
    }
}
