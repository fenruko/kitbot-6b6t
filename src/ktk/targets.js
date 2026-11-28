'use strict'
// Who counts as a target. A server sends every nearby player to the client whether or
// not there is a wall in between, so the bot sees them through walls up to the
// server's entity tracking range, and reads what they wear from their equipment.
const ARMOUR = /_(helmet|chestplate|leggings|boots)$/

const isArmour = (item) => !!item && ARMOUR.test(item.name)

// entity.equipment: 0 main hand, 1 off hand, 2 boots, 3 leggings, 4 chest, 5 head.
// An elytra in the chest slot is not armour.
const armourPieces = (entity) => (entity?.equipment || []).filter((item, slot) => slot >= 2 && isArmour(item)).length
const isNaked = (entity) => !!entity && armourPieces(entity) === 0

// Nearest naked player we may attack, or null.
//   players: bot.players   ignore: Set of lowercase names
//   seen: Map name -> time first seen. Equipment arrives just after a player appears, and a
//   naked player sends none at all, so a new player only counts after settleMs.
function pickTarget (players, { me, ignore, seen, now, settleMs = 1500, maxRange = 128 }) {
  const here = me.position
  const naked = []
  const armoured = []
  for (const [name, player] of Object.entries(players)) {
    const entity = player.entity
    if (!entity || ignore.has(name.toLowerCase())) continue
    if (player.gamemode === 1 || player.gamemode === 3) continue // creative and spectator cannot be killed
    if (!seen.has(name)) seen.set(name, now)
    if (now - seen.get(name) < settleMs) continue
    const dist = entity.position.distanceTo(here)
    if (dist > maxRange) continue
    ;(isNaked(entity) ? naked : armoured).push({ name, entity, dist })
  }
  naked.sort((a, b) => a.dist - b.dist)
  return { target: naked[0] || null, naked: naked.length, armoured: armoured.length }
}

module.exports = { isArmour, isNaked, armourPieces, pickTarget }
