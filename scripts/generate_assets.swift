// Copyright (c) 2026 Diluckshan Puviraj. All rights reserved.

import AppKit
import CoreGraphics
import CoreText
import Foundation

// Usage: swift scripts/generate_assets.swift <project-root>
let args = CommandLine.arguments
let rootDir = URL(
    fileURLWithPath: args.count > 1 ? args[1] : FileManager.default.currentDirectoryPath,
    isDirectory: true
)
let assetsDir = rootDir.appendingPathComponent("assets", isDirectory: true)
let iconsDir = rootDir.appendingPathComponent("extension/icons", isDirectory: true)

let fm = FileManager.default
try fm.createDirectory(at: assetsDir, withIntermediateDirectories: true)
try fm.createDirectory(at: iconsDir, withIntermediateDirectories: true)

func savePNG(_ image: CGImage, to url: URL) throws {
    let rep = NSBitmapImageRep(cgImage: image)
    guard let data = rep.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "AssetGen", code: 1, userInfo: [NSLocalizedDescriptionKey: "PNG encode failed"])
    }
    try data.write(to: url)
}

func makeLogoMark(pixelSize: Int) -> CGImage {
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(
        data: nil,
        width: pixelSize,
        height: pixelSize,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!

    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    let s = CGFloat(pixelSize)
    let rect = CGRect(x: 0, y: 0, width: s, height: s)

    // Minimal dark obsidian squircle with generous clean margin
    let inset = s * 0.06
    let cardRect = rect.insetBy(dx: inset, dy: inset)
    let radius = cardRect.width * 0.23
    let cardPath = CGPath(roundedRect: cardRect, cornerWidth: radius, cornerHeight: radius, transform: nil)

    ctx.saveGState()
    ctx.addPath(cardPath)
    ctx.clip()

    let bgColors = [
        CGColor(red: 0.09, green: 0.10, blue: 0.125, alpha: 1.0),
        CGColor(red: 0.03, green: 0.035, blue: 0.045, alpha: 1.0),
    ] as CFArray
    let bgGrad = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 1.0])!
    ctx.drawLinearGradient(
        bgGrad,
        start: CGPoint(x: cardRect.midX, y: cardRect.maxY),
        end: CGPoint(x: cardRect.midX, y: cardRect.minY),
        options: []
    )
    ctx.restoreGState()

    // Subtle crisp inner hairline border
    ctx.saveGState()
    ctx.addPath(cardPath)
    ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.16))
    ctx.setLineWidth(max(1.0, s * 0.014))
    ctx.strokePath()
    ctx.restoreGState()

    // Minimal monochrome geometric document emblem (clean white page + folded corner + 2 lines + check mark)
    let pageW = cardRect.width * 0.44
    let pageH = cardRect.height * 0.56
    let pageX = cardRect.midX - pageW * 0.5
    let pageY = cardRect.midY - pageH * 0.5
    let fold = pageW * 0.28
    let strokeW = max(1.2, s * 0.042)

    let pagePath = CGMutablePath()
    pagePath.move(to: CGPoint(x: pageX, y: pageY))
    pagePath.addLine(to: CGPoint(x: pageX + pageW, y: pageY))
    pagePath.addLine(to: CGPoint(x: pageX + pageW, y: pageY + pageH - fold))
    pagePath.addLine(to: CGPoint(x: pageX + pageW - fold, y: pageY + pageH))
    pagePath.addLine(to: CGPoint(x: pageX, y: pageY + pageH))
    pagePath.closeSubpath()

    ctx.saveGState()
    ctx.addPath(pagePath)
    ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0))
    ctx.setLineWidth(strokeW)
    ctx.setLineJoin(.round)
    ctx.setLineCap(.round)
    ctx.strokePath()
    ctx.restoreGState()

    // Crisp horizontal resume lines inside document (scale cleanly even at 16px)
    let lineX1 = pageX + pageW * 0.24
    let lineX2 = pageX + pageW * 0.76
    let lineX2Short = pageX + pageW * 0.56

    ctx.saveGState()
    ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.96))
    ctx.setLineWidth(max(1.0, s * 0.036))
    ctx.setLineCap(.round)

    let yTop = pageY + pageH * 0.63
    let yMid = pageY + pageH * 0.45
    ctx.move(to: CGPoint(x: lineX1, y: yTop))
    ctx.addLine(to: CGPoint(x: pageX + pageW * 0.54, y: yTop))
    ctx.move(to: CGPoint(x: lineX1, y: yMid))
    ctx.addLine(to: CGPoint(x: lineX2, y: yMid))
    ctx.strokePath()

    // Subtle upward check/arrow stroke (application ready!)
    if pixelSize >= 32 {
        let cx = pageX + pageW * 0.26
        let cy = pageY + pageH * 0.24
        ctx.setLineWidth(max(1.4, s * 0.036))
        ctx.move(to: CGPoint(x: cx, y: cy + pageH * 0.035))
        ctx.addLine(to: CGPoint(x: cx + pageW * 0.13, y: cy - pageH * 0.04))
        ctx.addLine(to: CGPoint(x: cx + pageW * 0.34, y: cy + pageH * 0.08))
        ctx.strokePath()
    } else {
        ctx.move(to: CGPoint(x: lineX1, y: pageY + pageH * 0.27))
        ctx.addLine(to: CGPoint(x: lineX2Short, y: pageY + pageH * 0.27))
        ctx.strokePath()
    }
    ctx.restoreGState()

    return ctx.makeImage()!
}

