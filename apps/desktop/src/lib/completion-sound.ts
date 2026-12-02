import { useSyncExternalStore } from 'react'

/**
 * LocalStorage key for the device-level task completion sound preference.
 * Stored in `localStorage` (alongside `appearance.theme` and
 * `appearance.translucent`) so switching or creating a brain does not reset it.
 */
export const COMPLETION_SOUND_STORAGE_KEY = 'appearance.completionSound'

const STREAK_WINDOW_MS = 2500

/**
 * Pure D Major Pentatonic two-note intervals (`[note1Hz, note2Hz]`) across
 * streak steps 0..5 so overlapping completions remain harmonically consonant.
 */
const STREAK_STEPS: ReadonlyArray<readonly [number, number]> = [
  [587.33, 880.0], // Step 0: D5 -> A5 (P5)
  [659.25, 987.77], // Step 1: E5 -> B5 (P5)
  [739.99, 1174.66], // Step 2: F#5 -> D6 (m6)
  [880.0, 1318.51], // Step 3: A5 -> E6 (P5)
  [987.77, 1479.98], // Step 4: B5 -> F#6 (P5)
  [1174.66, 1760.0], // Step 5 (cap): D6 -> A6 (P5)
]

/** Value returned by {@link useCompletionSoundPreference}. */
export interface CompletionSoundPreference {
  enabled: boolean
  setEnabled: (enabled: boolean) => void
}

type AudioContextConstructor = new () => AudioContext

interface WindowWithWebkitAudio {
  AudioContext?: AudioContextConstructor
  webkitAudioContext?: AudioContextConstructor
}

interface AudioEngine {
  ctx: AudioContext
  masterGain: GainNode
  noiseBuffer: AudioBuffer
}

interface ChimeNoteSpec {
  frequencyHz: number
  startOffsetSec: number
  peakV1: number
  peakV2: number
  peakV3: number
  decayBodySec: number
  decayOvertoneSec: number
  stopOffsetSec: number
}

const preferenceListeners = new Set<() => void>()
let fallbackPreference: boolean | null = null
let audioEngine: AudioEngine | null = null
let streakIndex = 0
let lastCompleteAt: number | null = null

function getServerSnapshot(): boolean {
  return true
}

function notifyPreferenceListeners(): void {
  for (const listener of preferenceListeners) listener()
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key === null || event.key === COMPLETION_SOUND_STORAGE_KEY) {
    notifyPreferenceListeners()
  }
}

function subscribePreference(listener: () => void): () => void {
  const wasEmpty = preferenceListeners.size === 0
  preferenceListeners.add(listener)
  if (wasEmpty && typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('storage', handleStorageEvent)
  }
  return () => {
    preferenceListeners.delete(listener)
    if (preferenceListeners.size === 0 && typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('storage', handleStorageEvent)
    }
  }
}

function nowMs(): number {
  return typeof globalThis.performance?.now === 'function'
    ? globalThis.performance.now()
    : Date.now()
}

function ignoreRejection(maybePromise: Promise<void> | undefined): void {
  if (maybePromise && typeof maybePromise.catch === 'function') {
    void maybePromise.catch(() => {
      // Best effort: ignore Web Audio lifecycle rejections in restricted environments.
    })
  }
}

function getAudioContextConstructor(): AudioContextConstructor | null {
  const scope = globalThis as WindowWithWebkitAudio
  return scope.AudioContext ?? scope.webkitAudioContext ?? null
}

function createNoiseBuffer(ctx: AudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate > 0 ? ctx.sampleRate : 44100
  const frameCount = Math.max(1, Math.round(sampleRate * 0.008))
  const buffer = ctx.createBuffer(1, frameCount, sampleRate)
  const channel = buffer.getChannelData(0)
  for (let i = 0; i < frameCount; i += 1) {
    channel[i] = Math.random() * 2 - 1
  }
  return buffer
}

