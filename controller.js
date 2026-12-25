// battle.training Armor controller v2 for bot "sukro" (rules s3.0.1)
// Doctrine v2, built from v1 post-mortem (51.7% local, holder matchup 15-25):
//  - Draft brings an APC: centre weight 4 scores 8/tick with captureWeight 2,
//    and the squad pre-positions on the centre BEFORE it opens at tick 500
//    (v1 waited for the flank first and arrived late to a parked holder).
//  - Roles: APC contests/holds centre inside the radius (and falls back when
//    hurt with a missile carrier spotted, so the lock loses its target), MBTs
//    fight halted from a wide crossfire ring (7.5 tiles home of centre, 16
//    tiles lateral each way) with hull front to the threat (armor 20 front
//    vs 4 rear), so one MBT usually gets side-armor shots. Scout caps the
//    home flank (scores from tick 0) and hunts drones. Drone/artillery/missile/
//    engineer get real handling if drafted.
//  - Fire discipline: tile-sampled LOS check (buildings, ruins, height, forest
//    count, smoke) before every shot, shell lead, stop-and-shoot so move
//    dispersion is near zero, friendly-fire lane check, target scoring by
//    effective damage through facing armor and shots-to-kill.
//  - Weighted Dijkstra distance fields (road/forest/ford aware) from every
//    objective and spawn, gradient following with lookahead headings.
//  - Contact memory with velocity prediction, score-aware contest/push calls.

const FP = 65536;
const FULL = 4096;
const DRAFT = ["mbt", "mbt", "apc"];

let rules, map, side, spawn, enemySpawn, centreObj, objectives;
let W, H, pass, fields, spawnField, heights, terrain;
let mem = {};
let contactsMem = {};
let lastContactTick = -9999;
let snapCache = {};

// Nearest passable point to a goal (ring spots can land inside buildings).
function snapGoal(x, y) {
  if (passableAt(x, y)) return [x, y];
  const key = Math.floor(x / FP) + "," + Math.floor(y / FP);
  if (snapCache[key]) return snapCache[key];
  let best = [x, y], bd = Infinity;
  const cx = Math.floor(x / FP), cy = Math.floor(y / FP);
  for (let r = 1; r <= 6; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H || !pass[ny * W + nx]) continue;
      const px = nx * FP + FP / 2, py = ny * FP + FP / 2;
      const d = dist(x, y, px, py);
      if (d < bd) { bd = d; best = [px, py]; }
    }
    if (bd < Infinity) break;
  }
  snapCache[key] = best;
  return best;
}

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function passableAt(fx, fy) {
  const tx = Math.floor(fx / FP), ty = Math.floor(fy / FP);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return pass[ty * W + tx] === 1;
}
function heightAt(fx, fy) {
  const tx = clamp(Math.floor(fx / FP), 0, W - 1), ty = clamp(Math.floor(fy / FP), 0, H - 1);
  return heights[ty * W + tx];
}
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// Weighted Dijkstra field from a tile. Cost of entering a tile is inverse
// terrain speed, so roads are preferred and forest avoided when free.
let tileCost = null;
function dijkstraField(gx, gy) {
  const field = new Float64Array(W * H).fill(Infinity);
  const cost = tileCost;
  // seed: goal tile, or nearest passable ring if the goal tile is blocked
  const heapD = [], heapI = [];
  const push = (i, d) => {
    heapD.push(d); heapI.push(i);
    let c = heapD.length - 1;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (heapD[p] <= heapD[c]) break;
      const td = heapD[p]; heapD[p] = heapD[c]; heapD[c] = td;
      const ti = heapI[p]; heapI[p] = heapI[c]; heapI[c] = ti;
      c = p;
    }
  };
  const pop = () => {
    const topD = heapD[0], topI = heapI[0];
    const lastD = heapD.pop(), lastI = heapI.pop();
    if (heapD.length) {
      heapD[0] = lastD; heapI[0] = lastI;
      let c = 0;
      for (;;) {
        let l = c * 2 + 1, r = l + 1, m = c;
        if (l < heapD.length && heapD[l] < heapD[m]) m = l;
        if (r < heapD.length && heapD[r] < heapD[m]) m = r;
        if (m === c) break;
        const td = heapD[m]; heapD[m] = heapD[c]; heapD[c] = td;
        const ti = heapI[m]; heapI[m] = heapI[c]; heapI[c] = ti;
        c = m;
      }
    }
    return [topD, topI];
  };
  if (gx >= 0 && gy >= 0 && gx < W && gy < H && pass[gy * W + gx]) {
    field[gy * W + gx] = 0; push(gy * W + gx, 0);
  } else {
    for (let r = 1; r <= 4 && !heapD.length; r++) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const nx = gx + dx, ny = gy + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const i = ny * W + nx;
        if (pass[i] && field[i] === Infinity) { field[i] = r; push(i, r); }
      }
    }
  }
  while (heapD.length) {
    const [d, cur] = pop();
    if (d > field[cur]) continue;
    const cx = cur % W, cy = (cur / W) | 0;
    const relax = (n) => {
      if (!pass[n]) return;
      const nd = d + cost[n];
      if (nd < field[n] - 1e-9) { field[n] = nd; push(n, nd); }
    };
    if (cx + 1 < W) relax(cur + 1);
    if (cx - 1 >= 0) relax(cur - 1);
    if (cy + 1 < H) relax(cur + W);
    if (cy - 1 >= 0) relax(cur - W);
  }
  return field;
}

