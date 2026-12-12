// ─── VIDEO REFERENCE: FRAME READER (prototype) ───────────────────────────────
// Reads the F1 26 cockpit HUD off the frames of a hot-lap video and returns one
// reading per sampled frame: speed, gear, battery %, the lap clock, the MFD's
// ERS Deploy mode, whether the battery dial is lit for Boost, and which sector
// bars are lit.
// scripts/build-video-ref.mjs turns those readings into a reference trace.
//
// It is a plain script, not a module, because it runs IN the page that is playing
// the video — evaluated in the DevTools console or through an automation hook —
// and reads the <video> element through a canvas. Nothing is downloaded: it sees
// the frames the page is already decoding. That only works where the frames are
// readable (an MSE stream is; a DRM one would come back blank).
//
// Usage, in the page:
//   VideoRef.train(t, { speed: "150", gear: "3", batt: "74%", clock: "14749", mode: "None" })
//     …a handful of labelled frames, so every digit has been seen at least once
//   await VideoRef.run(fromSec, toSec, stepSec)   → readings
//
// OCR is template matching, which is enough because a game HUD is one font at a
// fixed size: each glyph is cut out as a connected blob of ink, rasterised to a
// small grid inside its own bounding box (so a few pixels of camera shake or
// zoom do not matter) and compared with the average of the labelled examples.
// A field whose glyphs are not all a confident match reads as null rather than
// as a guess — the build step fills short gaps and a wrong digit is far harder
// to undo than a missing one (a gear change blends two digits into one blob for
// a frame; that blob matches nothing and is dropped).
//
// LAYOUT is F1 26's cockpit camera at 1920×1080, measured off HYMO Academy's
// Silverstone guide. The wheel display moves a few pixels with the camera but
// never rotates, so each box is the display's position plus a margin and the
// glyphs are found by their ink inside it. Another HUD (T-cam, chase cam, a
// streamer's overlay) needs its own boxes.

