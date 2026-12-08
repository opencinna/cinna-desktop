import { describe, expect, it } from 'vitest'
import { COIN_EASTER_EGG, COIN_EASTER_EGG_CHANCE, COIN_EASTER_EGG_MS, coinEasterEggKeyframes, coinEasterEggPose, isCoinEasterEggTurn } from './coinEasterEgg'

describe('coinEasterEggPose', () => {
  it('never jumps, across the loop seam included', () => {
    let last = coinEasterEggPose(0)
    for (let ms = 4; ms < COIN_EASTER_EGG_MS + 40; ms += 4) {
      const pose = coinEasterEggPose(ms)
      expect(Math.hypot(pose.x - last.x, pose.y - last.y), `${ms}ms`).toBeLessThan(0.3)
      pose.lifts.forEach((lift, i) => expect(Math.abs(lift - last.lifts[i]), `dot ${i} at ${ms}ms`).toBeLessThan(0.1))
      last = pose
    }
  })

  it("keeps the coin's lower edge at one height while it flips across the fingers", () => {
    const half = (COIN_EASTER_EGG.coin - COIN_EASTER_EGG.thickness) / 2
    const lowerEdge = (ms: number): number => {
      const pose = coinEasterEggPose(ms)
      return pose.y + half * Math.abs(Math.sin((pose.angle * Math.PI) / 180))
    }
    // Rests and flips up to the ring finger: 3 x 60 + 2 x 440 ms.
    for (let ms = 0; ms <= 1060; ms += 10) expect(lowerEdge(ms), `${ms}ms`).toBeCloseTo(lowerEdge(0), 5)
  })

  it('never visibly draws the coin through a dot', () => {
    const { radius, gap, coin, thickness } = COIN_EASTER_EGG
    const half = (coin - thickness) / 2
    for (let ms = 0; ms < COIN_EASTER_EGG_MS; ms += 10) {
      const pose = coinEasterEggPose(ms)
      const cos = Math.cos((pose.angle * Math.PI) / 180)
      const sin = Math.sin((pose.angle * Math.PI) / 180)
      pose.lifts.forEach((lift, i) => {
        const dx = i * gap - pose.x
        const dy = -lift - pose.y
        const along = Math.max(-half, Math.min(half, dx * cos + dy * sin))
        expect(Math.hypot(dx - along * cos, dy - along * sin), `dot ${i} at ${ms}ms`).toBeGreaterThan(radius + thickness / 2 - 0.25)
      })
    }
  })
})

it('never turns the coin more than a few degrees between keyframes', () => {
  const angles = coinEasterEggKeyframes().coin.map((frame) => Number(/rotate\((.+)deg\)/.exec(String(frame.transform))![1]))
  angles.slice(1).forEach((angle, i) => expect(Math.abs(angle - angles[i])).toBeLessThan(20))
  // The loop restarts on the same line.
  expect(Math.abs(angles[angles.length - 1] - angles[0]) % 180).toBeCloseTo(0, 1)
})

describe('isCoinEasterEggTurn', () => {
  it('picks about one turn in twenty, the same way every time', () => {
    const ids = Array.from({ length: 20_000 }, (_, i) => `run-${i}`)
    const picked = ids.filter(isCoinEasterEggTurn)
    expect(picked.length / ids.length).toBeGreaterThan(COIN_EASTER_EGG_CHANCE - 0.01)
    expect(picked.length / ids.length).toBeLessThan(COIN_EASTER_EGG_CHANCE + 0.01)
    expect(picked.every(isCoinEasterEggTurn)).toBe(true)
    expect(isCoinEasterEggTurn(null)).toBe(false)
  })
})
