ObjC.import('Vision');
ObjC.import('PDFKit');
ObjC.import('AppKit');
ObjC.import('Foundation');

const env = $.NSProcessInfo.processInfo.environment;
const rawPath = ObjC.unwrap(env.objectForKey('BRANCHSPACE_OCR_PATH'));
if (!rawPath) { throw new Error('missing path'); }
const url = $.NSURL.fileURLWithPath(rawPath);
const doc = $.PDFDocument.alloc.initWithURL(url);
if (!doc) { throw new Error('unreadable pdf'); }

const pageCount = Math.min(doc.pageCount, 20);
const out = [];

for (let p = 0; p < pageCount; p++) {
  const page = doc.pageAtIndex(p);
  const rawNative = page.string;
  const nativeText = rawNative ? String(ObjC.unwrap(rawNative) || '').trim() : '';
  if (nativeText.replace(/\s/g, '').length >= 20) {
    out.push('## Page ' + (p + 1) + '\n\n' + nativeText);
    continue;
  }

  const bounds = page.boundsForBox($.kPDFDisplayBoxMediaBox);
  const scale = 2.0;
  const w = Math.max(1, Math.min(2400, Math.round(bounds.size.width * scale)));
  const h = Math.max(1, Math.min(2400, Math.round(bounds.size.height * scale)));
  const thumb = page.thumbnailOfSizeForBox($.NSMakeSize(w, h), $.kPDFDisplayBoxMediaBox);
  const tiff = thumb ? thumb.TIFFRepresentation : null;

  const lines = [];
  if (tiff) {
    const request = $.VNRecognizeTextRequest.alloc.init;
    request.recognitionLanguages = $(['ko-KR', 'en-US']);
    request.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;
    request.usesLanguageCorrection = true;
    const handler = $.VNImageRequestHandler.alloc.initWithDataOptions(tiff, $.NSDictionary.dictionary);
    if (handler.performRequestsError($([request]), null)) {
      const results = request.results;
      if (results) {
        for (let i = 0; i < results.count; i++) {
          const candidates = results.objectAtIndex(i).topCandidates(1);
          if (candidates && candidates.count > 0) {
            lines.push(ObjC.unwrap(candidates.objectAtIndex(0).string));
          }
        }
      }
    }
  }
  const body = lines.length > 0 ? lines.join('\n').trim() : nativeText;
  out.push('## Page ' + (p + 1) + '\n\n' + body);
}

out.join('\n\n');