(() => {
  const FW = 1920, FH = 1080;

  // ── Ink predicates ────────────────────────────────────────────────────────
  const white = (th) => (r, g, b) => r > th && g > th && b > th;
  const dark  = (th) => (r, g, b) => r + g + b < th;

  const LAYOUT = {
    speed: { box: [1040, 912, 110, 52], ink: white(165) },
    gear:  { box: [915, 912, 85, 82], ink: white(165) },
    // Its ink depends on the dial's fill (battMask). Cyan text over a moving
    // background matches less closely than white on the black display does.
    batt:  { box: [772, 920, 112, 42], maxD: 0.11 },
    // Thin 10-pixel digits: a bright threshold breaks their strokes apart. Its "."
    // and ":" are too small to count as ink, which leaves a digit-wide hole in the
    // number — so no gap ends the text here (see glyphs()).
    // Small, so its glyphs never match as closely as the big digits do — but the
    // right one still wins by a wide margin, which is what the margin test is for.
    clock: { box: [1795, 20, 115, 28], ink: white(120), gap: Infinity, maxD: 0.12 },
    // Thin grey text on the selected row's white bar: anything clearly darker than
    // the bar. A stricter threshold kept only scattered pixels of each letter.
    // Start the box to the RIGHT of the row's "‹›" arrows: where they sit close
    // to the word they join it on some frames and not others, the word's width
    // jumps, and no template matches either version.
    mode:  { box: [1725, 998, 150, 36], ink: dark(520), word: true },
    sectors: [[1690, 8], [1775, 8], [1860, 8]],
    // A sector bar is lit when the pixel is a saturated colour (max, min channel).
    sectorLit: (mx, mn) => mx > 120 && mx - mn > 80,
  };
  // The wheel display is the game's, but the timing box and the MFD sit where
  // the player's HUD settings put them, so a different recording may need
  // those boxes moved (VideoRef.LAYOUT is live — set them before training).
  // HYMO Academy's Japan guide (youtu.be/7P2_skUu1MI), measured off its frames:
  //   clock   [1775, 292, 133, 26]      sectors [[1690, 266], [1775, 266], [1860, 266]]
  //   mode    [1783, 1036, 125, 22]     (arrows end at x 1779, the word starts at 1787)
  // GO Setups' Melbourne guide (youtu.be/endFKsS-bZc) has the game's larger
  // timing box: the running lap time sits right-aligned on its first row, and
  // the sector bars light PURPLE, as dim as (79, 16, 91) on a dark frame:
  //   clock   [1725, 80, 135, 26]       sectors [[1600, 62], [1730, 62], [1860, 62]]
  //   mode    [1725, 1003, 130, 26]     sectorLit (mx, mn) => mx > 70 && mx - mn > 50

  const cyan  = (r, g, b) => b > 150 && g > 110 && r < 110 && b - r > 80;
  // The battery dial fills cyan while Boost is deployed, and its digits turn
  // dark: same glyph shapes, inverted ink. Over the whole Silverstone lap the
  // fill was on for exactly the frames whose MFD read Boost, so the build step
  // uses it as the mode where the MFD text could not be read. It is NOT the
  // game's Overtake flag, which the recorded demo race shows on in every mode.
  const CYAN_FILL = 0.35;

  // ── Frame capture ─────────────────────────────────────────────────────────
  const canvas = document.createElement("canvas");
  canvas.width = FW; canvas.height = FH;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const video = () => document.querySelector("video");

  // The frame is drawable as soon as "seeked" fires. No timer: a page that is
  // not on screen has its timers throttled to one a second, which turned a
  // 0.15 s seek into a 1 s one.
  function seek(t) {
    const v = video();
    return new Promise((res) => {
      const done = () => { v.removeEventListener("seeked", done); res(); };
      v.addEventListener("seeked", done);
      v.currentTime = t;
    });
  }
  async function frameAt(t) {
    await seek(t);
    ctx.drawImage(video(), 0, 0, FW, FH);
    return ctx.getImageData(0, 0, FW, FH);
  }

  // ── Segmentation ──────────────────────────────────────────────────────────
  // The wheel display is part of the 3D scene, so the game's exposure dims it
  // in shade: on GO Setups' Melbourne lap its digits peak at ~150 under the trees
  // where the open track shows 240, and a fixed threshold then reads nothing.
  // So each box is scaled until its brightest 2% of pixels sit at NORM_TOP
  // before any ink test. A box that is that bright already is left alone, which
  // keeps the frames these thresholds were tuned on exactly as they were.
  const NORM_TOP = 235, NORM_MAX_GAIN = 2.5;
  function gainOf(img, [x0, y0, w, h]) {
    const d = img.data, hist = new Uint32Array(256);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = ((y0 + y) * FW + x0 + x) * 4;
      hist[Math.max(d[i], d[i + 1], d[i + 2])]++;
    }
    let k = 255, seen = 0;
    while (k > 0 && seen + hist[k] < 0.02 * w * h) seen += hist[k--];
    return Math.min(NORM_MAX_GAIN, Math.max(1, NORM_TOP / Math.max(1, k)));
  }
  function mask(img, box, pred) {
    const [x0, y0, w, h] = box, g = gainOf(img, box);
    const m = new Uint8Array(w * h), d = img.data;
    let n = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = ((y0 + y) * FW + x0 + x) * 4;
      if (pred(d[i] * g, d[i + 1] * g, d[i + 2] * g)) { m[y * w + x] = 1; n++; }
    }
    return { m, w, h, frac: n / (w * h) };
  }

  // 8-connected blobs, each with its bounding box and pixel count.
  function components({ m, w, h }) {
    const lab = new Int32Array(w * h), out = [], st = [];
    for (let s = 0; s < w * h; s++) {
      if (!m[s] || lab[s]) continue;
      const id = out.length + 1, c = { x0: w, y0: h, x1: -1, y1: -1, n: 0 };
      lab[s] = id; st.push(s);
      while (st.length) {
        const p = st.pop(), x = p % w, y = (p - x) / w;
        c.n++;
        if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x;
        if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const q = yy * w + xx;
          if (m[q] && !lab[q]) { lab[q] = id; st.push(q); }
        }
      }
      out.push(c);
    }
    return out;
  }

  // The glyphs of one line of text, left to right. Blobs touching the box's sides
  // are dial rings and panel edges, not text. The line is the band of the HEAVIEST
  // blob (most ink) — not the tallest, because a sliver of the battery dial's ring
  // can be taller than a digit, and anchoring on it dropped half the number — and
  // only blobs centred in that band belong to the line (a label above or below
  // the number does not). Pieces of one glyph overlap in x (a digit split by
  // compression), so they are merged BEFORE the height test; what is still short
  // after merging is punctuation (the clock's ":" and "."). Text is tightly
  // spaced, so a blob separated from it by a wide gap is something else — with
  // the dial lit, a dark sliver of its ring sits ~14 px right of the "%" — and
  // only the run of blobs around the heaviest one is kept. `gap` is in units of
  // the text's height.
  function glyphs(mk, minH = 0.6, gap = 0.5) {
    const cs = components(mk).filter((c) => c.n >= 6 && c.x0 > 0 && c.x1 < mk.w - 1);
    if (!cs.length) return [];
    const ref = cs.reduce((a, c) => (c.n > a.n ? c : a));
    const th = ref.y1 - ref.y0 + 1, mid = (ref.y0 + ref.y1) / 2;
    const line = cs.filter((c) => Math.abs((c.y0 + c.y1) / 2 - mid) < 0.5 * th).sort((a, b) => a.x0 - b.x0);
    const out = [];
    for (const c of line) {
      const last = out[out.length - 1];
      const overlap = last ? Math.min(last.x1, c.x1) - Math.max(last.x0, c.x0) + 1 : -1;
      if (last && overlap >= 0.3 * Math.min(last.x1 - last.x0 + 1, c.x1 - c.x0 + 1)) {
        last.x0 = Math.min(last.x0, c.x0); last.x1 = Math.max(last.x1, c.x1);
        last.y0 = Math.min(last.y0, c.y0); last.y1 = Math.max(last.y1, c.y1); last.n += c.n;
      } else out.push({ ...c });
    }
    const at = out.findIndex((c) => c.x0 <= ref.x0 && c.x1 >= ref.x1);
    let lo = at, hi = at;
    while (lo > 0 && out[lo].x0 - out[lo - 1].x1 <= gap * th) lo--;
    while (hi < out.length - 1 && out[hi + 1].x0 - out[hi].x1 <= gap * th) hi++;
    return out.slice(lo, hi + 1).filter((c) => c.y1 - c.y0 + 1 >= minH * th);
  }

  // Two digits that touch come out as one blob ("40" at 40% battery). No digit is
  // wider than it is tall, so a blob that is gets cut at its thinnest column in
  // the middle half — where the two glyphs meet.
  function splitWide(mk, cs) {
    const out = [];
    for (const c of cs) {
      const w = c.x1 - c.x0 + 1, h = c.y1 - c.y0 + 1;
      if (w <= 1.05 * h) { out.push(c); continue; }
      let best = -1, bestInk = Infinity;
      for (let x = c.x0 + Math.floor(0.25 * w); x <= c.x0 + Math.ceil(0.75 * w); x++) {
        let ink = 0;
        for (let y = c.y0; y <= c.y1; y++) ink += mk.m[y * mk.w + x];
        if (ink < bestInk) { bestInk = ink; best = x; }
      }
      out.push({ ...c, x1: best - 1 }, { ...c, x0: best + 1 });
    }
    return out;
  }

  // Coverage of the mask over a gw×gh grid laid on the glyph's own bounding box,
  // supersampled so a 4-pixel-wide "1" rasterises the same as a 5-pixel one.
  function raster(mk, c, gw, gh) {
    const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1, v = new Float32Array(gw * gh), S = 3;
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      let s = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const x = Math.min(bw - 1, Math.floor(((gx + (sx + 0.5) / S) * bw) / gw));
        const y = Math.min(bh - 1, Math.floor(((gy + (sy + 0.5) / S) * bh) / gh));
        s += mk.m[(c.y0 + y) * mk.w + c.x0 + x];
      }
      v[gy * gw + gx] = s / (S * S);
    }
    return { v, aspect: bw / bh };
  }

  // ── Templates ─────────────────────────────────────────────────────────────
  const GRID = { glyph: [8, 12], word: [24, 8] };
  const tpl = {}; // field → char → { sum: Float32Array, logAspect, n }

  function addTemplate(field, ch, g) {
    const set = (tpl[field] ||= {});
    const t = (set[ch] ||= { sum: new Float32Array(g.v.length), logAspect: 0, n: 0 });
    for (let i = 0; i < g.v.length; i++) t.sum[i] += g.v[i];
    t.logAspect += Math.log(g.aspect); t.n++;
  }

  function match(field, g) {
    let best = null, bestD = Infinity, second = Infinity;
    for (const [ch, t] of Object.entries(tpl[field] || {})) {
      let d = 0;
      for (let i = 0; i < g.v.length; i++) { const e = g.v[i] - t.sum[i] / t.n; d += e * e; }
      d = d / g.v.length + 0.25 * Math.abs(Math.log(g.aspect) - t.logAspect / t.n);
      if (d < bestD) { second = bestD; bestD = d; best = ch; } else if (d < second) second = d;
    }
    return { ch: best, d: bestD, margin: second - bestD };
  }

  // ── Fields ────────────────────────────────────────────────────────────────
  function battMask(img) {
    const box = LAYOUT.batt.box;
    const fill = mask(img, box, cyan).frac > CYAN_FILL;
    return { mk: mask(img, box, fill ? dark(330) : cyan), boostDial: fill ? 1 : 0 };
  }

  // The rasterised glyphs (or the one word) a field shows in this frame.
  function fieldGlyphs(img, field) {
    if (field === "batt") {
      const { mk } = battMask(img);
      return { gs: splitWide(mk, glyphs(mk)).map((c) => raster(mk, c, ...GRID.glyph)) };
    }
    const { box, ink, word, gap } = LAYOUT[field];
    const mk = mask(img, box, ink);
    if (!word) return { gs: splitWide(mk, glyphs(mk, 0.6, gap)).map((c) => raster(mk, c, ...GRID.glyph)) };
    const cs = glyphs(mk, 0.4);
    if (!cs.length) return { gs: [] };
    const all = cs.reduce((a, c) => ({ x0: Math.min(a.x0, c.x0), y0: Math.min(a.y0, c.y0),
      x1: Math.max(a.x1, c.x1), y1: Math.max(a.y1, c.y1), n: a.n + c.n }));
    return { gs: [raster(mk, all, ...GRID.word)] };
  }

  // Acceptance: the best template must be close AND clearly better than the
  // runner-up. Tuned on the training frames; a field can loosen `maxD`.
  const MAX_D = 0.07, MIN_MARGIN = 0.01;

  function readText(img, field) {
    const { gs } = fieldGlyphs(img, field);
    if (!gs.length) return null;
    const maxD = LAYOUT[field]?.maxD ?? MAX_D;
    let s = "";
    for (const g of gs) {
      const m = match(field, g);
      if (!m.ch || m.d > maxD || m.margin < MIN_MARGIN) return null;
      s += m.ch;
    }
    return s;
  }

  const num = (s, lo, hi) => {
    if (s == null || !/^\d+$/.test(s)) return null;
    const n = +s;
    return n >= lo && n <= hi ? n : null;
  };
  // The clock's ":" and "." are too small to survive the glyph filter, so it
  // reads as bare digits: the last three are milliseconds, the two before them
  // seconds, anything before that minutes ("125739" → 1:25.739, "2733" → 2.733).
  function clockSec(s) {
    if (s == null || !/^\d{4,7}$/.test(s)) return null;
    const ms = +s.slice(-3), rest = s.slice(0, -3);
    const sec = +rest.slice(-2), min = rest.length > 2 ? +rest.slice(0, -2) : 0;
    if (rest.length > 2 && sec > 59) return null;
    return min * 60 + sec + ms / 1000;
  }

  function sectorsLit(img) {
    return LAYOUT.sectors.map(([x, y]) => {
      const i = (y * FW + x) * 4, d = img.data;
      const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
      return LAYOUT.sectorLit(mx, mn) ? 1 : 0;
    });
  }

  // ── Freezes ───────────────────────────────────────────────────────────────
  // Some guides FREEZE the picture while a caption is up (GO Setups' Melbourne
  // lap: ~1.1 s at a time, often twice per caption), so video time runs on while
  // lap time stands still. A frozen frame repeats the same pixels, where two
  // frames of a moving car 1/30 s apart differ by a wide margin (mean |Δ| 0-0.3
  // against 17-30 measured), so a freeze is found exactly. The test region is
  // the bottom of the picture: captions sit over the top and can animate over
  // a frozen frame.
  const STILL_BOX = [0, 600, 1920, 480], STILL_MAX = 3, FPS = 30;
  function signature(img) {
    const [x0, y0, w, h] = STILL_BOX, d = img.data, out = new Uint16Array((w >> 3) * (h >> 3));
    let k = 0;
    for (let y = y0; y < y0 + h; y += 8) for (let x = x0; x < x0 + w; x += 8) {
      const i = (y * FW + x) * 4;
      out[k++] = d[i] + d[i + 1] + d[i + 2];
    }
    return out;
  }
  function sigDiff(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
    return s / a.length;
  }

  function readFrame(img) {
    // The "%" is drawn as two halves that do not touch, so it reads as one or two
    // "%" glyphs depending on the frame's compression.
    const batt = readText(img, "batt");
    return {
      speed: num(readText(img, "speed"), 0, 400),
      gear: num(readText(img, "gear"), 1, 8),
      batt: batt && /%r?$/.test(batt) ? num(batt.replace(/(%r?)+$/, ""), 0, 100) : null,
      clock: clockSec(readText(img, "clock")),
      mode: readText(img, "mode"),
      boostDial: battMask(img).boostDial,
      sectors: sectorsLit(img),
    };
  }

  // ── Public API ────────────────────────────────────────────────────────────
  // Label one frame. A field is only learned when it splits into exactly as many
  // glyphs as its label has characters — a mismatch is reported, not learned. A
  // trailing "%" may take one glyph or two (see readFrame).
  async function train(t, labels) {
    const img = await frameAt(t), report = {};
    for (const [field, text] of Object.entries(labels)) {
      const { gs } = fieldGlyphs(img, field);
      let chars = LAYOUT[field]?.word ? [text] : [...text];
      // Two halves of a "%" are two different shapes, so they get two templates.
      if (chars.at(-1) === "%" && gs.length === chars.length + 1) chars = [...chars, "%r"];
      if (gs.length !== chars.length) { report[field] = `found ${gs.length} glyphs for "${text}"`; continue; }
      gs.forEach((g, i) => addTemplate(field, chars[i], g));
      report[field] = "ok";
    }
    return report;
  }

  // Readings from `from` to `to` seconds of video, every `step` seconds. Compact
  // rows: [videoT, speed, gear, batt, clock, mode, boostDial, sectorBits, still],
  // `still` being 1 when the picture is exactly the previous row's (a freeze).
  // Start `from` mid-frame (4.017, not 4.0, at 30 fps): a time on a frame
  // boundary can land on either frame. Run long clips in pieces, passing the
  // last row of one as `prev` to the next so its `still` is still measured.
  let lastSig = null;
  async function run(from, to, step = 0.2, prev = null) {
    const rows = [];
    let sig = prev ? lastSig : null;
    for (let k = 0; from + k * step <= to + 1e-9; k++) {
      const t = +(from + k * step).toFixed(3);
      const img = await frameAt(t);
      const r = readFrame(img), s = signature(img);
      const still = sig && sigDiff(sig, s) < STILL_MAX ? 1 : 0;
      sig = s;
      rows.push([t, r.speed, r.gear, r.batt, r.clock, r.mode, r.boostDial,
        r.sectors[0] | (r.sectors[1] << 1) | (r.sectors[2] << 2), still]);
    }
    lastSig = sig;
    return rows;
  }

  // Where the picture froze, from rows `run` returned: [start, end] video spans
  // during which lap time stood still — from the first REPEAT of the frozen
  // frame to the first new frame after it — found to the frame by stepping out
  // from the samples either side of each run of still rows.
  async function freezes(rows, fps = FPS) {
    const out = [], sigAt = async (t) => signature(await frameAt(t));
    for (let i = 1; i < rows.length; i++) {
      if (!rows[i][8]) continue;
      let j = i;
      while (j + 1 < rows.length && rows[j + 1][8]) j++;
      const held = await sigAt(rows[i][0]);
      let first = rows[i - 1][0];
      const floor = i >= 2 ? rows[i - 2][0] : 0;
      for (let t = first - 1 / fps; t > floor; t -= 1 / fps) {
        if (sigDiff(await sigAt(t), held) >= STILL_MAX) break;
        first = t;
      }
      let end = rows[j][0] + 1 / fps;
      const ceil = j + 1 < rows.length ? rows[j + 1][0] : video().duration;
      while (end < ceil && sigDiff(await sigAt(end), held) < STILL_MAX) end += 1 / fps;
      out.push([+(first + 1 / fps).toFixed(3), +Math.min(end, ceil).toFixed(3)]);
      i = j;
    }
    return out;
  }

  // Template quality: each field's characters and how many examples back them.
  const stats = () => Object.fromEntries(Object.entries(tpl).map(([f, s]) =>
    [f, Object.fromEntries(Object.entries(s).map(([ch, t]) => [ch, t.n]))]));

  window.VideoRef = { LAYOUT, train, run, freezes, readFrame, frameAt, stats,
    _debug: { tpl, mask, glyphs, fieldGlyphs, match, readText, gainOf, signature, sigDiff } };
})();
