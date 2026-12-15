#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
sed '/^@main struct Helper/,$d' apps/desktop/Mac.swift > "$d/main.swift"
cat >> "$d/main.swift" <<'SWIFT'
let canvas=NSImage(size:NSSize(width:800,height:260))
canvas.lockFocus()
NSColor.white.setFill()
NSRect(x:0,y:0,width:800,height:260).fill()
("Project completed" as NSString).draw(at:NSPoint(x:80,y:110),withAttributes:[.font:NSFont.systemFont(ofSize:48),.foregroundColor:NSColor.black])
canvas.unlockFocus()
let sample=canvas.cgImage(forProposedRect:nil,context:nil,hints:nil)!
let lines=readScreen(sample)
guard lines.contains(where:{ ($0["label"] as? String ?? "").lowercased().contains("completed") }) else {print("OCR missed fixture",lines); exit(1)}
print("Native OCR fixture passed",lines)
SWIFT
swiftc "$d/main.swift" -o "$d/ocr"
"$d/ocr"
