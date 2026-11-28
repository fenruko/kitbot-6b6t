'use strict'
// Elytra "control" flight, in the style of Meteor's ElytraFly: no fireworks. Each physics
// tick the bot's velocity is set to the wanted direction and speed while the wings are open,
// and the look direction steers around obstacles. Whether 6b6t's anti-cheat accepts a given
// speed has to be found by trying: KTK_SPEED sets it, in blocks per tick (20 ticks a second).
const { Vec3 } = require('vec3')
const { steer, direction } = require('../flight')

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const solid = (b) => !!b && b.boundingBox === 'block'
const lava = (b) => !!b && b.name === 'lava'

function createFly ({ connection, survival, log, speed, onFlightTime = () => {} }) {
  let desired = null // Vec3 velocity applied every tick, or null
  let hooked = null
  let lastSteer = 0
  let course = null

  const bot = () => {
    if (!connection.onMain || !connection.bot?.entity) throw new Error('disconnected')
    const b = connection.bot
    if (hooked !== b) {
      hooked = b
      // physicsTick fires after the movement step, so this sets the velocity for the next one.
      b.on('physicsTick', () => {
        if (desired && b.entity?.elytraFlying) b.entity.velocity.set(desired.x, desired.y, desired.z)
      })
    }
    return b
  }
  const worn = () => bot().inventory.slots[bot().getEquipmentDestSlot('torso')]
  const blocked = (p) => { const block = bot().blockAt(p); return !block || solid(block) || lava(block) }
  const isLava = (p) => lava(bot().blockAt(p))

  // Durability left on the worn elytra.
  // Worn or carried, 0 if there is none.
  const wear = () => {
    const item = bot().inventory.slots.find((i, slot) => i && slot > 4 && i.name === 'elytra')
    return item ? bot().registry.itemsByName.elytra.maxDurability - (item.durabilityUsed || 0) : 0
  }

  async function putOnWings () {
    survival.setFlying(true) // keeps the chestplate off
    await survival.idle()
    if (worn()?.name === 'elytra') return
    const wings = bot().inventory.items().find(i => i.name === 'elytra')
    if (!wings) throw new Error('no elytra')
    await bot().equip(wings, 'torso')
  }

  // Jump and open the wings at the top of the jump. Returns whether we are gliding.
  async function takeoff () {
    const b = bot()
    await putOnWings()
    if (b.entity.elytraFlying) return true
    for (let attempt = 0; attempt < 5; attempt++) {
      b.setControlState('jump', true)
      await sleep(120)
      b.setControlState('jump', false)
      for (let i = 0; i < 30 && !(b.entity.velocity.y < 0 && !b.entity.onGround); i++) await sleep(25)
      await b.elytraFly().catch(() => {})
      await sleep(200)
      if (b.entity.elytraFlying) return true
      await sleep(600)
    }
    return false
  }

  // Flies toward getTarget() (a Vec3, or null when it is gone). Returns 'arrived' once within
  // stopWithin blocks (the bot keeps following the target until release()), 'lost',
  // 'cancelled', 'timeout' or 'cannot-fly'.
  async function flyToward (getTarget, { stopWithin = 3, cancelled = () => false, maxMs = 30000 } = {}) {
    let last = Date.now()
    for (const until = Date.now() + maxMs; Date.now() < until; await sleep(50)) {
      const now = Date.now()
      const dt = now - last
      last = now
      if (cancelled()) return 'cancelled'
      const b = bot()
      if (b.entity.elytraFlying) onFlightTime(dt)
      const goal = getTarget()
      if (!goal) return 'lost'
      const pos = b.entity.position
      const delta = goal.minus(pos)
      const dist = delta.norm()
      if (!b.entity.elytraFlying) {
        if (!b.entity.onGround) { await b.elytraFly().catch(() => {}); continue }
        if (dist <= stopWithin) return 'arrived'
        if (b.health < 8) return 'cannot-fly'
        const left = wear()
        if (left && left < 40) throw new Error('elytra is nearly broken')
        if (!await takeoff()) return 'cannot-fly'
        continue
      }
      if (now - lastSteer > 100) {
        const horizontal = Math.hypot(delta.x, delta.z)
        course = steer(blocked, pos, { heading: Math.atan2(-delta.x, -delta.z), pitch: Math.atan2(delta.y, horizontal), isLava })
        lastSteer = now
        await b.look(course.yaw, course.pitch, true)
      }
      // Ease off as the target gets close, so the bot can hang next to it.
      const v = Math.min(speed, Math.max(0.2, (dist - stopWithin) * 0.25 + 0.2))
      desired = dist <= stopWithin
        ? delta.scaled(Math.min(1, 0.4 / Math.max(dist, 0.01)))
        : direction(course.yaw, course.pitch).scaled(v)
      if (dist <= stopWithin) return 'arrived'
    }
    return 'timeout'
  }

  // Stop forcing the velocity; the wings glide as normal.
  const release = () => { desired = null; course = null }

  // Glides down to the ground, away from obstacles, then puts the chestplate back on.
  async function land (ms = 25000) {
    release()
    try {
      for (const until = Date.now() + ms; Date.now() < until; await sleep(50)) {
        const b = bot()
        if (b.entity.onGround && !b.entity.elytraFlying) break
        if (!b.entity.elytraFlying) { await b.elytraFly().catch(() => {}); continue }
        const c = steer(blocked, b.entity.position, { descend: true, heading: b.entity.yaw, isLava })
        await b.look(c.yaw, c.pitch, true)
        const d = direction(c.yaw, c.pitch)
        desired = new Vec3(d.x * 0.3, -0.5, d.z * 0.3)
      }
    } finally {
      release()
      survival.setFlying(false)
    }
    return bot().entity.onGround
  }

  const maxWear = () => bot().registry.itemsByName.elytra.maxDurability

  return { flyToward, release, land, takeoff, wear, maxWear, putOnWings }
}

module.exports = { createFly }
