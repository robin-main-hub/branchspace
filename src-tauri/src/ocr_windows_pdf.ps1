#Requires -Version 5.1
param()

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$path = $env:BRANCHSPACE_OCR_PATH
if ([string]::IsNullOrWhiteSpace($path)) { throw "missing path" }
if ($path -match '^\\\\\?\\UNC\\') {
  $path = '\\' + ($path -replace '^\\\\\?\\UNC\\', '')
} elseif ($path -match '^\\\\\?\\') {
  $path = $path -replace '^\\\\\?\\', ''
}

Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Pdf.PdfPage, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType = WindowsRuntime] | Out-Null

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and
  $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1)
$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and
  $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
} | Select-Object -First 1)
if ($null -eq $asTaskGeneric) { throw "IAsyncOperation AsTask helper not found" }
if ($null -eq $asTaskAction) { throw "IAsyncAction AsTask helper not found" }

function Await-Op {
  param($Operation, [Type]$ResultType)
  $task = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
  $task.Wait(-1) | Out-Null
  return $task.Result
}

function Await-Action {
  param($Action)
  $task = $asTaskAction.Invoke($null, @($Action))
  $task.Wait(-1) | Out-Null
}

$fullPath = [System.IO.Path]::GetFullPath($path)
$file = Await-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($fullPath)) ([Windows.Storage.StorageFile])
$doc = Await-Op ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
  $language = New-Object Windows.Globalization.Language "en-US"
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
}
if ($null -eq $engine) { throw "OCR engine unavailable" }

$totalPages = [int]$doc.PageCount
$pageLimit = [Math]::Min($totalPages, 20)
$out = New-Object 'System.Collections.Generic.List[string]'

for ($i = 0; $i -lt $pageLimit; $i++) {
  $page = $doc.GetPage([uint32]$i)
  $mem = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
  $bitmap = $null
  try {
    Await-Action ($page.RenderToStreamAsync($mem))
    $mem.Seek(0) | Out-Null
    $decoder = Await-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($mem)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $result = Await-Op ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $text = if ($null -eq $result.Text) { "" } else { $result.Text.Trim() }
    if (-not [string]::IsNullOrWhiteSpace($text)) {
      $out.Add("## Page " + ($i + 1) + "`n`n" + $text)
    }
  } finally {
    if ($null -ne $bitmap) { $bitmap.Dispose() }
    if ($null -ne $mem) { $mem.Dispose() }
    if ($null -ne $page) { $page.Dispose() }
  }
}

if ($out.Count -eq 0) { throw "no text extracted" }
if ($totalPages -gt 20) {
  $out.Add("[Note: OCR processed first 20 of $totalPages pages]")
}
$out -join "`n`n"
