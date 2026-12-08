/**
 * coin-easter-egg: a coin rolled across the knuckles, seen from the front.
 * Dot 0 is the thumb, 1-4 the fingers; the coin is a short line, flat on a
 * finger. It flips from finger to finger, each next one rising to meet it,
 * drops between ring and little finger, slides back below the dots and comes
 * up between thumb and index. Dots only move up and down.
 *
 * Pure geometry, baked once into keyframes so the compositor plays it while
 * the renderer is busy drawing a streaming answer.
 */

export const COIN_EASTER_EGG_DOTS = 5
/** Lengths in the walk's own unit; `StreamingDots` draws them as em and sets the scale. */
export const COIN_EASTER_EGG = { radius: 2, gap: 6.5, coin: 5.75, thickness: 1.5 }

const STEP_MS = 440
const REST_MS = 60
const BACK_MS = 1300
const LIFT = 1
/** Coin opacity while it is below the dots. */
const UNDER_OPACITY = 0.5
const SAMPLE_MS = 20

const { radius, gap, coin: coinLength, thickness } = COIN_EASTER_EGG
/** Centre of a dot to centre of a coin touching it. */
const CLEARANCE = radius + thickness / 2 + 0.3

export interface CoinEasterEggPose {
  x: number
  y: number
  /** Degrees; the coin is symmetric, so 0 and 180 look the same. */
  angle: number
  opacity: number
  /** How far each dot is raised. */
  lifts: number[]
}

type Frame = { x: number; y: number; angle: number; lifts?: Record<number, number> }

const rad = (deg: number): number => (deg * Math.PI) / 180
const clamp = (t: number): number => Math.max(0, Math.min(1, t))
const easeInOut = (t: number): number => (t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) ** 2)
const bump = (t: number): number => LIFT * Math.sin(Math.PI * clamp(t)) ** 2

/** Coin on an ellipse round dot `i`: 90 flat on top, 0/180 upright in the left/right gap, 270 flat below. */
function around(i: number, deg: number, lift = 0): Frame {
  const sin = Math.sin(rad(deg))
  const cos = Math.cos(rad(deg))
  return {
    x: i * gap - (gap / 2) * cos,
    y: -CLEARANCE * sin - lift,
    angle: (Math.atan2(-CLEARANCE * cos, (gap / 2) * sin) * 180) / Math.PI
  }
}

/** Centre of the coin to the centre of its rounded end. */
const HALF = (coinLength - thickness) / 2
/** How far the coin's lower end shifts sideways in a flip. */
const SHIFT = gap - 2 * HALF

/** How high the next finger stands when the coin, its lower end in the gap, leans on it at `deg`. */
const liftUnderCoin = (deg: number): number =>
  CLEARANCE - CLEARANCE / Math.cos(rad(deg)) + Math.tan(rad(deg)) * (HALF + (SHIFT * deg) / 180)

/** The lean at which the falling coin meets the raised finger. */
const TOUCH_DEG = ((): number => {
  let deg = 0
  while (deg < 55 && liftUnderCoin(deg) < LIFT) deg += 0.1
  return deg
})()

/**
 * Flip from finger `i` to the next: it rises to meet the coin, then sinks with
 * the coin sliding flat on it. The coin's lower end keeps its height and only
 * shifts sideways; swinging the whole coin up looked jumpy.
 */
function flip(i: number, t: number): Frame {
  const angle = 180 * t
  const lean = 180 - angle
  const lift = lean <= TOUCH_DEG ? liftUnderCoin(lean) : LIFT * easeInOut(clamp(angle / (180 - TOUCH_DEG)))
  return {
    x: i * gap + HALF + SHIFT * t - HALF * Math.cos(rad(angle)),
    y: -CLEARANCE - HALF * Math.sin(rad(angle)),
    angle,
    lifts: { [i + 1]: lift }
  }
}