function getOrCreateAudioEngine(): AudioEngine | null {
  if (audioEngine && audioEngine.ctx.state !== 'closed') return audioEngine

  const Ctor = getAudioContextConstructor()
  if (!Ctor) return null

  const ctx = new Ctor()

  const masterGain = ctx.createGain()
  masterGain.gain.value = 0.85

  const masterTone = ctx.createBiquadFilter()
  masterTone.type = 'lowpass'
  masterTone.frequency.value = 4200
  masterTone.Q.value = 0.5

  const limiter = ctx.createDynamicsCompressor()
  limiter.threshold.value = -12
  limiter.knee.value = 12
  limiter.ratio.value = 4
  limiter.attack.value = 0.003
  limiter.release.value = 0.12

  masterGain.connect(masterTone)
  masterTone.connect(limiter)
  limiter.connect(ctx.destination)

  audioEngine = { ctx, masterGain, noiseBuffer: createNoiseBuffer(ctx) }
  return audioEngine
}

function wakeAndScheduleTime(ctx: AudioContext): number {
  const wasSuspended = ctx.state === 'suspended'
  if (wasSuspended) ignoreRejection(ctx.resume())
  return ctx.currentTime + (wasSuspended ? 0.004 : 0)
}

function disconnectNodes(nodes: readonly AudioNode[]): void {
  for (const node of nodes) {
    try {
      node.disconnect()
    } catch {
      // Ignore already-disconnected nodes.
    }
  }
}

function createEnvelopeGain(
  ctx: AudioContext,
  start: number,
  attackSec: number,
  peak: number,
  decayEnd: number,
): GainNode {
  const gain = ctx.createGain()
  gain.gain.setValueAtTime(0.0001, start)
  gain.gain.linearRampToValueAtTime(peak, start + attackSec)
  gain.gain.exponentialRampToValueAtTime(0.0001, decayEnd)
  return gain
}

function createVoiceOsc(
  ctx: AudioContext,
  type: OscillatorType,
  frequencyHz: number,
  start: number,
  stop: number,
): OscillatorNode {
  const osc = ctx.createOscillator()
  osc.type = type
  osc.frequency.setValueAtTime(frequencyHz, start)
  osc.start(start)
  osc.stop(stop)
  return osc
}

function scheduleTactileTransient(
  engine: AudioEngine,
  shotGain: GainNode,
  t0: number,
  nodes: AudioNode[],
): void {
  const { ctx, noiseBuffer } = engine

  // 1. Damped wood-pop body: 1250 Hz -> 340 Hz sine over 14ms
  const popOsc = createVoiceOsc(ctx, 'sine', 1250, t0, t0 + 0.022)
  popOsc.frequency.exponentialRampToValueAtTime(340, t0 + 0.014)
  const popGain = createEnvelopeGain(ctx, t0, 0.0015, 0.065, t0 + 0.018)
  popOsc.connect(popGain)
  popGain.connect(shotGain)
  nodes.push(popOsc, popGain)

  // 2. Micro air-tick: pre-generated 8ms white-noise burst through 2800 Hz bandpass
  const noiseSource = ctx.createBufferSource()
  noiseSource.buffer = noiseBuffer
  const noiseFilter = ctx.createBiquadFilter()
  noiseFilter.type = 'bandpass'
  noiseFilter.frequency.setValueAtTime(2800, t0)
  noiseFilter.Q.setValueAtTime(1.8, t0)
  const noiseGain = createEnvelopeGain(ctx, t0, 0.001, 0.024, t0 + 0.012)
  noiseSource.connect(noiseFilter)
  noiseFilter.connect(noiseGain)
  noiseGain.connect(shotGain)
  noiseSource.start(t0)
  noiseSource.stop(t0 + 0.012)
  nodes.push(noiseSource, noiseFilter, noiseGain)
}

