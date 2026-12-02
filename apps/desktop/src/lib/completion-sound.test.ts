// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  COMPLETION_SOUND_STORAGE_KEY,
  isCompletionSoundEnabled,
  playCompletionSoundPreview,
  playTaskCompleteSound,
  playTaskReopenSound,
  primeCompletionSound,
  resetCompletionSoundState,
  setCompletionSoundEnabled,
  useCompletionSoundPreference,
} from './completion-sound'

interface ParamCall {
  method: 'setValueAtTime' | 'linearRampToValueAtTime' | 'exponentialRampToValueAtTime'
  value: number
  time: number
}

class FakeAudioParam {
  value = 0
  readonly calls: ParamCall[] = []

  setValueAtTime(value: number, time: number): this {
    this.value = value
    this.calls.push({ method: 'setValueAtTime', value, time })
    return this
  }

  linearRampToValueAtTime(value: number, time: number): this {
    this.value = value
    this.calls.push({ method: 'linearRampToValueAtTime', value, time })
    return this
  }

  exponentialRampToValueAtTime(value: number, time: number): this {
    this.value = value
    this.calls.push({ method: 'exponentialRampToValueAtTime', value, time })
    return this
  }
}

class FakeAudioNode {
  readonly connectedTo: FakeAudioNode[] = []
  disconnectCount = 0

  connect(target: FakeAudioNode): FakeAudioNode {
    this.connectedTo.push(target)
    return target
  }

  disconnect(): void {
    this.disconnectCount += 1
  }
}

class FakeGainNode extends FakeAudioNode {
  readonly gain = new FakeAudioParam()
}

class FakeBiquadFilterNode extends FakeAudioNode {
  type: BiquadFilterType = 'lowpass'
  readonly frequency = new FakeAudioParam()
  readonly Q = new FakeAudioParam()
}

class FakeDynamicsCompressorNode extends FakeAudioNode {
  readonly threshold = new FakeAudioParam()
  readonly knee = new FakeAudioParam()
  readonly ratio = new FakeAudioParam()
  readonly attack = new FakeAudioParam()
  readonly release = new FakeAudioParam()
}

class FakeOscillatorNode extends FakeAudioNode {
  type: OscillatorType = 'sine'
  readonly frequency = new FakeAudioParam()
  startedAt: number | null = null
  stoppedAt: number | null = null
  onended: (() => void) | null = null

  start(when = 0): void {
    this.startedAt = when
  }

  stop(when = 0): void {
    this.stoppedAt = when
  }
}

class FakeAudioBuffer {
  readonly numberOfChannels: number
  readonly length: number
  readonly sampleRate: number
  private readonly channels: Float32Array[]

  constructor(channels: number, length: number, sampleRate: number) {
    this.numberOfChannels = channels
    this.length = length
    this.sampleRate = sampleRate
    this.channels = Array.from({ length: channels }, () => new Float32Array(length))
  }

  getChannelData(channel: number): Float32Array {
    const data = this.channels[channel]
    if (!data) {
      throw new RangeError(`Missing channel ${channel}`)
    }
    return data
  }
}

class FakeAudioBufferSourceNode extends FakeAudioNode {
  buffer: FakeAudioBuffer | null = null
  startedAt: number | null = null
  stoppedAt: number | null = null

  start(when = 0): void {
    this.startedAt = when
  }

