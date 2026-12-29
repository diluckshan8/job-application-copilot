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

/// Builds a smooth true superellipse squircle path (continuous curvature, no corner-join seam).
func makeSquirclePath(in rect: CGRect, exponent n: CGFloat = 4.5, segments: Int = 180) -> CGPath {
    let a = rect.width * 0.5
    let b = rect.height * 0.5
    let cx = rect.midX
    let cy = rect.midY
    let invN = 2.0 / n

    let p = CGMutablePath()
    for i in 0..<segments {
        let theta = (CGFloat(i) / CGFloat(segments)) * 2.0 * .pi
        let ct = cos(theta)
        let st = sin(theta)
        let x = cx + (ct >= 0 ? 1.0 : -1.0) * a * pow(abs(ct), invN)
        let y = cy + (st >= 0 ? 1.0 : -1.0) * b * pow(abs(st), invN)
        if i == 0 {
            p.move(to: CGPoint(x: x, y: y))
        } else {
            p.addLine(to: CGPoint(x: x, y: y))
        }
    }
    p.closeSubpath()
    return p
}

/// Builds the browser-tab silhouette (rounded body + protruding top-left tab with smooth concave shoulder).
func makeBrowserTabPath(
    in bounds: CGRect,
    bodyHeightRatio: CGFloat,
    tabWidthRatio: CGFloat,
    simplified: Bool
) -> (path: CGPath, bodyRect: CGRect) {
    let x0 = bounds.minX
    let x1 = bounds.maxX
    let y0 = bounds.minY
    let y1 = bounds.maxY
    let w = bounds.width
    let h = bounds.height

    let bodyTop = y0 + h * bodyHeightRatio
    let tabH = y1 - bodyTop
    let tabW = w * tabWidthRatio

    let p = CGMutablePath()

    if simplified {
        // Pixel-crisp geometry for 16x16 favicon clarity
        let r: CGFloat = 1.15
        let tr: CGFloat = 1.0
        let tabRightTop = x0 + tabW - 0.5
        let tabRightJoin = x0 + tabW + 1.0

        p.move(to: CGPoint(x: x0 + r, y: y0))
        p.addLine(to: CGPoint(x: x1 - r, y: y0))
        p.addArc(tangent1End: CGPoint(x: x1, y: y0), tangent2End: CGPoint(x: x1, y: y0 + r), radius: r)
        p.addLine(to: CGPoint(x: x1, y: bodyTop - r))
        p.addArc(tangent1End: CGPoint(x: x1, y: bodyTop), tangent2End: CGPoint(x: x1 - r, y: bodyTop), radius: r)
        p.addLine(to: CGPoint(x: tabRightJoin, y: bodyTop))
        p.addLine(to: CGPoint(x: tabRightTop, y: y1))
        p.addLine(to: CGPoint(x: x0 + tr, y: y1))
        p.addArc(tangent1End: CGPoint(x: x0, y: y1), tangent2End: CGPoint(x: x0, y: y1 - tr), radius: tr)
        p.addLine(to: CGPoint(x: x0, y: y0 + r))
        p.addArc(tangent1End: CGPoint(x: x0, y: y0), tangent2End: CGPoint(x: x0 + r, y: y0), radius: r)
        p.closeSubpath()
    } else {
        let bodyR = w * 0.092
        let tabTopR = tabH * 0.44
        let shoulderRun = w * 0.105
        let tabTopRightX = x0 + tabW
        let tabJoinX = tabTopRightX + shoulderRun

        p.move(to: CGPoint(x: x0 + bodyR, y: y0))
        p.addLine(to: CGPoint(x: x1 - bodyR, y: y0))
        p.addArc(tangent1End: CGPoint(x: x1, y: y0), tangent2End: CGPoint(x: x1, y: y0 + bodyR), radius: bodyR)

        // Right edge up to top-right corner of the body
        p.addLine(to: CGPoint(x: x1, y: bodyTop - bodyR))
        p.addArc(tangent1End: CGPoint(x: x1, y: bodyTop), tangent2End: CGPoint(x: x1 - bodyR, y: bodyTop), radius: bodyR)

        // Top edge of the body heading left to the concave tab shoulder
        p.addLine(to: CGPoint(x: tabJoinX, y: bodyTop))

        // Smooth S-curve shoulder rising from body top edge up into the rounded tab crown
        p.addCurve(
            to: CGPoint(x: tabTopRightX - tabTopR * 0.28, y: y1),
            control1: CGPoint(x: tabJoinX - shoulderRun * 0.56, y: bodyTop),
            control2: CGPoint(x: tabTopRightX + shoulderRun * 0.16, y: y1)
        )

        // Top edge of the tab leftwards
        p.addLine(to: CGPoint(x: x0 + tabTopR, y: y1))
        p.addArc(tangent1End: CGPoint(x: x0, y: y1), tangent2End: CGPoint(x: x0, y: y1 - tabTopR), radius: tabTopR)

        // Left edge down to bottom-left corner
        p.addLine(to: CGPoint(x: x0, y: y0 + bodyR))
        p.addArc(tangent1End: CGPoint(x: x0, y: y0), tangent2End: CGPoint(x: x0 + bodyR, y: y0), radius: bodyR)
        p.closeSubpath()
    }

    return (p, CGRect(x: x0, y: y0, width: w, height: bodyTop - y0))
}

