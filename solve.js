// Fast drop-in for makefun-diff 1.0.0.
//
// Same output as makefun-diff's diffPatch, computed with an exact Myers
// greedy search (same tie-break: deletion wins ties, no edge pruning,
// snakes follow every run of equal lines). Speed comes from:
//  - lines are interned to small integers once (split + Map), so the
//    search compares ints, never strings;
//  - the search runs on flat Int32Arrays with no per-step allocation;
//  - V for every d is kept in one triangular flat array so the edit
//    script is rebuilt by backtracking, with no linked-list history;
//  - the patch is built from the runs with plain string slices, only
//    for lines that actually appear in the output.
//
// run(input) takes { old, new } and returns the patch string.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const CONTEXT = 3;

// Reused scratch: V buffer (triangular, index(d,k) = d*d + (k+d)/2)
// and a runs buffer. Grown as needed; reused across calls.
let vCapD = 1024; // vBuf holds (vCapD+1)^2 entries
let vBuf = new Int32Array((vCapD + 1) * (vCapD + 1));

function ensureV(d) {
  if (d <= vCapD) return;
  let nd = vCapD;
  while (nd < d) nd *= 2;
  const nb = new Int32Array((nd + 1) * (nd + 1));
  // keep every V row already written: the triangular layout is
  // cap-independent, so the old prefix copies over verbatim
  nb.set(vBuf.subarray(0, (vCapD + 1) * (vCapD + 1)));
  vBuf = nb;
  vCapD = nd;
}

// Intern the lines of a text.
// Returns { ids: Int32Array, parts: string[], hasNL: Uint8Array, n: number }
// ids[i] identifies line i (content + whether it ends with '\n').
// parts are the split pieces (without '\n'); a line's text is parts[i].
function intern(text, map) {
  const parts = text.split('\n');
  let n;
  let endsNL;
  if (text === '') {
    n = 0;
    endsNL = false;
  } else if (text.endsWith('\n')) {
    n = parts.length - 1;
    endsNL = true;
  } else {
    n = parts.length;
    endsNL = false;
  }
  const ids = new Int32Array(n);
  const hasNL = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const nl = endsNL || i < n - 1;
    hasNL[i] = nl ? 1 : 0;
    const p = parts[i];
    let pid = map.get(p);
    if (pid === undefined) {
      pid = map.size;
      map.set(p, pid);
    }
    ids[i] = (pid << 1) | (nl ? 0 : 1);
  }
  return { ids, parts, hasNL, n };
}

// Myers forward search on the middle slices a[a0..a1), b[b0..b1).
// Returns { D, kf } and leaves V[0..D] in vBuf.
function myers(a, a0, a1, b, b0, b1) {
  const N = a1 - a0;
  const M = b1 - b0;
  if (N === 0 && M === 0) return { D: 0, kf: 0 };
  // d = 0: snake from (0,0)
  let x = 0;
  while (x < N && x < M && a[a0 + x] === b[b0 + x]) x++;
  ensureV(0);
  vBuf[0] = x;
  if (x >= N && x >= M) return { D: 0, kf: 0 };
  for (let d = 1; ; d++) {
    if (d > vCapD) ensureV(d);
    const V = vBuf; // re-read: ensureV may have replaced the buffer
    const base = d * d;
    const prevBase = (d - 1) * (d - 1);
    // k = -d, -d+2, ..., d ; j = (k+d)/2 in 0..d
    // vUp of step j is Vprev[j]; it is vDown of step j+1, so carry it.
    let vUp = V[prevBase]; // V[d-1][k+1] for j = 0 (k = -d)
    let vUpPrev = -1;
    for (let j = 0; j <= d; j++) {
      const k = -d + (j << 1);
      const vDown = j >= 1 ? vUpPrev : -1; // V[d-1][k-1]
      const canDel = vDown >= 0 && vDown < N;
      const canIns = vUp >= 0 && vUp - (k + 1) < M;
      const vUpNext = j + 1 < d ? V[prevBase + j + 1] : -1; // V[d-1][k+1] of step j+1; -1 past the row's end
      if (!canDel && !canIns) {
        V[base + j] = -1;
        vUpPrev = vUp;
        vUp = vUpNext;
        continue;
      }
      const xDel = canDel ? vDown + 1 : -2;
      const xIns = canIns ? vUp : -2;
      let nx = xDel >= xIns ? xDel : xIns;
      let ai = a0 + nx;
      let bi = b0 + nx - k;
      while (ai < a1 && bi < b1 && a[ai] === b[bi]) {
        ai++;
        bi++;
      }
      nx = ai - a0;
      V[base + j] = nx;
      if (nx >= N && bi >= b1) return { D: d, kf: k };
      vUpPrev = vUp;
      vUp = vUpNext;
    }
  }
}

