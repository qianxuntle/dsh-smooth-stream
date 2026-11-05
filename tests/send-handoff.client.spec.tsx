import { describe, expect, it } from 'vitest'
import { SEND_REVEAL_OFFSET } from '../components/smooth-stream/src/client/sendFlightGeometry.ts'
import { ghostOpacityAt, revealFrames } from '../components/smooth-stream/src/client/smoothMessageSend.ts'

/**
 * The tail of the send flight: the capsule has to hand the message over to the
 * native bubble without a visible step.
 *
 * A hard cut (capsule opaque to the final frame, then removed) is only seamless
 * when the two are pixel-identical; any residue turns it into the bubble snapping
 * into place right after the flight appeared to finish.
 */

/** What the user actually sees where the two overlap. */
function composite(ghost: number, bubble: number): number {
  return 1 - (1 - ghost) * (1 - bubble)
}

function opacityAt(frames: Keyframe[], offset: number): number {
  const found = frames.find(frame => frame.offset === offset)
  expect(found, `no frame at offset ${offset}`).toBeDefined()
  return found!.opacity as number
}

describe('send flight handoff', () => {
  it('keeps the capsule opaque until the bubble starts appearing', () => {
    expect(ghostOpacityAt(0, 0)).toBe(1)
    expect(ghostOpacityAt(SEND_REVEAL_OFFSET, 0)).toBe(1)
    expect(ghostOpacityAt(0.93, 0)).toBeCloseTo(0.5, 2)
    // Fully dissolved exactly when the flight ends, so removing the ghost on the
    // finish event cannot change a single pixel.
    expect(ghostOpacityAt(1, 0)).toBe(0)
  })

  it('never dims what the user sees while the two overlap', () => {
    for (let i = 0; i <= 200; i++) {
      const t = i / 200
      const ghost = ghostOpacityAt(t, 0)
      const bubble = t < SEND_REVEAL_OFFSET ? 0 : 1
      // A crossfade would dip to 0.75 here; both layers must never add up to less
      // than the capsule alone.
      expect(composite(ghost, bubble)).toBeCloseTo(1, 6)
    }
  })

  it('reveals the bubble as a step, not a ramp, under the opaque capsule', () => {
    const frames = revealFrames(0)
    expect(frames[0]!.opacity).toBe(0)
    expect(opacityAt(frames, SEND_REVEAL_OFFSET)).toBe(0)
    expect(frames[frames.length - 1]!.opacity).toBe(1)
  })

  it('continues an interrupted flight instead of flashing back to opaque', () => {
    // A retarget mid-dissolve resumes from the opacity already reached.
    expect(ghostOpacityAt(0, 0.93)).toBeCloseTo(0.5, 2)
    expect(ghostOpacityAt(1, 0.93)).toBe(0)
    // A retarget past the reveal point leaves the bubble already opaque.
    expect(revealFrames(0.93)[0]!.opacity).toBe(1)
  })
})
