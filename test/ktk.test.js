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

test('turning it on with missing gear says what to throw at the bot', () => {
  const inventory = { slots: [], items: () => [] }
  inventory.slots[10] = { name: 'elytra', count: 1 }
  inventory.slots[11] = { name: 'netherite_sword', count: 1 }
  const bot = { inventory, entity: {}, registry: { blocksByName: { ender_chest: { id: 1 } } }, findBlocks: () => [] }
  const { hunt } = makeHunt({ connection: { onMain: true, bot } })
  const reply = hunt.command('on')
  assert.match(reply, /needs: .*ender_chest 0\/1/)
  assert.match(reply, /armour 0\/4/)
  assert.doesNotMatch(reply, /elytra|sword/) // it has those
  assert.match(reply, /Throw it at me/)
  assert.match(reply, /place one next to me/)
})