// Backtrack the runs of the middle slice from V. Returns an array of
// [kind, count] in order, kinds KEEP/DELETE/INSERT.
function backtrack(a, a0, a1, b, b0, b1, D, kf) {
  const N = a1 - a0;
  const M = b1 - b0;
  const rev = []; // reversed ops: [kind, count] per step, newest first
  let k = kf;
  // x,y = end point after the snake of step D (or of step 0 when D==0)
  let x = vBuf[D * D + ((k + D) >> 1)];
  for (let d = D; d >= 1; d--) {
    const j = (k + d) >> 1;
    const prevBase = (d - 1) * (d - 1);
    const vDown = j >= 1 ? vBuf[prevBase + j - 1] : -1;
    const vUp = j < d ? vBuf[prevBase + j] : -1;
    const canDel = vDown >= 0 && vDown < N;
    const canIns = vUp >= 0 && vUp - (k + 1) < M;
    const xDel = canDel ? vDown + 1 : -2;
    const xIns = canIns ? vUp : -2;
    let xEdit;
    let kind;
    let kPrev;
    if (xDel >= xIns) {
      xEdit = xDel;
      kind = DELETE;
      kPrev = k - 1;
    } else {
      xEdit = xIns;
      kind = INSERT;
      kPrev = k + 1;
    }
    const snake = x - xEdit;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([kind, 1]);
    // move to the point before the edit
    x = kind === DELETE ? vDown : vUp;
    k = kPrev;
  }
  if (x > 0) rev.push([KEEP, x]);
  // reverse + coalesce
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const [kind, count] = rev[i];
    const last = runs.length ? runs[runs.length - 1] : null;
    if (last && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

function written(op, content, hasNL) {
  return hasNL ? op + content + '\n' : op + content + '\n%\n';
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const A = intern(input.old, map);
  const B = intern(input.new, map);
  const a = A.ids;
  const b = B.ids;
  const n = A.n;
  const m = B.n;

  // common prefix, then common suffix of what is left
  let prefix = 0;
  const pLim = n < m ? n : m;
  while (prefix < pLim && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  const sLimN = n - prefix;
  const sLimM = m - prefix;
  const sLim = sLimN < sLimM ? sLimN : sLimM;
  while (suffix < sLim && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const a0 = prefix;
  const a1 = n - suffix;
  const b0 = prefix;
  const b1 = m - suffix;

  let midRuns;
  if (a1 <= a0 && b1 <= b0) {
    midRuns = [];
  } else {
    const { D, kf } = myers(a, a0, a1, b, b0, b1);
    midRuns = D === 0 ? [[KEEP, a1 - a0]] : backtrack(a, a0, a1, b, b0, b1, D, kf);
  }

  // full runs over the whole texts
  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs.length ? runs[runs.length - 1] : null;
    if (last && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  };
  pushRun(KEEP, prefix);
  for (const [kind, count] of midRuns) pushRun(kind, count);
  pushRun(KEEP, suffix);

  // change runs
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes.length ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // hunks: change runs at most 2*CONTEXT kept lines apart share one
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length ? hunks[hunks.length - 1] : undefined;
    const prev = h ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', A.parts[at], A.hasNL[at] === 1));
      for (let i = 0; i < c.dels; i++) out.push(written('-', A.parts[c.o + i], A.hasNL[c.o + i] === 1));
      for (let i = 0; i < c.ins; i++) out.push(written('+', B.parts[c.p + i], B.hasNL[c.p + i] === 1));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', A.parts[at], A.hasNL[at] === 1));
  }
  return out.join('');
}
