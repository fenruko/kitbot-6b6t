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

function createHunt ({ connection, world, actions, survival, state, config, log, tell, canStart = () => true }) {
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

  function findEnderChestSafe () {
    try { return findEnderChest() } catch { return null }
  }

  function safeMissing () {
    try { return missing() } catch { return null } // null: not connected
  }

  // ---- stages -------------------------------------------------------------

  const steps = {
    async stocking () {
      // Gear reaches the bot by being thrown at it. Shulkers are opened.
      await unpackShulkers()
      // The ender chest holds whatever the bot stashed earlier. Its contents belong to the
      // bot's account, so any ender chest block opens the same stash: use one in reach, or
      // place one from the inventory.
      let chest = findEnderChest()
      if (!chest && bot().inventory.items().some(i => i.name === 'ender_chest')) {
        chest = await placeEnderChest().catch((e) => { log('could not place an ender chest here: ' + e.message); return null })
      }
      if (chest) {
        const left = await moveAll(chest, 'out')
        if (left) log(`${left} item(s) stayed in the ender chest (inventory full)`)
        await unpackShulkers()
      }
      await sleep(1500) // let armour and the totem go on
      const lack = missing()
      if (lack.length) {
        if (Date.now() - lastNotice > 10 * 60000) {
          lastNotice = Date.now()
          say(needsText(lack, !!chest))
        }
        await sleep(15000)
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
      while (d.enabled) {
        const b = bot()
        const ignore = new Set([config.username, config.owner, cfg.spawnBot, ...cfg.ignore, ...state.data.whitelist].map(lower))
        const scan = pickTarget(b.players, { me: b.entity, ignore, seen, now: Date.now(), maxRange: cfg.maxRange })
        lastScan = scan
        if (!scan.target) {
          if (Date.now() - lastReport > 5 * 60000) { lastReport = Date.now(); log(`KTK: no naked players in range (${scan.armoured} armoured)`) }
          if (b.entity.elytraFlying) await fly.land().catch(() => {})
          await sleep(500)
          continue
        }
        await engage(scan.target)
        d.stats.huntingMs += Date.now() - huntingSince
        huntingSince = Date.now()
        const left = fly.wear()
        if (left > 0 && left < 150) await mend()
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

  // On the ground: run straight at the target.
  async function walkAt (entity) {
    const b = bot()
    for (const until = Date.now() + 1500; Date.now() < until; await sleep(50)) {
      const p = b.entity.position
      await b.lookAt(entity.position.offset(0, 1.6, 0), true)
      b.setControlState('forward', true)
      b.setControlState('sprint', true)
      b.setControlState('jump', entity.position.y - p.y > 0.6 || b.entity.isCollidedHorizontally)
      if (p.distanceTo(entity.position) <= 3) break
    }
    b.clearControlStates()
  }

  // Throw experience bottles at our feet to mend the worn gear.
  async function mend () {
    const b = bot()
    const bottles = b.inventory.items().find(i => i.name === 'experience_bottle')
    if (!bottles) return
    if (!await fly.land().catch(() => false)) return
    log('KTK: mending gear with experience bottles')
    try {
      await fly.putOnWings() // orbs only repair what is worn
      await survival.idle()
      await b.equip(bottles, 'hand')
      await b.look(b.entity.yaw, -Math.PI / 2, true)
      for (let i = 0; i < Math.min(12, bottles.count); i++) {
        b.activateItem()
        await sleep(350)
      }
    } finally {
      survival.setFlying(false)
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
    const lack = safeMissing()
    lastNotice = lack?.length ? Date.now() : 0
    if (lack?.length) return needsText(lack, !!findEnderChestSafe())
    return 'KTK on: checking what I carry, then off to spawn. !ktk status to follow it.'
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
      (d.phase === 'hunting' ? `, naked in range ${lastScan.naked}, armoured ${lastScan.armoured}` : '')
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
