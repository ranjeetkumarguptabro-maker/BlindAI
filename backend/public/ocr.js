/**
 * BlindAI Real-Time Sign & Text Reader (ocr.js)
 * - Uses a persistent Tesseract.js v5 Web Worker (loaded once, reused for fast non-blocking reads)
 * - Pre-processes live camera frames (grayscale + adaptive contrast boost) for better sign legibility
 * - Strictly filters low-confidence noise so blank walls never produce hallucinated text
 * - Frame-diff skip avoids wasting CPU when camera hasn't moved
 */

window.BlindOCR = (() => {
  let worker = null;
  let workerState = 'idle'; // 'idle' | 'loading' | 'ready' | 'error'
  let isScanning = false;
  let lastFrameSignature = null;
  let lastDetectedText = '';
  let lastDetectedAt = 0;

  const ocrCanvas = document.createElement('canvas');
  ocrCanvas.width = 640;
  ocrCanvas.height = 360;
  const ocrCtx = ocrCanvas.getContext('2d', { willReadFrequently: true });

  const diffCanvas = document.createElement('canvas');
  diffCanvas.width = 32;
  diffCanvas.height = 18;
  const diffCtx = diffCanvas.getContext('2d', { willReadFrequently: true });

  async function initWorker() {
    if (workerState === 'ready' && worker) return worker;
    if (workerState === 'loading') return null;
    if (typeof Tesseract === 'undefined') {
      workerState = 'error';
      return null;
    }

    workerState = 'loading';
    try {
      worker = await Tesseract.createWorker('eng');
      await worker.setParameters({
        tessedit_pageseg_mode: Tesseract.PSM ? Tesseract.PSM.SPARSE_TEXT : '11'
      });
      workerState = 'ready';
      return worker;
    } catch (err) {
      console.warn('[BlindOCR] Worker init failed:', err);
      workerState = 'error';
      return null;
    }
  }

  function hasFrameChanged(video) {
    try {
      diffCtx.drawImage(video, 0, 0, diffCanvas.width, diffCanvas.height);
      const data = diffCtx.getImageData(0, 0, diffCanvas.width, diffCanvas.height).data;
      const sig = new Uint8Array(data.length / 4);
      for (let i = 0, j = 0; i < data.length; i += 4, j++) {
        sig[j] = (data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11) | 0;
      }
      if (!lastFrameSignature) {
        lastFrameSignature = sig;
        return true;
      }
      let diffSum = 0;
      for (let i = 0; i < sig.length; i++) {
        diffSum += Math.abs(sig[i] - lastFrameSignature[i]);
      }
      const avgDiff = diffSum / sig.length;
      if (avgDiff > 5.5) {
        lastFrameSignature = sig;
        return true;
      }
      return false;
    } catch (_) {
      return true;
    }
  }

  /**
   * Prepare grayscale + contrast-stretched frame for cleaner OCR on real signs/screens/paper.
   */
  function prepareFrame(video) {
    const vw = video.videoWidth || 640;
    const vh = video.videoHeight || 480;
    const targetW = 640;
    const targetH = Math.round((vh / vw) * targetW);
    ocrCanvas.width = targetW;
    ocrCanvas.height = targetH;

    ocrCtx.drawImage(video, 0, 0, targetW, targetH);
    const img = ocrCtx.getImageData(0, 0, targetW, targetH);
    const d = img.data;

    let minL = 255, maxL = 0;
    for (let i = 0; i < d.length; i += 4) {
      const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      if (l < minL) minL = l;
      if (l > maxL) maxL = l;
    }
    const range = Math.max(24, maxL - minL);
    for (let i = 0; i < d.length; i += 4) {
      const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const stretched = Math.max(0, Math.min(255, ((l - minL) / range) * 255));
      d[i] = d[i + 1] = d[i + 2] = stretched;
    }
    ocrCtx.putImageData(img, 0, 0);
    return ocrCanvas;
  }

  function cleanRecognizedWords(data) {
    if (!data) return '';
    // Strictly require high-confidence real words (>= 72% confidence, >= 4 chars) to eliminate tiny noise like "vie"
    if (Array.isArray(data.words) && data.words.length > 0) {
      const good = data.words
        .filter(w => (w.confidence || 0) >= 72)
        .map(w => (w.text || '').replace(/[^a-zA-Z0-9&'.,:/-]/g, '').trim())
        .filter(t => t.length >= 3 && /[a-zA-Z]{3,}|\d{2,}/.test(t));
      const joined = good.slice(0, 12).join(' ').trim();
      return joined.length >= 4 ? joined : '';
    }
    const lines = (data.text || '')
      .split(/\r?\n/)
      .map(l => l.replace(/[^a-zA-Z0-9\s&'.,:/-]/g, '').trim())
      .filter(l => l.length >= 4 && /[a-zA-Z]{4,}/.test(l));
    return lines.slice(0, 2).join(' · ').trim();
  }

  /**
   * Scan the live video frame for real readable signs or printed text.
   * @param {HTMLVideoElement} video
   * @param {boolean} force - true when user explicitly asked "Read sign"
   */
  async function scan(video, force = false) {
    if (isScanning) return null;
    if (!video || !video.srcObject || video.readyState < 2 || video.videoWidth === 0) {
      return { ok: false, text: '', reason: 'Camera not active' };
    }

    if (!force && !hasFrameChanged(video)) {
      return { ok: true, skipped: true, text: lastDetectedText };
    }

    const activeWorker = await initWorker();
    if (!activeWorker) {
      return { ok: false, text: '', reason: 'OCR engine still loading' };
    }

    isScanning = true;
    try {
      const frame = prepareFrame(video);
      const { data } = await activeWorker.recognize(frame);
      const clean = cleanRecognizedWords(data);

      const isNew = clean.length >= 3 && clean.toLowerCase() !== lastDetectedText.toLowerCase();
      if (clean.length >= 3) {
        lastDetectedText = clean;
        lastDetectedAt = Date.now();
      } else if (Date.now() - lastDetectedAt > 8000) {
        lastDetectedText = '';
      }

      return {
        ok: true,
        text: clean,
        isNew,
        isWarning: /stop|yield|danger|caution|warning|exit|no entry|crosswalk|stairs/i.test(clean)
      };
    } catch (err) {
      console.warn('[BlindOCR] Scan error:', err);
      return { ok: false, text: '', reason: err.message };
    } finally {
      isScanning = false;
    }
  }

  function getLastText() {
    // Expire stale sign text after 12 seconds
    if (Date.now() - lastDetectedAt > 12000) return '';
    return lastDetectedText;
  }

  function getState() {
    return workerState;
  }

  return {
    initWorker,
    scan,
    getLastText,
    getState
  };
})();
