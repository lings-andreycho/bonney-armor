// battle.training controller — bonney-armor (Armor, Season 3 s3 rules).
// Basis: official starter structure only (draft/hello/tick shape); tactics, pathfinding
// and fire control below are original work written for this bot. No other entrant's
// controller was copied. Pure logic: no network, no clock, no randomness needed.
//
// Ideas, in order of impact:
//  1. Dijkstra distance fields from every objective (built once in hello) so hulls
//     route around buildings/ruins/water instead of sliding along them.
//  2. Squad focus fire on one scored target, with target lead from heading+speed.
//  3. Halt to fire (Season 3 move dispersion is 0 when halted) and keep the hull
//     front toward the threat (front armour >> side/rear); kite in reverse.
//  4. Fire only with a clear lane: no friendly hull in the line (friendly fire),
//     no building/ruin/forest wall eating the shell, turret actually aligned.
//  5. APC doubles centre capture; scout/drone spot from outside AA range so MBTs
//     can shoot near their full 30-tile range; artillery/missile handled by kind.

const FP = 65536, FULL = 4096;
const DRAFT = ["mbt", "mbt", "apc"];

let rules, map, side, W, H, fields = [], spawnField = null, enemySpawn = [0, 0], ownSpawn = [0, 0];
let stuck = new Map();          // unit id -> {ticks, escapeUntil, dir}
let centreIdx = -1, nearestFlankIdx = -1;

const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angleTo = (ax, ay, bx, by) => Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
const angDiff = (a, b) => { const d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const tileAt = (x, y) => {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return -1;
  return map.terrain[ty * W + tx];
};
const passableTile = (tx, ty) =>
  tx >= 0 && ty >= 0 && tx < W && ty < H && (rules.terrainSpeed[map.terrain[ty * W + tx]] ?? 0) > 0;
const heightAt = (x, y) => {
  const tx = clamp(Math.floor(x / FP), 0, W - 1), ty = clamp(Math.floor(y / FP), 0, H - 1);
  return map.heights[ty * W + tx];
};

// --- Dijkstra field: cost to reach any source tile, terrain-speed aware --------
function buildField(sources) {
  const N = W * H, field = new Float64Array(N).fill(Infinity);
  // binary heap in parallel typed arrays: no per-node allocation, no GC spikes
  const hc = new Float64Array(N + 64), hi = new Int32Array(N + 64);
  let hn = 0;
  const push = (c, i) => { let k = hn++; hc[k] = c; hi[k] = i;
    while (k > 0) { const p = (k - 1) >> 1; if (hc[p] <= hc[k]) break;
      const tc = hc[p]; hc[p] = hc[k]; hc[k] = tc;
      const ti = hi[p]; hi[p] = hi[k]; hi[k] = ti; k = p; } };
  for (const [sx, sy] of sources) {
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const tx = sx + dx, ty = sy + dy;
      if (!passableTile(tx, ty)) continue;
      const i = ty * W + tx, c = Math.hypot(dx, dy);
      if (c < field[i]) { field[i] = c; push(c, i); }
    }
  }
  const terr = map.terrain, heights = map.heights, speeds = rules.terrainSpeed;
  while (hn > 0) {
    const c = hc[0], i = hi[0];
    hn--; if (hn > 0) { hc[0] = hc[hn]; hi[0] = hi[hn]; let k = 0;
      for (;;) { let l = 2 * k + 1, r = l + 1, m = k;
        if (l < hn && hc[l] < hc[m]) m = l;
        if (r < hn && hc[r] < hc[m]) m = r;
        if (m === k) break;
        const tc = hc[m]; hc[m] = hc[k]; hc[k] = tc;
        const ti = hi[m]; hi[m] = hi[k]; hi[k] = ti; k = m; } }
    if (c > field[i]) continue;
    const x = i % W, y = (i / W) | 0;
    for (let d = 0; d < 4; d++) {
      const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0), ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0);
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const ni = ny * W + nx, sp = speeds[terr[ni]];
      if (!sp) continue;
      let step = FP / sp;
      const dh = heights[ni] - heights[i];
      if (dh > 0) step += dh * 0.02;
      if (terr[ni] === 1) step += 0.15;
      const nc = c + step;
      if (nc < field[ni]) { field[ni] = nc; push(nc, ni); }
    }
  }
  return field;
}

