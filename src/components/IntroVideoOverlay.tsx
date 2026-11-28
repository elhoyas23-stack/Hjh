import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ScreenLoader } from './ScreenLoader';

export interface IntroVideoOverlayProps {
  src: string;
  voiceSrc?: string;
  levelIndex?: number;
  levelReady?: boolean;
  loadProgress?: number;
  loadStageLabel?: string;
  onCurtainOpaque: () => void;
  onVideoExitStart?: () => void;
  onFadeOutStart?: () => void;
  onComplete: () => void;
}

const CURTAIN_FADE_MS = 420;
const VIDEO_REVEAL_FADE_MS = 650;
const VIDEO_EXIT_FADE_MS = 850;
const AUDIO_EXIT_FADE_MS = 800;
const VEIL_EXIT_FADE_MS = 850;
const VOICE_TAIL_HOLD_SEC = 14.16;
const VOICE_TAIL_FADE_MS = 340;
const VIDEO_DUCKED_VOLUME = 0.28;
const EXIT_PREPARE_LEAD_SEC = 2.25;
const EXIT_TRIGGER_LEAD_SEC = 1.15;
const PLAY_START_STALL_TIMEOUT_MS = 10000;
const ENGINE_STABILIZE_FRAMES = 6;
const LEVEL_READY_COMPLETE_HOLD_FRAMES = 12;
const LEVEL_READY_FALLBACK_TIMEOUT_MS = 25000;
const MAX_ANIM_FRAME_MS = 50;

function easeInOutSine(t: number): number {
  return 0.5 - 0.5 * Math.cos(Math.PI * t);
}

function easeOutCubic(t: number): number {
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

function waitFrames(count: number, isCancelled: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    let remaining = Math.max(1, count);
    const step = () => {
      if (isCancelled()) {
        resolve();
        return;
      }
      remaining -= 1;
      if (remaining <= 0) {
        resolve();
      } else {
        requestAnimationFrame(step);
      }
    };
    requestAnimationFrame(step);
  });
}

function animateClamped(
  durationMs: number,
  isCancelled: () => boolean,
  onProgress: (p: number, elapsedMs: number) => void,
): Promise<void> {
  return new Promise((resolve) => {
    let elapsedMs = 0;
    let lastTime = performance.now();

    const step = (now: number) => {
      if (isCancelled()) {
        resolve();
        return;
      }
      const rawDt = now - lastTime;
      lastTime = now;
      const dt = Math.min(Math.max(rawDt, 0), MAX_ANIM_FRAME_MS);
      elapsedMs += dt;
      const p = Math.min(1, elapsedMs / Math.max(1, durationMs));
      onProgress(p, elapsedMs);
      if (p >= 1) {
        resolve();
      } else {
        requestAnimationFrame(step);
      }
    };

    requestAnimationFrame(step);
  });
}

