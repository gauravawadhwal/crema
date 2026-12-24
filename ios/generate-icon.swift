// Run with swift generate-icon.swift from ios/. Colours from the Verde theme.
import AppKit

let canvas = CGContext(data: nil, width: 1024, height: 1024, bitsPerComponent: 8,
                       bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                       bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
func color(_ rgb: Int) -> CGColor {
    func channel(_ shift: Int) -> CGFloat { CGFloat((rgb >> shift) & 255) / 255 }
    return CGColor(srgbRed: channel(16), green: channel(8), blue: channel(0), alpha: 1)
}

let brass = color(0xc9a24a)
let ivory = color(0xede6d4)
canvas.setFillColor(color(0x0e1a15))
canvas.fill(CGRect(x: 0, y: 0, width: 1024, height: 1024))
canvas.setLineCap(.round)

// Porcelain handle and bowl.
canvas.setStrokeColor(ivory)
canvas.setLineWidth(58)
canvas.strokeEllipse(in: CGRect(x: 637, y: 375, width: 208, height: 192))
canvas.setFillColor(ivory)
canvas.move(to: CGPoint(x: 192, y: 590))
canvas.addCurve(to: CGPoint(x: 462, y: 260), control1: CGPoint(x: 192, y: 366),
                control2: CGPoint(x: 302, y: 260))
canvas.addCurve(to: CGPoint(x: 732, y: 590), control1: CGPoint(x: 622, y: 260),
                control2: CGPoint(x: 732, y: 366))
canvas.fillPath()
canvas.fillEllipse(in: CGRect(x: 192, y: 518, width: 540, height: 144))
canvas.setFillColor(brass)
canvas.fillEllipse(in: CGRect(x: 232, y: 551, width: 460, height: 78))

// Saucer and steam.
canvas.setStrokeColor(brass)
canvas.setLineWidth(38)
canvas.move(to: CGPoint(x: 222, y: 207))
canvas.addLine(to: CGPoint(x: 754, y: 207))
canvas.strokePath()
for x: CGFloat in [388, 516] {
    canvas.move(to: CGPoint(x: x, y: 722))
    canvas.addCurve(to: CGPoint(x: x + 20, y: 864), control1: CGPoint(x: x - 46, y: 780),
                    control2: CGPoint(x: x + 66, y: 806))
    canvas.strokePath()
}

let image = NSBitmapImageRep(cgImage: canvas.makeImage()!)
let file = URL(fileURLWithPath: "Crema/Assets.xcassets/AppIcon.appiconset/AppIcon.png")
try image.representation(using: .png, properties: [:])!.write(to: file)