function scheduleChimeNote(
  ctx: AudioContext,
  shotGain: GainNode,
  t0: number,
  loudnessScale: number,
  spec: ChimeNoteSpec,
  nodes: AudioNode[],
): OscillatorNode {
  const start = t0 + spec.startOffsetSec
  const attackSec = 0.004
  const attackEnd = start + attackSec
  const stop = t0 + spec.stopOffsetSec
  const f0 = spec.frequencyHz

  // Voice 1 (wooden body): filtered triangle
  const v1Osc = createVoiceOsc(ctx, 'triangle', f0, start, stop)
  const v1Filter = ctx.createBiquadFilter()
  v1Filter.type = 'lowpass'
  v1Filter.frequency.setValueAtTime(Math.min(f0 * 2.8, 3200), start)
  v1Filter.Q.setValueAtTime(0.7, start)
  const v1Gain = createEnvelopeGain(ctx, start, attackSec, spec.peakV1 * loudnessScale, attackEnd + spec.decayBodySec)
  v1Osc.connect(v1Filter)
  v1Filter.connect(v1Gain)
  v1Gain.connect(shotGain)
  nodes.push(v1Osc, v1Filter, v1Gain)

  // Voice 2 (pure warmth): +1.5 cents detuned sine
  const v2Osc = createVoiceOsc(ctx, 'sine', f0 * 1.00087, start, stop)
  const v2Gain = createEnvelopeGain(ctx, start, attackSec, spec.peakV2 * loudnessScale, attackEnd + spec.decayBodySec)
  v2Osc.connect(v2Gain)
  v2Gain.connect(shotGain)
  nodes.push(v2Osc, v2Gain)

  // Voice 3 (bar overtone): 2x octave partial with fast decay
  const v3Osc = createVoiceOsc(ctx, 'sine', f0 * 2.0, start, stop)
  const v3Gain = createEnvelopeGain(ctx, start, attackSec, spec.peakV3 * loudnessScale, attackEnd + spec.decayOvertoneSec)
  v3Osc.connect(v3Gain)
  v3Gain.connect(shotGain)
  nodes.push(v3Osc, v3Gain)

  return v2Osc
}

function synthesizeCompletionChime(step: number): void {
  const clampedStep = Math.max(0, Math.min(step, STREAK_STEPS.length - 1))
  const pair = STREAK_STEPS[clampedStep]
  if (!pair) return

  const engine = getOrCreateAudioEngine()
  if (!engine) return

  const { ctx, masterGain } = engine
  const t0 = wakeAndScheduleTime(ctx)
  const loudnessScale = 1 - clampedStep * 0.05

  const shotGain = ctx.createGain()
  shotGain.gain.value = 1
  shotGain.connect(masterGain)
  const nodes: AudioNode[] = [shotGain]

  scheduleTactileTransient(engine, shotGain, t0, nodes)

  scheduleChimeNote(ctx, shotGain, t0, loudnessScale, {
    frequencyHz: pair[0],
    startOffsetSec: 0,
    peakV1: 0.042,
    peakV2: 0.058,
    peakV3: 0.016,
    decayBodySec: 0.19,
    decayOvertoneSec: 0.068,
    stopOffsetSec: 0.205,
  }, nodes)

  const longestOsc = scheduleChimeNote(ctx, shotGain, t0, loudnessScale, {
    frequencyHz: pair[1],
    startOffsetSec: 0.058,
    peakV1: 0.048,
    peakV2: 0.072,
    peakV3: 0.022,
    decayBodySec: 0.245,
    decayOvertoneSec: 0.082,
    stopOffsetSec: 0.32,
  }, nodes)

  longestOsc.onended = () => disconnectNodes(nodes)
}

/**
 * Read whether task completion sound is enabled on this device. Defaults to
 * `true` when unset or when `localStorage` is unavailable.
 */
export function isCompletionSoundEnabled(): boolean {
  try {
    const value = globalThis.localStorage?.getItem(COMPLETION_SOUND_STORAGE_KEY)
    if (value === 'false') return false
    if (value === 'true') return true
    return fallbackPreference ?? true
  } catch {
    return fallbackPreference ?? true
  }
}

/**
 * Persist the device-level task completion sound preference and notify React
 * subscribers immediately.
 */
export function setCompletionSoundEnabled(enabled: boolean): void {
  try {
    const storage = globalThis.localStorage
    if (storage) {
      storage.setItem(COMPLETION_SOUND_STORAGE_KEY, String(enabled))
      fallbackPreference = null
    } else {
      fallbackPreference = enabled
    }
  } catch {
    fallbackPreference = enabled
  }
  notifyPreferenceListeners()
}

/** React hook subscribed to the device-level task completion sound preference. */
export function useCompletionSoundPreference(): CompletionSoundPreference {
  const enabled = useSyncExternalStore(
    subscribePreference,
    isCompletionSoundEnabled,
    getServerSnapshot,
  )
  return { enabled, setEnabled: setCompletionSoundEnabled }
}

