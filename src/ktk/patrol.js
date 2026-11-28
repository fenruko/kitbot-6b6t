'use strict'
// The patrol route over the spawn area: a square spiral outward from the centre to the edge of the
// area, then the same way back in, again and again. Players crowd around spawn, so every lap passes
// close to it. Corners only: the bot flies the straight legs between them while it looks for targets.
//   half: half the side of the area (2500 for 5000x5000)   spacing: distance between laps
function patrolPoints ({ half = 2500, spacing = 250, cx = 0, cz = 0 } = {}) {
  const corners = [[1, 1], [1, -1], [-1, -1], [-1, 1]]
  const out = []
  for (let i = 0; ; i++) {
    const r = Math.min(half, spacing * (1 + i / 4))
    const [sx, sz] = corners[i % 4]
    out.push({ x: cx + sx * r, z: cz + sz * r })
    if (r >= half && i % 4 === 3) break // one full lap at the edge
  }
  // Out, then back in without repeating the turning point.
  return out.concat(out.slice(0, -1).reverse())
}

module.exports = { patrolPoints }
