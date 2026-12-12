Add-Type -AssemblyName System.Drawing
$sizes = 16,32,48,64,128,256
$pngs = @()
foreach ($n in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap $n,$n
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode='AntiAlias'; $g.TextRenderingHint='AntiAliasGridFit'; $g.Clear([System.Drawing.Color]::Transparent)
  $r = [int]($n*0.22); $d=$r*2
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddArc(0,0,$d,$d,180,90); $path.AddArc($n-$d-1,0,$d,$d,270,90)
  $path.AddArc($n-$d-1,$n-$d-1,$d,$d,0,90); $path.AddArc(0,$n-$d-1,$d,$d,90,90); $path.CloseFigure()
  $br = New-Object System.Drawing.Drawing2D.LinearGradientBrush ([System.Drawing.Point]::new(0,0)),([System.Drawing.Point]::new($n,$n)),([System.Drawing.Color]::FromArgb(59,130,246)),([System.Drawing.Color]::FromArgb(99,102,241))
  $g.FillPath($br,$path)
  $font = New-Object System.Drawing.Font 'Segoe UI',([single]($n*0.42)),([System.Drawing.FontStyle]::Bold),([System.Drawing.GraphicsUnit]::Pixel)
  $sf = New-Object System.Drawing.StringFormat; $sf.Alignment='Center'; $sf.LineAlignment='Center'
  $g.DrawString('SC',$font,[System.Drawing.Brushes]::White,(New-Object System.Drawing.RectangleF 0,([single]($n*0.02)),$n,$n),$sf)
  $ms = New-Object System.IO.MemoryStream; $bmp.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png)
  $pngs += ,($ms.ToArray()); $g.Dispose(); $bmp.Dispose()
}
$out = New-Object System.IO.MemoryStream; $w = New-Object System.IO.BinaryWriter $out
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
$off = 6 + 16*$sizes.Count
for ($i=0;$i -lt $sizes.Count;$i++) {
  $n=$sizes[$i]; $b = if ($n -ge 256) {0} else {$n}
  $w.Write([byte]$b); $w.Write([byte]$b); $w.Write([byte]0); $w.Write([byte]0)
  $w.Write([uint16]1); $w.Write([uint16]32); $w.Write([uint32]$pngs[$i].Length); $w.Write([uint32]$off)
  $off += $pngs[$i].Length
}
foreach ($p in $pngs) { $w.Write($p) }
[System.IO.File]::WriteAllBytes("$PSScriptRoot\icon.ico",$out.ToArray())