/** One unbroken move: down the ring/little gap, back below the dots, up the thumb/index gap. */
function back(t: number): Frame {
  const turn = (Math.PI * gap) / 2
  const slide = 2 * gap
  const at = t * (2 * turn + slide)
  if (at < turn) return { ...around(3, 90 + (180 * at) / turn), lifts: { 4: bump(at / turn) } }
  if (at < turn + slide) return { x: 3 * gap - (at - turn), y: CLEARANCE, angle: 0 }
  const up = (at - turn - slide) / turn
  const index = bump(up * 2 - 1)
  return { ...around(1, -90 + 180 * up, index), lifts: { 0: bump(up), 1: index } }
}

const rest = (i: number) => (): Frame => ({ x: i * gap, y: -CLEARANCE, angle: 0 })

/** Each segment starts where the previous one ends, and the last meets the first. */
const SEGMENTS: { ms: number; frame: (t: number) => Frame }[] = [
  { ms: REST_MS, frame: rest(1) },
  { ms: STEP_MS, frame: (t) => flip(1, t) },
  { ms: REST_MS, frame: rest(2) },
  { ms: STEP_MS, frame: (t) => flip(2, t) },
  { ms: REST_MS, frame: rest(3) },
  { ms: BACK_MS, frame: back }
]

export const COIN_EASTER_EGG_MS = SEGMENTS.reduce((sum, segment) => sum + segment.ms, 0)

export function coinEasterEggPose(ms: number): CoinEasterEggPose {
  let left = ms % COIN_EASTER_EGG_MS
  let segment = SEGMENTS[0]
  for (segment of SEGMENTS) {
    if (left <= segment.ms) break
    left -= segment.ms
  }
  const { lifts = {}, ...frame } = segment.frame(easeInOut(clamp(left / segment.ms)))
  return {
    ...frame,
    opacity: 1 - (1 - UNDER_OPACITY) * clamp(frame.y / CLEARANCE),
    lifts: Array.from({ length: COIN_EASTER_EGG_DOTS }, (_, i) => lifts[i] ?? 0)
  }
}

let baked: { coin: Keyframe[]; dots: Keyframe[][] } | null = null

/** Keyframes for the coin and each dot, in em (1em = one unit of the geometry above). */
export function coinEasterEggKeyframes(): { coin: Keyframe[]; dots: Keyframe[][] } {
  if (baked) return baked
  const steps = Math.round(COIN_EASTER_EGG_MS / SAMPLE_MS)
  const poses = Array.from({ length: steps + 1 }, (_, i) => coinEasterEggPose((COIN_EASTER_EGG_MS * i) / steps))
  // The upright coin's angle wraps by 180 in places; unwrapped, so no frame pair spins it back.
  let angle = 0
  const coin = poses.map((pose) => {
    angle = pose.angle + 180 * Math.round((angle - pose.angle) / 180)
    return {
      transform: `translate(${pose.x.toFixed(3)}em, ${pose.y.toFixed(3)}em) rotate(${angle.toFixed(2)}deg)`,
      opacity: pose.opacity
    }
  })
  const dots = Array.from({ length: COIN_EASTER_EGG_DOTS }, (_, i) =>
    poses.map((pose) => ({ transform: `translateY(${(-pose.lifts[i]).toFixed(3)}em)` }))
  )
  baked = { coin, dots }
  return baked
}

export const COIN_EASTER_EGG_CHANCE = 0.05

/**
 * Whether a turn's dots are the coin-easter-egg. Drawn from the run's id rather than
 * at random, so the answer holds for the whole turn: the dots move between
 * places in the transcript, and leaving the chat and coming back remounts them.
 */
export function isCoinEasterEggTurn(runId: string | null): boolean {
  if (!runId) return false
  // FNV-1a, with a final mix: ids that differ in one character must not land together.
  let hash = 0x811c9dc5
  for (let i = 0; i < runId.length; i++) hash = Math.imul(hash ^ runId.charCodeAt(i), 0x01000193)
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b)
  hash ^= hash >>> 16
  return (hash >>> 0) / 2 ** 32 < COIN_EASTER_EGG_CHANCE
}
