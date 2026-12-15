// leo-vanguard controller for battle.training (Armor)
// Original controller by Leo (user's AI assistant), Muse Spark.
// Draft: MBT + APC + APC + scout (12 pts). APCs capture at 2x, MBT is the gun,
// scout takes a flank / spots. BFS distance fields per objective in hello(),
// gradient following in tick(), contact memory, focus fire on weakest visible
// target, lead shots, kite with scout, dodge incoming artillery.

const FP = 65536;
const FULL = 4096;
let rules, map, side, fields, objectives, enemySpawn, mySpawn;
let memory = {}; // contact id -> {x,y,heading,speed,kind,hpFrac,seen}

function dist(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return Math.sqrt(dx * dx + dy * dy); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
// BFS distance field (in tiles) from a tile, over passable ground
function fieldFrom(sx, sy) {
  const W = map.width, H = map.height;
  const d = new Int32Array(W * H).fill(-1);
  // find nearest passable start
  let start = -1;
  for (let r = 0; r < 12 && start < 0; r++)
    for (let dy = -r; dy <= r && start < 0; dy++)
      for (let dx = -r; dx <= r; dx++) {
        const x = sx + dx, y = sy + dy;
        if (passableTile(x, y)) { start = y * W + x; break; }
      }
  if (start < 0) return d;
  const q = new Int32Array(W * H); let qh = 0, qt = 0;
  q[qt++] = start; d[start] = 0;
  while (qh < qt) {
    const cur = q[qh++], cx = cur % W, cy = (cur / W) | 0, cd = d[cur] + 1;
    if (cx > 0 && d[cur - 1] < 0 && passableTile(cx - 1, cy)) { d[cur - 1] = cd; q[qt++] = cur - 1; }
    if (cx < W - 1 && d[cur + 1] < 0 && passableTile(cx + 1, cy)) { d[cur + 1] = cd; q[qt++] = cur + 1; }
    if (cy > 0 && d[cur - W] < 0 && passableTile(cx, cy - 1)) { d[cur - W] = cd; q[qt++] = cur - W; }
    if (cy < H - 1 && d[cur + W] < 0 && passableTile(cx, cy + 1)) { d[cur + W] = cd; q[qt++] = cur + W; }
  }
  return d;
}
// waypoint: neighbour tile with lowest field value, a few tiles ahead along gradient
function waypoint(field, x, y) {
  const W = map.width;
  let tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  let best = field[ty * W + tx];
  if (best <= 1) return null;
  let bx = tx, by = ty;
  for (let step = 0; step < 4; step++) {
    let improved = false;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = bx + dx, ny = by + dy;
      if (!passableTile(nx, ny)) continue;
      const v = field[ny * W + nx];
      if (v >= 0 && v < best) { best = v; bx = nx; by = ny; improved = true; }
    }
    if (!improved) break;
  }
  return [bx * FP + FP / 2, by * FP + FP / 2];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "apc", "apc", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    objectives = h.objectives || [];
    fields = objectives.map(o => fieldFrom(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    mySpawn = h.map.spawns[side];
    enemySpawn = h.map.spawns[1 - side];
    memory = {};
  },
  tick(o) {
    for (const c of o.contacts) memory[c.id] = { x: c.x, y: c.y, heading: c.heading, speed: c.speed, kind: c.kind, hpFrac: c.hpFrac, seen: o.tick };
    // objective ranking by weight
    const order = objectives.map((ob, i) => i).sort((a, b) => objectives[b].weight - objectives[a].weight);
    const alive = o.units.filter(u => u.alive);
    const units = [];
    let apcIdx = 0, mbtIdx = 0;
    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const ord = { id: u.id };
      // pick target: weakest visible within 1.15x range, else nearest visible
      let target = null, tScore = Infinity;
      for (const c of o.contacts) {
        if (c.kind === "drone" && spec.gun && spec.gun.antiAir === false) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        const inRange = spec.gun && d <= spec.gun.maxRange * 1.1;
        const s = (inRange ? 0 : 1e12) + c.hpFrac * 4 + d / FP;
        if (s < tScore) { tScore = s; target = c; }
      }
      const tDist = target ? dist(u.x, u.y, target.x, target.y) : Infinity;

      // assignment
      let oi = order[0];
      if (u.kind === "apc") { oi = order[Math.min(apcIdx, order.length - 1)]; apcIdx++; }
      else if (u.kind === "mbt") { oi = order[0]; mbtIdx++; }
      else if (u.kind === "scout") {
        // nearest flank (not the heaviest) or heaviest if only one
        oi = order.length > 1 ? order[order.length - 1] : order[0];
        let bd = Infinity;
        for (const i of order.slice(1)) { const d = dist(u.x, u.y, objectives[i].x, objectives[i].y); if (d < bd) { bd = d; oi = i; } }
      }
      const ob = objectives[oi];
      const obState = o.objectives[oi];
      const atObjective = ob && dist(u.x, u.y, ob.x, ob.y) <= ob.radius * 0.75;

      // decide movement goal
      let goal = null, hold = false;
      // dodge artillery
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < 4.5 * FP) { dodge = inc; break; }
      }
      if (dodge) {
        const a = angleTo(dodge.x, dodge.y, u.x, u.y);
        const rad = (a / FULL) * 2 * Math.PI;
        goal = [u.x + Math.cos(rad) * 6 * FP, u.y + Math.sin(rad) * 6 * FP];
      } else if (u.kind === "scout" && target && tDist < 13 * FP) {
        // kite away from target, towards own objective side
        const a = angleTo(target.x, target.y, u.x, u.y);
        const rad = (a / FULL) * 2 * Math.PI;
        goal = [u.x + Math.cos(rad) * 8 * FP, u.y + Math.sin(rad) * 8 * FP];
      } else if (target && spec.gun && tDist <= spec.gun.maxRange * 0.92 && u.kind !== "scout") {
        hold = true; // stand and shoot (no move dispersion)
        // but if objective not held by us and we are far from it, keep going unless enemy very close
        if (!atObjective && obState && obState.owner !== side && tDist > 16 * FP) hold = false;
      }
      if (!goal && !hold && ob) {
        if (atObjective && obState && obState.owner === side) hold = true;
        else goal = waypoint(fields[oi], u.x, u.y) || [ob.x, ob.y];
      }
      // late game: if we lead big, hold; if behind, push heaviest
      if (goal && o.canMove) {
        let want = angleTo(u.x, u.y, goal[0], goal[1]);
        const offsets = [0, 256, -256, 512, -512, 768, -768, 1024, -1024];
        for (const off of offsets) {
          const a = (want + off) & (FULL - 1);
          const rad = (a / FULL) * 2 * Math.PI;
          if (passableTile(Math.floor((u.x + Math.cos(rad) * FP * 1.6) / FP), Math.floor((u.y + Math.sin(rad) * FP * 1.6) / FP))) { want = a; break; }
        }
        const d = angDiff(u.heading, want);
        ord.steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
        ord.throttle = Math.abs(d) > 640 ? Math.round(FP * 0.25) : FP;
        if (u.blocked) { ord.throttle = -FP; ord.steer = (u.id % 2 ? FP : -FP); }
      } else {
        ord.throttle = 0;
        // face enemy spawn / target while holding
        if (!target) ord.steer = Math.max(-FP, Math.min(FP, Math.round((angDiff(u.heading, angleTo(u.x, u.y, enemySpawn[0] * FP, enemySpawn[1] * FP)) / Math.max(1, spec.turnRate)) * FP)));
      }
      // weapons with lead
      if (target && spec.gun && spec.gun.mode === "direct") {
        const shellSpeed = spec.gun.shellSpeed || (2.5 * FP);
        const travel = tDist / shellSpeed; // ticks
        const trad = (target.heading / FULL) * 2 * Math.PI;
        const lx = target.x + Math.cos(trad) * target.speed * travel;
        const ly = target.y + Math.sin(trad) * target.speed * travel;
        ord.aimAt = [Math.round(lx), Math.round(ly)];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, lx, ly))) <= spec.gun.aimTolerance;
        if (u.reload === 0 && aimed && tDist <= spec.gun.maxRange) ord.fire = true;
      } else if (target && spec.secondary && u.reload2 === 0 && tDist <= spec.secondary.maxRange) {
        ord.fire = true;
      }
      units.push(ord);
    }
    return { units };
  },
};
