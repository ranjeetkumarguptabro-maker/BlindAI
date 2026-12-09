/**
 * BlindAI Real Pedestrian GPS Navigation Engine (navigation.js)
 * - Real browser Geolocation (watchPosition, high accuracy) + DeviceOrientation compass
 * - Real OpenStreetMap Nominatim search & reverse geocoding (via /api proxy with direct CORS fallback)
 * - Real OSRM pedestrian/foot turn-by-turn routing (via /api proxy with direct CORS fallback)
 * - OpenCane 2-consecutive-fix arrival guard (prevents GPS jitter false arrivals)
 * - Feeds relative bearing to BlindAudio spatial audio beacon
 */

window.BlindNav = (() => {
  let gpsWatchId = null;
  let currentPos = null; // { lat, lon, accuracy, heading, speed, timestamp }
  let compassHeading = null; // 0..360 deg (0=North, 90=East)
  let currentPlaceName = '';

  let activeRoute = null; // { destName, destLat, destLon, steps: [...], stepIdx: 0, totalDistM }
  let consecutiveArrivalFixes = 0;
  let announced30mStep = -1;
  let announced10mStep = -1;
  let onUpdateCallback = null;
  let onAnnounceCallback = null;

  function toRad(deg) { return (deg * Math.PI) / 180; }
  function toDeg(rad) { return (rad * 180) / Math.PI; }

  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function bearingDeg(lat1, lon1, lat2, lon2) {
    const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
    const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
      Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
  }

  function cardinalDirection(deg) {
    if (typeof deg !== 'number' || !Number.isFinite(deg)) return '';
    const dirs = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
    return dirs[Math.round(deg / 45) % 8];
  }

  function normalizeAngle180(deg) {
    let a = ((deg + 180) % 360 + 360) % 360 - 180;
    return a;
  }

  /**
   * Fetch helper: tries local /api proxy first, falls back to direct open-source CORS URL.
   */
  async function fetchWithFallback(proxyUrl, directUrl) {
    try {
      const res = await fetch(proxyUrl);
      if (res.ok) return await res.json();
    } catch (_) {}

    const directRes = await fetch(directUrl, {
      headers: { 'Accept': 'application/json' }
    });
    if (!directRes.ok) {
      throw new Error(`HTTP ${directRes.status}`);
    }
    return await directRes.json();
  }

  function startSensors({ onUpdate, onAnnounce }) {
    onUpdateCallback = onUpdate;
    onAnnounceCallback = onAnnounce;

    // 1. Real Geolocation watch
    if ('geolocation' in navigator && gpsWatchId === null) {
      gpsWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          currentPos = {
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
            accuracy: pos.coords.accuracy || 25,
            heading: pos.coords.heading,
            speed: pos.coords.speed,
            timestamp: pos.timestamp
          };
          evaluateRouteProgress();
          emitUpdate();
        },
        (err) => {
          console.warn('[BlindNav] GPS notice:', err.message);
          emitUpdate();
        },
        { enableHighAccuracy: true, maximumAge: 3000, timeout: 12000 }
      );
    }

    // 2. Real Compass & Device Tilt (for OpenCane head/waist pitch correction + spatial beacon)
    const handleOrientation = (evt) => {
      if (typeof evt.webkitCompassHeading === 'number') {
        compassHeading = evt.webkitCompassHeading;
      } else if (typeof evt.alpha === 'number') {
        compassHeading = (360 - evt.alpha) % 360;
      }
      if (typeof evt.beta === 'number' && window.BlindVision) {
        window.BlindVision.setDevicePitch(evt.beta);
      }
    };

    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      DeviceOrientationEvent.requestPermission()
        .then(state => {
          if (state === 'granted') {
            window.addEventListener('deviceorientation', handleOrientation, true);
          }
        })
        .catch(() => {});
    } else {
      window.addEventListener('deviceorientation', handleOrientation, true);
    }
  }

  async function ensureGpsFix() {
    if (currentPos) return currentPos;
    if (!('geolocation' in navigator)) {
      throw new Error('GPS is not supported in this browser');
    }
    return new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          currentPos = {
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
            accuracy: pos.coords.accuracy || 25,
            heading: pos.coords.heading,
            speed: pos.coords.speed,
            timestamp: pos.timestamp
          };
          resolve(currentPos);
        },
        (err) => reject(new Error(err.message || 'Location permission denied')),
        { enableHighAccuracy: true, timeout: 10000 }
      );
    });
  }

  /**
   * Real "Where am I?" using GPS + OpenStreetMap Nominatim reverse geocoding.
   */
  async function describeLocation() {
    try {
      const pos = await ensureGpsFix();
      const proxyUrl = `/api/reverse?lat=${pos.lat}&lon=${pos.lon}`;
      const directUrl = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${pos.lat}&lon=${pos.lon}&zoom=18&addressdetails=1`;
      const payload = await fetchWithFallback(proxyUrl, directUrl);
      const data = payload.data || payload;
      const addr = data.address || {};

      const road = addr.road || addr.pedestrian || addr.footway || addr.path || '';
      const house = addr.house_number ? `${addr.house_number} ` : '';
      const place = addr.amenity || addr.shop || addr.building || '';
      const area = addr.suburb || addr.neighbourhood || addr.city || addr.town || addr.village || '';

      const parts = [];
      if (place) parts.push(`near ${place}`);
      if (road) parts.push(`on ${house}${road}`);
      if (area) parts.push(`in ${area}`);

      currentPlaceName = parts.length > 0 ? parts.join(', ') : (data.display_name || `${pos.lat.toFixed(4)}, ${pos.lon.toFixed(4)}`);
      const headingNote = compassHeading !== null ? ` Facing ${cardinalDirection(compassHeading)}.` : '';
      const accNote = pos.accuracy ? ` GPS accuracy ${Math.round(pos.accuracy)} meters.` : '';
      return `You are ${currentPlaceName}.${headingNote}${accNote}`;
    } catch (err) {
      return `I could not get your GPS location: ${err.message}. Please allow location access.`;
    }
  }

  /**
   * Search real places via OpenStreetMap Nominatim.
   */
  async function searchPlace(query) {
    const q = (query || '').trim();
    if (!q) return [];
    const lat = currentPos ? currentPos.lat : '';
    const lon = currentPos ? currentPos.lon : '';
    const proxyUrl = `/api/search?q=${encodeURIComponent(q)}&lat=${lat}&lon=${lon}`;

    const directParams = new URLSearchParams({ q, format: 'jsonv2', addressdetails: '1', limit: '5' });
    if (lat && lon) {
      directParams.set('viewbox', `${lon - 0.25},${lat + 0.25},${lon + 0.25},${lat - 0.25}`);
    }
    const directUrl = `https://nominatim.openstreetmap.org/search?${directParams.toString()}`;

    const payload = await fetchWithFallback(proxyUrl, directUrl);
    const list = Array.isArray(payload) ? payload : (payload.results || []);
    return list.map(item => ({
      name: item.name || item.display_name.split(',')[0],
      displayName: item.display_name,
      lat: Number(item.lat),
      lon: Number(item.lon)
    }));
  }

  function formatOsrmStep(step) {
    const m = step.maneuver || {};
    const type = m.type || 'continue';
    const mod = m.modifier || '';
    const road = step.name ? ` onto ${step.name}` : '';
    const modPhrase = mod ? mod.replace(/_/g, ' ') : '';

    if (type === 'depart') return `Head ${modPhrase || 'straight'}${road}`;
    if (type === 'arrive') return 'Arrive at your destination';
    if (type === 'turn') return `Turn ${modPhrase || 'ahead'}${road}`;
    if (type === 'fork') return `Keep ${modPhrase || 'straight'} at the fork${road}`;
    if (type === 'roundabout') return `Take the roundabout${road}`;
    if (type === 'end of road') return `At the end of the road, turn ${modPhrase || 'ahead'}${road}`;
    return `Continue ${modPhrase || 'straight'}${road}`;
  }

  /**
   * Plan and start a real OSRM pedestrian walking route to a destination query or coordinates.
   */
  async function startRouteToQuery(query) {
    const pos = await ensureGpsFix();
    const matches = await searchPlace(query);
    if (!matches.length) {
      throw new Error(`Could not find "${query}" on OpenStreetMap`);
    }
    const dest = matches[0];
    return startRouteToCoords(dest.name, dest.lat, dest.lon, pos);
  }

  async function startRouteToCoords(destName, toLat, toLon, startPos = null) {
    const pos = startPos || await ensureGpsFix();
    const proxyUrl = `/api/route?fromLat=${pos.lat}&fromLon=${pos.lon}&toLat=${toLat}&toLon=${toLon}`;
    const coords = `${pos.lon},${pos.lat};${toLon},${toLat}`;
    const directUrl = `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${coords}?overview=full&geometries=geojson&steps=true`;

    const data = await fetchWithFallback(proxyUrl, directUrl);
    if (!data || data.code !== 'Ok' || !data.routes || !data.routes.length) {
      throw new Error('No walking route found');
    }

    const route = data.routes[0];
    const leg = route.legs && route.legs[0];
    const rawSteps = (leg && leg.steps) ? leg.steps : [];

    const steps = rawSteps.map(st => ({
      instruction: formatOsrmStep(st),
      distanceM: Math.round(st.distance || 0),
      lat: st.maneuver && st.maneuver.location ? st.maneuver.location[1] : toLat,
      lon: st.maneuver && st.maneuver.location ? st.maneuver.location[0] : toLon,
      type: st.maneuver ? st.maneuver.type : 'continue'
    }));

    activeRoute = {
      destName,
      destLat: toLat,
      destLon: toLon,
      totalDistM: Math.round(route.distance || 0),
      durationMin: Math.max(1, Math.round((route.duration || 0) / 60)),
      steps,
      stepIdx: steps.length > 1 ? 1 : 0 // Target first upcoming turn (step 0 is depart)
    };
    consecutiveArrivalFixes = 0;
    announced30mStep = -1;
    announced10mStep = -1;

    evaluateRouteProgress();
    emitUpdate();
    return activeRoute;
  }

  function stopRoute() {
    activeRoute = null;
    consecutiveArrivalFixes = 0;
    emitUpdate();
  }

  function evaluateRouteProgress() {
    if (!activeRoute || !currentPos) return;
    const step = activeRoute.steps[activeRoute.stepIdx];
    if (!step) return;

    const distToStep = haversineMeters(currentPos.lat, currentPos.lon, step.lat, step.lon);
    const distToDest = haversineMeters(currentPos.lat, currentPos.lon, activeRoute.destLat, activeRoute.destLon);
    activeRoute.distToStepM = Math.round(distToStep);
    activeRoute.distToDestM = Math.round(distToDest);

    const targetBearing = bearingDeg(currentPos.lat, currentPos.lon, step.lat, step.lon);
    activeRoute.targetBearing = targetBearing;

    const userHeading = compassHeading !== null ? compassHeading
      : (typeof currentPos.heading === 'number' && !Number.isNaN(currentPos.heading) ? currentPos.heading : null);

    if (userHeading !== null) {
      activeRoute.relativeBearing = normalizeAngle180(targetBearing - userHeading);
    } else {
      activeRoute.relativeBearing = null;
    }

    // Distance callouts
    if (distToStep <= 32 && distToStep > 14 && announced30mStep !== activeRoute.stepIdx) {
      announced30mStep = activeRoute.stepIdx;
      if (onAnnounceCallback) onAnnounceCallback(`In ${Math.round(distToStep)} meters, ${step.instruction}.`);
    } else if (distToStep <= 14 && announced10mStep !== activeRoute.stepIdx) {
      announced10mStep = activeRoute.stepIdx;
      if (onAnnounceCallback) onAnnounceCallback(`Now, ${step.instruction}.`);
    }

    // OpenCane 2-consecutive-fix GPS arrival guard
    const arrivalRadius = Math.max(11, Math.min(28, (currentPos.accuracy || 15) * 1.15));
    if (distToStep <= arrivalRadius) {
      consecutiveArrivalFixes++;
      if (consecutiveArrivalFixes >= 2) {
        consecutiveArrivalFixes = 0;
        if (activeRoute.stepIdx < activeRoute.steps.length - 1) {
          activeRoute.stepIdx++;
          const nextStep = activeRoute.steps[activeRoute.stepIdx];
          if (onAnnounceCallback && nextStep) {
            onAnnounceCallback(`Next: ${nextStep.instruction}.`);
          }
        } else {
          const arrivedDest = activeRoute.destName;
          activeRoute = null;
          if (window.BlindAudio) window.BlindAudio.playCue('arrival');
          if (onAnnounceCallback) onAnnounceCallback(`You have arrived at ${arrivedDest}.`);
        }
      }
    } else {
      consecutiveArrivalFixes = 0;
    }
  }

  function emitUpdate() {
    if (onUpdateCallback) {
      onUpdateCallback({
        pos: currentPos,
        compassHeading,
        route: activeRoute
      });
    }
  }

  function getActiveRoute() {
    return activeRoute;
  }

  function getCurrentStepSummary() {
    if (!activeRoute) return null;
    const step = activeRoute.steps[activeRoute.stepIdx];
    if (!step) return null;
    return {
      destName: activeRoute.destName,
      instruction: step.instruction,
      distToStepM: activeRoute.distToStepM ?? step.distanceM,
      distToDestM: activeRoute.distToDestM ?? activeRoute.totalDistM,
      relativeBearing: activeRoute.relativeBearing
    };
  }

  return {
    startSensors,
    ensureGpsFix,
    describeLocation,
    searchPlace,
    startRouteToQuery,
    startRouteToCoords,
    stopRoute,
    getActiveRoute,
    getCurrentStepSummary
  };
})();
