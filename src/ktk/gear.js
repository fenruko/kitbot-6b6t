'use strict'
// What the hunter must carry before it leaves, and the pure helpers around it.
const PIECES = ['helmet', 'chestplate', 'leggings', 'boots']
const SWORDS = ['wooden', 'golden', 'stone', 'iron', 'diamond', 'netherite']

const DEFAULT_MIN = {
  ender_chest: 1, // carried, and placed at spawn when stopping
  elytra: 1,
  sword: 1,
  armour: 4, // a full set, worn or carried
  experience_bottle: 16, // for mending
  golden_apple: 4, // enchanted ones count
  totem_of_undying: 2
}

// "ender_chest:2,totem_of_undying:3" overrides single entries of DEFAULT_MIN.
function parseMin (text) {
  const min = { ...DEFAULT_MIN }
  for (const part of String(text || '').split(',')) {
    const m = /^\s*([a-z_]+)\s*:\s*(\d+)\s*$/.exec(part)
    if (m && m[1] in DEFAULT_MIN) min[m[1]] = Number(m[2])
  }
  return min
}

// items: [{ name, count }] for everything held, worn or in the off hand.
function shortfalls (items, min = DEFAULT_MIN) {
  const count = (re) => items.filter(i => re.test(i.name)).reduce((n, i) => n + i.count, 0)
  const have = {
    ender_chest: count(/^ender_chest$/),
    elytra: count(/^elytra$/),
    sword: count(/_sword$/),
    armour: PIECES.filter(p => items.some(i => i.name.endsWith('_' + p))).length,
    experience_bottle: count(/^experience_bottle$/),
    golden_apple: count(/^(enchanted_)?golden_apple$/),
    totem_of_undying: count(/^totem_of_undying$/)
  }
  return Object.entries(min).filter(([key, need]) => have[key] < need).map(([key, need]) => `${key} ${have[key]}/${need}`)
}

// The best sword of a list of items, or null.
function bestSword (items) {
  let best = null
  let bestRank = -1
  for (const item of items) {
    const m = /^(\w+?)_sword$/.exec(item.name)
    const rank = m ? SWORDS.indexOf(m[1]) : -1
    if (rank > bestRank) { best = item; bestRank = rank }
  }
  return best
}

module.exports = { DEFAULT_MIN, parseMin, shortfalls, bestSword }
