'use strict'
// Project KTK (Kill The Weak). While on, the bot stocks up from its ender chest, teleports
// to spawn with /spawn, then hunts players who wear no armour. Switching it off (or someone
// asking for !kit) stashes everything in an ender chest and /kills it back to its bed.
//
//   off -> stocking -> teleporting -> hunting -> stopping -> off
const { once } = require('events')
const { Vec3 } = require('vec3')
const { pickTarget, isNaked } = require('./targets')
const { shortfalls, bestSword } = require('./gear')
const { createFly } = require('./fly')
const { createPath } = require('./path')
const { patrolPoints } = require('./patrol')

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const UP = new Vec3(0, 1, 0)
const REACH = 4.5
const isShulker = (item) => !!item && /shulker_box$/.test(item.name)
const lower = (s) => String(s).toLowerCase()
const escape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const fresh = () => ({
  enabled: false,
  phase: 'off',
  away: false, // true while the bot is out at spawn rather than at base
  stats: { hunts: 0, targets: 0, kills: 0, deaths: 0, hits: 0, flightMs: 0, huntingMs: 0, since: Date.now(), lastKill: null },
  recent: []
})

function createHunt ({ connection, world, actions, survival, state, config, log, tell, canStart = () => true, pollMs = 15000, settleMs = 1500 }) {
  const cfg = config.ktk
  // One object for the whole run: loops hold on to it, so it must never be replaced.
  const data = () => {
    const cur = state.data.ktk
    if (cur && cur.stats && cur.recent) return cur
    const merged = Object.assign(fresh(), cur)
    merged.stats = Object.assign(fresh().stats, cur?.stats)
    state.data.ktk = merged
    return merged
  }
  const bot = () => {
    if (!connection.onMain || !connection.bot?.entity) throw new Error('disconnected')
    return connection.bot
  }
  const say = (text) => { log(text); tell(config.owner, text) }
  const note = (text) => {
    const d = data()
    d.recent = [`${new Date().toISOString().slice(5, 16).replace('T', ' ')} ${text}`, ...d.recent].slice(0, 10)
    state.save()
  }

  const seen = new Map() // name -> first seen
  const killed = new Map() // name -> time of the kill
  let failures = 0
  let tpaTries = 0
  let lastNotice = 0
  let gearShulkers = 0
  let suiciding = false
  let huntingSince = 0
  let lastScan = { naked: 0, armoured: 0 }

  // After a restart, a hunt that was out at spawn is wound down where the bot is now.
  if (['teleporting', 'hunting'].includes(data().phase)) data().enabled = false

  const waypoints = patrolPoints({ half: cfg.area / 2, spacing: cfg.sweep, cx: cfg.center[0], cz: cfg.center[1] })
  let leg = 0
  let mendBlockedUntil = 0
  let lastScanAt = 0

  const path = createPath({ connection, log })
  const fly = createFly({
    connection, survival, log, speed: cfg.speed,
    onFlightTime: (ms) => { data().stats.flightMs += ms }
  })

  // ---- inventory helpers --------------------------------------------------

  // Everything held, worn or in the off hand (slots 0-4 are the crafting grid).
  function holdings () {
    const out = []
    bot().inventory.slots.forEach((item, slot) => { if (item && slot > 4) out.push({ name: item.name, count: item.count, item }) })
    return out
  }
  const missing = () => shortfalls(holdings(), cfg.min)

  function findEnderChest () {
    const b = bot()
    const id = b.registry.blocksByName.ender_chest.id
    const eye = b.entity.position.offset(0, 1.62, 0)
    return b.findBlocks({ matching: id, maxDistance: 6, count: 8 })
      .filter(p => p.offset(0.5, 0.5, 0.5).distanceTo(eye) <= REACH)
      .map(p => b.blockAt(p))[0] || null
  }

  async function open (block) {
    const b = bot()
    const opened = once(b, 'windowOpen', { signal: AbortSignal.timeout(8000) })
    await b.activateBlock(block)
    const [window] = await opened
    await sleep(500)
    return window
  }

  // Shift-click moves. Returns how many items could not be moved.
  async function moveAll (block, direction, only = () => true) {
    const b = bot()
    const window = await open(block)
    try {
      const inChest = (item) => item.slot < window.inventoryStart
      for (const item of window.items().filter(i => (direction === 'out' ? inChest(i) : !inChest(i)) && only(i))) {
        await b.clickWindow(item.slot, 0, 1)
        await sleep(90)
      }
      await sleep(300)
      return window.items().filter(i => (direction === 'out' ? inChest(i) : !inChest(i)) && only(i)).length
    } finally {
      window.close()
    }
  }

  // Open every shulker the bot holds and keep what is inside.
  async function unpackShulkers () {
    for (let i = 0; i < 8 && bot().inventory.items().some(isShulker); i++) await actions.unpack()
  }

  async function placeEnderChest () {
    const b = bot()
    const item = b.inventory.items().find(i => i.name === 'ender_chest')
    if (!item) throw new Error('no ender chest to place')
    const feet = b.entity.position.floored()
    const spot = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [2, 0], [-2, 0]]
      .map(([x, z]) => feet.offset(x, 0, z))
      .find(p => b.blockAt(p)?.name === 'air' && b.blockAt(p.offset(0, 1, 0))?.name === 'air' && b.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block')
    if (!spot) throw new Error('no room to place an ender chest')
    await survival.idle()
    await b.equip(item, 'hand')
    await b.placeBlock(b.blockAt(spot.offset(0, -1, 0)), UP)
    await sleep(600)
    const block = b.blockAt(spot)
    if (block?.name !== 'ender_chest') throw new Error('the ender chest was not placed (spawn protection?)')
    return block
  }

  // Thrown shulkers are kept; if an ender chest is within reach they go straight into it.
  async function storeShulkers () {
    if (gearShulkers <= 0) return false
    const chest = findEnderChest()
    if (!chest) return false
    const b = bot()
    const window = await open(chest)
    try {
      const boxes = window.items().filter(i => i.slot >= window.inventoryStart && isShulker(i)).slice(0, gearShulkers)
      for (const box of boxes) {
        await b.clickWindow(box.slot, 0, 1)
        await sleep(120)
      }
      gearShulkers = Math.max(0, gearShulkers - boxes.length)
      log(`stored ${boxes.length} gear shulker(s) in the ender chest`)
    } finally {
      window.close()
    }
    return true
  }

  // ---- stats and events ---------------------------------------------------

  const killLine = new RegExp(`^([A-Za-z0-9_]{1,16}) .*\\bby ${escape(config.username)}\\b`, 'i')
  function onServerLine (line) {
    const m = killLine.exec(line)
    if (!m || lower(m[1]) === lower(config.username) || !data().enabled) return
    const d = data()
    d.stats.kills++
    d.stats.lastKill = { name: m[1], at: Date.now() }
    killed.set(lower(m[1]), Date.now())
    note(`killed ${m[1]}`)
    log(`KTK kill: ${m[1]} (total ${d.stats.kills})`)
  }

  function died () {
    const d = data()
    if (suiciding || d.phase === 'off' || d.phase === 'stocking' || d.phase === 'stopping') return
    d.stats.deaths++
    d.enabled = false
    d.phase = 'off'
    d.away = false
    fly.release()
    survival.setFlying(false)
    note('died while hunting')
    say('KTK: I died while hunting and lost my gear. Hunting is off. Restock the ender chest.')
  }

  // What to tell the owner when something is missing.
  const needsText = (lack, haveChest) =>
    `KTK needs: ${lack.join(', ')}. Throw it at me, loose or in a shulker, and I carry on by myself.` +
    (haveChest ? '' : ' There is no ender chest in reach: place one next to me, so I can keep my gear between hunts.')

  // ---- stages -------------------------------------------------------------

  const steps = {
    async stocking () {
      // 1. The ender chest first: whatever the bot stashed on earlier hunts. Its contents belong to
      //    the bot's account, so any ender chest block opens the same stash: use one in reach, or
      //    place one from the inventory.
      let chest = findEnderChest()
      if (!chest && bot().inventory.items().some(i => i.name === 'ender_chest')) {
        chest = await placeEnderChest().catch((e) => { log('could not place an ender chest here: ' + e.message); return null })
      }
      if (chest) {
        const left = await moveAll(chest, 'out')
        log('KTK: checked the ender chest' + (left ? `, ${left} item(s) stayed in it (inventory full)` : ''))
      } else {
        log('KTK: no ender chest in reach, using what I carry')
      }
      // 2. Then whatever was thrown at the bot: shulkers are opened (also the ones from the chest).
      await unpackShulkers()
      // 3. Anything still missing is asked for below.
      await sleep(settleMs) // let armour and the totem go on
      const lack = missing()
      if (lack.length) {
        if (Date.now() - lastNotice > 10 * 60000) {
          lastNotice = Date.now()
          say(needsText(lack, !!chest))
        }
        await sleep(pollMs)
        return
      }
      data().phase = 'teleporting'
      tpaTries = 0
      state.save()
      say('KTK stocked up, going to spawn.')
    },

    async teleporting () {
      if (!data().enabled) return
      const start = actions.position()
      actions.command(cfg.spawnCommand)
      for (const until = actions.now() + 40000; actions.now() < until && data().enabled; await actions.sleep(500)) {
        const now = actions.position()
        if (now.dimension !== start.dimension || now.pos.distanceTo(start.pos) > 16) {
          const d = data()
          d.phase = 'hunting'
          d.away = true
          d.stats.hunts++
          huntingSince = Date.now()
          state.save()
          note('arrived at spawn')
          await actions.sleep(3000)
          return
        }
      }
      if (++tpaTries >= 3) throw new Error(`${cfg.spawnCommand} did not move me`)
    },

    async hunting () {
      const d = data()
      let lastReport = 0
      let cannotFly = 0
      while (d.enabled) {
        if (await maybeMend()) continue
        const scan = scanTargets()
        if (scan.target) {
          cannotFly = 0
          await engage(scan.target)
          d.stats.huntingMs += Date.now() - huntingSince
          huntingSince = Date.now()
          continue
        }
        if (Date.now() - lastReport > 5 * 60000) {
          lastReport = Date.now()
          log(`KTK: patrolling, leg ${leg + 1}/${waypoints.length}, no naked players in range (${scan.armoured} armoured)`)
        }
        const result = await patrolLeg()
        if (result === 'cannot-fly') {
          if (++cannotFly > 12) throw new Error('cannot take off anywhere')
          await unstick()
        } else {
          cannotFly = 0
        }
      }
    },

    async stopping () {
      const d = data()
      fly.release()
      await fly.land().catch((e) => log('landing: ' + e.message))
      if (d.away) {
        try {
          await stash()
          await goHomeEmpty()
        } catch (e) {
          // Could not stash out here (spawn protection, no room): carry the gear home instead.
          say(`KTK: could not stash at spawn (${e.message}). Going home with my gear.`)
          await goHome()
          await stash()
        }
      } else {
        await stash()
      }
      d.phase = 'off'
      d.away = false
      failures = 0
      state.save()
      say('KTK off. Gear is in the ender chest.')
    }
  }

  // ---- patrol, mending, getting unstuck -----------------------------------

  function scanTargets () {
    const b = bot()
    const ignore = new Set([config.username, config.owner, cfg.spawnBot, ...cfg.ignore, ...state.data.whitelist].map(lower))
    lastScan = pickTarget(b.players, { me: b.entity, ignore, seen, now: Date.now(), maxRange: cfg.maxRange })
    lastScanAt = Date.now()
    return lastScan
  }

  // Flies toward the next patrol corner, at cruising height. Stops early when a target shows up.
  async function patrolLeg () {
    const d = data()
    const corner = waypoints[leg]
    const goal = new Vec3(corner.x, cfg.altitude, corner.z)
    const result = await fly.flyToward(() => goal, {
      stopWithin: 40,
      maxMs: 4 * 60000,
      cancelled: () => !d.enabled || (Date.now() - lastScanAt > 400 && !!scanTargets().target)
    })
    if (result === 'arrived') leg = (leg + 1) % waypoints.length
    return result
  }

  // The wings will not open here. Get down, and out of any roofed or walled-in spot.
  async function unstick () {
    await fly.land().catch(() => {})
    if (path.roofed()) {
      log('KTK: closed in, digging out')
      await path.breakOut().catch((e) => log('break out: ' + e.message))
    } else {
      const here = bot().entity.position
      const away = here.offset((Math.random() - 0.5) * 30, 0, (Math.random() - 0.5) * 30)
      await path.goNear(away, 3, 15000).catch((e) => log('walk: ' + e.message))
    }
  }

  // Mends the elytra with experience bottles once it is under 40% worn out. Returns true if it did.
  async function maybeMend () {
    const left = fly.wear()
    if (!left) return false
    const bottles = bot().inventory.items().some(i => i.name === 'experience_bottle')
    if (left < fly.maxWear() * 0.4 && bottles && Date.now() >= mendBlockedUntil) {
      await mend()
      return true
    }
    if (left < 60 && !bottles) {
      const d = data()
      d.enabled = false
      say('KTK: my elytra is nearly broken and I have no experience bottles. Stopping.')
    }
    return false
  }

  // ---- the hunt itself ----------------------------------------------------

  async function engage (target) {
    const d = data()
    d.stats.targets++
    state.save()
    log(`KTK target: ${target.name} (${Math.round(target.dist)} blocks)`)
    let lastHit = 0
    for (const until = Date.now() + 90000; d.enabled && Date.now() < until; await sleep(50)) {
      const b = bot()
      const entity = b.players[target.name]?.entity
      if (!entity || Date.now() - (killed.get(lower(target.name)) || 0) < 10000) break
      if (!isNaked(entity)) { log(`${target.name} put armour on, dropping the target`); break }
      const aim = () => b.players[target.name]?.entity?.position.offset(0, 0.9, 0) || null
      const dist = b.entity.position.distanceTo(entity.position)
      if (dist > 3.2) {
        const result = await fly.flyToward(aim, { stopWithin: 2.4, cancelled: () => !d.enabled, maxMs: 6000 })
        if (result === 'cannot-fly') await walkAt(entity)
        continue
      }
      if (Date.now() - lastHit < 650) continue // sword cooldown
      lastHit = Date.now()
      await strike(entity)
    }
    fly.release()
  }

  async function strike (entity) {
    const b = bot()
    const sword = bestSword(b.inventory.items())
    if (sword && b.heldItem?.name !== sword.name) await b.equip(sword, 'hand')
    await b.lookAt(entity.position.offset(0, entity.height * 0.9, 0), true)
    b.attack(entity)
    data().stats.hits++
  }

  // On the ground: path to the target, digging through anything in the way.
  async function walkAt (entity) {
    await path.follow(entity, 1500, 1.5).catch((e) => log('walk: ' + e.message))
  }

  // Land, then throw experience bottles at our feet until the elytra is mended or they run out.
  async function mend () {
    const b = bot()
    const max = fly.maxWear()
    const before = fly.wear()
    if (!await fly.land().catch(() => false)) { mendBlockedUntil = Date.now() + 30000; return }
    log(`KTK: mending the elytra (${before}/${max} left)`)
    try {
      await fly.putOnWings() // orbs only repair what is worn
      for (let n = 0; n < 40 && fly.wear() < max - 12; n++) {
        const bottles = b.inventory.items().find(i => i.name === 'experience_bottle')
        if (!bottles) break
        await survival.idle()
        if (b.heldItem?.name !== 'experience_bottle') await b.equip(bottles, 'hand')
        await b.look(b.entity.yaw, -Math.PI / 2, true)
        b.activateItem()
        await sleep(400)
      }
      await sleep(1000) // the last orbs
    } finally {
      survival.setFlying(false)
    }
    const after = fly.wear()
    if (after <= before) {
      // Orbs only repair gear with Mending. Do not burn the bottles on it again.
      mendBlockedUntil = Date.now() + 30 * 60000
      say('KTK: my elytra did not mend. Does it have Mending?')
    } else {
      log(`KTK: elytra mended, ${after}/${max} left`)
      note(`mended the elytra to ${after}/${max}`)
    }
  }

  // ---- stopping -----------------------------------------------------------

  // Takes everything off, puts it into an ender chest (placing one if none is in reach).
  async function stash () {
    const b = bot()
    survival.setPaused(true)
    try {
      for (const slot of ['head', 'torso', 'legs', 'feet', 'off-hand']) {
        if (b.inventory.slots[b.getEquipmentDestSlot(slot)]) await b.unequip(slot).catch(() => {})
        await sleep(100)
      }
      let chest = findEnderChest()
      if (!chest) chest = await placeEnderChest()
      const left = await moveAll(chest, 'in')
      if (left) throw new Error(`the ender chest is full, ${left} item(s) left over`)
    } finally {
      survival.setPaused(false)
    }
  }

  // Empty-handed after stash(): /kill back to the bed, or /home if /kill does not work.
  async function goHomeEmpty () {
    suiciding = true
    try {
      log('KTK: /kill to go home')
      await world.suicide()
    } catch (e) {
      log('/kill did not work (' + e.message + '), using /home')
      await goHome()
    } finally {
      suiciding = false
    }
  }

  async function goHome () {
    const wait = state.data.homeReadyAt - actions.now()
    if (wait > 0) await actions.sleep(wait)
    const start = actions.position()
    actions.command(`/home ${config.homeName}`)
    state.data.homeReadyAt = actions.now() + config.homeCooldownMs
    state.save()
    for (const until = actions.now() + 40000; actions.now() < until; await actions.sleep(500)) {
      const now = actions.position()
      if (now.dimension !== start.dimension || now.pos.distanceTo(start.pos) > 16) { await actions.sleep(3000); return }
    }
    throw new Error('/home did not move me')
  }

  // ---- control ------------------------------------------------------------

  async function tick () {
    const d = data()
    if (d.phase === 'off' && !d.enabled) return
    if (!d.enabled && d.phase !== 'stopping') { d.phase = 'stopping'; state.save() }
    try {
      await steps[d.phase]()
      failures = 0
    } catch (e) {
      if (e.message === 'disconnected') throw e
      log(`KTK ${d.phase} failed: ${e.message}`)
      if (++failures >= 3) {
        failures = 0
        if (d.phase === 'stopping') {
          d.phase = 'off'
          d.enabled = false
          say(`KTK: could not stop cleanly (${e.message}). I may still carry my gear.`)
        } else {
          d.enabled = false // the next tick stashes whatever we have
          say(`KTK stopped itself: ${e.message}`)
        }
        state.save()
      } else {
        await sleep(5000)
      }
    }
  }

  function start () {
    const d = data()
    if (d.enabled) return 'KTK is already on.'
    if (!canStart()) return 'finish the setup first.'
    d.enabled = true
    d.phase = 'stocking'
    d.away = false
    failures = 0
    tpaTries = 0
    note('turned on')
    lastNotice = 0 // so the stocking step reports what is missing right away, after checking the chest
    return 'KTK on: checking my ender chest, then what I carry. I will tell you if anything is missing.'
  }

  function stop (reason = 'owner') {
    const d = data()
    if (!d.enabled && d.phase === 'off') return 'KTK is already off.'
    d.enabled = false
    note('turned off: ' + reason)
    return `KTK stopping (${reason}): stashing my gear.`
  }

  const ratio = (s) => s.deaths ? (s.kills / s.deaths).toFixed(2) : String(s.kills)
  const minutes = (ms) => Math.round(ms / 60000)

  function statusText () {
    const d = data()
    let lack = []
    try { if (d.phase === 'stocking') lack = missing() } catch { /* not connected */ }
    return `KTK ${d.enabled ? 'ON' : 'off'}, ${d.phase}${d.away ? ' at spawn' : ''}` +
      (lack.length ? `, missing: ${lack.join(', ')}` : '') +
      (d.phase === 'hunting' ? `, leg ${leg + 1}/${waypoints.length}, naked in range ${lastScan.naked}, armoured ${lastScan.armoured}` : '')
  }

  function statsText () {
    const s = data().stats
    const last = s.lastKill ? `, last ${s.lastKill.name} ${minutes(Date.now() - s.lastKill.at)}m ago` : ''
    return `KTK kills ${s.kills}, deaths ${s.deaths}, K/D ${ratio(s)}, hunts ${s.hunts}, targets ${s.targets}, hits ${s.hits}, ` +
      `hunting ${minutes(s.huntingMs)}m, flying ${minutes(s.flightMs)}m${last}`
  }

  function targetsText () {
    const b = bot()
    const ignore = new Set([config.username, config.owner, cfg.spawnBot, ...cfg.ignore, ...state.data.whitelist].map(lower))
    const scan = pickTarget(b.players, { me: b.entity, ignore, seen, now: Date.now(), maxRange: cfg.maxRange })
    return `in range: ${scan.naked} naked, ${scan.armoured} armoured` + (scan.target ? `. Nearest naked: ${scan.target.name}, ${Math.round(scan.target.dist)} blocks` : '')
  }

  function command (arg) {
    switch (lower(arg || 'status')) {
      case 'on': case 'start': return start()
      case 'off': case 'stop': return stop('owner')
      case 'status': return statusText()
      case 'stats': return statsText()
      case 'recent': return data().recent.slice(0, 3).join(' | ') || 'nothing yet.'
      case 'targets': try { return targetsText() } catch { return 'not connected.' }
      case 'reset': { const d = data(); d.stats = fresh().stats; d.recent = []; state.save(); return 'KTK stats reset.' }
      default: return 'usage: !ktk on | off | status | stats | recent | targets | reset'
    }
  }

  return {
    tick,
    command,
    start,
    stop,
    died,
    onServerLine,
    storeShulkers,
    noteGearShulker: () => { gearShulkers++ },
    gearShulkers: () => gearShulkers,
    enabled: () => data().enabled,
    active: () => data().enabled || data().phase !== 'off'
  }
}

module.exports = { createHunt }
