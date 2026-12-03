const vendor = '/vendor/wechat-qrcode-0.2.0/';
let scanner, loading, retryAt = 0, nextFrameAt = 0;

export async function readWeChat(image, still = false) {
  if (!scanner) {
    if (performance.now() < retryAt) return null;
    if (!loading) {
      loading = import(vendor + 'web/scanner.js')
        .then(({ createScanner }) => createScanner({
          detectModel: vendor + 'models/detect.onnx',
          srModel: vendor + 'models/sr.onnx',
        }))
        .then((ready) => { scanner = ready; })
        .catch(() => { retryAt = performance.now() + 15000; })
        .finally(() => { loading = null; });
    }
    if (!still) return null;
    await loading;
    if (!scanner) return null;
  }
  if (!still && performance.now() < nextFrameAt) return null;
  try {
    const tiles = still && Math.max(image.width, image.height) >= 1600 ? 2 : 0;
    const result = scanner.scan(image, { tiles });
    return result.results[0]?.text || null;
  } finally {
    nextFrameAt = performance.now() + 250;
  }
}