/**
 * Silently instantiate and wake a suspended Web Audio context on `pointerdown`
 * so the subsequent completion chime plays with zero wake latency in macOS
 * WKWebView. Safe no-op when muted or when Web Audio is unavailable.
 */
export function primeCompletionSound(): void {
  if (!isCompletionSoundEnabled()) return
  try {
    const engine = getOrCreateAudioEngine()
    if (engine && engine.ctx.state === 'suspended') {
      ignoreRejection(engine.ctx.resume())
    }
  } catch {
    // Graceful no-op in unsupported or restricted audio environments.
  }
}

/**
 * Play the synthesized task completion chime (tactile wood-tick + rising D
 * Major Pentatonic marimba chime), climbing the streak table on rapid
 * consecutive completions within 2.5 seconds.
 */
export function playTaskCompleteSound(): void {
  if (!isCompletionSoundEnabled()) return

  const now = nowMs()
  if (lastCompleteAt !== null && now - lastCompleteAt <= STREAK_WINDOW_MS) {
    streakIndex = Math.min(streakIndex + 1, STREAK_STEPS.length - 1)
  } else {
    streakIndex = 0
  }
  lastCompleteAt = now

  try {
    synthesizeCompletionChime(streakIndex)
  } catch {
    // Graceful no-op in unsupported or restricted audio environments.
  }
}

/**
 * Play a soft, muted downward tactile tuck when reopening a completed task and
 * gently decrement the active completion streak.
 */
export function playTaskReopenSound(): void {
  if (!isCompletionSoundEnabled()) return

  if (streakIndex === 0) {
    lastCompleteAt = null
  } else {
    streakIndex = Math.max(0, streakIndex - 1)
  }

  try {
    const engine = getOrCreateAudioEngine()
    if (!engine) return

    const { ctx, masterGain } = engine
    const t0 = wakeAndScheduleTime(ctx)

    const shotGain = ctx.createGain()
    shotGain.gain.value = 1
    shotGain.connect(masterGain)

    const filter = ctx.createBiquadFilter()
    filter.type = 'lowpass'
    filter.frequency.setValueAtTime(950, t0)
    filter.Q.setValueAtTime(0.7, t0)

    const envGain = createEnvelopeGain(ctx, t0, 0.003, 0.032, t0 + 0.044)

    const triOsc = createVoiceOsc(ctx, 'triangle', 440, t0, t0 + 0.05)
    triOsc.frequency.exponentialRampToValueAtTime(310, t0 + 0.038)
    const triMix = ctx.createGain()
    triMix.gain.value = 0.45

    const sineOsc = createVoiceOsc(ctx, 'sine', 440, t0, t0 + 0.05)
    sineOsc.frequency.exponentialRampToValueAtTime(310, t0 + 0.038)
    const sineMix = ctx.createGain()
    sineMix.gain.value = 0.55

    triOsc.connect(triMix)
    triMix.connect(filter)
    sineOsc.connect(sineMix)
    sineMix.connect(filter)
    filter.connect(envGain)
    envGain.connect(shotGain)

    const nodes: AudioNode[] = [triOsc, triMix, sineOsc, sineMix, filter, envGain, shotGain]
    sineOsc.onended = () => disconnectNodes(nodes)
  } catch {
    // Graceful no-op in unsupported or restricted audio environments.
  }
}

/**
 * Play the base (step 0) completion chime as an immediate Settings preview
 * without mutating the active streak state.
 */
export function playCompletionSoundPreview(): void {
  try {
    synthesizeCompletionChime(0)
  } catch {
    // Graceful no-op in unsupported or restricted audio environments.
  }
}

/**
 * Reset module-level audio engine, streak state, and stored preference for
 * deterministic test isolation.
 */
export function resetCompletionSoundState(): void {
  streakIndex = 0
  lastCompleteAt = null
  fallbackPreference = null

  if (audioEngine) {
    const engine = audioEngine
    audioEngine = null
    try {
      ignoreRejection(engine.ctx.close())
    } catch {
      // Ignore close errors in mock or already-closed contexts.
    }
  }

  try {
    globalThis.localStorage?.removeItem(COMPLETION_SOUND_STORAGE_KEY)
  } catch {
    // Ignore storage errors in restricted environments.
  }

  notifyPreferenceListeners()
}