// Steer along a field: pick the best reachable tile in a 5x5 window (smoothing),
// requiring the straight line to it to stay on passable ground.
function fieldGoal(u, field) {
  const ux = Math.floor(u.x / FP), uy = Math.floor(u.y / FP);
  let best = null, bestScore = Infinity;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const tx = ux + dx, ty = uy + dy;
    if (!passableTile(tx, ty)) continue;
    const v = field[ty * W + tx];
    if (!isFinite(v)) continue;
    const cx = tx * FP + FP / 2, cy = ty * FP + FP / 2;
    const d = dist(u.x, u.y, cx, cy) / FP;
    // line check at half-tile steps
    let ok = true;
    const steps = Math.max(1, Math.ceil(d * 2));
    for (let s = 1; s < steps; s++) {
      const t = s / steps;
      if (!passableTile(Math.floor((u.x + (cx - u.x) * t) / FP), Math.floor((u.y + (cy - u.y) * t) / FP))) { ok = false; break; }
    }
    if (!ok) continue;
    const score = v + d * 0.55;
    if (score < bestScore) { bestScore = score; best = [cx, cy]; }
  }
  return best;
}

function drive(order, u, goal, speedFrac = 1) {
  if (!goal) return;
  const spec = rules.units[u.kind];
  let want = angleTo(u.x, u.y, goal[0], goal[1]);
  // obstacle fan if the direct lookahead is impassable (local moves off-field)
  const rad0 = (want / FULL) * 2 * Math.PI;
  if (!passableTile(Math.floor((u.x + Math.cos(rad0) * FP * 1.6) / FP), Math.floor((u.y + Math.sin(rad0) * FP * 1.6) / FP))) {
    for (const off of [256, -256, 512, -512, 768, -768, 1024, -1024]) {
      const a = (want + off) & (FULL - 1), rad = (a / FULL) * 2 * Math.PI;
      if (passableTile(Math.floor((u.x + Math.cos(rad) * FP * 1.6) / FP), Math.floor((u.y + Math.sin(rad) * FP * 1.6) / FP))) { want = a; break; }
    }
  }
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
  const ad = Math.abs(d);
  order.throttle = Math.round(FP * speedFrac * (ad > 900 ? 0.15 : ad > 450 ? 0.55 : 1));
}

// Face a point with the hull (front armour) and control range with throttle/reverse.
function faceAndRange(order, u, tx, ty, wantDist) {
  const spec = rules.units[u.kind];
  const want = angleTo(u.x, u.y, tx, ty);
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
  const range = dist(u.x, u.y, tx, ty) / FP;
  const err = range - wantDist;
  if (Math.abs(d) > 700) { order.throttle = Math.round(FP * 0.2); return; }
  if (err > 2.5) order.throttle = FP;
  else if (err > 0.8) order.throttle = Math.round(FP * 0.45);
  else if (err < -2.5) order.throttle = -FP;              // reverse keeps front to enemy
  else if (err < -0.8) order.throttle = Math.round(-FP * 0.6);
  else order.throttle = 0;
}

// Is a direct shot lane clear? Buildings/ruins block, 4+ forest tiles stop a shell,
// a high ridge between blocks, and a friendly hull in the line would eat it.
function laneClear(u, tx, ty, allies) {
  const d = dist(u.x, u.y, tx, ty);
  const steps = Math.max(2, Math.ceil(d / (FP * 0.5)));
  const h0 = heightAt(u.x, u.y), h1 = heightAt(tx, ty);
  let forest = 0, lastForestTile = -1;
  for (let s = 1; s < steps; s++) {
    const t = s / steps;
    const x = u.x + (tx - u.x) * t, y = u.y + (ty - u.y) * t;
    const terr = tileAt(x, y);
    if (terr === 6 || terr === 8) return false;
    if (terr === 1) {
      const ti = Math.floor(y / FP) * W + Math.floor(x / FP);
      if (ti !== lastForestTile) { forest++; lastForestTile = ti; if (forest >= 4) return false; }
    }
    if (s > 1 && s < steps - 1 && heightAt(x, y) > Math.max(h0, h1) + 30) return false;
  }
  for (const a of allies) {
    if (a.id === u.id || !a.alive || a.kind === "drone") continue;
    // distance from ally centre to segment u->target
    const vx = tx - u.x, vy = ty - u.y, L2 = vx * vx + vy * vy;
    if (!L2) continue;
    const t = clamp(((a.x - u.x) * vx + (a.y - u.y) * vy) / L2, 0, 1);
    if (t > 0.02 && t < 0.98 && dist(a.x, a.y, u.x + vx * t, u.y + vy * t) < FP * 0.85) return false;
  }
  return true;
}