// Heading that best descends the field: sample 24 headings, look 2.5 tiles
// ahead, score by field value there plus a small turn penalty.
function fieldHeading(u, field) {
  const tx = Math.floor(u.x / FP), ty = Math.floor(u.y / FP);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return null;
  const cur = field[ty * W + tx];
  if (!isFinite(cur) || cur <= 0.5) return null;
  let best = null, bestScore = Infinity;
  for (let k = 0; k < 24; k++) {
    const a = (k * FULL) / 24;
    const rad = (a / FULL) * 2 * Math.PI;
    const px = u.x + Math.cos(rad) * FP * 2.5, py = u.y + Math.sin(rad) * FP * 2.5;
    const nx = Math.floor(px / FP), ny = Math.floor(py / FP);
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    const v = field[ny * W + nx];
    if (!isFinite(v)) continue;
    // do not cut corners through blocked tiles right next to the hull
    if (!passableAt(u.x + Math.cos(rad) * FP * 1.2, u.y + Math.sin(rad) * FP * 1.2)) continue;
    const score = v + Math.abs(angDiff(u.heading, a)) / FULL * 1.5;
    if (score < bestScore) { bestScore = score; best = a; }
  }
  return best;
}

// Direct-fire LOS: sample the shell path. Blocked by ruin/building tiles,
// ground rising above the shell line, 4+ forest tiles, or a smoke bank.
function losClear(u, tx, ty, smokes) {
  const d = dist(u.x, u.y, tx, ty);
  const steps = Math.max(2, Math.ceil(d / (FP * 0.5)));
  const z0 = heightAt(u.x, u.y) + (rules.units[u.kind].eyeHeight || 5);
  const z1 = heightAt(tx, ty) + 3;
  let forest = 0, lastTile = -1;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const px = u.x + (tx - u.x) * t, py = u.y + (ty - u.y) * t;
    const tileX = Math.floor(px / FP), tileY = Math.floor(py / FP);
    if (tileX < 0 || tileY < 0 || tileX >= W || tileY >= H) return false;
    const idx = tileY * W + tileX;
    const cls = terrain[idx];
    if (cls === 6 || cls === 8) return false; // ruin or building
    if (heights[idx] > z0 + (z1 - z0) * t + 1) return false;
    if (cls === 1 && idx !== lastTile) { forest++; if (forest >= 4) return false; }
    lastTile = idx;
  }
  for (const s of smokes || []) {
    if (segDist(s.x, s.y, u.x, u.y, tx, ty) < s.radius * 0.92) {
      // endpoints inside the same smoke still block in this engine
      return false;
    }
  }
  return true;
}

function effDamage(shooterKind, c, fromX, fromY) {
  const spec = rules.units[shooterKind];
  const gun = spec.gun;
  if (!gun || gun.mode !== "direct" || gun.damage <= 0) return 0;
  const tgt = rules.units[c.kind];
  if (!tgt) return gun.damage;
  if (tgt.air && !gun.antiAir) return 0;
  const toShooter = angleTo(c.x, c.y, fromX, fromY);
  const rel = Math.abs(angDiff(c.heading, toShooter));
  const facing = rel <= 683 ? 0 : rel >= 1365 ? 2 : 1;
  let raw = gun.damage;
  if (tgt.air) raw *= 2;
  return Math.max(1, raw - (tgt.armor[facing] || 0));
}