/// Adds a bold geometric "T" cutout path centered inside the tab body rectangle.
func addGeometricTCutout(to path: CGMutablePath, in bodyRect: CGRect, simplified: Bool) {
    if simplified {
        // Exact integer-aligned 2px strokes on a 16x16 grid for crisp favicon readability
        let barLeft = CGFloat(4.0)
        let barRight = CGFloat(12.0)
        let barBottom = CGFloat(7.0)
        let barTop = CGFloat(9.0)
        let stemLeft = CGFloat(7.0)
        let stemRight = CGFloat(9.0)
        let stemBottom = CGFloat(4.0)

        path.move(to: CGPoint(x: barLeft, y: barTop))
        path.addLine(to: CGPoint(x: barRight, y: barTop))
        path.addLine(to: CGPoint(x: barRight, y: barBottom))
        path.addLine(to: CGPoint(x: stemRight, y: barBottom))
        path.addLine(to: CGPoint(x: stemRight, y: stemBottom))
        path.addLine(to: CGPoint(x: stemLeft, y: stemBottom))
        path.addLine(to: CGPoint(x: stemLeft, y: barBottom))
        path.addLine(to: CGPoint(x: barLeft, y: barBottom))
        path.closeSubpath()
        return
    }

    let cx = bodyRect.midX
    let cy = bodyRect.midY

    let tW = bodyRect.width * 0.46
    let tH = bodyRect.height * 0.65
    let barH = tH * 0.27
    // Slight optical weight boost on vertical stem so bar and stem feel equally bold
    let stemW = barH * 1.06

    let left = cx - tW * 0.5
    let right = cx + tW * 0.5
    let top = cy + tH * 0.5
    let bottom = cy - tH * 0.5
    let barBottom = top - barH
    let stemLeft = cx - stemW * 0.5
    let stemRight = cx + stemW * 0.5

    path.move(to: CGPoint(x: left, y: top))
    path.addLine(to: CGPoint(x: right, y: top))
    path.addLine(to: CGPoint(x: right, y: barBottom))
    path.addLine(to: CGPoint(x: stemRight, y: barBottom))
    path.addLine(to: CGPoint(x: stemRight, y: bottom))
    path.addLine(to: CGPoint(x: stemLeft, y: bottom))
    path.addLine(to: CGPoint(x: stemLeft, y: barBottom))
    path.addLine(to: CGPoint(x: left, y: barBottom))
    path.closeSubpath()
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
    let isSmall = pixelSize <= 20

    // Near-black true superellipse squircle background (#0B0B0C with subtle vertical lift)
    let inset = isSmall ? 0.0 : s * 0.045
    let cardRect = rect.insetBy(dx: inset, dy: inset)
    let cardPath = makeSquirclePath(in: cardRect, exponent: isSmall ? 4.2 : 4.5)

    ctx.saveGState()
    ctx.addPath(cardPath)
    ctx.clip()

    let bgColors = [
        CGColor(red: 0.082, green: 0.082, blue: 0.090, alpha: 1.0), // ~#151517
        CGColor(red: 0.035, green: 0.035, blue: 0.043, alpha: 1.0), // ~#09090B
    ] as CFArray
    let bgGrad = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 1.0])!
    ctx.drawLinearGradient(
        bgGrad,
        start: CGPoint(x: cardRect.midX, y: cardRect.maxY),
        end: CGPoint(x: cardRect.midX, y: cardRect.minY),
        options: []
    )
    ctx.restoreGState()

    // Subtle hairline inner rim for crisp edge separation on dark backgrounds (omitted at 16px)
    if !isSmall {
        ctx.saveGState()
        let borderW = max(1.0, s * 0.005)
        let borderRect = cardRect.insetBy(dx: borderW * 0.5, dy: borderW * 0.5)
        let borderPath = makeSquirclePath(in: borderRect, exponent: 4.5)
        ctx.addPath(borderPath)
        ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.12))
        ctx.setLineWidth(borderW)
        ctx.strokePath()
        ctx.restoreGState()
    }

    // Single solid white browser-tab silhouette with bold geometric "T" punched out in negative space
    let markBounds: CGRect
    let bodyHeightRatio: CGFloat
    let tabWidthRatio: CGFloat

    if isSmall {
        // Exact pixel-aligned bounds on a 16x16 grid: body x=2..14, y=2..11; tab y=11..14
        markBounds = CGRect(x: 2.0, y: 2.0, width: 12.0, height: 12.0)
        bodyHeightRatio = 9.0 / 12.0
        tabWidthRatio = 6.0 / 12.0
    } else {
        let markW = cardRect.width * 0.67
        let markH = cardRect.height * 0.57
        let markX = cardRect.midX - markW * 0.5
        let markY = cardRect.midY - markH * 0.5 + cardRect.height * 0.006
        markBounds = CGRect(x: markX, y: markY, width: markW, height: markH)
        bodyHeightRatio = 0.77
        tabWidthRatio = 0.43
    }

    let (tabPath, bodyRect) = makeBrowserTabPath(
        in: markBounds,
        bodyHeightRatio: bodyHeightRatio,
        tabWidthRatio: tabWidthRatio,
        simplified: isSmall
    )

    let combined = CGMutablePath()
    combined.addPath(tabPath)
    addGeometricTCutout(to: combined, in: bodyRect, simplified: isSmall)

    ctx.saveGState()
    ctx.addPath(combined)
    ctx.setFillColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0))
    ctx.fillPath(using: .evenOdd)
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

    // Deep monochrome canvas centered around #0B0B0C
    let bgColors = [
        CGColor(red: 0.062, green: 0.062, blue: 0.070, alpha: 1.0),
        CGColor(red: 0.024, green: 0.024, blue: 0.028, alpha: 1.0),
    ] as CFArray
    let grad = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 1.0])!
    ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: CGFloat(h)), end: CGPoint(x: CGFloat(w), y: 0), options: [])

    // Subtle architectural grid
    ctx.saveGState()
    ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.032))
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

    // Prepare typography lines and measure max width to horizontally center the entire lockup
    let titleFont = NSFont.systemFont(ofSize: 74, weight: .bold)
    let subFont = NSFont.systemFont(ofSize: 27, weight: .regular)
    let tagFont = NSFont.monospacedSystemFont(ofSize: 18, weight: .medium)

    let makeLine = { (text: String, font: NSFont, color: NSColor, kern: CGFloat) -> CTLine in
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: color,
            .kern: kern,
        ]
        return CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attrs))
    }

    let titleLine = makeLine("TailorTab", titleFont, .white, -1.2)
    let subLine = makeLine(
        "Tailor your resume to the job in this tab — local, private, in-browser AI",
        subFont,
        NSColor(white: 0.80, alpha: 1.0),
        -0.1
    )
    let tagLine = makeLine(
        "ORIGINAL FORMAT · CLICKABLE LINKS · STRICT 2-PAGE ATS PDF",
        tagFont,
        NSColor(white: 0.56, alpha: 1.0),
        0.9
    )

    let maxTextWidth = max(
        CTLineGetTypographicBounds(titleLine, nil, nil, nil),
        max(
            CTLineGetTypographicBounds(subLine, nil, nil, nil),
            CTLineGetTypographicBounds(tagLine, nil, nil, nil)
        )
    )

    let logoSize: CGFloat = 212
    let gap: CGFloat = 52
    let lockupWidth = logoSize + gap + CGFloat(maxTextWidth)
    let logoX = (CGFloat(w) - lockupWidth) * 0.5
    let textX = logoX + logoSize + gap

    // Draw logo mark optically centered vertically
    let logo = makeLogoMark(pixelSize: Int(logoSize))
    ctx.draw(logo, in: CGRect(x: logoX, y: (CGFloat(h) - logoSize) * 0.5, width: logoSize, height: logoSize))

    // Draw text stack vertically aligned with logo center
    ctx.textPosition = CGPoint(x: textX, y: 270)
    CTLineDraw(titleLine, ctx)

    ctx.textPosition = CGPoint(x: textX, y: 210)
    CTLineDraw(subLine, ctx)

    ctx.textPosition = CGPoint(x: textX, y: 156)
    CTLineDraw(tagLine, ctx)

    // Subtle bottom hairline rule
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
