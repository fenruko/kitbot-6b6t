'use strict'
// Ground pathfinding (mineflayer-pathfinder), used by the hunter to walk, to follow a target on
// foot, and to dig itself out of a closed-in spot (a cage, a roofed building, a hole) when the
// wings cannot open. It is only used in hunting mode.
const { once } = require('events')
const { Vec3 } = require('vec3')

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// How many solid blocks lie straight above a position (up to `limit`), or 0 for open sky.
function roofHeight (isSolid, pos, limit = 64) {
  for (let up = 2; up <= limit; up++) {
    if (isSolid(pos.offset(0, up, 0))) return up
  }
  return 0
}

// The nearest spot with open sky above it, searching outwards. `standable(x, z)` returns the
// y of a floor block there or null. Returns a Vec3 or null.
function nearestOpenSky (isSolid, standable, origin, radius = 24, step = 2) {
  const found = []
  for (let dx = -radius; dx <= radius; dx += step) {
    for (let dz = -radius; dz <= radius; dz += step) {
      const x = Math.floor(origin.x) + dx
      const z = Math.floor(origin.z) + dz
      const y = standable(x, z, origin.y)
      if (y === null) continue
      const spot = new Vec3(x + 0.5, y + 1, z + 0.5)
      if (roofHeight(isSolid, spot) === 0) found.push({ spot, dist: Math.hypot(dx, dz) + Math.abs(y - origin.y) })
    }
  }
  found.sort((a, b) => a.dist - b.dist)
  return found[0]?.spot || null
}

function createPath ({ connection, log }) {
  const lib = () => require('mineflayer-pathfinder')
  const bot = () => {
    if (!connection.onMain || !connection.bot?.entity) throw new Error('disconnected')
    return connection.bot
  }
  const isSolid = (p) => { const b = bot().blockAt(p); return !!b && b.boundingBox === 'block' }

  function pathfinder () {
    const b = bot()
    const { pathfinder: plugin, Movements } = lib()
    if (!b.pathfinder) b.loadPlugin(plugin)
    if (b.pathfinder.__ktk !== b) {
      const moves = new Movements(b)
      moves.canDig = true // clears locked places
      moves.allowSprinting = true
      moves.allowParkour = true
      b.pathfinder.setMovements(moves)
      b.pathfinder.__ktk = b
    }
    return b.pathfinder
  }

  // Runs a goal until it is reached, fails or time runs out. Returns true if it was reached.
  async function run (goal, ms) {
    const b = bot()
    const pf = pathfinder()
    pf.setGoal(null)
    b.clearControlStates()
    const reached = once(b, 'goal_reached', { signal: AbortSignal.timeout(ms) }).then(() => true, () => false)
    pf.setGoal(goal)
    try {
      return await reached
    } finally {
      pf.setGoal(null)
      pf.stop()
      b.clearControlStates()
    }
  }

  const goNear = (pos, range = 2, ms = 20000) => {
    const { goals } = lib()
    return run(new goals.GoalNear(pos.x, pos.y, pos.z, range), ms)
  }

  // Walks to an entity for ms milliseconds, following it as it moves.
  async function follow (entity, ms = 1500, range = 1.5) {
    const b = bot()
    const { goals } = lib()
    const pf = pathfinder()
    pf.setGoal(new goals.GoalFollow(entity, range), true)
    try { await sleep(ms) } finally { pf.setGoal(null); pf.stop(); b.clearControlStates() }
  }

  // Is the bot closed in: a roof overhead, so the wings cannot open?
  function roofed () {
    const b = bot()
    return roofHeight(isSolid, b.entity.position.floored()) > 0
  }

  // Gets out of a roofed or walled-in spot. Walks (digging if needed) to the nearest open sky; if
  // none is near, digs and towers straight up through the roof. Returns true when it is out.
  async function breakOut () {
    const b = bot()
    const here = b.entity.position
    const standable = (x, z, y0) => {
      for (let dy = 3; dy >= -3; dy--) {
        const y = Math.floor(y0) + dy
        const floor = b.blockAt(new Vec3(x, y, z))
        const feet = b.blockAt(new Vec3(x, y + 1, z))
        const head = b.blockAt(new Vec3(x, y + 2, z))
        if (floor?.boundingBox === 'block' && feet?.boundingBox === 'empty' && head?.boundingBox === 'empty') return y
      }
      return null
    }
    const spot = nearestOpenSky(isSolid, standable, here)
    if (spot) {
      log(`KTK: breaking out toward open sky at ${Math.round(spot.x)} ${Math.round(spot.y)} ${Math.round(spot.z)}`)
      if (await goNear(spot, 1.5, 45000)) return !roofed()
    }
    const roof = roofHeight(isSolid, here.floored())
    if (roof) {
      log(`KTK: digging up through ${roof} blocks`)
      const { goals } = lib()
      const top = here.floored().offset(0, roof + 2, 0)
      await run(new goals.GoalBlock(top.x, top.y, top.z), 60000)
    }
    return !roofed()
  }

  return { goNear, follow, breakOut, roofed, stop: () => { try { pathfinder().setGoal(null) } catch {} } }
}

module.exports = { createPath, roofHeight, nearestOpenSky }