function targetScore(u, c, tick) {
  const eff = effDamage(u.kind, c, u.x, u.y);
  if (eff <= 0) return -Infinity;
  const spec = rules.units[c.kind];
  const hpEst = Math.max(1, (c.hpFrac / FP) * (spec ? spec.hp : 100));
  const shots = Math.max(1, Math.ceil(hpEst / eff));
  let value = { apc: 62, artillery: 72, missile: 72, engineer: 42, scout: 36, mbt: 48, drone: 55 }[c.kind] || 40;
  // an APC sitting in an objective is printing points: kill it first
  for (const o of objectives) {
    if (dist(c.x, c.y, o.x, o.y) <= o.radius) { value += c.kind === "apc" ? 55 : 18; break; }
  }
  const dTiles = dist(u.x, u.y, c.x, c.y) / FP;
  return value / shots + eff * 0.35 - dTiles * 0.35;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    const ok = cost <= d.budget && DRAFT.length >= d.min && DRAFT.length <= d.max &&
      DRAFT.every(k => d.roster.includes(k));
    return ok ? DRAFT.slice() : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    objectives = h.objectives || [];
    W = map.width; H = map.height;
    heights = map.heights; terrain = map.terrain;
    const sp = map.spawns[side], esp = map.spawns[1 - side];
    spawn = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    enemySpawn = [esp[0] * FP + FP / 2, esp[1] * FP + FP / 2];
    pass = new Uint8Array(W * H);
    tileCost = new Float64Array(W * H);
    for (let i = 0; i < W * H; i++) {
      const sp = rules.terrainSpeed[terrain[i]] ?? 0;
      pass[i] = sp > 0 ? 1 : 0;
      tileCost[i] = sp > 0 ? FP / sp : Infinity;
    }
    fields = objectives.map(o => dijkstraField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    spawnField = dijkstraField(sp[0], sp[1]);
    centreObj = 0;
    for (let i = 1; i < objectives.length; i++) {
      if (objectives[i].weight > objectives[centreObj].weight) centreObj = i;
    }
    mem = {}; contactsMem = {}; lastContactTick = -9999; snapCache = {};
  },

  tick(o) {
    const tick = o.tick;
    const alive = o.units.filter(u => u.alive);
    if (!alive.length) return { units: [] };
    objectives = o.objectives && o.objectives.length ? o.objectives : objectives;
    const centre = objectives[centreObj] || { x: W * FP / 2, y: H * FP / 2, radius: 5 * FP, weight: 4, owner: null, state: "empty" };
    const flanks = objectives.map((ob, i) => i).filter(i => i !== centreObj);
    // home flank = closer to our spawn
    flanks.sort((a, b) =>
      dist(spawn[0], spawn[1], objectives[a].x, objectives[a].y) -
      dist(spawn[0], spawn[1], objectives[b].x, objectives[b].y));

    if (o.contacts.length) lastContactTick = tick;
    for (const c of o.contacts) {
      contactsMem[c.id] = { ...c, tick };
    }
    for (const id of Object.keys(contactsMem)) {
      if (tick - contactsMem[id].tick > 500) delete contactsMem[id];
    }

    const myScore = o.score[side], foeScore = o.score[1 - side];
    const centreMine = centre.owner === side && centre.state === "held";
    const centreFoe = centre.owner === 1 - side && centre.state === "held";
    const friendlyInCentre = alive.filter(u =>
      !rules.units[u.kind].air && dist(u.x, u.y, centre.x, centre.y) <= centre.radius);
    const foeInCentre = o.contacts.filter(c =>
      !rules.units[c.kind]?.air && dist(c.x, c.y, centre.x, centre.y) <= centre.radius);
    const quiet = tick - lastContactTick > 320;

    // squad focus: best target for our heaviest guns, shared for focus fire
    const mbts = alive.filter(u => u.kind === "mbt");
    let focus = null, focusScore = -Infinity;
    for (const c of o.contacts) {
      let s = 0;
      for (const m of mbts.length ? mbts : alive) s += targetScore(m, c, tick);
      if (s > focusScore) { focusScore = s; focus = c; }
    }

    // role indices
    const byKind = {};
    for (const u of alive) { (byKind[u.kind] = byKind[u.kind] || []).push(u); }
    const roleIdx = {};
    for (const u of alive) roleIdx[u.id] = byKind[u.kind].indexOf(u);

    // direction from centre back toward our spawn (our side of the ring)
    const homeAng = Math.atan2(spawn[1] - centre.y, spawn[0] - centre.x);
    const ringPoint = (radiusTiles, lateralTiles) => {
      const px = centre.x + Math.cos(homeAng) * radiusTiles * FP - Math.sin(homeAng) * lateralTiles * FP;
      const py = centre.y + Math.sin(homeAng) * radiusTiles * FP + Math.cos(homeAng) * lateralTiles * FP;
      return [clamp(px, FP, (W - 1) * FP), clamp(py, FP, (H - 1) * FP)];
    };

    const orders = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const st = mem[u.id] || (mem[u.id] = { stuck: 0, revUntil: 0, revSteer: FP, lastMine: -999, lastSmoke: -999 });
      const order = { id: u.id };
      const idx = roleIdx[u.id];
      const hasAmmo = u.ammo === undefined || u.ammo === -1 || u.ammo > 0;

      // ---- pick this unit's target ----
      let tgt = null, tgtD = Infinity, tgtScore = -Infinity;
      const gunRange = spec.gun && spec.gun.mode === "direct" ? spec.gun.maxRange : 0;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        const reach = u.kind === "missile" ? spec.gun.maxRange : gunRange;
        if (!reach || d > reach * 1.05) continue;
        let s = targetScore(u, c, tick);
        if (focus && c.id === focus.id) s += 14;
        if (s > tgtScore) { tgtScore = s; tgt = c; tgtD = d; }
      }
      if (tgt && effDamage(u.kind, tgt, u.x, u.y) <= 1 && u.kind !== "apc") {
        // plinking front armor for 1 damage wastes ammo and reveals us;
        // only keep such a target if it is nearly dead
        if (tgt.hpFrac > FP / 8) { tgt = null; tgtD = Infinity; }
      }
      const nearestFoe = o.contacts.length
        ? o.contacts.reduce((a, c) => dist(u.x, u.y, c.x, c.y) < dist(u.x, u.y, a.x, a.y) ? c : a)
        : null;
      const nearestD = nearestFoe ? dist(u.x, u.y, nearestFoe.x, nearestFoe.y) : Infinity;

      // ---- decide goal point ----
      let goal = null;       // [x,y] to drive to
      let goalField = null;  // dijkstra field for long drives
      let holdPoint = false; // goal is a parking spot: halt when close
      let facePoint = null;  // hull front toward this when halted
      let reverse = false;   // back away keeping front to threat

      let dodge = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < 4.5 * FP && inc.ticks < 40) { dodge = inc; break; }
      }

      const dry = u.ammo !== undefined && u.ammo !== -1 && u.ammo === 0;
      const centreDist = dist(u.x, u.y, centre.x, centre.y);

      if (dodge && !spec.air) {
        const a = Math.atan2(u.y - dodge.y, u.x - dodge.x) + Math.PI / 2;
        goal = [u.x + Math.cos(a) * 6 * FP, u.y + Math.sin(a) * 6 * FP];
      } else if (u.kind === "drone") {
        // spotter: hover on our side of centre, keep AA at arm's length
        goal = ringPoint(16, idx === 0 ? -8 : 8);
        if (nearestFoe && nearestD < 20 * FP) {
          goal = [u.x * 2 - nearestFoe.x, u.y * 2 - nearestFoe.y];
        } else if (quiet && tick > 900) {
          goal = [enemySpawn[0], enemySpawn[1]];
        }
        holdPoint = true;
      } else if (u.kind === "artillery") {
        goal = ringPoint(34, idx === 0 ? -6 : 6);
        if (nearestFoe && nearestD < 16 * FP) goal = [u.x * 2 - nearestFoe.x, u.y * 2 - nearestFoe.y];
        holdPoint = true;
      } else if (u.kind === "missile") {
        goal = ringPoint(24, idx === 0 ? -7 : 7);
        if (nearestFoe && nearestD < 13 * FP) goal = [u.x * 2 - nearestFoe.x, u.y * 2 - nearestFoe.y];
        holdPoint = true;
      } else if (u.kind === "scout") {
        const droneFoe = o.contacts.find(c => c.kind === "drone");
        const flankIdx = flanks[Math.min(idx, flanks.length - 1)];
        const flank = flankIdx !== undefined ? objectives[flankIdx] : null;
        const flankHeldByMe = flank && dist(u.x, u.y, flank.x, flank.y) <= flank.radius &&
          !o.contacts.some(c => dist(c.x, c.y, flank.x, flank.y) <= flank.radius);
        if (droneFoe && dist(u.x, u.y, droneFoe.x, droneFoe.y) < 34 * FP && tick > 300) {
          goal = [droneFoe.x, droneFoe.y]; // AA hunt, gun outranges its nerve
        } else if (tgt && tgtD < 13 * FP && (tgt.kind === "mbt" || tgt.kind === "missile") && u.hp < 45) {
          goal = [u.x * 2 - tgt.x, u.y * 2 - tgt.y]; // do not trade with armor
        } else if (flank && idx === 0 && (tick < 1000 || centreMine) && !centreFoe) {
          goal = [flank.x, flank.y]; goalField = fields[flankIdx]; holdPoint = true;
          if (flankHeldByMe && quiet && tick > 1400 && flanks.length > 1) {
            const far = objectives[flanks[1]];
            goal = [far.x, far.y]; goalField = fields[flanks[1]];
          }
        } else if (flank && idx > 0 && tick < 1600) {
          goal = [flank.x, flank.y]; goalField = fields[flankIdx]; holdPoint = true;
        } else {
          goal = ringPoint(3, idx === 0 ? -3 : 3); goalField = fields[centreObj]; holdPoint = true;
        }
        if (nearestFoe) facePoint = [nearestFoe.x, nearestFoe.y];
      } else if (u.kind === "apc") {
        // contest/hold centre from the home edge of the radius
        goal = ringPoint(Math.max(1.5, centre.radius / FP - 2.8), 0);
        if (u.hp < 62 && o.contacts.some(c => c.kind === "missile")) goal = ringPoint(15, 0);
        goalField = fields[centreObj]; holdPoint = true;
        facePoint = [enemySpawn[0], enemySpawn[1]];
        if (nearestFoe && nearestD < 26 * FP) facePoint = [nearestFoe.x, nearestFoe.y];
        // if centre is safely ours and game is quiet, keep printing points
      } else if (u.kind === "engineer") {
        goal = ringPoint(3.2, 2.5);
        goalField = fields[centreObj]; holdPoint = true;
        facePoint = nearestFoe ? [nearestFoe.x, nearestFoe.y] : [enemySpawn[0], enemySpawn[1]];
      } else {
        // MBT (and anything else armed): standoff ring, laterally spread.
        // If nobody friendly contests centre and foe is scoring there, go in.
        const needContest = foeInCentre.length > 0 && friendlyInCentre.length === 0;
        const apcAlive = (byKind.apc || []).length > 0;
        if (needContest && (idx === 0 || !apcAlive)) {
          goal = ringPoint(2.5, idx === 0 ? -2 : 2);
          holdPoint = true;
        } else if (quiet && centreMine && tick > 1500 && idx === 1 && flanks.length > 1) {
          const far = objectives[flanks[1]];
          goal = [far.x, far.y]; goalField = fields[flanks[1]]; holdPoint = true;
        } else if (quiet && centreMine && tick > 2200 && idx === 0) {
          goal = [enemySpawn[0], enemySpawn[1]]; holdPoint = false;
        } else {
          goal = ringPoint(7.5, idx === 0 ? -16 : 16);
          goalField = fields[centreObj]; holdPoint = true;
        }
        facePoint = nearestFoe ? [nearestFoe.x, nearestFoe.y] : [enemySpawn[0], enemySpawn[1]];
        // range control vs a live target: back off if brawler gets close,
        // close in if target is at extreme range and not scoring on us
        if (tgt && !needContest) {
          if (tgtD < 11 * FP && (tgt.kind === "mbt" || tgt.kind === "apc")) {
            reverse = true; facePoint = [tgt.x, tgt.y];
          } else if (tgtD > 27 * FP && centreDist < 16 * FP) {
            goal = [tgt.x, tgt.y]; holdPoint = false; goalField = null;
          }
        }
      }

      if (dry && (u.kind === "mbt" || u.kind === "artillery" || u.kind === "missile")) {
        // a dry gun still contests objectives; only go home if centre is ours
        if (centreMine && !nearestFoe) { goal = spawn; goalField = spawnField; holdPoint = true; reverse = false; }
      }

      if (goal && holdPoint && !spec.air) goal = snapGoal(goal[0], goal[1]);

      // ---- movement ----
      const distGoal = goal ? dist(u.x, u.y, goal[0], goal[1]) : 0;
      const atGoal = holdPoint && distGoal < 1.6 * FP;
      const wantShoot = tgt && hasAmmo && gunRange && tgtD <= gunRange &&
        (u.reload <= 14 || u.kind === "scout" || u.kind === "apc");
      let braking = false;

      if (o.canMove && tick >= st.revUntil) {
        if (reverse && tgt) {
          // reverse away, hull front (armor 20) stays toward the threat
          const want = angleTo(u.x, u.y, tgt.x, tgt.y);
          const d = angDiff(u.heading, want);
          order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
          order.throttle = Math.abs(d) > 700 ? 0 : -FP;
        } else if (atGoal || !goal) {
          // parked: face the threat, no throttle
          if (facePoint && !spec.air) {
            const want = angleTo(u.x, u.y, facePoint[0], facePoint[1]);
            const d = angDiff(u.heading, want);
            if (Math.abs(d) > 90 && !(wantShoot && u.reload === 0)) {
              order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
            }
          }
          order.throttle = 0;
        } else if (wantShoot && u.kind === "mbt" && tgtD < 28 * FP && losClear(u, tgt.x, tgt.y, o.smokes)) {
          // stop-and-shoot: brake to zero dispersion, face target
          braking = true;
          order.throttle = 0;
          const want = angleTo(u.x, u.y, tgt.x, tgt.y);
          const d = angDiff(u.heading, want);
          if (Math.abs(d) > 160 && u.reload > 6) {
            order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
          }
        } else {
          let want = null;
          if (goalField && distGoal > 7 * FP) want = fieldHeading(u, goalField);
          if (want === null) want = angleTo(u.x, u.y, goal[0], goal[1]);
          // separation: do not pile into a friendly hull
          for (const f of alive) {
            if (f.id === u.id || spec.air) continue;
            const fd = dist(u.x, u.y, f.x, f.y);
            if (fd < 2.6 * FP && fd > 0) {
              const away = angleTo(f.x, f.y, u.x, u.y);
              want = (want + Math.round(angDiff(want, away) * 0.45)) & (FULL - 1);
            }
          }
          // obstacle fan-out
          const offsets = [0, 256, -256, 512, -512, 853, -853, 1280, -1280];
          let ok = spec.air === true;
          if (!ok) {
            for (const off of offsets) {
              const a = (want + off) & (FULL - 1);
              const rad = (a / FULL) * 2 * Math.PI;
              if (passableAt(u.x + Math.cos(rad) * FP * 1.4, u.y + Math.sin(rad) * FP * 1.4)) { want = a; ok = true; break; }
            }
            if (!ok) want = (want + 2048) & (FULL - 1);
          }
          const d = angDiff(u.heading, want);
          order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
          const slowNear = holdPoint && distGoal < 5 * FP;
          order.throttle = Math.abs(d) > 640 ? Math.round(FP * 0.25)
            : slowNear ? Math.round(FP * clamp(distGoal / (5 * FP), 0.25, 1))
            : FP;
        }
        if (u.blocked && !spec.air) {
          st.stuck++;
          if (st.stuck >= 3) {
            st.revUntil = tick + 14;
            st.revSteer = (u.id + (tick >> 4)) & 1 ? FP : -FP;
            st.stuck = 0;
          }
        } else st.stuck = 0;
      }
      if (o.canMove && tick < st.revUntil && !spec.air) {
        order.throttle = -Math.round(FP * 0.8);
        order.steer = st.revSteer;
      }
      if (!o.canMove) { delete order.throttle; delete order.steer; }

      // ---- weapons ----
      if (u.kind === "missile" && hasAmmo) {
        // lock the best visible target every tick, fire when locked
        let lockTgt = null, ls = -Infinity;
        for (const c of o.contacts) {
          const d = dist(u.x, u.y, c.x, c.y);
          if (d < spec.gun.minRange || d > spec.gun.maxRange) continue;
          const s = targetScore(u, c, tick) + (focus && c.id === focus.id ? 14 : 0);
          if (s > ls) { ls = s; lockTgt = c; }
        }
        if (lockTgt) {
          order.target = lockTgt.id;
          order.aimAt = [lockTgt.x, lockTgt.y];
          if (u.lockTicks >= spec.gun.lockTicks && u.reload === 0) order.fire = true;
        }
      } else if (u.kind === "artillery" && hasAmmo && u.reload === 0) {
        // shell clusters and parked objective holders; lead by flight time
        let best = null, bs = -Infinity;
        for (const c of o.contacts) {
          const d = dist(u.x, u.y, c.x, c.y);
          if (d < spec.gun.minRange || d > spec.gun.maxRange) continue;
          let s = targetScore(u, c, tick);
          for (const c2 of o.contacts) {
            if (c2.id !== c.id && dist(c.x, c.y, c2.x, c2.y) < 3 * FP) s += 22;
          }
          if (c.speed < FP * 0.02) s += 16;
          if (s > bs) { bs = s; best = c; }
        }
        if (best) {
          const d = dist(u.x, u.y, best.x, best.y);
          const flight = 40 + Math.round((d / FP) * 1.0);
          const rad = (best.heading / FULL) * 2 * Math.PI;
          const px = clamp(Math.round(best.x + Math.cos(rad) * best.speed * flight), FP, (W - 1) * FP);
          const py = clamp(Math.round(best.y + Math.sin(rad) * best.speed * flight), FP, (H - 1) * FP);
          // do not splash our own contesting hulls
          const friendlyNear = alive.some(f => dist(f.x, f.y, px, py) < 3.4 * FP);
          if (!friendlyNear) order.fire = [px, py];
        }
      } else if (tgt && hasAmmo && spec.gun && spec.gun.mode === "direct") {
        const flight = tgtD / Math.max(1, spec.gun.shellSpeed);
        const rad = (tgt.heading / FULL) * 2 * Math.PI;
        const leadX = tgt.x + Math.cos(rad) * tgt.speed * flight;
        const leadY = tgt.y + Math.sin(rad) * tgt.speed * flight;
        order.aimAt = [Math.round(leadX), Math.round(leadY)];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, leadX, leadY))) <= spec.gun.aimTolerance;
        // expected dispersion miss at this range and speed
        const speedFrac = Math.abs(u.speed) / Math.max(1, spec.maxSpeed);
        const steerFrac = order.steer ? Math.abs(order.steer) / FP / 2 : 0;
        const spread = (spec.gun.moveDispersion || 0) * Math.max(speedFrac, steerFrac);
        const missTiles = Math.tan((spread / FULL) * 2 * Math.PI) * (tgtD / FP);
        const tgtRadius = (rules.units[tgt.kind]?.radius || FP * 0.55) / FP;
        let laneClear = true;
        for (const f of alive) {
          if (f.id === u.id || rules.units[f.kind].air) continue;
          if (segDist(f.x, f.y, u.x, u.y, leadX, leadY) < (rules.units[f.kind].radius || FP * 0.55) + FP * 0.35) { laneClear = false; break; }
        }
        if (u.reload === 0 && aimed && laneClear && tgtD <= gunRange &&
            missTiles < tgtRadius * 1.15 && losClear(u, leadX, leadY, o.smokes)) {
          order.fire = true;
          // zero the steer on the firing tick: steering alone spreads the shot
          if (order.steer) order.steer = 0;
        }
      } else if (nearestFoe && spec.secondary && u.reload2 === 0 && hasAmmo) {
        // engineer / artillery MG, fires along hull
        if (nearestD <= spec.secondary.maxRange) {
          const want = angleTo(u.x, u.y, nearestFoe.x, nearestFoe.y);
          if (Math.abs(angDiff(u.heading, want)) <= spec.secondary.aimTolerance) order.fire = true;
        }
      }

      // ---- engineer abilities ----
      if (u.kind === "engineer" && o.canMove) {
        if (u.charges && u.charges.mine > 0 && centreDist < 7 * FP && tick - st.lastMine > 160) {
          order.ability = "mine";
          st.lastMine = tick;
        } else if (u.charges && u.charges.smoke > 0 && nearestFoe && nearestD < 18 * FP &&
                   (u.hp < 42 || tick - st.lastSmoke > 700) && tick - st.lastSmoke > 320) {
          order.ability = "smoke";
          st.lastSmoke = tick;
        }
      }

      orders.push(order);
    }
    return { units: orders };
  },
};