export function IntroVideoOverlay({
  src,
  voiceSrc,
  levelIndex = 0,
  levelReady = true,
  loadProgress = 0,
  loadStageLabel = 'Preparando escenario...',
  onCurtainOpaque,
  onVideoExitStart,
  onFadeOutStart,
  onComplete,
}: IntroVideoOverlayProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const voiceRef = useRef<HTMLAudioElement | null>(null);
  const loaderLayerRef = useRef<HTMLDivElement | null>(null);
  const [activeSrc] = useState(() => src);
  const [activeVoiceSrc] = useState(() => voiceSrc ?? null);

  const onCurtainOpaqueRef = useRef(onCurtainOpaque);
  const onVideoExitStartRef = useRef(onVideoExitStart);
  const onFadeOutStartRef = useRef(onFadeOutStart);
  const onCompleteRef = useRef(onComplete);
  onCurtainOpaqueRef.current = onCurtainOpaque;
  onVideoExitStartRef.current = onVideoExitStart;
  onFadeOutStartRef.current = onFadeOutStart;
  onCompleteRef.current = onComplete;

  const levelReadyRef = useRef(levelReady);
  levelReadyRef.current = levelReady;

  const [curtainSettled, setCurtainSettled] = useState(false);
  const [videoReady, setVideoReady] = useState(false);
  const [stage, setStage] = useState<'entering' | 'playing' | 'fading-out'>('entering');
  const [loaderMounted, setLoaderMounted] = useState(false);
  const [waitingForLevel, setWaitingForLevel] = useState(false);

  const curtainNotifiedRef = useRef(false);
  const exitPrepareSentRef = useRef(false);
  const loaderMountedRef = useRef(false);
  const fadeOutStartedRef = useRef(false);
  const completedRef = useRef(false);
  const mountedRef = useRef(true);
  const volumeRafRef = useRef<number>(0);
  const revealRafCancelRef = useRef(false);

  // Initialize imperative opacity/visibility ONCE on mount so React re-renders
  // NEVER reset imperative fade styles mid-transition.
  useLayoutEffect(() => {
    if (overlayRef.current) {
      overlayRef.current.style.opacity = '0';
    }
    if (loaderLayerRef.current) {
      loaderLayerRef.current.style.opacity = '0';
      loaderLayerRef.current.style.visibility = 'hidden';
    }
    if (videoRef.current) {
      videoRef.current.style.opacity = '0';
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ensureLoaderMounted = useCallback(() => {
    if (loaderMountedRef.current) return;
    loaderMountedRef.current = true;
    setLoaderMounted(true);
  }, []);

  const notifyCurtainOpaque = useCallback(() => {
    if (curtainNotifiedRef.current) return;
    curtainNotifiedRef.current = true;
    onCurtainOpaqueRef.current();
  }, []);

  const rampVideoVolumeIn = useCallback((target: number, durationMs: number) => {
    cancelAnimationFrame(volumeRafRef.current);
    const video = videoRef.current;
    if (!video || video.muted) return;

    const startVol = video.volume;
    const startTime = performance.now();

    const step = (now: number) => {
      if (!mountedRef.current || fadeOutStartedRef.current) return;
      const el = videoRef.current;
      if (!el || el.muted) return;
      const t = Math.min(1, (now - startTime) / Math.max(1, durationMs));
      const eased = t * t * (3 - 2 * t);
      el.volume = Math.max(0, Math.min(1, startVol + (target - startVol) * eased));
      if (t < 1) {
        volumeRafRef.current = requestAnimationFrame(step);
      }
    };
    volumeRafRef.current = requestAnimationFrame(step);
  }, []);

  const beginFadeOut = useCallback(() => {
    if (fadeOutStartedRef.current || !mountedRef.current) return;
    fadeOutStartedRef.current = true;
    revealRafCancelRef.current = true;
    cancelAnimationFrame(volumeRafRef.current);

    notifyCurtainOpaque();
    if (!exitPrepareSentRef.current) {
      exitPrepareSentRef.current = true;
      onVideoExitStartRef.current?.();
    }
    const needLoadingCrossfade = !levelReadyRef.current;
    if (needLoadingCrossfade) {
      ensureLoaderMounted();
      setWaitingForLevel(true);
    }
    setStage('fading-out');

    const runExitSequence = async () => {
      const isCancelled = () => !mountedRef.current;
      const vid = videoRef.current;
      const voice = voiceRef.current;
      const overlay = overlayRef.current;
      const loaderLayer = loaderLayerRef.current;

      if (overlay) {
        overlay.style.opacity = '1';
      }

      if (needLoadingCrossfade && loaderLayer) {
        loaderLayer.style.visibility = 'visible';
        loaderLayer.style.opacity = '0';
      }

      // Stage 1: Smooth cross-dissolve of video & audio BEFORE EOF,
      // letting the narrator finish the last syllable cleanly before tail fade.
      if (vid) {
        const startOpacity = Number.parseFloat(vid.style.opacity || '1');
        const safeStartOpacity = Number.isFinite(startOpacity) ? Math.max(0, Math.min(1, startOpacity)) : 1;
        const startVol = vid.muted ? 0 : vid.volume;
        const startVoiceVol = voice && !voice.muted ? voice.volume : 0;

        if (safeStartOpacity > 0.005 || startVol > 0.005 || startVoiceVol > 0.005) {
          await new Promise<void>((resolve) => {
            const fadeStartWall = performance.now();
            let voiceFadeStartWall: number | null = null;
            let prevP = 0;

            const stepVideoExit = (now: number) => {
              if (isCancelled()) {
                resolve();
                return;
              }
              const elapsedWall = Math.max(0, now - fadeStartWall);
              const wallP = Math.min(1, elapsedWall / VIDEO_EXIT_FADE_MS);

              // Safety envelope: guarantee opacity hits 0 at least 0.20s before EOF
              let eofP = 0;
              if (Number.isFinite(vid.duration) && vid.duration > 0 && !vid.ended) {
                const remSec = vid.duration - vid.currentTime;
                if (remSec < 0.55) {
                  eofP = Math.min(1, Math.max(0, (0.55 - remSec) / 0.35));
                }
              }

              const p = Math.max(prevP, Math.min(1, Math.max(wallP, eofP)));
              prevP = p;

              const eased = easeInOutSine(p);
              vid.style.opacity = String(safeStartOpacity * (1 - eased));
              if (needLoadingCrossfade && loaderLayer) {
                loaderLayer.style.opacity = String(eased);
              }
              if (!vid.muted) {
                const ap = Math.min(1, Math.max(elapsedWall / AUDIO_EXIT_FADE_MS, p));
                const volCurve = (1 - ap) * (1 - ap);
                vid.volume = Math.max(0, Math.min(1, startVol * volCurve));
              }

              if (voice && !voice.muted && !voice.paused && !voice.ended) {
                if (voiceFadeStartWall === null && (voice.currentTime >= VOICE_TAIL_HOLD_SEC || elapsedWall >= 220)) {
                  voiceFadeStartWall = now;
                }
                if (voiceFadeStartWall !== null) {
                  const vp = Math.min(1, (now - voiceFadeStartWall) / VOICE_TAIL_FADE_MS);
                  const vCurve = (1 - vp) * (1 - vp);
                  voice.volume = Math.max(0, Math.min(1, startVoiceVol * vCurve));
                }
              }

              if (p >= 1) {
                resolve();
              } else {
                requestAnimationFrame(stepVideoExit);
              }
            };

            requestAnimationFrame(stepVideoExit);
          });
        }

        if (isCancelled()) return;
        vid.style.opacity = '0';
        if (needLoadingCrossfade && loaderLayer) {
          loaderLayer.style.opacity = '1';
        }
        if (!vid.muted) {
          vid.volume = 0;
          vid.muted = true;
        }
        if (voice && !voice.muted) {
          voice.volume = 0;
          voice.muted = true;
        }

        await waitFrames(2, isCancelled);
        if (isCancelled()) return;

        if (!vid.paused) {
          vid.pause();
        }
        if (voice && !voice.paused) {
          voice.pause();
        }
        vid.style.visibility = 'hidden';
      }

      if (isCancelled()) return;

      // Stage 2: Wake the 3D engine behind the opaque loading screen / veil
      onFadeOutStartRef.current?.();

      if (!levelReadyRef.current) {
        if (loaderLayer) {
          loaderLayer.style.visibility = 'visible';
          loaderLayer.style.opacity = '1';
        }
        const waitStart = performance.now();
        while (!isCancelled() && !levelReadyRef.current) {
          if (performance.now() - waitStart > LEVEL_READY_FALLBACK_TIMEOUT_MS) {
            break;
          }
          await waitFrames(1, isCancelled);
        }
      }

      if (isCancelled()) return;

      await waitFrames(
        needLoadingCrossfade ? LEVEL_READY_COMPLETE_HOLD_FRAMES : ENGINE_STABILIZE_FRAMES,
        isCancelled,
      );
      if (isCancelled()) return;

      // Stage 3: Smoothly dissolve the overlay directly into the live 3D arena
      if (overlay) {
        overlay.style.pointerEvents = 'none';
        await animateClamped(VEIL_EXIT_FADE_MS, isCancelled, (p) => {
          if (isCancelled()) return;
          overlay.style.opacity = String(1 - easeInOutSine(p));
        });
        if (isCancelled()) return;
        overlay.style.opacity = '0';
        await waitFrames(2, isCancelled);
      }

      if (!isCancelled() && !completedRef.current) {
        completedRef.current = true;
        setWaitingForLevel(false);
        onCompleteRef.current();
      }
    };

    void runExitSequence();
  }, [ensureLoaderMounted, notifyCurtainOpaque]);

  // Entry curtain fade-in (0 -> 1 over CURTAIN_FADE_MS)
  useEffect(() => {
    let cancelled = false;
    const isCancelled = () => cancelled || !mountedRef.current || fadeOutStartedRef.current;

    const runEntry = async () => {
      await waitFrames(1, isCancelled);
      const overlay = overlayRef.current;
      if (!overlay || isCancelled()) return;

      await animateClamped(CURTAIN_FADE_MS, isCancelled, (p) => {
        if (isCancelled()) return;
        overlay.style.opacity = String(easeInOutSine(p));
      });
      if (isCancelled()) return;
      overlay.style.opacity = '1';
      await waitFrames(1, isCancelled);
      if (!isCancelled()) {
        setCurtainSettled(true);
      }
    };

    void runEntry();

    const stallGuardTimer = window.setTimeout(() => {
      const video = videoRef.current;
      if (!video || (video.readyState === 0 && video.paused && video.currentTime <= 0.02)) {
        beginFadeOut();
      }
    }, PLAY_START_STALL_TIMEOUT_MS);

    return () => {
      cancelled = true;
      cancelAnimationFrame(volumeRafRef.current);
      window.clearTimeout(stallGuardTimer);
      const video = videoRef.current;
      if (video && !video.paused) {
        video.pause();
      }
      const voice = voiceRef.current;
      if (voice && !voice.paused) {
        voice.pause();
      }
    };
  }, [beginFadeOut]);

  // Buffer readiness & synchronized playback start for video + voiceover
  useEffect(() => {
    const video = videoRef.current;
    const voice = voiceRef.current;
    if (!video) return;

    const isInMemoryBlob = activeSrc.startsWith('blob:');
    const minReadyState = isInMemoryBlob ? 2 : 4;

    let cancelled = false;
    let started = false;
    let fallbackTimer = 0;

    const waitMediaReady = (media: HTMLMediaElement, minState: number) =>
      new Promise<void>((resolve) => {
        if (media.readyState >= minState) {
          resolve();
          return;
        }
        let timer = 0;
        const finish = () => {
          window.clearTimeout(timer);
          media.removeEventListener('canplaythrough', onEvent);
          media.removeEventListener('canplay', onEvent);
          media.removeEventListener('loadeddata', onEvent);
          media.removeEventListener('error', finish);
          resolve();
        };
        const onEvent = () => {
          if (media.readyState >= minState) {
            finish();
          }
        };
        media.addEventListener('canplaythrough', onEvent);
        media.addEventListener('canplay', onEvent);
        media.addEventListener('loadeddata', onEvent);
        media.addEventListener('error', finish);
        timer = window.setTimeout(finish, 2500);
        fallbackTimer = timer;
      });

    const startPlayback = async () => {
      await Promise.all([
        waitMediaReady(video, minReadyState),
        voice
          ? waitMediaReady(voice, activeVoiceSrc?.startsWith('blob:') ? 2 : 4)
          : Promise.resolve(),
      ]);
      if (cancelled || started) return;
      started = true;
      try {
        video.muted = false;
        video.volume = 0;
        video.currentTime = 0;
        if (voice) {
          voice.muted = false;
          voice.volume = 1;
          voice.currentTime = 0;
        }
        await video.play();
        if (voice && !cancelled) {
          void voice.play().catch(() => {});
        }
        if (!cancelled) {
          setVideoReady(true);
          const targetBgVolume = voice ? VIDEO_DUCKED_VOLUME : 1;
          rampVideoVolumeIn(targetBgVolume, 520);
        }
      } catch {
        if (cancelled) return;
        try {
          video.muted = true;
          if (voice) {
            voice.muted = true;
          }
          await video.play();
          if (!cancelled) {
            setVideoReady(true);
          }
        } catch {
          if (!cancelled) {
            beginFadeOut();
          }
        }
      }
    };

    void startPlayback();
    return () => {
      cancelled = true;
      window.clearTimeout(fallbackTimer);
    };
  }, [activeSrc, activeVoiceSrc, beginFadeOut, rampVideoVolumeIn]);

  // Smooth video reveal (0 -> 1) once curtain is opaque and video is playing,
  // then mount PlayModeView behind the curtain once reveal completes.
  useEffect(() => {
    if (!curtainSettled || !videoReady || fadeOutStartedRef.current) return;
    let cancelled = false;
    revealRafCancelRef.current = false;
    setStage('playing');

    const isCancelled = () => cancelled || revealRafCancelRef.current || fadeOutStartedRef.current;

    const runReveal = async () => {
      const vid = videoRef.current;
      if (!vid || isCancelled()) return;

      await animateClamped(VIDEO_REVEAL_FADE_MS, isCancelled, (p) => {
        if (isCancelled()) return;
        vid.style.opacity = String(easeOutCubic(p));
      });
      if (isCancelled()) return;
      vid.style.opacity = '1';
      await waitFrames(2, isCancelled);
      if (!isCancelled()) {
        notifyCurtainOpaque();
      }
    };

    void runReveal();

    return () => {
      cancelled = true;
    };
  }, [curtainSettled, notifyCurtainOpaque, videoReady]);

  // 60fps monitor: keep voiceover synchronized with video, pre-mount loader 2.25s before EOF,
  // and begin smooth crossfade 1.15s before EOF (after narrator finishes).
  useEffect(() => {
    if (!videoReady || stage === 'fading-out') return;
    let rafId = 0;
    const monitor = () => {
      const v = videoRef.current;
      const voice = voiceRef.current;
      if (
        v &&
        voice &&
        !v.paused &&
        !voice.paused &&
        !voice.ended &&
        v.currentTime < 14.0 &&
        Math.abs(voice.currentTime - v.currentTime) > 0.14
      ) {
        voice.currentTime = v.currentTime;
      }

      if (v && !fadeOutStartedRef.current && Number.isFinite(v.duration) && v.duration > 2.2) {
        const rem = v.duration - v.currentTime;
        if (!exitPrepareSentRef.current && rem <= EXIT_PREPARE_LEAD_SEC) {
          exitPrepareSentRef.current = true;
          ensureLoaderMounted();
          onVideoExitStartRef.current?.();
        }
        if (rem <= EXIT_TRIGGER_LEAD_SEC) {
          beginFadeOut();
          return;
        }
      }
      if (!fadeOutStartedRef.current) {
        rafId = requestAnimationFrame(monitor);
      }
    };
    rafId = requestAnimationFrame(monitor);
    return () => cancelAnimationFrame(rafId);
  }, [beginFadeOut, ensureLoaderMounted, stage, videoReady]);

  return (
    <div
      ref={overlayRef}
      data-testid="intro-video-overlay"
      data-stage={stage}
      data-waiting={waitingForLevel ? 'true' : 'false'}
      aria-label="Cinemática de introducción"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0c0806] overflow-hidden select-none pointer-events-auto will-change-[opacity]"
    >
      {/* Always-mounted loader container whose opacity/visibility are strictly imperative (zero React style resets) */}
      <div
        ref={loaderLayerRef}
        data-testid="intro-loader-layer"
        className="pointer-events-none absolute inset-0 z-10 will-change-[opacity]"
      >
        {loaderMounted && (
          <ScreenLoader
            embedded
            visible={waitingForLevel}
            levelIndex={levelIndex}
            progress={loadProgress}
            stageLabel={loadStageLabel}
          />
        )}
      </div>

      {activeVoiceSrc && (
        <audio
          ref={voiceRef}
          src={activeVoiceSrc}
          preload="auto"
          data-testid="intro-voiceover-audio"
        />
      )}

      <video
        ref={videoRef}
        src={activeSrc}
        playsInline
        preload="auto"
        onPlaying={() => {
          setVideoReady(true);
          const v = voiceRef.current;
          if (v && v.paused && !fadeOutStartedRef.current && !v.ended && videoRef.current) {
            if (videoRef.current.currentTime < (v.duration || 14.4)) {
              v.currentTime = videoRef.current.currentTime;
              void v.play().catch(() => {});
            }
          }
        }}
        onWaiting={() => {
          const v = voiceRef.current;
          if (v && !v.paused) {
            v.pause();
          }
        }}
        onEnded={() => beginFadeOut()}
        onError={() => beginFadeOut()}
        className="relative z-20 w-full h-full object-contain will-change-[opacity]"
      />
    </div>
  );
}

export default IntroVideoOverlay;
