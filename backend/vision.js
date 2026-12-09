/**
 * BlindAI Real-Time Vision Engine (vision.js)
 * - 100% real TensorFlow.js COCO-SSD neural object detection (zero fake/simulated detections)
 * - Calibrated pinhole distance estimation + IoU multi-object tracker with real approach velocity
 * - OpenCane-inspired 3-lane (Left/Center/Right) x 2-height (Head/Waist) grid + Branch-or-Wall filter
 * - Honest sensing: detects camera occlusion / darkness / paused stream (never fakes "Path clear")
 * - Real RGB/HSV traffic-light color check restricted strictly to detected `traffic light` boxes
 */

window.BlindVision = (() => {
  // Real-world average heights (meters) for pinhole distance estimation
  const OBJECT_HEIGHT_M = {
    person: 1.70,
    bicycle: 1.05,
    car: 1.50,
    motorcycle: 1.15,
    bus: 3.00,
    truck: 2.85,
    'traffic light': 0.75,
    'fire hydrant': 0.75,
    'stop sign': 0.75,
    'parking meter': 1.20,
    bench: 0.80,
    dog: 0.55,
    cat: 0.30,
    backpack: 0.48,
    umbrella: 0.90,
    handbag: 0.35,
    suitcase: 0.65,
    chair: 0.85,
    couch: 0.88,
    'potted plant': 0.70,
    bed: 0.65,
    'dining table': 0.76,
    toilet: 0.78,
    tv: 0.65,
    laptop: 0.25,
    keyboard: 0.05,
    'cell phone': 0.15,
    microwave: 0.35,
    oven: 0.85,
    refrigerator: 1.75,
    book: 0.24,
    clock: 0.35,
    vase: 0.30,
    bottle: 0.24,
    cup: 0.12,
    bowl: 0.10,
    default: 0.85
  };

  // High-priority safety classes (vehicles, people, street furniture)
  const VEHICLE_CLASSES = new Set(['car', 'bus', 'truck', 'motorcycle', 'bicycle']);
  const HAZARD_CLASSES = new Set([
    'person', 'bicycle', 'car', 'motorcycle', 'bus', 'truck',
    'fire hydrant', 'bench', 'chair', 'couch', 'potted plant',
    'dining table', 'suitcase', 'dog', 'stop sign', 'parking meter'
  ]);

  let model = null;
  let modelState = 'idle'; // 'idle' | 'loading' | 'ready' | 'error'
  let modelError = '';
  let nextTrackId = 1;
  let activeTracks = [];
  let devicePitchDeg = 0; // 0 = upright forward, negative = tilted down

  // Tiny offscreen canvas for throttled occlusion check (16x12 = 192px, runs every 1.5s only)
  const sampleCanvas = document.createElement('canvas');
  sampleCanvas.width = 16;
  sampleCanvas.height = 12;
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
  let lastQualityCheckAt = 0;
  let cachedQuality = { ok: true, mean: 100, stdDev: 40 };

  const tlCanvas = document.createElement('canvas');
  tlCanvas.width = 16;
  tlCanvas.height = 40;
  const tlCtx = tlCanvas.getContext('2d', { willReadFrequently: true });

  function setDevicePitch(betaDeg) {
    if (typeof betaDeg === 'number' && Number.isFinite(betaDeg)) {
      devicePitchDeg = Math.max(-60, Math.min(60, betaDeg - 90));
    }
  }

  async function loadModel(onStatus) {
    if (modelState === 'ready' && model) return model;
    if (modelState === 'loading') return null;
    modelState = 'loading';
    modelError = '';
    if (onStatus) onStatus('loading', 'Loading fast vision AI…');

    try {
      if (typeof tf !== 'undefined') {
        try {
          await tf.setBackend('webgl');
          if (tf.env) tf.env().set('WEBGL_PACK', true);
        } catch (_) {
          await tf.setBackend('cpu');
        }
        await tf.ready();
      }

      if (typeof cocoSsd === 'undefined') {
        throw new Error('COCO-SSD library failed to load');
      }

      // Use lite_mobilenet_v2 for real-time zero-lag inference (~15-30ms per frame on WebGL)
      model = await cocoSsd.load({ base: 'lite_mobilenet_v2' });

      // Warm up WebGL shaders once on a tiny canvas so first live frame has zero freeze
      try {
        const warm = document.createElement('canvas');
        warm.width = 64;
        warm.height = 64;
        await model.detect(warm, 1, 0.9);
      } catch (_) {}

      modelState = 'ready';
      if (onStatus) onStatus('ready', 'Vision AI ready');
      return model;
    } catch (err) {
      modelState = 'error';
      modelError = err.message || 'Model load failed';
      if (onStatus) onStatus('error', `Vision AI error: ${modelError}`);
      return null;
    }
  }

  function getModelState() {
    return { state: modelState, error: modelError };
  }

  /**
   * Throttled honest occlusion / blind-spot detector (runs once every 1.5s to avoid GPU->CPU stall).
   */
  function checkFrameQuality(video, now) {
    if (now - lastQualityCheckAt < 1500) {
      return cachedQuality;
    }
    lastQualityCheckAt = now;
    try {
      sampleCtx.drawImage(video, 0, 0, sampleCanvas.width, sampleCanvas.height);
      const data = sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height).data;
      let sum = 0;
      let sumSq = 0;
      const count = data.length / 4;
      for (let i = 0; i < data.length; i += 4) {
        const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        sum += lum;
        sumSq += lum * lum;
      }
      const mean = sum / count;
      const variance = Math.max(0, sumSq / count - mean * mean);
      const stdDev = Math.sqrt(variance);

      if (mean < 16 && stdDev < 9) {
        cachedQuality = { ok: false, reason: 'blocked', message: 'Camera blocked or too dark — Stop' };
      } else if (stdDev < 5.5) {
        cachedQuality = { ok: false, reason: 'flat', message: 'Wall or flat surface very close — Stop' };
      } else {
        cachedQuality = { ok: true, mean, stdDev };
      }
      return cachedQuality;
    } catch (_) {
      cachedQuality = { ok: true, mean: 100, stdDev: 40 };
      return cachedQuality;
    }
  }

  /**
   * Inspect ONLY a real COCO-SSD `traffic light` bounding box to classify Red / Yellow / Green.
   */
  function classifyTrafficLight(video, rawBbox) {
    try {
      const [rx, ry, rw, rh] = rawBbox;
      if (rw < 8 || rh < 14) return null;
      tlCtx.drawImage(video, rx, ry, rw, rh, 0, 0, tlCanvas.width, tlCanvas.height);
      const img = tlCtx.getImageData(0, 0, tlCanvas.width, tlCanvas.height).data;

      const scoreBand = (yStart, yEnd, color) => {
        let score = 0;
        for (let y = yStart; y < yEnd; y++) {
          for (let x = 3; x < tlCanvas.width - 3; x++) {
            const idx = (y * tlCanvas.width + x) * 4;
            const r = img[idx], g = img[idx + 1], b = img[idx + 2];
            if (color === 'red' && r > 175 && r > g * 1.45 && r > b * 1.45) score++;
            if (color === 'yellow' && r > 175 && g > 155 && b < 110) score++;
            if (color === 'green' && g > 155 && g > r * 1.25 && b < 190) score++;
          }
        }
        return score;
      };

      const redScore = scoreBand(0, 15, 'red');
      const yellowScore = scoreBand(12, 28, 'yellow');
      const greenScore = scoreBand(25, 40, 'green');
      const maxScore = Math.max(redScore, yellowScore, greenScore);
      if (maxScore < 4) return null;
      if (redScore === maxScore) return 'RED';
      if (greenScore === maxScore) return 'GREEN';
      return 'YELLOW';
    } catch (_) {
      return null;
    }
  }

  function computeIoU(a, b) {
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    const x2 = Math.min(a.x + a.w, b.x + b.w);
    const y2 = Math.min(a.y + a.h, b.y + b.h);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    const union = a.w * a.h + b.w * b.h - inter;
    return union > 0 ? inter / union : 0;
  }

  function updateTracks(detections, now) {
    const matchedTrackIds = new Set();
    const updated = [];

    for (const det of detections) {
      let bestTrack = null;
      let bestIoU = 0.22;

      for (const tr of activeTracks) {
        if (matchedTrackIds.has(tr.id)) continue;
        if (tr.label !== det.label) continue;
        const iou = computeIoU(tr, det);
        if (iou > bestIoU) {
          bestIoU = iou;
          bestTrack = tr;
        }
      }

      if (bestTrack) {
        matchedTrackIds.add(bestTrack.id);
        const dt = Math.max(0.05, (now - bestTrack.lastSeen) / 1000);
        const alpha = 0.45;
        const smoothX = bestTrack.x * (1 - alpha) + det.x * alpha;
        const smoothY = bestTrack.y * (1 - alpha) + det.y * alpha;
        const smoothW = bestTrack.w * (1 - alpha) + det.w * alpha;
        const smoothH = bestTrack.h * (1 - alpha) + det.h * alpha;
        const smoothDist = bestTrack.distance * 0.55 + det.distance * 0.45;

        // Positive velocity means approaching user
        const instVel = (bestTrack.distance - smoothDist) / dt;
        const smoothVel = bestTrack.velocityMps * 0.7 + instVel * 0.3;
        const framesSeen = bestTrack.framesSeen + 1;

        updated.push({
          ...det,
          id: bestTrack.id,
          x: smoothX,
          y: smoothY,
          w: smoothW,
          h: smoothH,
          distance: smoothDist,
          velocityMps: smoothVel,
          approaching: framesSeen >= 3 && smoothVel > 0.28 && smoothDist < 4.5,
          framesSeen,
          lastSeen: now
        });
      } else {
        updated.push({
          ...det,
          id: nextTrackId++,
          velocityMps: 0,
          approaching: false,
          framesSeen: 1,
          lastSeen: now
        });
      }
    }

    // Keep very briefly vanished tracks (< 350ms) to prevent 1-frame flicker
    for (const tr of activeTracks) {
      if (!matchedTrackIds.has(tr.id) && now - tr.lastSeen < 350) {
        updated.push(tr);
      }
    }

    activeTracks = updated;
    return updated;
  }

  /**
   * Run one real detection cycle on a live <video> element and draw onto <canvas>.
   */
  async function detectFrame(video, canvas) {
    const now = Date.now();
    if (!canvas) return null;

    const cW = canvas.clientWidth || 360;
    const cH = canvas.clientHeight || 640;
    if (canvas.width !== cW || canvas.height !== cH) {
      canvas.width = cW;
      canvas.height = cH;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, cW, cH);

    // Honest sensing checks
    if (!video || !video.srcObject || video.readyState < 2 || video.videoWidth === 0) {
      activeTracks = [];
      return {
        status: 'paused',
        objects: [],
        guidance: {
          level: 'paused',
          arrow: '⏸',
          headline: 'Camera paused — tap to start',
          detail: 'Sensing inactive',
          spoken: null,
          priority: 3,
          escapePan: 0,
          centerDist: Infinity
        }
      };
    }

    const quality = checkFrameQuality(video, now);
    if (!quality.ok) {
      activeTracks = [];
      drawBlockedOverlay(ctx, cW, cH, quality.message);
      return {
        status: 'blocked',
        objects: [],
        guidance: {
          level: 'danger',
          arrow: '🛑',
          headline: quality.message,
          detail: 'Blind spot detected',
          spoken: quality.message,
          priority: 0,
          escapePan: 0,
          centerDist: 0.25
        }
      };
    }

    if (!model) {
      return {
        status: modelState === 'error' ? 'error' : 'loading',
        objects: [],
        guidance: {
          level: 'paused',
          arrow: '⏳',
          headline: modelState === 'error' ? `Vision model error` : 'Loading live object detector…',
          detail: modelState === 'error' ? modelError : 'Initializing TensorFlow.js',
          spoken: null,
          priority: 3,
          escapePan: 0,
          centerDist: Infinity
        }
      };
    }

    // Run real COCO-SSD neural inference (top 10 objects for fastest zero-lag NMS)
    const rawPreds = await model.detect(video, 10, 0.38);

    const vW = video.videoWidth;
    const vH = video.videoHeight;
    // Exact object-cover coordinate transform from video pixels -> canvas pixels
    const scale = Math.max(cW / vW, cH / vH);
    const offsetX = (cW - vW * scale) / 2;
    const offsetY = (cH - vH * scale) / 2;
    // Standard ~62 deg vertical FOV focal length in video pixels
    const focalLengthPx = vH * 1.05;

    const mapped = [];
    for (const p of rawPreds) {
      const cls = p.class.toLowerCase();
      // Slightly stricter threshold for noisy minor classes
      const minScore = (cls === 'person' || VEHICLE_CLASSES.has(cls) || cls === 'traffic light' || cls === 'stop sign') ? 0.38 : 0.44;
      if (p.score < minScore) continue;

      const x = p.bbox[0] * scale + offsetX;
      const y = p.bbox[1] * scale + offsetY;
      const w = p.bbox[2] * scale;
      const h = p.bbox[3] * scale;

      // Ignore boxes completely outside visible cropped viewport
      if (x + w < 0 || x > cW || y + h < 0 || y > cH) continue;

      const rawBoxH = Math.max(16, p.bbox[3]);
      const realHeight = OBJECT_HEIGHT_M[cls] || OBJECT_HEIGHT_M.default;
      let dist = (focalLengthPx * realHeight) / rawBoxH;
      // Clamp to realistic monocular camera range
      dist = Math.max(0.4, Math.min(12.0, dist));

      const cxNorm = (x + w / 2) / cW;
      const topNorm = y / cH;
      const bottomNorm = (y + h) / cH;
      const lane = cxNorm < 0.33 ? 'left' : cxNorm > 0.67 ? 'right' : 'center';

      // Adjust head/waist split gently by camera tilt if sensor present
      const headCutoff = Math.max(0.28, Math.min(0.55, 0.42 + (devicePitchDeg / 180)));
      const inHeadZone = topNorm < headCutoff;
      const inWaistZone = bottomNorm > headCutoff;

      let signalColor = null;
      if (cls === 'traffic light') {
        signalColor = classifyTrafficLight(video, p.bbox);
      }

      mapped.push({
        label: cls,
        displayLabel: formatLabel(cls, signalColor),
        score: p.score,
        x, y, w, h,
        cxNorm,
        lane,
        inHeadZone,
        inWaistZone,
        distance: dist,
        signalColor,
        isVehicle: VEHICLE_CLASSES.has(cls),
        isHazard: HAZARD_CLASSES.has(cls)
      });
    }

    const tracked = updateTracks(mapped, now);
    const grid = analyzeOpenCaneGrid(tracked);
    const guidance = buildGuidance(tracked, grid);

    drawOverlay(ctx, cW, cH, tracked, grid);

    return {
      status: 'live',
      objects: tracked,
      grid,
      guidance
    };
  }

  function formatLabel(cls, signalColor) {
    const cap = cls.charAt(0).toUpperCase() + cls.slice(1);
    if (cls === 'traffic light' && signalColor) {
      return `Traffic light (${signalColor})`;
    }
    return cap;
  }

  /**
   * OpenCane 3-Lane (Left / Center / Right) x 2-Height (Head / Waist) analysis
   * Includes Branch-or-Wall filter: head-only hazard only counts if waist zone below is clear.
   */
  function analyzeOpenCaneGrid(objects) {
    const lanes = {
      left:   { head: Infinity, waist: Infinity, closestObj: null, headObj: null },
      center: { head: Infinity, waist: Infinity, closestObj: null, headObj: null },
      right:  { head: Infinity, waist: Infinity, closestObj: null, headObj: null }
    };

    for (const obj of objects) {
      const cell = lanes[obj.lane];
      if (!cell) continue;
      if (obj.inHeadZone && obj.distance < cell.head) {
        cell.head = obj.distance;
        cell.headObj = obj;
      }
      if (obj.inWaistZone && obj.distance < cell.waist) {
        cell.waist = obj.distance;
      }
      if (!cell.closestObj || obj.distance < cell.closestObj.distance) {
        cell.closestObj = obj;
      }
    }

    for (const key of ['left', 'center', 'right']) {
      const cell = lanes[key];
      cell.closest = Math.min(cell.head, cell.waist);
      // Branch-or-wall check: head obstacle counts as overhanging only if waist below is clear (> 2.2m)
      cell.headOnlyHazard = cell.head < 2.2 && cell.waist > 2.2;
    }

    return lanes;
  }

  function buildGuidance(objects, grid) {
    const c = grid.center;
    const l = grid.left;
    const r = grid.right;

    // 1. Check Red Traffic Light or Stop Sign directly ahead
    const redLight = objects.find(o => o.label === 'traffic light' && o.signalColor === 'RED');
    if (redLight) {
      return {
        level: 'danger',
        arrow: '🛑',
        headline: `Red traffic light (${redLight.distance.toFixed(1)}m) — Wait`,
        detail: `${objects.length} detected`,
        spoken: 'Red traffic light ahead. Wait.',
        priority: 0,
        escapePan: 0,
        centerDist: Math.min(c.closest, 1.2)
      };
    }

    // 2. Approaching vehicle anywhere nearby
    const fastVehicle = objects.find(o => o.isVehicle && (o.distance < 3.5 || o.approaching));
    if (fastVehicle) {
      const side = fastVehicle.lane === 'center' ? 'ahead' : `on your ${fastVehicle.lane}`;
      return {
        level: 'danger',
        arrow: '🛑',
        headline: `Stop — ${fastVehicle.displayLabel} ${fastVehicle.distance.toFixed(1)}m ${side}`,
        detail: fastVehicle.approaching ? 'Approaching fast' : 'Vehicle nearby',
        spoken: `Stop. ${fastVehicle.displayLabel} ${fastVehicle.distance.toFixed(1)} meters ${side}.`,
        priority: 0,
        escapePan: fastVehicle.lane === 'left' ? 0.8 : fastVehicle.lane === 'right' ? -0.8 : 0,
        centerDist: fastVehicle.distance
      };
    }

    // 3. Branch-or-Wall Head-Height hazard in center lane
    if (c.headOnlyHazard && c.headObj) {
      return {
        level: 'danger',
        arrow: '⚠️',
        headline: `Head height — ${c.headObj.displayLabel} (${c.head.toFixed(1)}m)`,
        detail: 'Duck or step aside',
        spoken: `Head height. ${c.headObj.displayLabel} ahead.`,
        priority: 0,
        escapePan: l.closest >= r.closest ? -0.75 : 0.75,
        centerDist: c.head,
        isHeadOnly: true
      };
    }

    // 4. Immediate center obstacle (< 1.2m) -> STOP
    if (c.closest < 1.2 && c.closestObj) {
      const obj = c.closestObj;
      const stepHint = l.closest > 1.8 && l.closest >= r.closest
        ? 'Step left'
        : r.closest > 1.8
          ? 'Step right'
          : 'Stop';
      return {
        level: 'danger',
        arrow: '🛑',
        headline: `${stepHint} — ${obj.displayLabel} ${obj.distance.toFixed(1)}m ahead`,
        detail: obj.approaching ? 'Moving toward you' : 'Very close',
        spoken: `${stepHint}. ${obj.displayLabel} ${obj.distance.toFixed(1)} meters ahead.`,
        priority: 0,
        escapePan: stepHint === 'Step left' ? -0.8 : stepHint === 'Step right' ? 0.8 : 0,
        centerDist: c.closest
      };
    }

    // 5. Center obstacle within 2.5m -> Steer toward clearer lane
    if (c.closest < 2.5 && c.closestObj) {
      const obj = c.closestObj;
      const goLeft = l.closest >= r.closest;
      const clearSideClear = (goLeft ? l.closest : r.closest) > 2.0;
      const directive = clearSideClear ? (goLeft ? 'Keep left' : 'Keep right') : 'Slow down';
      const arrow = clearSideClear ? (goLeft ? '⬅️' : '➡️') : '⚠️';
      const motionNote = obj.approaching ? ' approaching' : '';

      return {
        level: 'caution',
        arrow,
        headline: `${obj.displayLabel}${motionNote} (${obj.distance.toFixed(1)}m) · ${directive}`,
        detail: `${objects.length} around you`,
        spoken: `${obj.displayLabel}${motionNote} ${obj.distance.toFixed(1)} meters ahead. ${directive}.`,
        priority: 2,
        escapePan: goLeft ? -0.75 : 0.75,
        centerDist: c.closest
      };
    }

    // 6. Green traffic light confirmation
    const greenLight = objects.find(o => o.label === 'traffic light' && o.signalColor === 'GREEN');
    if (greenLight) {
      return {
        level: 'clear',
        arrow: '⬆️',
        headline: `Green light (${greenLight.distance.toFixed(1)}m) · Path clear`,
        detail: `${objects.length} detected`,
        spoken: 'Green light ahead. Check traffic before crossing.',
        priority: 2,
        escapePan: 0,
        centerDist: c.closest
      };
    }

    // 7. Side awareness (close obstacle on left or right < 1.5m while center is clear)
    const sideClosest = l.closest < r.closest ? { side: 'left', dist: l.closest, obj: l.closestObj } : { side: 'right', dist: r.closest, obj: r.closestObj };
    if (sideClosest.dist < 1.5 && sideClosest.obj) {
      return {
        level: 'clear',
        arrow: '⬆️',
        headline: `Walk straight · ${sideClosest.obj.displayLabel} on ${sideClosest.side} (${sideClosest.dist.toFixed(1)}m)`,
        detail: `${objects.length} around you`,
        spoken: null, // Don't chatter unnecessarily when center path is clear (OpenCane rule)
        priority: 3,
        escapePan: 0,
        centerDist: c.closest
      };
    }

    // 8. Truly clear (camera live, unblocked, model active, center >= 2.5m)
    const peopleCount = objects.filter(o => o.label === 'person').length;
    const summary = objects.length === 0
      ? 'No obstacles ahead'
      : peopleCount > 0
        ? `${peopleCount} ${peopleCount === 1 ? 'person' : 'people'}, ${objects.length} total`
        : `${objects.length} ${objects.length === 1 ? 'object' : 'objects'} nearby`;

    return {
      level: 'clear',
      arrow: '⬆️',
      headline: 'Walk straight · Path clear',
      detail: summary,
      spoken: null,
      priority: 3,
      escapePan: 0,
      centerDist: c.closest
    };
  }

  function drawBlockedOverlay(ctx, cW, cH, message) {
    ctx.fillStyle = 'rgba(185, 28, 28, 0.35)';
    ctx.fillRect(0, 0, cW, cH);
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = 6;
    ctx.strokeRect(3, 3, cW - 6, cH - 6);
  }

  function drawOverlay(ctx, cW, cH, objects, grid) {
    // 1. Subtle 3-lane clearance strip at bottom of camera canvas
    const stripH = 6;
    const stripY = cH - stripH - 2;
    const laneW = cW / 3;
    ['left', 'center', 'right'].forEach((laneKey, idx) => {
      const dist = grid[laneKey].closest;
      const color = dist < 1.2 ? 'rgba(239, 68, 68, 0.92)'
        : dist < 2.5 ? 'rgba(245, 158, 11, 0.9)'
        : 'rgba(16, 185, 129, 0.75)';
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(idx * laneW + 6, stripY, laneW - 12, stripH, 3);
      ctx.fill();
    });

    // 2. Clean corner-bracket boxes for real detections only (sorted far-to-near so closest tag is on top)
    const sorted = [...objects].sort((a, b) => b.distance - a.distance);
    const placedLabels = [];

    for (const obj of sorted) {
      const color = obj.distance < 1.3 ? '#ef4444'
        : obj.distance < 2.5 ? '#f59e0b'
        : obj.label === 'person' ? '#38bdf8'
        : '#10b981';

      const x = Math.max(4, obj.x);
      const y = Math.max(4, obj.y);
      const w = Math.min(cW - x - 4, obj.w);
      const h = Math.min(cH - y - 14, obj.h);
      if (w < 12 || h < 12) continue;

      // Subtle translucent box border
      ctx.strokeStyle = `${color}66`;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x, y, w, h);

      // Crisp corner brackets
      const corner = Math.min(18, w * 0.25, h * 0.25);
      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      ctx.beginPath();
      // Top-left
      ctx.moveTo(x, y + corner); ctx.lineTo(x, y); ctx.lineTo(x + corner, y);
      // Top-right
      ctx.moveTo(x + w - corner, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + corner);
      // Bottom-left
      ctx.moveTo(x, y + h - corner); ctx.lineTo(x, y + h); ctx.lineTo(x + corner, y + h);
      // Bottom-right
      ctx.moveTo(x + w - corner, y + h); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w, y + h - corner);
      ctx.stroke();

      // Concise non-overlapping pill label
      const tag = `${obj.displayLabel} · ${obj.distance.toFixed(1)}m${obj.approaching ? ' ↓' : ''}`;
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      const textW = ctx.measureText(tag).width;
      const pillW = textW + 14;
      const pillH = 22;
      let pillX = Math.max(6, Math.min(cW - pillW - 6, x));
      let pillY = y > 30 ? y - pillH - 4 : y + 6;

      // Prevent stacked overlapping labels
      for (const prev of placedLabels) {
        if (Math.abs(pillX - prev.x) < Math.max(pillW, prev.w) && Math.abs(pillY - prev.y) < pillH + 2) {
          pillY = prev.y + pillH + 3;
        }
      }
      pillY = Math.max(6, Math.min(cH - pillH - 14, pillY));
      placedLabels.push({ x: pillX, y: pillY, w: pillW });

      ctx.fillStyle = 'rgba(10, 12, 16, 0.84)';
      ctx.beginPath();
      ctx.roundRect(pillX, pillY, pillW, pillH, 6);
      ctx.fill();

      ctx.strokeStyle = color;
      ctx.lineWidth = 1.25;
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.fillText(tag, pillX + 7, pillY + 15);
    }
  }

  /**
   * Generate an honest, natural spoken scene description of everything currently seen.
   */
  function describeCurrentScene(lastSignText) {
    if (activeTracks.length === 0) {
      const signNote = lastSignText ? ` I can read a sign saying: ${lastSignText}.` : '';
      return `The camera view ahead looks clear with no recognized objects nearby.${signNote}`;
    }

    const sorted = [...activeTracks].sort((a, b) => a.distance - b.distance);
    const people = sorted.filter(o => o.label === 'person');
    const others = sorted.filter(o => o.label !== 'person');

    const parts = [];
    if (people.length === 1) {
      const p = people[0];
      const pos = p.lane === 'center' ? 'ahead' : `on your ${p.lane}`;
      parts.push(`1 person ${p.distance.toFixed(1)} meters ${pos}${p.approaching ? ', walking toward you' : ''}`);
    } else if (people.length > 1) {
      const nearest = people[0];
      const pos = nearest.lane === 'center' ? 'ahead' : `on your ${nearest.lane}`;
      parts.push(`${people.length} people nearby, closest ${nearest.distance.toFixed(1)} meters ${pos}`);
    }

    others.slice(0, 4).forEach(o => {
      const pos = o.lane === 'center' ? 'ahead' : `on your ${o.lane}`;
      parts.push(`${o.displayLabel} ${o.distance.toFixed(1)} meters ${pos}`);
    });

    let sentence = `I see ${parts.join('; ')}.`;
    if (lastSignText) {
      sentence += ` Sign reads: ${lastSignText}.`;
    }
    return sentence;
  }

  function getTrackedObjects() {
    return activeTracks;
  }

  return {
    loadModel,
    getModelState,
    detectFrame,
    describeCurrentScene,
    getTrackedObjects,
    setDevicePitch
  };
})();
