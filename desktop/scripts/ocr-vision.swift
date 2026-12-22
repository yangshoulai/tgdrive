// 智能索引的本机 OCR：从 stdin 读一张图片，输出 {"items":[{text,x,y,w,h,confidence}]}。坐标按方向校正后的画面归一化，原点在左上角。
import Foundation
import Vision
import ImageIO

func emit(_ value: [String: Any]) {
  let data = (try? JSONSerialization.data(withJSONObject: value)) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data)
}
let data = FileHandle.standardInput.readDataToEndOfFile()
guard let source = CGImageSourceCreateWithData(data as CFData, nil) else {
  emit(["unsupported": true]); exit(0)
}
// HEIC 等浏览器不能解码的图片只在这里缩放，不启动文字识别，也不复制原图元数据。
if CommandLine.arguments.dropFirst().first == "--thumbnail" {
  let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 128]
  let output = NSMutableData()
  guard let small = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
        let target = CGImageDestinationCreateWithData(output, "public.jpeg" as CFString, 1, nil) else { exit(2) }
  CGImageDestinationAddImage(target, small, nil)
  guard CGImageDestinationFinalize(target) else { exit(2) }
  FileHandle.standardOutput.write(output as Data)
  exit(0)
}
guard let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
  emit(["unsupported": true]); exit(0)
}
// 手机照片的方向保存在 EXIF 里，不校正会把竖拍截图当成横向文字识别。
let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
let raw = (properties?[kCGImagePropertyOrientation] as? NSNumber)?.uint32Value ?? 1
let orientation = CGImagePropertyOrientation(rawValue: raw) ?? .up
let request = VNRecognizeTextRequest()
request.revision = VNRecognizeTextRequestRevision3
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.recognitionLanguages = ["zh-Hans", "en-US"]
request.minimumTextHeight = 0.012
let handler = VNImageRequestHandler(cgImage: image, orientation: orientation, options: [:])
do {
  try handler.perform([request])
  let items: [[String: Any]] = (request.results ?? []).compactMap { observation in
    guard let candidate = observation.topCandidates(1).first else { return nil }
    let box = observation.boundingBox
    return ["text": candidate.string, "x": box.origin.x, "y": 1 - box.origin.y - box.height, "w": box.width, "h": box.height,
            "confidence": candidate.confidence]
  }
  emit(["items": items])
} catch {
  fputs("vision error \(error)\n", stderr)
  emit(["error": "vision"])
}
