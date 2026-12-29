import SwiftUI
import CoreLocation

struct DirectionBadge: View {
    @ObservedObject var location: CurrentLocation
    @ObservedObject private var sensors: DirectionSensors
    @State private var showingDetails = false

    init(location: CurrentLocation) {
        self.location = location
        self.sensors = location.sensors
    }

    var body: some View {
        let travel = DirectionReading.travel(location.latest)
        let reading = travel ?? sensors.phone
        Button { showingDetails = true } label: {
            VStack(spacing: 3) {
                HStack(spacing: 4) {
                    Image(systemName: reading == nil ? "safari" : "location.north.fill")
                        .rotationEffect(.degrees(reading?.degrees ?? 0))
                    Text(travel == nil ? "手机" : "行驶")
                }.font(.caption2.weight(.medium)).foregroundStyle(NavigationPalette.accent)
                Text(reading?.label ?? (CLLocationManager.headingAvailable() ? "测向中" : "方向数据")).font(.caption.bold().monospacedDigit())
            }
            .frame(minWidth: 66, minHeight: 46)
            .padding(.horizontal, 5)
            .background(NavigationPalette.controlFill, in: RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("directionBadge")
        .accessibilityHint("查看方向、定位和陀螺仪数据")
        .sheet(isPresented: $showingDetails) { DirectionPanel(location: location) }
    }
}

struct DirectionPanel: View {
    @ObservedObject var location: CurrentLocation
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        AppSheet(title: "方向与运动", closeTitle: "完成", onClose: { dismiss() }) {
            TimelineView(.periodic(from: .now, by: 0.25)) { context in
                let phone = location.sensors.phone
                let motion = location.sensors.motion
                let fix = location.latest.flatMap { $0.isUsableForNavigation(at: context.date) ? $0 : nil }
                let travel = DirectionReading.travel(fix, now: context.date)
                Form {
                    Section {
                        LabeledContent("手机朝向", value: phone?.label ?? "—")
                        if let phone {
                            LabeledContent("方向基准", value: phone.source == .trueNorth ? "真北" : "磁北")
                            LabeledContent("方向精度", value: phone.accuracy.map { "±\(Int($0.rounded()))°" } ?? "—")
                        } else if !CLLocationManager.headingAvailable() {
                            Text("此设备不支持指南针").foregroundStyle(.secondary)
                        } else {
                            Text("等待可靠方向，请远离磁性支架等干扰源。").foregroundStyle(.secondary)
                        }
                    } footer: {
                        Text("以手机顶部为准。行驶时使用定位航向，转动手机不会改变路线。")
                    }
                    Section("行驶数据") {
                        LabeledContent("行驶方向", value: travel?.label ?? "—")
                        if let travel {
                            LabeledContent("航向来源", value: travel.source.rawValue)
                            if let accuracy = travel.accuracy {
                                LabeledContent("航向精度", value: "±\(Int(accuracy.rounded()))°")
                            }
                        }
                        LabeledContent("速度", value: fix?.speedMetersPerSecond.map { String(format: "%.1f km/h", $0 * 3.6) } ?? "—")
                        LabeledContent("定位精度", value: fix.map { "±\(Int($0.accuracy.rounded())) 米" } ?? "—")
                    }
                    Section {
                        if let motion {
                            LabeledContent("水平转速", value: rate(motion.turnRate))
                            LabeledContent("X 轴", value: rate(motion.rotation.x))
                            LabeledContent("Y 轴", value: rate(motion.rotation.y))
                            LabeledContent("Z 轴", value: rate(motion.rotation.z))
                            LabeledContent("俯仰角", value: String(format: "%.1f°", motion.pitch))
                            LabeledContent("横滚角", value: String(format: "%.1f°", motion.roll))
                        } else {
                            Text(location.sensors.supportsGyroscope ? "等待运动数据" : "此设备不支持陀螺仪")
                                .foregroundStyle(.secondary)
                        }
                    } header: { Text("陀螺仪与姿态") }
                      footer: { Text("水平转速以顺时针为正。各轴数据采用手机自身坐标系。") }
                }
                .monospacedDigit()
            }
        }
    }

    private func rate(_ value: Double) -> String {
        String(format: "%.1f°/秒", abs(value) < 0.05 ? 0 : value)
    }
}
