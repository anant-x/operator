import Cocoa
import CoreGraphics
let file=URL(fileURLWithPath:CommandLine.arguments[1])
var rect=CGRect(x:0,y:0,width:600,height:360)
let ctx=CGContext(file as CFURL,mediaBox:&rect,nil)!
ctx.beginPDFPage(nil)
NSGraphicsContext.current=NSGraphicsContext(cgContext:ctx,flipped:false)
for (i,row) in ["Name | Score","Ada | 92","Kai | 87"].enumerated(){
    (row as NSString).draw(at:NSPoint(x:40,y:280-i*42),withAttributes:[.font:NSFont.systemFont(ofSize:20)])
}
ctx.endPDFPage()
ctx.closePDF()
