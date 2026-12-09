/**
 * BlindAI Spatial Audio, Priority Speech & Voice Control (audio.js)
 * - OpenCane-inspired earcons over chatter (short <= 120ms stereo-panned tones)
 * - Distance-scaled pulse cadence (2 Hz at 2.0m -> 8 Hz at 0.5m) + mobile haptic pulse
 * - Spatial Audio Route Beacon (StereoPannerNode) pointing toward next walking waypoint
 * - Priority Speech Engine: 0 Safety > 1 Navigation > 2 Obstacles > 3 Scene/Signs
 * - Self-Hear Filter: stops the app from answering its own spoken voice
 * - Real Web Speech Recognition (SpeechRecognition / webkitSpeechRecognition)
 */

window.BlindAudio = (() => {
  let audioCtx = null;
  let earconsEnabled = true;
  let speechEnabled = true;
  let beaconEnabled = true;

  let lastObstaclePulseAt = 0;
  let lastBeaconAt = 0;

  // Priority speech state (strict single-voice, zero-overlap)
  let isSpeaking = false;
  let currentPriority = 99;
  let speechSeq = 0;
  let speechSafetyTimer = null;
  let lockedVoice = null;
  let speechEndedAt = 0;
  let lastSpokenText = '';
  let lastSpokenAt = 0;
  let lastByPriority = { 0: 0, 1: 0, 2: 0, 3: 0 };
  let lastGuidanceSpoken = '';

  // Voice recognition state
  let recognition = null;
  let isListening = false;
  let onTranscriptCallback = null;
  let onStateChangeCallback = null;
  let onSpeechTextCallback = null;

  let speechUnlocked = false;
  let pendingSpeakTimer = null;

  function unlock() {
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (!audioCtx && AudioContextCtor) {
      audioCtx = new AudioContextCtor();
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    // Unlock SpeechSynthesis on first user gesture (required by iOS Safari & Chrome mobile)
    if ('speechSynthesis' in window) {
      window.speechSynthesis.getVoices();
      if (!speechUnlocked) {
        speechUnlocked = true;
        try {
          if (window.speechSynthesis.paused) window.speechSynthesis.resume();
          const silent = new SpeechSynthesisUtterance('');
          silent.volume = 0;
          window.speechSynthesis.speak(silent);
        } catch (_) {}
      }
    }
  }

  // Automatically unlock audio & speech on the very first user tap/click anywhere
  if (typeof window !== 'undefined') {
    const autoUnlock = () => {
      unlock();
      window.removeEventListener('pointerdown', autoUnlock, true);
      window.removeEventListener('touchstart', autoUnlock, true);
      window.removeEventListener('click', autoUnlock, true);
    };
    window.addEventListener('pointerdown', autoUnlock, true);
    window.addEventListener('touchstart', autoUnlock, true);
    window.addEventListener('click', autoUnlock, true);
  }

  function playTone({ freq = 600, endFreq = null, durationMs = 100, pan = 0, gainPeak = 0.16, type = 'sine' }) {
    if (!earconsEnabled) return;
    try {
      unlock();
      if (!audioCtx || audioCtx.state !== 'running') return;
      const now = audioCtx.currentTime;
      const dur = Math.min(0.18, durationMs / 1000); // Hard cap <= 180ms (OpenCane rule)

      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      if (endFreq !== null) {
        osc.frequency.exponentialRampToValueAtTime(endFreq, now + dur);
      }

      gain.gain.setValueAtTime(0.0008, now);
      gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + dur);

      if (audioCtx.createStereoPanner) {
        const panner = audioCtx.createStereoPanner();
        panner.pan.setValueAtTime(Math.max(-1, Math.min(1, pan)), now);
        osc.connect(gain).connect(panner).connect(audioCtx.destination);
      } else {
        osc.connect(gain).connect(audioCtx.destination);
      }

      osc.start(now);
      osc.stop(now + dur + 0.02);
    } catch (_) {}
  }

  function playCue(kind) {
    if (kind === 'listen_start') {
      playTone({ freq: 520, endFreq: 780, durationMs: 95, gainPeak: 0.14 });
    } else if (kind === 'listen_stop') {
      playTone({ freq: 620, endFreq: 420, durationMs: 85, gainPeak: 0.11 });
    } else if (kind === 'arrival') {
      playTone({ freq: 587, endFreq: 880, durationMs: 160, gainPeak: 0.16 });
    } else if (kind === 'sign') {
      playTone({ freq: 740, endFreq: 920, durationMs: 90, gainPeak: 0.12, type: 'triangle' });
    } else if (kind === 'error') {
      playTone({ freq: 280, endFreq: 220, durationMs: 140, gainPeak: 0.15, type: 'sawtooth' });
    }
  }

  /**
   * OpenCane proximity earcon & haptic pulse:
   * 2 pulses/sec at 2.0m -> 8 pulses/sec at 0.5m
   */
  function pulseObstacle(distanceM, escapePan = 0, isHeadOnly = false) {
    if (!earconsEnabled || !Number.isFinite(distanceM) || distanceM >= 2.3) return;
    const now = Date.now();
    const intervalMs = Math.max(125, Math.min(500, distanceM * 250));
    if (now - lastObstaclePulseAt < intervalMs) return;
    lastObstaclePulseAt = now;

    // Higher crisp tone for overhanging head-height hazard; deeper pulse for torso/ground obstacle
    const freq = isHeadOnly ? 920 : distanceM < 1.2 ? 640 : 480;
    const gain = distanceM < 1.2 ? 0.2 : 0.13;
    playTone({
      freq,
      durationMs: isHeadOnly ? 85 : 105,
      pan: escapePan,
      gainPeak: gain,
      type: isHeadOnly ? 'triangle' : 'sine'
    });

    if (navigator.vibrate && distanceM < 1.6) {
      navigator.vibrate(distanceM < 1.0 ? 55 : 25);
    }
  }

  /**
   * Spatial Audio Route Beacon:
   * Subtle wooden click panned in stereo toward the walking route bearing.
   */
  function tickRouteBeacon(relativeBearingDeg) {
    if (!earconsEnabled || !beaconEnabled || typeof relativeBearingDeg !== 'number') return;
    const now = Date.now();
    if (now - lastBeaconAt < 1250) return;
    lastBeaconAt = now;

    // Map -180..+180 deg to stereo pan (-1 left, +1 right)
    const rad = (relativeBearingDeg * Math.PI) / 180;
    const pan = Math.max(-0.95, Math.min(0.95, Math.sin(rad)));
    const onCourse = Math.abs(relativeBearingDeg) <= 25;
    playTone({
      freq: onCourse ? 820 : 420,
      endFreq: onCourse ? 620 : 340,
      durationMs: 55,
      pan,
      gainPeak: onCourse ? 0.11 : 0.08,
      type: 'triangle'
    });
  }

  function normalizeText(text) {
    return (text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Self-hear filter: returns true if a recognized transcript matches what the app just spoke.
   */
  function isSelfEcho(transcript) {
    if (isSpeaking) return true;
    const elapsed = Date.now() - speechEndedAt;
    if (elapsed < 450) return true;
    if (elapsed > 2400 || !lastSpokenText) return false;

    const spokenWords = new Set(normalizeText(lastSpokenText).split(' ').filter(w => w.length > 2));
    const heardWords = normalizeText(transcript).split(' ').filter(w => w.length > 2);
    if (heardWords.length === 0 || spokenWords.size === 0) return false;

    let overlap = 0;
    for (const w of heardWords) {
      if (spokenWords.has(w)) overlap++;
    }
    return overlap / heardWords.length >= 0.45;
  }

  function getSingleVoice() {
    if (lockedVoice) return lockedVoice;
    if (!('speechSynthesis' in window)) return null;
    const voices = window.speechSynthesis.getVoices();
    if (!voices || voices.length === 0) return null;
    lockedVoice =
      voices.find(v => /en[-_](US|GB)/i.test(v.lang) && /Samantha|Daniel|Google US English|Natural/i.test(v.name)) ||
      voices.find(v => /^en[-_]US/i.test(v.lang)) ||
      voices.find(v => /^en/i.test(v.lang)) ||
      voices[0];
    return lockedVoice;
  }

  /**
   * Strict Single-Voice Priority Speech Engine
   * - Never overlaps two voices or queues multiple back-to-back utterances
   * - Avoids Safari/Chrome cancel()-before-speak() silent swallow bug
   * - Locks one consistent voice for the entire session
   * Priority 0 = Safety / Stop / Head height (interrupts lower priority)
   * Priority 1 = Navigation turns / User voice replies (always responsive)
   * Priority 2 = Obstacles / Signals (cooldown-gated)
   * Priority 3 = Background signs / Scene updates (cooldown-gated)
   */
  function speak(text, priority = 2, options = {}) {
    if (!text) return false;
    const force = Boolean(options.force);
    const now = Date.now();

    if (!speechEnabled && !force) return false;
    if (!('speechSynthesis' in window)) return false;

    const synthBusy = isSpeaking || window.speechSynthesis.speaking || window.speechSynthesis.pending;

    // Cooldowns apply to background automatic alerts (priority >= 2); direct replies (priority <= 1) stay responsive
    const cooldowns = { 0: 2000, 1: 250, 2: 3800, 3: 5500 };
    if (!force) {
      if (priority >= 2 && synthBusy) {
        return false; // Background callouts never interrupt active speech
      }
      if (priority === 0 && synthBusy && currentPriority === 0) {
        return false; // Don't cut off an active safety warning
      }
      if (priority >= 2 && now - speechEndedAt < 1500) {
        return false; // Quiet gap after previous speech before automatic obstacle/sign alerts
      }
      if (text === lastSpokenText && now - lastSpokenAt < (priority <= 1 ? 2500 : 6000)) {
        return false;
      }
      if (now - (lastByPriority[priority] || 0) < (cooldowns[priority] || 3500)) {
        return false;
      }
    }

    try {
      const seq = ++speechSeq;
      if (speechSafetyTimer) {
        clearTimeout(speechSafetyTimer);
        speechSafetyTimer = null;
      }
      if (pendingSpeakTimer) {
        clearTimeout(pendingSpeakTimer);
        pendingSpeakTimer = null;
      }

      isSpeaking = true;
      currentPriority = priority;
      lastSpokenText = text;
      lastSpokenAt = now;
      lastByPriority[priority] = now;
      if (priority <= 2) lastGuidanceSpoken = text;

      if (onSpeechTextCallback) {
        onSpeechTextCallback(text, priority);
      }

      const doSpeak = () => {
        if (seq !== speechSeq) return;
        try {
          if (window.speechSynthesis.paused) {
            window.speechSynthesis.resume();
          }
          const utter = new SpeechSynthesisUtterance(text);
          utter.lang = 'en-US';
          utter.rate = priority === 0 ? 1.08 : 1.02;
          utter.pitch = 1.0;
          utter.volume = 1.0;

          const voice = getSingleVoice();
          if (voice) utter.voice = voice;

          const finish = () => {
            if (seq !== speechSeq) return;
            if (speechSafetyTimer) {
              clearTimeout(speechSafetyTimer);
              speechSafetyTimer = null;
            }
            isSpeaking = false;
            currentPriority = 99;
            speechEndedAt = Date.now();
          };

          utter.onend = finish;
          utter.onerror = finish;
          speechSafetyTimer = setTimeout(finish, 9000);

          window.speechSynthesis.speak(utter);
        } catch (_) {
          isSpeaking = false;
          currentPriority = 99;
        }
      };

      // Only call cancel() if speechSynthesis is actually busy; yield 35ms so Chrome/Safari don't swallow speak()
      if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
        window.speechSynthesis.cancel();
        pendingSpeakTimer = setTimeout(doSpeak, 35);
      } else {
        doSpeak();
      }
      return true;
    } catch (_) {
      isSpeaking = false;
      currentPriority = 99;
      return false;
    }
  }

  function stopSpeaking() {
    speechSeq++;
    if (speechSafetyTimer) {
      clearTimeout(speechSafetyTimer);
      speechSafetyTimer = null;
    }
    if (pendingSpeakTimer) {
      clearTimeout(pendingSpeakTimer);
      pendingSpeakTimer = null;
    }
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    isSpeaking = false;
    currentPriority = 99;
    speechEndedAt = Date.now();
  }

  function isSpeechSupported() {
    return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  function setupRecognition({ onTranscript, onStateChange, onSpeechText }) {
    onTranscriptCallback = onTranscript;
    onStateChangeCallback = onStateChange;
    onSpeechTextCallback = onSpeechText;

    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) return false;

    recognition = new SpeechRec();
    recognition.lang = 'en-US';
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      isListening = true;
      playCue('listen_start');
      if (onStateChangeCallback) onStateChangeCallback('listening', 'Listening…');
    };

    recognition.onresult = (event) => {
      let interim = '';
      let finalText = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        if (res.isFinal) {
          finalText += res[0].transcript;
        } else {
          interim += res[0].transcript;
        }
      }

      if (interim && onStateChangeCallback) {
        onStateChangeCallback('interim', interim.trim());
      }

      if (finalText.trim()) {
        const cleaned = finalText.trim();
        if (isSelfEcho(cleaned)) {
          console.log('[BlindAudio] Ignored self-echo:', cleaned);
          return;
        }
        if (onTranscriptCallback) {
          onTranscriptCallback(cleaned);
        }
      }
    };

    recognition.onerror = (event) => {
      isListening = false;
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        if (onStateChangeCallback) onStateChangeCallback('error', 'Microphone permission denied');
        speak('Microphone permission was denied. Please allow microphone access in your browser.', 1, { force: true });
      } else if (event.error === 'no-speech') {
        if (onStateChangeCallback) onStateChangeCallback('idle', 'No speech heard — tap mic to try again');
      } else {
        if (onStateChangeCallback) onStateChangeCallback('idle', `Mic error: ${event.error}`);
      }
    };

    recognition.onend = () => {
      const wasListening = isListening;
      isListening = false;
      if (wasListening) playCue('listen_stop');
      if (onStateChangeCallback) onStateChangeCallback('idle', '');
    };

    return true;
  }

  function toggleListening() {
    unlock();
    if (!recognition) {
      if (onStateChangeCallback) onStateChangeCallback('error', 'Voice recognition not supported in this browser');
      speak('Voice recognition is not supported in this browser. Try Chrome or Safari.', 1, { force: true });
      return false;
    }

    if (isListening) {
      try { recognition.stop(); } catch (_) {}
      return false;
    }

    // Stop speaking immediately before listening so user can talk right away
    stopSpeaking();
    try {
      recognition.start();
      return true;
    } catch (err) {
      console.warn('[BlindAudio] Start recognition error:', err);
      return false;
    }
  }

  function setMuted(muted) {
    speechEnabled = !muted;
    earconsEnabled = !muted;
    if (muted) stopSpeaking();
  }

  function isMuted() {
    return !speechEnabled && !earconsEnabled;
  }

  function getLastGuidance() {
    return lastGuidanceSpoken;
  }

  return {
    unlock,
    playCue,
    pulseObstacle,
    tickRouteBeacon,
    speak,
    stopSpeaking,
    setupRecognition,
    toggleListening,
    isSpeechSupported,
    setMuted,
    isMuted,
    getLastGuidance
  };
})();
