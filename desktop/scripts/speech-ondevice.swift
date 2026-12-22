// 智能索引的本机语音转写：从 stdin 读一段音频，只用 Speech 的设备端模型，不回退云端。
// 输出 {"items":[{text,second,duration}]}（按词，由调用方合并成句子），或 {"unsupported":true} / {"error":"..."}。
import Foundation
import Speech
import AVFoundation

func emit(_ value: [String: Any]) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: value)) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data)
  exit(0)
}
var status = SFSpeechRecognizer.authorizationStatus()
if status == .notDetermined && ProcessInfo.processInfo.environment["TESSERA_SPEECH_ASK"] == "1" {
  // 首次使用时由系统询问一次。只在应用调用时询问（测试和命令行直接运行不弹窗）；用途说明嵌在本程序的 Info.plist 段里。
  let asked = DispatchSemaphore(value: 0)
  SFSpeechRecognizer.requestAuthorization { value in status = value; asked.signal() }
  _ = asked.wait(timeout: .now() + 120)
}
if status != .authorized { emit(["error": "unauthorized"]) }
guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")), recognizer.supportsOnDeviceRecognition else {
  emit(["unsupported": true])
}
let data = FileHandle.standardInput.readDataToEndOfFile()
let temp = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("tessera-speech-\(UUID().uuidString)")
do { try data.write(to: temp, options: [.withoutOverwriting]) } catch { emit(["error": "write"]) }
defer { try? FileManager.default.removeItem(at: temp) }
guard let file = try? AVAudioFile(forReading: temp) else {
  try? FileManager.default.removeItem(at: temp)
  emit(["unsupported": true])
}
let duration = Double(file.length) / max(file.processingFormat.sampleRate, 1)
let request = SFSpeechURLRecognitionRequest(url: temp)
request.requiresOnDeviceRecognition = true
request.shouldReportPartialResults = false
request.addsPunctuation = true
recognizer.defaultTaskHint = .dictation
let finished = DispatchSemaphore(value: 0)
var output: [String: Any] = ["error": "timeout"]
let task = recognizer.recognitionTask(with: request) { result, error in
  if let result = result, result.isFinal {
    output = ["items": result.bestTranscription.segments.map { ["text": $0.substring, "second": $0.timestamp, "duration": $0.duration] }]
    finished.signal()
  } else if error != nil {
    output = ["error": "recognition"]
    finished.signal()
  }
}
// 设备端识别通常快于实时，按音频时长给出上限（至少 1 分钟，至多 14 分钟）。
if finished.wait(timeout: .now() + min(840, max(60, duration * 1.5))) == .timedOut { task.cancel() }
try? FileManager.default.removeItem(at: temp)
emit(output)