func makeCoverBanner() -> CGImage {
    let w = 1600
    let h = 480
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(
        data: nil,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!

    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)

    // Crisp monochrome gradient canvas
    let bgColors = [
        CGColor(red: 0.055, green: 0.06, blue: 0.075, alpha: 1.0),
        CGColor(red: 0.02, green: 0.022, blue: 0.03, alpha: 1.0),
    ] as CFArray
    let grad = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 1.0])!
    ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: CGFloat(h)), end: CGPoint(x: CGFloat(w), y: 0), options: [])

    // Faint minimalist architectural grid
    ctx.saveGState()
    ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.035))
    ctx.setLineWidth(1.0)
    for x in stride(from: 0, through: w, by: 80) {
        ctx.move(to: CGPoint(x: CGFloat(x), y: 0))
        ctx.addLine(to: CGPoint(x: CGFloat(x), y: CGFloat(h)))
    }
    for y in stride(from: 0, through: h, by: 80) {
        ctx.move(to: CGPoint(x: 0, y: CGFloat(y)))
        ctx.addLine(to: CGPoint(x: CGFloat(w), y: CGFloat(y)))
    }
    ctx.strokePath()
    ctx.restoreGState()

    // Draw logo mark centered on the left side
    let logoSize = 210
    let logo = makeLogoMark(pixelSize: logoSize)
    ctx.draw(logo, in: CGRect(x: 118, y: (h - logoSize) / 2, width: logoSize, height: logoSize))

    // Title & subtitle
    let titleFont = NSFont.systemFont(ofSize: 64, weight: .bold)
    let subFont = NSFont.systemFont(ofSize: 25, weight: .regular)
    let tagFont = NSFont.monospacedSystemFont(ofSize: 19, weight: .medium)

    let drawLine = { (text: String, x: CGFloat, y: CGFloat, font: NSFont, color: NSColor) in
        let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attrs))
        ctx.textPosition = CGPoint(x: x, y: y)
        CTLineDraw(line, ctx)
    }

    let textX: CGFloat = 378
    drawLine("Job Application Copilot", textX, 272, titleFont, .white)
    drawLine(
        "Local-first Chrome Extension (MV3) with in-browser WebGPU AI",
        textX,
        214,
        subFont,
        NSColor(white: 0.80, alpha: 1.0)
    )
    drawLine(
        "NO OLLAMA REQUIRED  ·  STRICT 2-PAGE ATS PDF  ·  CLICKABLE LINKS",
        textX,
        158,
        tagFont,
        NSColor(white: 0.56, alpha: 1.0)
    )

    // Bottom hairline rule
    ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.14))
    ctx.setLineWidth(1.5)
    ctx.move(to: CGPoint(x: 0, y: 1.5))
    ctx.addLine(to: CGPoint(x: CGFloat(w), y: 1.5))
    ctx.strokePath()

    return ctx.makeImage()!
}

try savePNG(makeLogoMark(pixelSize: 512), to: assetsDir.appendingPathComponent("logo.png"))
try savePNG(makeCoverBanner(), to: assetsDir.appendingPathComponent("cover.png"))
for size in [16, 48, 128] {
    try savePNG(makeLogoMark(pixelSize: size), to: iconsDir.appendingPathComponent("icon-\(size).png"))
}
print("Generated assets/logo.png (512x512), assets/cover.png (1600x480), and extension/icons/icon-{16,48,128}.png")