  stop(when = 0): void {
    this.stoppedAt = when
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = []
  static initialState: AudioContextState = 'running'

  state: AudioContextState = FakeAudioContext.initialState
  currentTime = 1.0
  sampleRate = 48000
  readonly destination = new FakeAudioNode()
  readonly gains: FakeGainNode[] = []
  readonly filters: FakeBiquadFilterNode[] = []
  readonly compressors: FakeDynamicsCompressorNode[] = []
  readonly oscillators: FakeOscillatorNode[] = []
  readonly bufferSources: FakeAudioBufferSourceNode[] = []
  readonly buffers: FakeAudioBuffer[] = []
  resumeCalls = 0
  closeCalls = 0

  constructor() {
    FakeAudioContext.instances.push(this)
  }

  createGain(): FakeGainNode {
    const node = new FakeGainNode()
    this.gains.push(node)
    return node
  }

  createBiquadFilter(): FakeBiquadFilterNode {
    const node = new FakeBiquadFilterNode()
    this.filters.push(node)
    return node
  }

  createDynamicsCompressor(): FakeDynamicsCompressorNode {
    const node = new FakeDynamicsCompressorNode()
    this.compressors.push(node)
    return node
  }

  createOscillator(): FakeOscillatorNode {
    const node = new FakeOscillatorNode()
    this.oscillators.push(node)
    return node
  }

  createBuffer(channels: number, length: number, sampleRate: number): FakeAudioBuffer {
    const buffer = new FakeAudioBuffer(channels, length, sampleRate)
    this.buffers.push(buffer)
    return buffer
  }

  createBufferSource(): FakeAudioBufferSourceNode {
    const source = new FakeAudioBufferSourceNode()
    this.bufferSources.push(source)
    return source
  }

  resume(): Promise<void> {
    this.resumeCalls += 1
    this.state = 'running'
    return Promise.resolve()
  }

  close(): Promise<void> {
    this.closeCalls += 1
    this.state = 'closed'
    return Promise.resolve()
  }
}

interface GlobalAudioOverride {
  AudioContext?: unknown
  webkitAudioContext?: unknown
}

function installFakeAudioContext(
  key: 'AudioContext' | 'webkitAudioContext' = 'AudioContext',
): void {
  const scope = globalThis as GlobalAudioOverride
  delete scope.AudioContext
  delete scope.webkitAudioContext
  scope[key] = FakeAudioContext
}

function clearFakeAudioContext(): void {
  const scope = globalThis as GlobalAudioOverride
  delete scope.AudioContext
  delete scope.webkitAudioContext
}

describe('completion-sound', () => {
  beforeEach(() => {
    FakeAudioContext.instances = []
    FakeAudioContext.initialState = 'running'
    clearFakeAudioContext()
    resetCompletionSoundState()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    clearFakeAudioContext()
    resetCompletionSoundState()
  })

  it('defaults preference to enabled and persists updates to localStorage', () => {
    expect(isCompletionSoundEnabled()).toBe(true)
    expect(localStorage.getItem(COMPLETION_SOUND_STORAGE_KEY)).toBeNull()

    setCompletionSoundEnabled(false)
    expect(isCompletionSoundEnabled()).toBe(false)
    expect(localStorage.getItem(COMPLETION_SOUND_STORAGE_KEY)).toBe('false')

    setCompletionSoundEnabled(true)
    expect(isCompletionSoundEnabled()).toBe(true)
    expect(localStorage.getItem(COMPLETION_SOUND_STORAGE_KEY)).toBe('true')
  })

  it('falls back safely when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })

    expect(isCompletionSoundEnabled()).toBe(true)
    expect(() => setCompletionSoundEnabled(false)).not.toThrow()
    expect(isCompletionSoundEnabled()).toBe(false)
    expect(() => setCompletionSoundEnabled(true)).not.toThrow()
    expect(isCompletionSoundEnabled()).toBe(true)
  })

  it('keeps useCompletionSoundPreference synchronized across updates and storage events', () => {
    const { result } = renderHook(() => useCompletionSoundPreference())
    expect(result.current.enabled).toBe(true)

    act(() => {
      result.current.setEnabled(false)
    })
    expect(result.current.enabled).toBe(false)

    localStorage.setItem(COMPLETION_SOUND_STORAGE_KEY, 'true')
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: COMPLETION_SOUND_STORAGE_KEY,
          newValue: 'true',
        }),
      )
    })
    expect(result.current.enabled).toBe(true)
  })

  it('is a zero-throw no-op when Web Audio is unavailable', () => {
    expect(() => primeCompletionSound()).not.toThrow()
    expect(() => playTaskCompleteSound()).not.toThrow()
    expect(() => playTaskReopenSound()).not.toThrow()
    expect(() => playCompletionSoundPreview()).not.toThrow()
  })

  it('builds and reuses the master signal chain and 8ms noise buffer across shots', () => {
    installFakeAudioContext()

    playTaskCompleteSound()
    playTaskCompleteSound()

    expect(FakeAudioContext.instances).toHaveLength(1)
    const ctx = FakeAudioContext.instances[0]
    expect(ctx).toBeDefined()
    if (!ctx) return

    // Master chain created once: masterGain -> masterTone -> limiter -> destination
    const masterGain = ctx.gains[0]
    const masterTone = ctx.filters[0]
    const limiter = ctx.compressors[0]
    expect(ctx.compressors).toHaveLength(1)
    expect(masterGain?.gain.value).toBeCloseTo(0.85)
    expect(masterTone?.type).toBe('lowpass')
    expect(masterTone?.frequency.value).toBe(4200)
    expect(masterTone?.Q.value).toBe(0.5)
    expect(limiter?.threshold.value).toBe(-12)
    expect(limiter?.knee.value).toBe(12)
    expect(limiter?.ratio.value).toBe(4)
    expect(limiter?.attack.value).toBe(0.003)
    expect(limiter?.release.value).toBe(0.12)
    expect(masterGain?.connectedTo).toContain(masterTone)
    expect(masterTone?.connectedTo).toContain(limiter)
    expect(limiter?.connectedTo).toContain(ctx.destination)

    // Pre-generated 8ms mono white-noise buffer created once
    expect(ctx.buffers).toHaveLength(1)
    expect(ctx.buffers[0]?.numberOfChannels).toBe(1)
    expect(ctx.buffers[0]?.length).toBe(Math.round(48000 * 0.008))
    expect(ctx.bufferSources).toHaveLength(2)
    expect(ctx.bufferSources[0]?.buffer).toBe(ctx.buffers[0])
    expect(ctx.bufferSources[1]?.buffer).toBe(ctx.buffers[0])
  })

  it('supports webkitAudioContext fallback when AudioContext is absent', () => {
    installFakeAudioContext('webkitAudioContext')

    playTaskCompleteSound()

    expect(FakeAudioContext.instances).toHaveLength(1)
    expect(FakeAudioContext.instances[0]?.oscillators.length).toBeGreaterThan(0)
  })

  it('primes and wakes suspended contexts synchronously with 4ms lookahead', () => {
    installFakeAudioContext()
    FakeAudioContext.initialState = 'suspended'

    primeCompletionSound()
    expect(FakeAudioContext.instances).toHaveLength(1)
    const ctx = FakeAudioContext.instances[0]
    expect(ctx?.resumeCalls).toBe(1)

    // Simulate context becoming suspended again before playback
    if (ctx) {
      ctx.state = 'suspended'
      ctx.currentTime = 2.0
    }
    playTaskCompleteSound()

    expect(ctx?.resumeCalls).toBe(2)
    // First oscillator (wood-pop) starts at currentTime + 0.004 lookahead
    expect(ctx?.oscillators[0]?.startedAt).toBeCloseTo(2.004, 6)
  })

  it('climbs the D Major Pentatonic streak within 2.5s, caps at step 5, scales gain, and resets after timeout', () => {
    vi.useFakeTimers()
    installFakeAudioContext()

    const expectedPairs: ReadonlyArray<readonly [number, number]> = [
      [587.33, 880.0],
      [659.25, 987.77],
      [739.99, 1174.66],
      [880.0, 1318.51],
      [987.77, 1479.98],
      [1174.66, 1760.0],
      [1174.66, 1760.0], // Clamped at step 5
    ]

    for (let i = 0; i < expectedPairs.length; i += 1) {
      if (i > 0) {
        vi.advanceTimersByTime(400)
      }
      playTaskCompleteSound()
    }

    const ctx = FakeAudioContext.instances[0]
    expect(ctx).toBeDefined()
    if (!ctx) return

    // Each completion schedules 7 oscillators: 1 wood-pop + 3 voices (Note 1) + 3 voices (Note 2)
    expect(ctx.oscillators).toHaveLength(expectedPairs.length * 7)

    expectedPairs.forEach(([note1Hz, note2Hz], shotIndex) => {
      const base = shotIndex * 7
      const note1V1 = ctx.oscillators[base + 1]
      const note1V2 = ctx.oscillators[base + 2]
      const note1V3 = ctx.oscillators[base + 3]
      const note2V1 = ctx.oscillators[base + 4]
      const note2V2 = ctx.oscillators[base + 5]
      const note2V3 = ctx.oscillators[base + 6]

      expect(note1V1?.type).toBe('triangle')
      expect(note1V1?.frequency.calls[0]?.value).toBeCloseTo(note1Hz, 2)
      expect(note1V2?.frequency.calls[0]?.value).toBeCloseTo(note1Hz * 1.00087, 2)
      expect(note1V3?.frequency.calls[0]?.value).toBeCloseTo(note1Hz * 2.0, 2)

      expect(note2V1?.type).toBe('triangle')
      expect(note2V1?.frequency.calls[0]?.value).toBeCloseTo(note2Hz, 2)
      expect(note2V2?.frequency.calls[0]?.value).toBeCloseTo(note2Hz * 1.00087, 2)
      expect(note2V3?.frequency.calls[0]?.value).toBeCloseTo(note2Hz * 2.0, 2)

      // Note 2 enters at +58ms after Note 1
      expect((note2V1?.startedAt ?? 0) - (note1V1?.startedAt ?? 0)).toBeCloseTo(0.058, 5)
    })

    // Equal-loudness compensation: step 0 Note 2 V2 peak = 0.072; step 5 = 0.072 * 0.75 = 0.054
    // Per shot gains: shotGain(0), popGain(1), noiseGain(2), n1v1(3), n1v2(4), n1v3(5), n2v1(6), n2v2(7), n2v3(8) -> 9 gains per shot (+1 masterGain at index 0)
    const step0N2V2Gain = ctx.gains[1 + 7]
    const step5N2V2Gain = ctx.gains[1 + 5 * 9 + 7]
    expect(step0N2V2Gain?.gain.calls[1]?.value).toBeCloseTo(0.072, 5)
    expect(step5N2V2Gain?.gain.calls[1]?.value).toBeCloseTo(0.072 * 0.75, 5)

    // After > 2500ms, streak resets to step 0
    vi.advanceTimersByTime(2600)
    playTaskCompleteSound()
    const resetBase = expectedPairs.length * 7
    expect(ctx.oscillators[resetBase + 1]?.frequency.calls[0]?.value).toBeCloseTo(587.33, 2)
    expect(ctx.oscillators[resetBase + 4]?.frequency.calls[0]?.value).toBeCloseTo(880.0, 2)
  })

  it('suppresses sound synthesis and AudioContext creation when disabled', () => {
    installFakeAudioContext()
    setCompletionSoundEnabled(false)

    primeCompletionSound()
    playTaskCompleteSound()
    playTaskReopenSound()

    expect(FakeAudioContext.instances).toHaveLength(0)
  })

  it('plays a soft downward reopen tuck and gently decrements streak', () => {
    vi.useFakeTimers()
    installFakeAudioContext()

    // Climb to step 2 (0 -> 1 -> 2)
    playTaskCompleteSound()
    vi.advanceTimersByTime(200)
    playTaskCompleteSound()
    vi.advanceTimersByTime(200)
    playTaskCompleteSound()

    const ctx = FakeAudioContext.instances[0]
    expect(ctx).toBeDefined()
    if (!ctx) return
    const oscCountBeforeReopen = ctx.oscillators.length

    // Reopen decrements streak from 2 -> 1 and plays 440 -> 310 Hz tuck
    vi.advanceTimersByTime(200)
    playTaskReopenSound()

    expect(ctx.oscillators).toHaveLength(oscCountBeforeReopen + 2)
    const reopenTri = ctx.oscillators[oscCountBeforeReopen]
    const reopenSine = ctx.oscillators[oscCountBeforeReopen + 1]
    expect(reopenTri?.type).toBe('triangle')
    expect(reopenSine?.type).toBe('sine')
    expect(reopenTri?.frequency.calls[0]?.value).toBe(440)
    expect(reopenTri?.frequency.calls[1]?.value).toBe(310)
    expect(reopenSine?.stoppedAt).toBeCloseTo(1.05, 5)

    // Next completion within 2500ms advances 1 -> 2 (F#5/D6), not 3 (A5/E6)
    vi.advanceTimersByTime(200)
    playTaskCompleteSound()
    const nextBase = oscCountBeforeReopen + 2
    expect(ctx.oscillators[nextBase + 1]?.frequency.calls[0]?.value).toBeCloseTo(739.99, 2)
  })

  it('plays step 0 in playCompletionSoundPreview without mutating streak', () => {
    vi.useFakeTimers()
    installFakeAudioContext()

    // Advance streak to step 1
    playTaskCompleteSound()
    vi.advanceTimersByTime(200)
    playTaskCompleteSound()

    const ctx = FakeAudioContext.instances[0]
    expect(ctx).toBeDefined()
    if (!ctx) return

    const beforePreview = ctx.oscillators.length
    playCompletionSoundPreview()

    // Preview plays step 0 (D5 -> A5)
    expect(ctx.oscillators[beforePreview + 1]?.frequency.calls[0]?.value).toBeCloseTo(587.33, 2)
    expect(ctx.oscillators[beforePreview + 4]?.frequency.calls[0]?.value).toBeCloseTo(880.0, 2)

    // Following completion still climbs from step 1 -> step 2 (F#5 -> D6)
    vi.advanceTimersByTime(200)
    playTaskCompleteSound()
    const afterPreview = beforePreview + 7
    expect(ctx.oscillators[afterPreview + 1]?.frequency.calls[0]?.value).toBeCloseTo(739.99, 2)
  })

  it('disconnects shot nodes when the longest oscillator ends and closes context on reset', () => {
    installFakeAudioContext()

    playTaskCompleteSound()
    const ctx = FakeAudioContext.instances[0]
    expect(ctx).toBeDefined()
    if (!ctx) return

    const shotGain = ctx.gains[1]
    const longestOsc = ctx.oscillators[5] // Note 2 Voice 2
    expect(shotGain?.disconnectCount).toBe(0)
    expect(longestOsc?.onended).toBeTypeOf('function')

    longestOsc?.onended?.()
    expect(shotGain?.disconnectCount).toBe(1)

    resetCompletionSoundState()
    expect(ctx.closeCalls).toBe(1)
  })
})
