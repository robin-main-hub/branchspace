ObjC.import('Vision');
ObjC.import('Foundation');

const env = $.NSProcessInfo.processInfo.environment;
const rawPath = ObjC.unwrap(env.objectForKey('BRANCHSPACE_OCR_PATH'));
if (!rawPath) { throw new Error('missing path'); }
const url = $.NSURL.fileURLWithPath(rawPath);

const request = $.VNRecognizeTextRequest.alloc.init;
request.recognitionLanguages = $(['ko-KR', 'en-US']);
request.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;
request.usesLanguageCorrection = true;

const handler = $.VNImageRequestHandler.alloc.initWithURLOptions(url, $.NSDictionary.dictionary);
const ok = handler.performRequestsError($([request]), null);
if (!ok) { throw new Error('ocr failed'); }

const results = request.results;
const lines = [];
if (results) {
  for (let i = 0; i < results.count; i++) {
    const obs = results.objectAtIndex(i);
    const candidates = obs.topCandidates(1);
    if (candidates && candidates.count > 0) {
      lines.push(ObjC.unwrap(candidates.objectAtIndex(0).string));
    }
  }
}
lines.join('\n');