const KIND_VALUE = { artillery: 30, missile: 28, drone: 22, scout: 18, engineer: 16, apc: 14, mbt: 12 };
function pickFocus(contacts, centroid) {
  let best = null, bestScore = -Infinity;
  for (const c of contacts) {
    const dC = dist(c.x, c.y, centroid[0], centroid[1]) / FP;
    const score = (KIND_VALUE[c.kind] ?? 10) + (1 - c.hpFrac / FP) * 55 - dC * 0.55;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}
function leadPoint(u, c) {
  const spec = rules.units[u.kind];
  const shell = spec.gun.shellSpeed || FP * 2;
  const t = dist(u.x, u.y, c.x, c.y) / shell; // ticks of flight
  const rad = (c.heading / FULL) * 2 * Math.PI;
  const vx = Math.cos(rad) * c.speed, vy = Math.sin(rad) * c.speed;
  return [Math.round(c.x + vx * t * 0.92), Math.round(c.y + vy * t * 0.92)];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft || (h.rules && h.rules.draft);
    if (!d || !d.costs || !d.roster) return DRAFT.slice();
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && DRAFT.every(k => d.roster.includes(k)) ? DRAFT.slice() : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side; W = map.width; H = map.height;
    stuck = new Map();
    ownSpawn = [map.spawns[side][0] * FP + FP / 2, map.spawns[side][1] * FP + FP / 2];
    enemySpawn = [map.spawns[1 - side][0] * FP + FP / 2, map.spawns[1 - side][1] * FP + FP / 2];
    fields = (h.objectives || []).map(o => buildField([[Math.floor(o.x / FP), Math.floor(o.y / FP)]]));
    spawnField = buildField([[map.spawns[side][0], map.spawns[side][1]]]);
    centreIdx = -1; nearestFlankIdx = -1;
    (h.objectives || []).forEach((o, i) => { if (o.weight >= 3) centreIdx = i; });
    let bd = Infinity;
    (h.objectives || []).forEach((o, i) => {
      if (i === centreIdx) return;
      const d = dist(ownSpawn[0], ownSpawn[1], o.x, o.y);
      if (d < bd) { bd = d; nearestFlankIdx = i; }
    });
  },

  tick(o) {
    const orders = [];
    const alive = o.units.filter(u => u.alive);
    if (!alive.length) return { units: orders };
    const centroid = [alive.reduce((s, u) => s + u.x, 0) / alive.length,
                      alive.reduce((s, u) => s + u.y, 0) / alive.length];
    const focus = pickFocus(o.contacts, centroid);
    const objectives = o.objectives || [];
    const centre = centreIdx >= 0 ? objectives[centreIdx] : null;
    const myScore = o.score[side], foeScore = o.score[1 - side];
    const lateGame = o.tick > 3600;

    // Objective assignment: main body to the centre (or nearest flank), scout to
    // the nearest flank early, then spotting. APC belongs on the centre (2x).
    const nearestFlank = nearestFlankIdx >= 0 ? nearestFlankIdx : undefined;
    const mainIdx = centre ? centreIdx : nearestFlank;
    const centreOpens = rules.centreOpensAt ?? 0;

    let slot = 0;
    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id, throttle: 0 };
      const mySlot = slot++;
      if (!o.canMove) continue; // orders during startup are refused; send nothing

      // nearest contact + focus if reachable
      let nearest = null, nd = Infinity;
      for (const c of o.contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < nd) { nd = d; nearest = c; } }
      const target = (focus && dist(u.x, u.y, focus.x, focus.y) <= (spec.gun.maxRange || 0) * 1.25) ? focus : nearest;
      const td = target ? dist(u.x, u.y, target.x, target.y) / FP : Infinity;

      // dodge incoming artillery
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 4.2 && u.kind !== "drone") {
          const away = angleTo(inc.x, inc.y, u.x, u.y);
          const rad = (away / FULL) * 2 * Math.PI;
          drive(order, u, [u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6]);
          dodging = true; break;
        }
      }

      // ---- movement decision ---------------------------------------------
      const resupply = (u.ammo === 0) || (u.kind === "mbt" && u.ammo > 0 && u.ammo <= 2 && td > 26);
      if (!dodging) {
        if (resupply && dist(u.x, u.y, ownSpawn[0], ownSpawn[1]) > FP * 2.6) {
          drive(order, u, fieldGoal(u, spawnField) || ownSpawn);
        } else if (u.kind === "drone") {
          // spotter: hover toward enemy side of centre, stay out of AA reach
          let goal = centre ? [centre.x + (enemySpawn[0] - centre.x) * 0.22,
                               centre.y + (enemySpawn[1] - centre.y) * 0.22] : enemySpawn;
          const aa = o.contacts.filter(c => ["scout", "apc", "artillery", "engineer", "missile"].includes(c.kind))
            .sort((a, b) => dist(u.x, u.y, a.x, a.y) - dist(u.x, u.y, b.x, b.y))[0];
          if (aa && dist(u.x, u.y, aa.x, aa.y) < FP * 22) {
            const a = angleTo(aa.x, aa.y, u.x, u.y), rad = (a / FULL) * 2 * Math.PI;
            goal = [aa.x + Math.cos(rad) * FP * 26, aa.y + Math.sin(rad) * FP * 26];
          }
          if (dist(u.x, u.y, goal[0], goal[1]) > FP * 1.5) drive(order, u, goal);
        } else if (target && td <= 30 && u.kind !== "artillery") {
          // combat range-keeping, front to threat
          const want = { mbt: 19, apc: 11.5, scout: 15, missile: 24, engineer: 6.5 }[u.kind] ?? 15;
          const softTarget = ["artillery", "drone", "scout", "engineer", "missile"].includes(target.kind);
          if (u.kind === "scout" && !softTarget && td < 20) {
            // scout gun barely scratches an MBT front: fall back toward the squad
            drive(order, u, centroid);
          } else if (u.reload === 0 && td <= (spec.gun.maxRange / FP) && spec.gun.mode === "direct") {
            order.throttle = 0; // halt: zero move dispersion for the shot
            const d = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
            order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
          } else {
            faceAndRange(order, u, target.x, target.y, want);
          }
        } else if (u.kind === "artillery") {
          // sit behind the main objective, out of direct-fire reach
          const ob = objectives[mainIdx];
          if (ob) {
            const back = [ob.x + (ownSpawn[0] - ob.x) * 0.35, ob.y + (ownSpawn[1] - ob.y) * 0.35];
            if (dist(u.x, u.y, back[0], back[1]) > FP * 3) drive(order, u, fieldGoal(u, fields[mainIdx]) || back);
            if (target && td < 13) faceAndRange(order, u, target.x, target.y, 22);
          }
        } else {
          // objective play
          let idx = mainIdx;
          if (u.kind === "scout" && nearestFlank !== undefined && o.tick < 1100 &&
              objectives[nearestFlank].owner !== side) idx = nearestFlank;
          // trailing late: push the enemy-held point with the best weight
          if (lateGame && myScore < foeScore) {
            let bw = -1;
            objectives.forEach((ob, i) => { if (ob.owner !== side && ob.weight > bw) { bw = ob.weight; idx = i; } });
          }
          const ob = objectives[idx];
          if (ob) {
            const dOb = dist(u.x, u.y, ob.x, ob.y) / FP;
            const radius = ob.radius / FP;
            const waitCentre = idx === centreIdx && o.tick < centreOpens - 120 && dOb < radius + 6;
            if (dOb <= radius * 0.92 && !waitCentre) {
              // hold: slot offset toward the enemy approach, face that way
              const dirA = angleTo(ob.x, ob.y, enemySpawn[0], enemySpawn[1]);
              const perp = dirA + FULL / 4;
              const off = (mySlot - 1.5) * FP * 3.2;
              const hx = ob.x + Math.cos(dirA / FULL * 2 * Math.PI) * FP * radius * 0.45 +
                         Math.cos(perp / FULL * 2 * Math.PI) * off;
              const hy = ob.y + Math.sin(dirA / FULL * 2 * Math.PI) * FP * radius * 0.45 +
                         Math.sin(perp / FULL * 2 * Math.PI) * off;
              if (u.kind === "apc") { if (dist(u.x, u.y, ob.x, ob.y) > FP * 1.2) drive(order, u, [ob.x, ob.y], 0.6); }
              else if (dist(u.x, u.y, hx, hy) > FP * 1.6) drive(order, u, [hx, hy], 0.7);
              else {
                const face = target ? angleTo(u.x, u.y, target.x, target.y) : dirA;
                const d = angDiff(u.heading, face);
                order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
                order.throttle = 0;
              }
            } else if (waitCentre) {
              order.throttle = 0;
              const d = angDiff(u.heading, angleTo(u.x, u.y, enemySpawn[0], enemySpawn[1]));
              order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
            } else {
              drive(order, u, fieldGoal(u, fields[idx]) || [ob.x, ob.y]);
            }
          }
        }
      }

      // stuck escape: blocked or crawling under throttle -> reverse out turning
      const st = stuck.get(u.id) || { ticks: 0, escapeUntil: 0, dir: 1 };
      if (o.tick < st.escapeUntil) {
        order.throttle = -FP; order.steer = st.dir * FP;
      } else if ((u.blocked || Math.abs(u.speed) < 400) && Math.abs(order.throttle) > FP * 0.5 && u.kind !== "drone") {
        if (++st.ticks > 28) { st.escapeUntil = o.tick + 16; st.dir = (u.id % 2 ? 1 : -1); st.ticks = 0; }
      } else st.ticks = 0;
      stuck.set(u.id, st);

      // ---- weapons ---------------------------------------------------------
      if (target) {
        const aim = leadPoint(u, target);
        if (spec.gun.mode === "direct" && !spec.gun.lockTicks) {
          order.aimAt = aim;
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aim[0], aim[1]))) <= Math.max(6, spec.gun.aimTolerance * 0.85);
          const canHitAir = target.kind !== "drone" || spec.gun.antiAir;
          if (u.reload === 0 && aimed && canHitAir && td <= spec.gun.maxRange / FP &&
              Math.abs(u.speed) < 900 && laneClear(u, aim[0], aim[1], alive)) {
            order.fire = true;
            order.throttle = 0;
          }
        } else if (spec.gun.lockTicks) { // missile: target every tick, fire when locked
          order.target = target.id;
          order.aimAt = aim;
          if (u.reload === 0 && u.lockTarget === target.id && (u.lockTicks || 0) >= spec.gun.lockTicks &&
              td >= spec.gun.minRange / FP && td <= spec.gun.maxRange / FP) order.fire = true;
        } else if (spec.gun.mode === "indirect") { // artillery
          const flight = 40 + td; // ticks, approx 2s + 0.05s/tile
          const rad = (target.heading / FULL) * 2 * Math.PI;
          const px = Math.round(target.x + Math.cos(rad) * target.speed * flight * 0.55);
          const py = Math.round(target.y + Math.sin(rad) * target.speed * flight * 0.55);
          const allyNear = alive.some(a => a.id !== u.id && dist(a.x, a.y, px, py) < FP * 4.5);
          const slow = Math.abs(target.speed) < 3500;
          if (u.reload === 0 && td >= spec.gun.minRange / FP && td <= spec.gun.maxRange / FP &&
              !allyNear && (slow || target.kind === "mbt")) order.fire = [px, py];
          if (spec.secondary && u.reload2 === 0 && td <= spec.secondary.maxRange / FP) order.fire = true;
        } else if (spec.secondary) { // engineer MG fires along hull
          if (u.reload2 === 0 && td <= spec.secondary.maxRange / FP &&
              Math.abs(angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y))) < 90) order.fire = true;
        }
      }
      // engineer abilities: mine the objective approach, smoke when hurt & seen
      if (u.kind === "engineer" && u.charges) {
        const ob = objectives[mainIdx];
        if (u.charges.mine > 0 && ob && dist(u.x, u.y, ob.x, ob.y) < ob.radius && o.tick % 200 === u.id % 200)
          order.ability = "mine";
        else if (u.charges.smoke > 0 && u.hp < u.maxHp * 0.45 && nearest && nd < FP * 16)
          order.ability = "smoke";
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
