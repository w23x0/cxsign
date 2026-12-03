'use strict';

let ZX = null;
let ZXingInit = null;
let jsqr = null;
let cnv = null, c2d = null;

function ensureZXing() {
  if (ZXingInit) return ZXingInit;
  ZXingInit = (async () => {
    try {
      if (!self.ZXingWASM) importScripts('/vendor/zxing-reader.js');
      const Z = self.ZXingWASM;
      if (!Z || typeof Z.readBarcodes !== 'function') return false;
      Z.prepareZXingModule({ overrides: { locateFile: (p) => '/vendor/' + p } });

      const d = { width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4) };
      await Z.readBarcodes(d, { formats: ['QRCode'], maxNumberOfSymbols: 1 });
      ZX = Z;
      return true;
    } catch (e) { return false; }
  })();
  return ZXingInit;
}

function ensureJsQR() {
  if (jsqr) return jsqr;
  try {
    if (!self.jsQR) importScripts('/vendor/jsqr.js');
    jsqr = self.jsQR || null;
  } catch (e) { jsqr = null; }
  return jsqr;
}

function ctxFor(w, h) {
  if (!cnv) {
    cnv = new OffscreenCanvas(w, h);
    c2d = cnv.getContext('2d', { willReadFrequently: true });
  }
  if (cnv.width !== w) cnv.width = w;
  if (cnv.height !== h) cnv.height = h;
  return c2d;
}

async function decodeImageData(img, still) {
  if (ZX) {
    try {
      const res = await ZX.readBarcodes(img, {
        formats: ['QRCode'], tryHarder: true, tryRotate: true, tryInvert: true, maxNumberOfSymbols: 1,
      });
      if (res && res.length && res[0].text) return res[0].text;
    } catch (e) { }
  }
  if (jsqr) {
    try {
      const r = jsqr(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
      if (r && r.data) return r.data;
    } catch (e) { }
  }
  const { readWeChat } = await import('/scan-detail.js?v=8');
  return readWeChat(img, still);
}

async function decodeFrameMsg(m) {
  if (m.bitmap) {
    const bmp = m.bitmap;

    const zoom = Math.max(1, m.zoom || 1);
    const cw = Math.max(1, Math.round(bmp.width * (m.fx || 1) / zoom));
    const ch = Math.max(1, Math.round(bmp.height * (m.fy || 1) / zoom));
    const sx = Math.round((bmp.width - cw) / 2), sy = Math.round((bmp.height - ch) / 2);
    const scale = Math.min(1, (m.maxSide || 1920) / Math.max(cw, ch));
    const w = Math.max(1, Math.round(cw * scale)), h = Math.max(1, Math.round(ch * scale));
    const c2 = ctxFor(w, h);
    c2.drawImage(bmp, sx, sy, cw, ch, 0, 0, w, h);
    return await decodeImageData(c2.getImageData(0, 0, w, h), m.kind === 'shot');
  }
  if (m.buf && m.w && m.h) {
    const img = { data: new Uint8ClampedArray(m.buf), width: m.w, height: m.h };
    return await decodeImageData(img, m.kind === 'shot');
  }
  return null;
}

async function decodePhotoMsg(m) {
  const bmp = m.bitmap;
  if (!bmp || !bmp.width) return null;
  const base = Math.min(1, (m.maxSide || 3200) / Math.max(bmp.width, bmp.height));
  for (const lv of (m.levels || [1])) {
    const s = base * Math.min(1, lv);
    const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
    const c2 = ctxFor(w, h);
    c2.drawImage(bmp, 0, 0, w, h);
    const t = await decodeImageData(c2.getImageData(0, 0, w, h), true);
    if (t) return t;
  }
  return null;
}

self.onmessage = async (e) => {
  const m = e.data || {};
  try {
    if (m.type === 'init') {
      const zx = await ensureZXing();
      ensureJsQR();
      let bitmap = false;
      try { bitmap = !!new OffscreenCanvas(1, 1).getContext('2d'); } catch (e) {}
      self.postMessage({ type: 'ready', zxing: !!zx, jsqr: !!jsqr, bitmap });
      return;
    }
    if (m.type === 'frame') {
      const text = await decodeFrameMsg(m);
      self.postMessage({ type: 'result', kind: m.kind || 'scan', id: m.id, text: text || null });
      return;
    }
    if (m.type === 'photo') {
      const text = await decodePhotoMsg(m);
      self.postMessage({ type: 'result', kind: 'shot', id: m.id, text: text || null });
      return;
    }
  } catch (e) {
    try {
      self.postMessage({ type: 'result', kind: m.type === 'photo' ? 'shot' : (m.kind || 'scan'), id: m.id, text: null });
    } catch (e2) { }
  } finally {
    if (m.bitmap && m.bitmap.close) { try { m.bitmap.close(); } catch (e3) { } }
  }
};
