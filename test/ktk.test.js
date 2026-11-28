'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const { State } = require('../src/state')
const { readConfig } = require('../src/config')
const { shortfalls, parseMin, bestSword, DEFAULT_MIN } = require('../src/ktk/gear')
const { isNaked, pickTarget } = require('../src/ktk/targets')
const { createHunt } = require('../src/ktk/hunt')
const { steer, direction, EAST } = require('../src/flight')
const { handle, parseLine } = require('../src/commands')

const config = readConfig({ BOT_USERNAME: 'Bot', OWNER: 'Boss' })
const newState = () => new State(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ktk-')), 's.json'))
const item = (name, count = 1) => ({ name, count })

test('requirements: counts worn and carried gear, names what is missing', () => {
  const full = [item('ender_chest', 2), item('elytra'), item('diamond_sword'), item('netherite_helmet'), item('netherite_chestplate'),
    item('netherite_leggings'), item('netherite_boots'), item('experience_bottle', 64), item('enchanted_golden_apple', 4), item('totem_of_undying', 2)]
  assert.deepStrictEqual(shortfalls(full), [])
  const lacking = shortfalls(full.filter(i => i.name !== 'netherite_boots' && i.name !== 'elytra'))
  assert.deepStrictEqual(lacking, ['elytra 0/1', 'armour 3/4'])
  assert.deepStrictEqual(shortfalls([]).length, Object.keys(DEFAULT_MIN).length)
  assert.deepStrictEqual(shortfalls([item('ender_chest', 1)], { ender_chest: 2 }), ['ender_chest 1/2'])
})

test('KTK_MIN overrides single entries and ignores junk', () => {
  const min = parseMin('ender_chest:3, totem_of_undying:5,nonsense:9,golden_apple:x')
  assert.strictEqual(min.ender_chest, 3)
  assert.strictEqual(min.totem_of_undying, 5)
  assert.strictEqual(min.golden_apple, DEFAULT_MIN.golden_apple)
  assert.ok(!('nonsense' in min))
})

test('best sword', () => {
  assert.strictEqual(bestSword([item('stone_sword'), item('netherite_sword'), item('iron_axe')]).name, 'netherite_sword')
  assert.strictEqual(bestSword([item('iron_axe')]), null)
})

// equipment: 0 main hand, 1 off hand, 2 boots, 3 leggings, 4 chest, 5 head
const player = (x, equipment = [], gamemode = 0) => ({ gamemode, entity: { position: new Vec3(x, 64, 0), equipment } })

test('naked means no armour pieces; an elytra or a held sword does not count as armour', () => {
  assert.ok(isNaked(player(0).entity))
  assert.ok(isNaked(player(0, [item('diamond_sword'), null, null, null, item('elytra')]).entity))
  assert.ok(!isNaked(player(0, [null, null, item('iron_boots')]).entity))
  assert.ok(!isNaked(player(0, [null, null, null, null, null, item('turtle_helmet')]).entity))
})

test('target choice: nearest naked player, with the exclusions', () => {
  const me = { position: new Vec3(0, 64, 0) }
  const players = {
    Near: player(10), Far: player(50), Armoured: player(5, [null, null, item('iron_boots')]),
    Friend: player(3), Owner: player(2), Creative: player(4, [], 1), Spec: player(4, [], 3), Fresh: player(1), Distant: player(500)
  }
  const ignore = new Set(['friend', 'owner'])
  const seen = new Map([['Near', 0], ['Far', 0], ['Armoured', 0], ['Friend', 0], ['Owner', 0], ['Creative', 0], ['Spec', 0], ['Distant', 0]])
  const result = pickTarget(players, { me, ignore, seen, now: 5000, maxRange: 128 })
  assert.strictEqual(result.target.name, 'Near')
  assert.strictEqual(result.naked, 2)
  assert.strictEqual(result.armoured, 1)
  // a player who just appeared needs a moment: equipment has not arrived yet
  assert.ok(!pickTarget({ Fresh: player(1) }, { me, ignore, seen: new Map(), now: 100 }).target)
  assert.ok(pickTarget({ Fresh: player(1) }, { me, ignore, seen: new Map([['Fresh', 0]]), now: 2000 }).target)
})

test('steering can head toward any direction, not only east', () => {
  const open = () => false
  const east = steer(open, new Vec3(0, 70, 0))
  assert.ok(Math.abs(east.yaw - EAST) < 1e-9)
  const north = steer(open, new Vec3(0, 70, 0), { heading: Math.PI, pitch: 0.2 })
  assert.ok(Math.abs(north.yaw - Math.PI) < 1e-9)
  assert.ok(direction(north.yaw, north.pitch).z > 0.9) // yaw PI faces +z
  // a wall dead ahead: it turns away instead of flying into it
  const wall = (p) => p.x > 8
  const dodge = steer(wall, new Vec3(0, 70, 0), { heading: EAST })
  assert.ok(Math.abs(dodge.yaw - EAST) > 0.3 || dodge.clear < 8)
})

function makeHunt (extra = {}) {
  const state = newState()
  const said = []
  const hunt = createHunt({
    connection: { onMain: false }, world: {}, actions: {}, survival: { setFlying () {}, setPaused () {}, idle: async () => {} },
    state, config, log: () => {}, tell: (name, text) => said.push(text), canStart: () => true, ...extra
  })
  return { hunt, state, said }
}

test('on, off, stats and the kit rule', () => {
  const { hunt, state } = makeHunt()
  assert.match(hunt.command('status'), /off/)
  assert.match(hunt.command('on'), /KTK on/)
  assert.ok(hunt.enabled() && hunt.active())
  assert.match(hunt.command('on'), /already on/)
  assert.match(hunt.command('off'), /stopping/)
  assert.ok(!hunt.enabled() && hunt.active()) // still winding down
  assert.strictEqual(state.data.ktk.phase, 'stocking')
  assert.match(hunt.command('stats'), /kills 0, deaths 0/)
  assert.match(hunt.command('nonsense'), /usage/)
  assert.match(makeHunt({ canStart: () => false }).hunt.command('on'), /setup/)
})

test('kills are counted from death messages, only for our own', () => {
  const { hunt } = makeHunt()
  hunt.onServerLine('Steve was slain by Bot') // off: ignored
  hunt.command('on')
  hunt.onServerLine('Steve was slain by Bot')
  hunt.onServerLine('Alex was shot by Bot using [Bow]')
  hunt.onServerLine('Bot was slain by Alex')
  hunt.onServerLine('Steve was slain by Bots')
  hunt.onServerLine('Steve » Bot was slain by Steve')
  assert.match(hunt.command('stats'), /kills 2,/)
  assert.match(hunt.command('recent'), /killed Alex/)
})

test('dying while hunting turns it off and counts the death', () => {
  const { hunt, state, said } = makeHunt()
  hunt.command('on')
  hunt.died() // still stocking: not a hunting death
  assert.strictEqual(state.data.ktk.stats.deaths, 0)
  state.data.ktk.phase = 'hunting'
  hunt.died()
  assert.strictEqual(state.data.ktk.stats.deaths, 1)
  assert.ok(!hunt.active())
  assert.match(said.at(-1), /lost my gear/)
})

test('a hunt left running by a restart is wound down, stats survive', () => {
  const state = newState()
  state.data.ktk = { enabled: true, phase: 'hunting', away: true, stats: { kills: 7 }, recent: [] }
  state.save()
  const reloaded = new State(state.file)
  const { hunt } = makeHunt({ state: reloaded })
  assert.ok(!hunt.enabled() && hunt.active())
  assert.match(hunt.command('stats'), /kills 7,/)
})

test('owner commands !ktk and !hunt, nobody else', () => {
  const { hunt, state } = makeHunt()
  const run = (line, owner) => handle(parseLine(line), { state, config, isOwner: owner, stock: () => 1, hunt })
  assert.match(run('Boss whispers: !ktk on', true), /KTK on/)
  assert.match(run('Boss whispers: !hunt status', true), /ON/)
  assert.strictEqual(run('Mallory whispers: !ktk off', false), null)
  assert.ok(hunt.enabled())
})

const { EventEmitter } = require('events')
const { patrolPoints } = require('../src/ktk/patrol')
const { roofHeight, nearestOpenSky } = require('../src/ktk/path')

// A bot with an inventory and an ender chest window that shift-click moves items out of.
function fakeBot ({ carried = [], chest = [] } = {}) {
  const bot = new EventEmitter()
  bot.inventory = { slots: new Array(46).fill(null), items: () => bot.inventory.slots.filter((i, s) => i && s >= 9) }
  carried.forEach((it, n) => { bot.inventory.slots[9 + n] = { ...it } })
  bot.chest = chest.map(it => ({ ...it }))
  bot.entity = { position: new Vec3(0, 64, 0) }
  bot.registry = { blocksByName: { ender_chest: { id: 1 } }, itemsByName: { elytra: { maxDurability: 432 } } }
  bot.findBlocks = () => [new Vec3(1, 64, 0)]
  bot.blockAt = () => ({ name: 'ender_chest', position: new Vec3(1, 64, 0) })
  bot.activateBlock = async () => {
    const window = {
      inventoryStart: 27,
      items: () => bot.chest.map((it, i) => ({ ...it, slot: i })).filter(i => i.count > 0),
      close () {}
    }
    setTimeout(() => bot.emit('windowOpen', window), 0)
  }
  bot.clickWindow = async (slot) => {
    const it = bot.chest[slot]
    const free = bot.inventory.slots.findIndex((x, s) => !x && s >= 9)
    bot.inventory.slots[free] = { ...it }
    it.count = 0
  }
  return bot
}

const FULL_KIT = [item('elytra'), item('diamond_sword'), item('iron_helmet'), item('iron_chestplate'), item('iron_leggings'), item('iron_boots'),
  item('experience_bottle', 32), item('golden_apple', 8), item('totem_of_undying', 3), item('ender_chest', 1)]

async function runStocking (bot) {
  const logs = []
  const { hunt, state, said } = makeHunt({ connection: { onMain: true, bot }, log: (t) => logs.push(t), pollMs: 1, settleMs: 1 })
  hunt.command('on')
  await hunt.tick()
  return { logs, state, said }
}

test('stocking checks the ender chest first and takes the stashed gear', async () => {
  const bot = fakeBot({ chest: FULL_KIT })
  const { logs, state, said } = await runStocking(bot)
  assert.ok(logs.some(l => /checked the ender chest/.test(l)))
  assert.strictEqual(state.data.ktk.phase, 'teleporting')
  assert.ok(bot.inventory.slots.some(i => i?.name === 'elytra'))
  assert.deepStrictEqual(said, ['KTK stocked up, going to spawn.'])
})

test('stocking: whatever the chest lacks is covered by what the bot carries, the rest is asked for', async () => {
  const half = FULL_KIT.filter(i => !/xp|experience|totem|golden/.test(i.name))
  const bot = fakeBot({ chest: half, carried: [item('totem_of_undying', 2), item('golden_apple', 4)] })
  const { state, said } = await runStocking(bot)
  assert.strictEqual(state.data.ktk.phase, 'stocking')
  assert.strictEqual(said.length, 1)
  assert.match(said[0], /KTK needs: experience_bottle 0\/16\./)
  assert.match(said[0], /Throw it at me/)
  assert.doesNotMatch(said[0], /totem|golden_apple|elytra/)
  // thrown at the bot afterwards: it carries on by itself
  bot.inventory.slots[40] = { name: 'experience_bottle', count: 16 }
  const logs = []
  const again = makeHunt({ connection: { onMain: true, bot }, log: (t) => logs.push(t), pollMs: 1, settleMs: 1 })
  again.hunt.command('on')
  await again.hunt.tick()
  assert.strictEqual(again.state.data.ktk.phase, 'teleporting')
})

test('no ender chest in reach: it uses what it carries and says so', async () => {
  const bot = fakeBot({ carried: FULL_KIT })
  bot.findBlocks = () => []
  const logs = []
  const { hunt, state } = makeHunt({ connection: { onMain: true, bot }, log: (t) => logs.push(t), pollMs: 1, settleMs: 1, actions: { unpack: async () => {} } })
  hunt.command('on')
  // it holds an ender chest item, so it tries to place one; that fails in the fake, and it carries on
  await hunt.tick().catch(() => {})
  assert.ok(logs.some(l => /could not place an ender chest|no ender chest in reach/.test(l)))
})

test('patrol: a spiral out and back over the whole area, endlessly', () => {
  const route = patrolPoints({ half: 2500, spacing: 250 })
  assert.ok(route.length > 40)
  assert.strictEqual(Math.max(...route.map(p => Math.abs(p.x))), 2500)
  assert.ok(route.every(p => Math.abs(p.x) <= 2500 && Math.abs(p.z) <= 2500))
  assert.deepStrictEqual(route[0], route.at(-1)) // closes the loop, so the cycle never ends
  const small = patrolPoints({ half: 100, spacing: 250 })
  assert.ok(small.every(p => Math.abs(p.x) <= 100))
  const shifted = patrolPoints({ half: 100, spacing: 50, cx: 1000, cz: -500 })
  assert.ok(shifted.every(p => p.x >= 900 && p.x <= 1100 && p.z >= -600 && p.z <= -400))
})

test('closed-in spots: finds the roof and the nearest open sky', () => {
  const roof = (p) => p.y >= 70 && p.y <= 72 && p.x > -5 && p.x < 5
  assert.strictEqual(roofHeight(roof, new Vec3(0, 64, 0)), 6)
  assert.strictEqual(roofHeight(roof, new Vec3(20, 64, 0)), 0)
  const spot = nearestOpenSky(roof, () => 63, new Vec3(0, 64, 0), 12)
  assert.ok(Math.abs(spot.x) > 5)
  assert.strictEqual(nearestOpenSky(() => true, () => 63, new Vec3(0, 64, 0), 12), null)
})
