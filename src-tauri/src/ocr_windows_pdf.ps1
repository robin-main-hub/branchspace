#Requires -Version 5.1
param()
$path = $env:BRANCHSPACE_OCR_PATH
if ([string]::IsNullOrWhiteSpace($path)) { throw "missing path" }
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime] | Out-Null
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage("en") }
$stream = [Windows.Storage.Streams.RandomAccessStreamReference]::CreateFromFile($path)
$raf = $stream.OpenReadAsync().GetAwaiter().GetResult()
$doc = [Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($raf).GetAwaiter().GetResult()
$pages = [Math]::Min($doc.PageCount, 20)
$out = @()
# Native text first.
$native = @()
$total = 0
for ($i = 0; $i -lt $pages; $i++) {
  $t = ""
  try {
    $page = $doc.GetPage($i)
    # PdfPage has no direct text API; OCR each rendered page below.
  } catch {}
  $native += $t
  $total += ($t -replace '\s','').Length
}
for ($i = 0; $i -lt $pages; $i++) {
  $page = $doc.GetPage($i)
  $mem = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
  $page.RenderToStreamAsync($mem).GetAwaiter().GetResult() | Out-Null
  $decoder = [Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($mem).GetAwaiter().GetResult()
  $bitmap = $decoder.GetSoftwareBitmapAsync().GetAwaiter().GetResult()
  $result = $engine.RecognizeAsync($bitmap).GetAwaiter().GetResult()
  $out += ("## Page " + ($i + 1) + "`n`n" + $result.Text.Trim())
  $page.Close()
}
$out -join "`n`n"
