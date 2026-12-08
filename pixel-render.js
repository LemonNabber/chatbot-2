// ============================================================
// pixel-render.js
// Pixel-art look for a web page, drawn as pixels rather than filtered afterwards.
// Replaces pixel-filter.js (kept in the repo as a record of the earlier approach).
//
// Idea (after github.com/KodyJKing/PixelShader, a Godot pixel-art shader):
//   1. Everything is drawn on a coarse pixel grid ("block" CSS px per pixel;
//      text uses its own, finer "textBlock" so it stays readable).
//   2. Depth edges: where a shape meets what is behind it, its outer pixels darken
//      (the dark 1px outline round each object).
//   3. Crease edges: where one surface folds into another, the pixels on the
//      lit side (top-left) brighten (the thin light rim on ridges).
//   Only one side of an edge ever draws the line, so every line is exactly 1px.
//
// How each kind of asset is drawn:
//   Boxes      Every element's background and border is painted by a CSS paint
//              worklet ("px-box") as pixel art: stepped corners, whole-pixel borders,
//              a dark outline round borderless boxes (depth edge) and a light rim
//              where a border meets the fill, on the top-left (crease edge).
//              The browser's own colours, borders and radii are read live, so hover,
//              focus and disabled states just work.
//   Rasters    Photos, gradients and drawn canvases go through a WebGL shader:
//              resampled onto the pixel grid, colour bands with ordered dithering,
//              and the same outline / rim on sharp steps in brightness (or in a
//              height map you pass in, e.g. cloud cover for the sky).
//                img             every image on the page (automatic)
//                .px-img         elements with CSS gradient backgrounds (automatic)
//                canvas          call PixelRender.shade(canvas, options) after drawing
//   Text       Fonts stay as chosen. Text inside .px elements (wrapped in .px-t
//              automatically) is snapped to the grid with no soft edges: each pixel
//              is either ink or not. Text can't be drawn by a worklet, so this one
//              part uses a small SVG filter. Inputs snap to their own colours.
//   Icons      Inline SVGs are drawn with hard edges and snapped to the grid.
//
// Options for a .px-img element, img or shaded canvas (data attributes):
//   data-px-levels="8"   colour bands per channel (0 = keep colours)
//   data-px-width="0.25" dithered strip between bands, as a fraction of a band
//   data-px-grey         greyscale first
//   data-px-edges="0.15" brightness step that counts as an edge (0 = no edges)
// Boxes: --px-ledge extrudes the box's outline below it (a 3D bottom edge);
// --px-ledge-color gives the ledge its own colour, and --px-ledge-rim with
// --px-ledge-rim-color draws a line of that width along the ledge's outer edge.
// Add class "px-none" to an element to leave it (and everything in it) alone.
// An <img class="px-yes"> inside one is still drawn as pixels (e.g. a card art that turns in 3D).
// Add data-px-extra="#ddd" to an input for colours it shows in states the page
// can't see on load (e.g. a focus colour).
//
// Needs Chrome or Edge (CSS paint worklets + WebGL2). Elsewhere the page shows normally.
// ============================================================
(function () {
  const settings = {
    block: 1,         // CSS px per pixel: boxes, images, gradients, canvases, icons
    textBlock: 1,     // CSS px per pixel for text (and the text in inputs)
    levels: 8,        // colour bands per channel (rasters)
    width: 0.25,      // dithered strip between bands (0 = hard bands, 1 = dither everywhere)
    outline: 0.35,    // depth edge: how much outer pixels darken (0-1)
    highlight: 0.3,   // rasters: how much the lit edges (top / left of a step) lighten towards white (0-1)
    crease: 0,        // boxes with an outline: how much the fill's top / left rim pixels, just inside
                      // the outline, lighten towards white (0-1). Off: on dark fills the light line
                      // read as a gap between the fill and the outline
    edges: 0.15,      // brightness step a raster needs before it gets an edge (0-1)
    ink: 0.4,         // share of a pixel text must cover to fill it (lower = bolder text)
    on: true
  };

  // ============================================================
  // SUPPORT
  // ============================================================
  const glCanvas = document.createElement('canvas');
  const gl = glCanvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false });
  const supported = !!(window.CSS && CSS.paintWorklet && gl);
  if (!supported) settings.on = false;

  const dpr = () => window.devicePixelRatio || 1;
  const luma = c => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
  const mixTo = (c, t, k) => [0, 1, 2].map(i => Math.round(c[i] + (t - c[i]) * k));

  function parseColor(str) {
    const m = /rgba?\(([^)]+)\)/.exec(str || '');
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  }

  // ============================================================
  // BOXES: the paint worklet
  // Paints over the element's whole border box, on top of its background and in
  // place of its border (border-image with "fill"), underneath its content.
  // ============================================================
  const WORKLET = String.raw`
    const PROPS = ['background-color', 'background-image',
      'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
      'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
      'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
      'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius',
      '--pxr-block', '--pxr-outline', '--pxr-highlight',
      '--px-outline-top', '--px-outline-bottom', '--px-inner', '--px-inner-bottom', '--px-inner-w', '--px-ledge',
      '--px-ledge-color', '--px-ledge-rim', '--px-ledge-rim-color'];

    function rgba(s) {
      const m = /rgba?\(([^)]+)\)/.exec(s);
      if (!m) return null;
      const p = m[1].split(/[\s,\/]+/).filter(Boolean).map(Number);
      return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
    }
    const css = c => 'rgba(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ',' + c[3] + ')';
    const mix = (c, t, k) => [c[0] + (t - c[0]) * k, c[1] + (t - c[1]) * k, c[2] + (t - c[2]) * k, c[3]];

    // Corner radius -> [horizontal, vertical] in CSS px ("50%" is a share of each side).
    function radius(v, w, h) {
      const p = String(v).trim().split(/\s+/);
      const val = (t, side) => { const n = parseFloat(t) || 0; return t.endsWith('%') ? n / 100 * side : n; };
      return [val(p[0], w), val(p[1] || p[0], h)];
    }

    // How far an elliptical corner (rx by ry pixels) pushes row t (counted from that edge) inwards.
    // A pixel is in when its centre is inside the curve. The border's outer and inner edges
    // use the same rule, so a curved border keeps the same width all the way round.
    //  cover = true:  every pixel the curve touches is in (unused, kept for experiments)
    function inset(c, t, cover) {
      const rx = c[0], ry = c[1];
      if (rx <= 0 || ry <= 0) return 0;
      const y = cover ? Math.min(t + 1, ry) : t + 0.5;
      if (y >= ry) return 0;
      const q = (ry - y) / ry;
      const d = rx - rx * Math.sqrt(1 - q * q);
      return cover ? Math.floor(d + 1e-6) : Math.max(0, Math.ceil(d - 0.5 - 1e-6));
    }

    // Row spans [from, to) of a rounded rectangle, one per row of pixels.
    // r: corners [rx, ry] in the order top-left, top-right, bottom-right, bottom-left.
    function spans(x0, y0, x1, y1, r, rows, cover) {
      const out = new Array(rows).fill(null);
      for (let j = Math.max(0, y0); j < Math.min(rows, y1); j++) {
        const t = j - y0, b = y1 - 1 - j;
        const a = x0 + Math.max(inset(r[0], t, cover), inset(r[3], b, cover));
        const z = x1 - Math.max(inset(r[1], t, cover), inset(r[2], b, cover));
        if (z > a) out[j] = [a, z];
      }
      return out;
    }

    // colour a over colour b (either may be see-through or missing)
    function over(a, b) {
      if (!a || a[3] >= 0.999 || !b) return a && a[3] > 0 ? a : b;
      const ka = a[3], kb = b[3] * (1 - ka), k = ka + kb;
      return [(a[0] * ka + b[0] * kb) / k, (a[1] * ka + b[1] * kb) / k, (a[2] * ka + b[2] * kb) / k, k];
    }

    // ---- gradients ----
    // Splits "a, b(c, d), e" at top-level commas.
    function topSplit(str) {
      const out = []; let depth = 0, cur = '';
      for (const ch of str) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
      }
      if (cur.trim()) out.push(cur.trim());
      return out;
    }
    const SIDES_DEG = { top: 0, right: 90, bottom: 180, left: 270 };
    // A single linear-gradient() -> { angle, stops: [[t, colour]] }, or null if it is
    // anything else (those stay the browser's own).
    function parseGradient(str) {
      str = str.trim();
      if (!str.startsWith('linear-gradient(') || str.indexOf('gradient(', 10) !== -1 || !str.endsWith(')')) return null;
      const args = topSplit(str.slice(16, -1));
      let angle = 180;
      if (/^to\s/.test(args[0])) {
        const words = args.shift().slice(3).trim().split(/\s+/);
        const v = words.map(w => SIDES_DEG[w]).filter(v => v !== undefined);
        if (!v.length) return null;
        // "to bottom right" etc.: halfway between the two sides
        angle = v.length === 1 ? v[0] : (Math.abs(v[0] - v[1]) > 180 ? ((v[0] + v[1] + 360) / 2) % 360 : (v[0] + v[1]) / 2);
      } else if (/^-?[\d.]+(deg|turn|rad|grad)$/.test(args[0])) {
        const a = args.shift(), n = parseFloat(a);
        angle = a.endsWith('turn') ? n * 360 : a.endsWith('rad') ? n * 180 / Math.PI : a.endsWith('grad') ? n * 0.9 : n;
      }
      const stops = [];
      for (const a of args) {
        const m = /^(rgba?\([^)]*\))\s*(.*)$/.exec(a);
        if (!m) return null;
        const c = rgba(m[1]);
        if (!c) return null;
        stops.push({ c, pos: m[2] ? m[2].trim() : null });
      }
      if (stops.length < 2) return null;
      return { angle, stops };
    }
    // Colour at position t (0-1) along the gradient line of length L (px).
    function gradientAt(gr, t, L) {
      const s = gr.stops;
      if (!gr.ts) {
        const ts = s.map(st => !st.pos ? null : st.pos.endsWith('%') ? parseFloat(st.pos) / 100 : parseFloat(st.pos) / L);
        if (ts[0] == null) ts[0] = 0;
        if (ts[ts.length - 1] == null) ts[ts.length - 1] = 1;
        for (let i = 1; i < ts.length - 1; i++) if (ts[i] == null) {
          let k = i; while (ts[k] == null) k++;
          ts[i] = ts[i - 1] + (ts[k] - ts[i - 1]) / (k - i + 1);
        }
        for (let i = 1; i < ts.length; i++) ts[i] = Math.max(ts[i], ts[i - 1]);
        gr.ts = ts;
      }
      const ts = gr.ts;
      if (t <= ts[0]) return s[0].c;
      for (let i = 1; i < ts.length; i++) if (t <= ts[i]) {
        const k = ts[i] > ts[i - 1] ? (t - ts[i - 1]) / (ts[i] - ts[i - 1]) : 1;
        return lerp(s[i - 1].c, s[i].c, k);
      }
      return s[s.length - 1].c;
    }
    const lerp = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k, a[3] + (b[3] - a[3]) * k];
    // whole numbers, so neighbouring pixels of the same colour can be drawn together
    const snap = c => c && [Math.round(c[0]), Math.round(c[1]), Math.round(c[2]), Math.round(c[3] * 255) / 255];
    const colorProp = v => { v = String(v).trim(); return v === 'none' || v === '' ? null : rgba(v); };

    // Finished drawings, kept by box size and styles. The browser often asks for a box to
    // be painted again unchanged (e.g. something is redrawing on top of it), and working
    // out a big box pixel by pixel is slow; filling the saved paths is quick.
    const done = new Map();
    const fillAll = (ctx, list) => { for (const [color, path] of list) { ctx.fillStyle = color; ctx.fill(path); } };

    registerPaint('px-box', class {
      static get inputProperties() { return PROPS; }
      paint(ctx, size, props) {
        const g = k => props.get(k).toString();
        const B = Math.max(0.25, parseFloat(g('--pxr-block')) || 1);
        const kOut = parseFloat(g('--pxr-outline')) || 0;
        const kHi = parseFloat(g('--pxr-highlight')) || 0;
        const w = size.width, h = size.height;
        if (w <= 0 || h <= 0) return;
        const cacheKey = w + 'x' + h + '|' + PROPS.map(g).join('|');
        const saved = done.get(cacheKey);
        if (saved) { fillAll(ctx, saved); return; }
        const W = Math.max(1, Math.round(w / B)), H = Math.max(1, Math.round(h / B));
        // Pixels split the box evenly. Chrome fits this drawing to whole screen pixels, so a
        // box 35.2px wide becomes 35 pixels that each land exactly on screen pixels.
        const X = i => i * w / W, Y = j => j * h / H;
        // --px-ledge: the drawing area reaches this far below the box (border-image-outset).
        // The box itself is the top Hs rows; below it, its outline is extruded down by L
        // rows as a ledge, for a slight 3D edge that grows outward instead of into the box.
        const ledgePx = parseFloat(g('--px-ledge')) || 0;
        const L = Math.max(0, Math.min(H - 1, Math.round(ledgePx / B)));
        const Hs = H - L, hs = h - ledgePx;

        // ---- fill: the background colour, plus a linear gradient drawn pixel by pixel.
        // The browser's own background colour is hidden (see PAGE STYLES), so this is the
        // only fill. Other background images are left to the browser.
        const bg = rgba(g('background-color'));
        const bgImage = g('background-image').trim();
        const grad = bgImage === 'none' ? null : parseGradient(bgImage);
        const base = bg && bg[3] > 0 ? bg : null;
        const hasFill = (bgImage === 'none' && !!base) || !!grad;
        let fillAt = () => null;
        if (grad) {
          const th = grad.angle * Math.PI / 180, sn = Math.sin(th), cs = Math.cos(th);
          const GL = Math.abs(w * sn) + Math.abs(hs * cs) || 1;
          fillAt = (i, j) => {
            const x = (i + 0.5) * w / W - w / 2, y = (j + 0.5) * h / H - hs / 2;
            return snap(over(gradientAt(grad, (x * sn - y * cs) / GL + 0.5, GL), base));
          };
        } else if (hasFill) fillAt = () => base;

        const sides = ['top', 'right', 'bottom', 'left'];
        const raw = sides.map(s => rgba(g('border-' + s + '-color')));
        // Widths include transparent borders (they still shape the box, e.g. CSS triangles).
        // (a border with style none still reports its width here, so check the style)
        const bw = sides.map(s => {
          const st = g('border-' + s + '-style').trim();
          if (st === 'none' || st === 'hidden') return 0;
          const v = parseFloat(g('border-' + s + '-width')) || 0;
          return v > 0 ? Math.max(1, Math.round(v / B)) : 0;
        });
        // --px-outline-top / --px-outline-bottom: the border colour changes from top to
        // bottom (all four sides), e.g. a white outline that fades out towards the top.
        const oTop = colorProp(g('--px-outline-top')), oBottom = colorProp(g('--px-outline-bottom'));
        const outlineGrad = oTop || oBottom ? [oTop || oBottom, oBottom || oTop] : null;
        const bordered = bw.some((v, i) => v > 0 && (outlineGrad || (raw[i] && raw[i][3] > 0)));
        // The background runs under an ordinary border, so a see-through border shows the
        // fill. A changing outline (--px-outline-*) shows only itself: where it fades out,
        // whatever is behind the element shows through.
        // A dashed side: dashes 3 border-widths long, 2 apart, starting at the corners; the
        // gaps show the fill (or nothing).
        const dashedSide = sides.map(s => g('border-' + s + '-style').trim() === 'dashed');
        const dashOn = (side, i, j) => {
          const t = side === 0 || side === 2 ? i : j, d = Math.max(1, bw[side]) * 3, gap = Math.max(1, bw[side]) * 2;
          return t % (d + gap) < d;
        };
        const borderAt = (side, i, j) => {
          if (dashedSide[side] && !dashOn(side, i, j)) return fillAt(i, j);
          if (outlineGrad) return snap(lerp(outlineGrad[0], outlineGrad[1], (j + 0.5) / Hs));
          return snap(over(raw[side], fillAt(i, j)));
        };
        // --px-inner (+ --px-inner-bottom, --px-inner-w): a second outline just inside the
        // border, optionally changing colour from top to bottom.
        const iTop = colorProp(g('--px-inner')), iBottom = colorProp(g('--px-inner-bottom'));
        const iw = iTop || iBottom ? Math.max(1, Math.round((parseFloat(g('--px-inner-w')) || B) / B)) : 0;
        const innerAt = j => snap(lerp(iTop || iBottom, iBottom || iTop, (j + 0.5) / Hs));
        if (!hasFill && !bordered && !iw) return;

        // corner radii in pixels, shrunk together if they overlap (as CSS does)
        let r = ['top-left', 'top-right', 'bottom-right', 'bottom-left']
          .map(c => radius(g('border-' + c + '-radius'), w, hs).map(v => v / B));
        const f = Math.min(1,
          W / ((r[0][0] + r[1][0]) || 1), W / ((r[3][0] + r[2][0]) || 1),
          Hs / ((r[0][1] + r[3][1]) || 1), Hs / ((r[1][1] + r[2][1]) || 1));
        r = r.map(c => [c[0] * f, c[1] * f]);

        // Pixels are collected into one path per colour and filled once at the end:
        // the paint can land between screen pixels, and separate rectangles would
        // leave faint seams where they meet.
        // Each colour's pixels are kept as rectangles [from, to, first row, last row + 1]:
        // a run on the row straight below the last one, with the same ends, just makes the
        // last rectangle taller (most of a box's rows are alike), so there are few to fill.
        const layers = [new Map(), new Map(), new Map()]; // ledge, box, edges on top
        let layer = 1;
        const rect = (a, b, j, c) => {
          if (b <= a || !c || c[3] <= 0) return;
          const key = css(c), m = layers[layer];
          let list = m.get(key);
          if (!list) m.set(key, list = []);
          const last = list[list.length - 1];
          if (last && last[0] === a && last[1] === b && last[3] === j) last[3] = j + 1;
          else list.push([a, b, j, j + 1]);
        };
        // A run of pixels. Their colour can only change from pixel to pixel with a gradient
        // fill (or where told: varies, e.g. at a border's corner diagonal); otherwise the
        // whole run is one rectangle in the first pixel's colour.
        const run = (a, b, j, colorOf, varies) => {
          if (b <= a) return;
          if (!grad && !varies) { rect(a, b, j, colorOf(a)); return; }
          let start = a, cur = null, key = '';
          for (let i = a; i < b; i++) {
            const c = colorOf(i), k = c ? css(c) : '';
            if (k !== key) { if (cur) rect(start, i, j, cur); start = i; cur = c; key = k; }
          }
          if (cur) rect(start, b, j, cur);
        };
        const draw = () => {
          const list = [];
          layers.forEach(m => m.forEach((rects, color) => {
            const path = new Path2D();
            for (const [a, b, j0, j1] of rects) path.rect(X(a), Y(j0), X(b) - X(a), Y(j1) - Y(j0));
            list.push([color, path]);
          }));
          if (done.size >= 300) done.delete(done.keys().next().value); // the oldest goes
          done.set(cacheKey, list);
          fillAll(ctx, list);
        };

        const hasBorder = bw.some(v => v > 0);
        const outer = spans(0, 0, W, Hs, r, H, false);
        const shrink = (rr, l, t, rt, b) => [
          [rr[0][0] - l, rr[0][1] - t], [rr[1][0] - rt, rr[1][1] - t],
          [rr[2][0] - rt, rr[2][1] - b], [rr[3][0] - l, rr[3][1] - b]
        ].map(c => [Math.max(0, c[0]), Math.max(0, c[1])]);
        const ri = shrink(r, bw[3], bw[0], bw[1], bw[2]);
        const inner = hasBorder ? spans(bw[3], bw[0], W - bw[1], Hs - bw[2], ri, H, false) : outer;

        // A row of the top or bottom border. Where it meets a side border the two split
        // along the corner's diagonal, as browsers draw them.
        const band = (j, o, side) => {
          const dy = side === 0 ? (j + 0.5) / bw[0] : (Hs - j - 0.5) / bw[2];
          run(o[0], o[1], j, i => {
            let sd = side;
            if (bw[3] && i < bw[3] && (i + 0.5) / bw[3] < dy) sd = 3;
            else if (bw[1] && i >= W - bw[1] && (W - i - 0.5) / bw[1] < dy) sd = 1;
            return borderAt(sd, i, j);
          }, true);
        };

        for (let j = 0; j < H; j++) {
          const o = outer[j];
          if (!o) continue;
          const n = inner[j];
          if (!n) {
            if (j < bw[0]) band(j, o, 0);
            else if (j >= Hs - bw[2]) band(j, o, 2);
            else { const m = (o[0] + o[1]) >> 1; run(o[0], m, j, i => borderAt(3, i, j)); run(m, o[1], j, i => borderAt(1, i, j)); }
            continue;
          }
          run(o[0], n[0], j, i => borderAt(3, i, j));
          run(n[1], o[1], j, i => borderAt(1, i, j));
          if (hasFill) run(n[0], n[1], j, i => fillAt(i, j));
        }

        if (L) {
          // the ledge: the box's shape, shifted down 1..L rows, in its bottom outline colour
          // (or --px-ledge-color)
          const ledgeColor = colorProp(g('--px-ledge-color'));
          const ledge = ledgeColor ? snap(ledgeColor) : outlineGrad ? snap(outlineGrad[1]) : snap(raw[2] && raw[2][3] > 0 ? raw[2] : (raw.find(c => c && c[3] > 0) || fillAt(0, Hs - 1)));
          // --px-ledge-rim (+ --px-ledge-rim-color): a line of that width along the ledge's
          // outer edge (its bottom and the ends that stick out), encasing it
          const rimColor = colorProp(g('--px-ledge-rim-color'));
          const R = rimColor ? Math.max(0, Math.round((parseFloat(g('--px-ledge-rim')) || 0) / B)) : 0;
          layer = 0;
          if (!R) {
            for (let j = 0; j < Hs; j++) {
              const o = outer[j];
              if (!o) continue;
              // rows below this one that the box itself doesn't cover (or covers less widely)
              for (let k = 1; k <= L; k++) {
                const q = outer[j + k];
                if (!q) rect(o[0], o[1], j + k, ledge);
                else { if (o[0] < q[0]) rect(o[0], q[0], j + k, ledge); if (o[1] > q[1]) rect(q[1], o[1], j + k, ledge); }
              }
            }
          } else {
            // the same pixels, collected first, so the ones at the ledge's outer edge can be found
            const rows = new Map(); // row -> spans
            const add = (a, b, row) => { if (b > a) { if (!rows.has(row)) rows.set(row, []); rows.get(row).push([a, b]); } };
            for (let j = 0; j < Hs; j++) {
              const o = outer[j];
              if (!o) continue;
              for (let k = 1; k <= L; k++) {
                const q = outer[j + k];
                if (!q) add(o[0], o[1], j + k);
                else { add(o[0], Math.min(o[1], q[0]), j + k); add(Math.max(o[0], q[1]), o[1], j + k); }
              }
            }
            const inLedge = (i, row) => (rows.get(row) || []).some(sp => i >= sp[0] && i < sp[1]);
            const inBox = (i, row) => { const o = row >= 0 && row < Hs ? outer[row] : null; return !!o && i >= o[0] && i < o[1]; };
            const solid = (i, row) => inBox(i, row) || inLedge(i, row);
            const isRim = (i, row) => {
              for (let t = 1; t <= R; t++) if (!solid(i, row + t) || !solid(i - t, row) || !solid(i + t, row)) return true;
              return false;
            };
            rows.forEach((spans, row) => spans.forEach(([a, b]) => run(a, b, row, i => isRim(i, row) ? snap(rimColor) : ledge, true)));
          }
        }
        layer = 2; // edges go on top
        // Pixels of span row j that the row above / below doesn't cover.
        const exposed = (sp, j, d, cb) => {
          const s = sp[j], q = sp[j + d];
          if (!q) { cb(s[0], s[1]); return; }
          if (q[0] > s[0]) cb(s[0], Math.min(s[1], q[0]));
          if (q[1] < s[1]) cb(Math.max(s[0], q[1]), s[1]);
        };

        if (iw) {
          // the inner outline: the pixels of the inner shape within iw of its edge
          const inner2 = spans(bw[3] + iw, bw[0] + iw, W - bw[1] - iw, Hs - bw[2] - iw, shrink(ri, iw, iw, iw, iw), H, false);
          for (let j = 0; j < H; j++) {
            const s = inner[j];
            if (!s) continue;
            const c = innerAt(j), q = inner2[j];
            if (!q) { rect(s[0], s[1], j, c); continue; }
            rect(s[0], q[0], j, c);
            rect(q[1], s[1], j, c);
          }
        } else if (hasFill && !bordered && kOut > 0) {
          // depth edge: a borderless shape darkens its own outermost pixels
          const dark = (i, j) => snap(mix(fillAt(i, j), 0, kOut));
          for (let j = 0; j < H; j++) {
            const s = outer[j];
            if (!s) continue;
            run(s[0], s[0] + 1, j, i => dark(i, j));
            run(s[1] - 1, s[1], j, i => dark(i, j));
            exposed(outer, j, -1, (a, b) => run(a, b, j, i => dark(i, j)));
            exposed(outer, j, 1, (a, b) => run(a, b, j, i => dark(i, j)));
          }
        } else if (hasFill && bordered && kHi > 0) {
          // crease edge: where the border folds into the fill, the top-left side catches the light
          const lit = (i, j) => snap(mix(fillAt(i, j), 255, kHi));
          for (let j = 0; j < H; j++) {
            const s = inner[j];
            if (!s) continue;
            run(s[0], s[0] + 1, j, i => lit(i, j));
            exposed(inner, j, -1, (a, b) => run(a, b, j, i => lit(i, j)));
          }
        }
        draw();
      }
    });
  `;

  // ============================================================
  // RASTERS: the WebGL shader
  // ============================================================
  const VERT = `#version 300 es
    in vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }`;
  const FRAG = `#version 300 es
    precision highp float;
    uniform sampler2D uC, uH;
    uniform vec2 uSize;
    uniform float uLevels, uWidth, uBands, uStep, uOutline, uHighlight, uGrey, uInk, uHasH;
    out vec4 o;
    const float M[16] = float[16](0., 8., 2., 10., 12., 4., 14., 6., 3., 11., 1., 9., 15., 7., 13., 5.);
    float L(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
    vec4 C(vec2 p) {
      vec4 c = texture(uC, (p + 0.5) / uSize);
      c.rgb /= max(c.a, 1e-4);                       // uploaded premultiplied: no dark fringes
      if (uGrey > 0.5) c.rgb = vec3(L(c.rgb));
      return c;
    }
    // height: from the height map if given, else brightness (transparent = lowest)
    float Hq(vec2 p) {
      float h;
      if (uHasH > 0.5) h = texture(uH, (p + 0.5) / uSize).r;
      else { vec4 c = C(p); h = L(c.rgb) * c.a; }
      return uBands > 0.5 ? floor(h * uBands) : h;
    }
    void main() {
      vec2 p = floor(gl_FragCoord.xy);                 // y runs up the screen
      vec4 c = C(p);
      bool lit = false, dark = false;
      if (uBands > 0.5 || uStep > 0.0) {
        float t = uBands > 0.5 ? 0.5 : uStep;
        float h = Hq(p);
        // only the higher pixel of a step draws the line: top / left light, bottom / right outline
        lit = h - Hq(p + vec2(0., 1.)) > t || h - Hq(p - vec2(1., 0.)) > t;
        dark = h - Hq(p - vec2(0., 1.)) > t || h - Hq(p + vec2(1., 0.)) > t;
      }
      if (uLevels > 1.5) {
        ivec2 ip = ivec2(p);
        int iy = int(uSize.y) - 1 - ip.y;              // dither pattern anchored top-left
        float b = (M[(iy & 3) * 4 + (ip.x & 3)] + 0.5) / 16.0;
        float A = uWidth / (uLevels - 1.0);
        c.rgb = clamp(floor((c.rgb + A * (b - 0.5)) * (uLevels - 1.0) + 0.5) / (uLevels - 1.0), 0.0, 1.0);
      }
      if (lit && uHighlight > 0.0) c.rgb = mix(c.rgb, vec3(1.0), uHighlight);
      else if (dark && uOutline > 0.0) c.rgb *= 1.0 - uOutline;
      if (uInk > 0.0) c.a = c.a >= uInk ? 1.0 : 0.0;
      o = c;
    }`;

  let prog = null, uni = {}, texC = null, texH = null;
  function initGL() {
    if (prog) return true;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'a');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    ['uC', 'uH', 'uSize', 'uLevels', 'uWidth', 'uBands', 'uStep', 'uOutline', 'uHighlight', 'uGrey', 'uInk', 'uHasH']
      .forEach(n => { uni[n] = gl.getUniformLocation(prog, n); });
    const tex = () => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    texC = tex(); texH = tex();
    gl.uniform1i(uni.uC, 0); gl.uniform1i(uni.uH, 1);
    return true;
  }

  function optionsFrom(el) {
    const d = (el && el.dataset) || {};
    const num = (v, dflt) => (v !== undefined && v !== '' && !isNaN(Number(v)) ? Number(v) : dflt);
    return {
      levels: num(d.pxLevels, undefined),
      width: num(d.pxWidth, undefined),
      grey: d.pxGrey !== undefined ? true : undefined,
      edges: num(d.pxEdges, undefined)
    };
  }

  // Runs the shader. source: canvas / image / video. Returns the GL canvas (W x H pixels).
  //   width, height   size it is shown at, in CSS px (sets the pixel grid)
  //   levels, width   colour bands and dithered strip (levels 0 = keep colours)
  //   height          optional height map (canvas or image; red channel, 0-1)
  //   bands           with a height map: how many height steps get an edge between them
  //   edges           without one: brightness step that counts as an edge (0 = none)
  //   outline, highlight, grey, ink (alpha threshold, 0 = keep alpha)
  function render(source, o) {
    initGL();
    const B = settings.block;
    const W = Math.max(1, Math.round(o.width / B)), H = Math.max(1, Math.round(o.height / B));
    glCanvas.width = W; glCanvas.height = H;
    gl.viewport(0, 0, W, H);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texC);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texH);
    if (o.heightMap) {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, o.heightMap);
    }
    const lv = o.levels ?? settings.levels;
    gl.uniform2f(uni.uSize, W, H);
    gl.uniform1f(uni.uLevels, lv >= 2 ? lv : 0);
    gl.uniform1f(uni.uWidth, o.width_ ?? settings.width);
    gl.uniform1f(uni.uBands, o.heightMap ? (o.bands ?? 3) : 0);
    gl.uniform1f(uni.uStep, o.edges ?? settings.edges);
    gl.uniform1f(uni.uOutline, o.outline ?? settings.outline);
    gl.uniform1f(uni.uHighlight, o.highlight ?? settings.highlight);
    gl.uniform1f(uni.uGrey, o.grey ? 1 : 0);
    gl.uniform1f(uni.uInk, o.ink ?? 0.5);
    gl.uniform1f(uni.uHasH, o.heightMap ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return glCanvas;
  }

  // Public: redraw a canvas the page has just drawn into, as pixels (in place).
  // Its drawing buffer becomes the pixel grid; its CSS size is unchanged.
  // Options as for render(), plus data-px-* attributes on the canvas.
  function shade(canvas, opts = {}) {
    if (!settings.on) return canvas;
    const r = canvas.getBoundingClientRect();
    const dset = optionsFrom(canvas);
    const o = {
      levels: opts.levels ?? dset.levels,
      width_: opts.width ?? dset.width,
      grey: opts.grey ?? dset.grey,
      edges: opts.edges ?? dset.edges,
      heightMap: opts.height || null,
      bands: opts.bands,
      outline: opts.outline,
      highlight: opts.highlight,
      ink: opts.ink,
      width: r.width || canvas.width,
      height: r.height || canvas.height
    };
    let out;
    try { out = render(canvas, o); } catch (e) { console.warn('PixelRender: could not shade', canvas, e); return canvas; }
    canvas.width = out.width; canvas.height = out.height;
    canvas.getContext('2d').drawImage(out, 0, 0);
    canvas.classList.add('pxr-px');
    return canvas;
  }

  // ============================================================
  // IMAGES: every <img> is redrawn onto the pixel grid and shown with CSS "content",
  // so its src (and the page's code that uses it) is untouched.
  // ============================================================
  const imgState = new WeakMap(); // img -> { key }
  const imgPictures = new Map();  // image, size and options -> its pixel picture (url)
  function fitRect(img, bw, bh) {
    const nw = img.naturalWidth, nh = img.naturalHeight;
    const fit = getComputedStyle(img).objectFit;
    let w = bw, h = bh;
    if (fit === 'cover' || fit === 'contain') {
      const s = (fit === 'cover' ? Math.max : Math.min)(bw / nw, bh / nh);
      w = nw * s; h = nh * s;
    } else if (fit === 'none') { w = nw; h = nh; }
    else if (fit === 'scale-down') { const s = Math.min(1, bw / nw, bh / nh); w = nw * s; h = nh * s; }
    return [(bw - w) / 2, (bh - h) / 2, w, h];
  }

  function pixelImage(img) {
    if (!settings.on || (img.closest('.px-none') && !img.classList.contains('px-yes'))) return;
    if (!img.complete || !img.naturalWidth) return;
    const bw = img.clientWidth, bh = img.clientHeight;
    if (!bw || !bh) return;
    const key = `${img.currentSrc || img.src}|${bw}x${bh}|${settings.block}|${dpr()}|${settings.levels}|${settings.width}|${settings.edges}|${settings.outline}|${settings.highlight}`;
    const st = imgState.get(img);
    if (st && st.key === key) return;
    // the same picture at the same size (and options) is made once, e.g. a stack of cards
    const opts = optionsFrom(img);
    const fullKey = key + '|' + img.classList.contains('px-img') + '|' + JSON.stringify(opts) + '|' + getComputedStyle(img).objectFit;
    let url = imgPictures.get(fullKey);
    if (url) {
      imgState.set(img, { key });
      img.style.setProperty('content', `url("${url}")`);
      img.classList.add('pxr-px');
      return;
    }
    // draw it as it is shown (object-fit), at screen resolution, then into pixels
    const k = dpr();
    const tmp = document.createElement('canvas');
    tmp.width = Math.max(1, Math.round(bw * k)); tmp.height = Math.max(1, Math.round(bh * k));
    const x = tmp.getContext('2d');
    x.imageSmoothingQuality = 'high';
    const [dx, dy, dw, dh] = fitRect(img, bw, bh);
    x.drawImage(img, dx * k, dy * k, dw * k, dh * k);
    const d = opts;
    const isPx = img.classList.contains('px-img');
    try {
      // plain images keep their colours; .px-img ones get bands like gradients
      url = render(tmp, {
        width: bw, height: bh,
        levels: d.levels ?? (isPx ? settings.levels : 0),
        width_: d.width, grey: d.grey,
        edges: d.edges ?? (isPx ? settings.edges : 0)
      }).toDataURL();
    } catch (e) { imgState.set(img, { key }); return; } // e.g. a cross-origin image
    if (imgPictures.size > 200) imgPictures.clear();
    imgPictures.set(fullKey, url);
    imgState.set(img, { key });
    img.style.setProperty('content', `url("${url}")`);
    img.classList.add('pxr-px');
  }

  function clearImage(img) {
    img.style.removeProperty('content');
    img.classList.remove('pxr-px');
    imgState.delete(img);
  }

  // ============================================================
  // GRADIENTS: .px-img elements that aren't images or canvases. Their CSS background
  // is drawn into an image (SVG foreignObject), run through the shader, and shown
  // as their background instead.
  // ============================================================
  const bgState = new WeakMap(); // el -> { key, saved }
  const BG_PROPS = ['background-color', 'background-image', 'background-size', 'background-position',
    'background-repeat', 'background-origin', 'background-clip',
    'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'];

  async function pixelBackground(el) {
    if (!settings.on || el.closest('.px-none')) return;
    const r = el.getBoundingClientRect();
    const w = Math.round(r.width * 100) / 100, h = Math.round(r.height * 100) / 100;
    if (!w || !h) return;
    const st = bgState.get(el) || {};
    // read the element's own background (without our replacement)
    if (st.applied) el.style.removeProperty('background');
    const cs = getComputedStyle(el);
    const style = BG_PROPS.map(p => `${p}:${cs.getPropertyValue(p)}`).join(';');
    if (st.applied) el.style.setProperty('background', st.applied, 'important');
    const key = `${style}|${w}x${h}|${settings.block}|${dpr()}|${settings.levels}|${settings.width}|${el.dataset.pxLevels}|${el.dataset.pxWidth}`;
    if (st.key === key) return;
    st.key = key; bgState.set(el, st);

    const k = dpr();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(w * k)}" height="${Math.round(h * k)}" viewBox="0 0 ${w} ${h}">` +
      `<foreignObject x="0" y="0" width="${w}" height="${h}"><div xmlns="http://www.w3.org/1999/xhtml" ` +
      `style="width:${w}px;height:${h}px;${style.replace(/"/g, "'")}"></div></foreignObject></svg>`;
    const im = new Image();
    im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    try { await im.decode(); } catch (e) { return; }
    if (bgState.get(el) !== st || st.key !== key || !settings.on) return; // something newer started
    const tmp = document.createElement('canvas');
    tmp.width = Math.round(w * k); tmp.height = Math.round(h * k);
    tmp.getContext('2d').drawImage(im, 0, 0, tmp.width, tmp.height);
    const d = optionsFrom(el);
    let url;
    try {
      // gradients are smooth: no edges unless asked for (data-px-edges)
      url = render(tmp, { width: w, height: h, levels: d.levels, width_: d.width, grey: d.grey, edges: d.edges ?? 0 }).toDataURL();
    } catch (e) { console.warn('PixelRender: could not draw the background of', el, e); return; }
    st.applied = `url("${url}") 0 0 / 100% 100% no-repeat`;
    el.style.setProperty('background', st.applied, 'important');
    el.classList.add('pxr-px');
  }

  function clearBackground(el) {
    const st = bgState.get(el);
    if (st && st.applied) el.style.removeProperty('background');
    el.classList.remove('pxr-px');
    bgState.delete(el);
  }

  // ============================================================
  // TEXT
  // Each run of inline content (text plus inline tags like <strong>) inside a .px
  // element is wrapped in a block-level .px-t with no background, so its soft edges
  // only change how see-through a pixel is. The filter then fills a pixel with ink
  // only if enough of it is covered.
  // ============================================================
  const SKIP_TAGS = new Set(['IMG', 'INPUT', 'SELECT', 'TEXTAREA', 'VIDEO', 'CANVAS', 'SVG', 'SCRIPT', 'STYLE', 'BR']);
  const PHRASING_PARENT = new Set(['BUTTON', 'A', 'LABEL', 'SPAN', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

  function isInlineRunPart(node) {
    if (node.nodeType === 3) return true;
    if (node.nodeType !== 1) return false;
    if (SKIP_TAGS.has(node.tagName.toUpperCase()) || node.matches('.px-img, .px-t, .px, .px-none')) return false;
    if (!getComputedStyle(node).display.startsWith('inline')) return false;
    return !node.querySelector('img, input, select, textarea, button, video, canvas, svg, .px-img, .px');
  }

  function wrapText(el) {
    if (el.matches('.px-t, .px-img, .px-none') || SKIP_TAGS.has(el.tagName.toUpperCase())) return;
    let run = [];
    const flush = () => {
      if (run.some(n => n.textContent.trim())) {
        // inside buttons and other phrasing elements use a span shown as a block
        const box = document.createElement(PHRASING_PARENT.has(el.tagName.toUpperCase()) ? 'span' : 'div');
        box.className = 'px-t';
        run[0].before(box);
        run.forEach(n => box.appendChild(n));
      }
      run = [];
    };
    for (const child of [...el.childNodes]) {
      if (isInlineRunPart(child)) { run.push(child); continue; }
      flush();
      if (child.nodeType === 1) wrapText(child);
    }
    flush();
  }

  // ============================================================
  // ICONS: inline SVGs drawn straight onto the pixel grid from their shapes.
  // The browser gives each shape's outline (getPointAtLength), so fills are filled
  // pixel by pixel and strokes are plotted as pixel lines: clean one-pixel lines (no
  // doubled corners), widened for thicker strokes by stamping a pen of the stroke's
  // width along them. The result is shown as the SVG's background; the
  // original shapes stay in the page (hidden) so the page's code keeps working.
  // SVGs with text, images or <use> fall back to the text filter.
  // ============================================================
  const SHAPES = 'path, rect, circle, ellipse, line, polyline, polygon';
  const NOT_DRAWN = 'defs, clipPath, mask, symbol, pattern, marker';
  const svgState = new WeakMap(); // svg -> last image url
  const svgPictures = new Map(); // what an svg draws (see pixelSvg) -> image url

  function paintColor(value, opacity) {
    if (!value || value === 'none') return null;
    if (value.startsWith('url')) return undefined; // gradients / patterns: not supported
    const c = parseColor(value);
    if (!c) return null;
    c[3] *= opacity;
    return c[3] > 0 ? c : null;
  }

  // One shape's outline, sampled finely, in grid pixels. Split where the path jumps
  // (a new subpath). Also returns how far along the path each point is, for dashes.
  // Sampling the path (getPointAtLength) is slow, and an icon is redrawn every frame
  // while it changes size, so the samples are kept, in the shape's own units, for each
  // shape and sample count (rounded up to a power of two so nearby sizes share them).
  const lengthCache = new Map();  // shape -> total length
  const sampleCache = new Map();  // shape + count -> [x0, y0, x1, y1, ...] in its own units
  function shapeKey(el) {
    let k = el.tagName;
    for (const a of el.attributes) if (a.name !== 'style' && a.name !== 'class') k += ' ' + a.name + '=' + a.value;
    return k;
  }
  function outline(el, toGrid, gridPerUnit) {
    const shape = shapeKey(el);
    let len = lengthCache.get(shape);
    if (len === undefined) {
      try { len = el.getTotalLength(); } catch (e) { len = 0; }
      if (lengthCache.size > 2000) lengthCache.clear();
      lengthCache.set(shape, len);
    }
    if (!(len > 0)) return [];
    const need = Math.max(8, Math.ceil(len * gridPerUnit / 0.25));
    const n = Math.min(16384, 2 ** Math.ceil(Math.log2(need)));
    const key = shape + '|' + n;
    let xy = sampleCache.get(key);
    if (!xy) {
      xy = new Float64Array(2 * (n + 1));
      for (let i = 0; i <= n; i++) { const p = el.getPointAtLength(len * i / n); xy[2 * i] = p.x; xy[2 * i + 1] = p.y; }
      if (sampleCache.size > 1000) sampleCache.clear();
      sampleCache.set(key, xy);
    }
    const step = len * gridPerUnit / n;
    const parts = [];
    let part = null, prev = null;
    for (let i = 0; i <= n; i++) {
      const q = toGrid(xy[2 * i], xy[2 * i + 1]);
      q.at = len * i / n;
      if (!prev || Math.hypot(q.x - prev.x, q.y - prev.y) > Math.max(1.5, step * 4)) { part = []; parts.push(part); }
      part.push(q);
      prev = q;
    }
    return parts;
  }

  // Fill: a pixel is in when its centre is inside the shape (nonzero or evenodd).
  function fillCells(parts, W, H, evenOdd, mark) {
    const edges = [];
    for (const pts of parts) for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      if (a.y !== b.y) edges.push(a, b);
    }
    for (let j = 0; j < H; j++) {
      const y = j + 0.5, xs = [];
      for (let k = 0; k < edges.length; k += 2) {
        const a = edges[k], b = edges[k + 1];
        if ((a.y <= y) !== (b.y <= y)) xs.push([a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y), b.y > a.y ? 1 : -1]);
      }
      xs.sort((p, q) => p[0] - q[0]);
      let wind = 0;
      for (let k = 0; k < xs.length - 1; k++) {
        wind += evenOdd ? 1 : xs[k][1];
        if (evenOdd ? wind % 2 : wind) {
          const from = Math.max(0, Math.ceil(xs[k][0] - 0.5)), to = Math.min(W - 1, Math.ceil(xs[k + 1][0] - 0.5) - 1);
          for (let i = from; i <= to; i++) mark(i, j);
        }
      }
    }
  }

  // Thin stroke: the pixels the line passes through, joined without gaps, then with
  // the extra corner pixels of each step removed so diagonals are one pixel wide.
  function thinLine(pts, mark) {
    const cells = [];
    const push = (x, y) => {
      const last = cells[cells.length - 1];
      if (last && last[0] === x && last[1] === y) return;
      if (last && (Math.abs(last[0] - x) > 1 || Math.abs(last[1] - y) > 1)) {
        // fill a gap (Bresenham)
        let [x0, y0] = last;
        const dx = Math.abs(x - x0), dy = -Math.abs(y - y0), sx = x0 < x ? 1 : -1, sy = y0 < y ? 1 : -1;
        let err = dx + dy;
        while (x0 !== x || y0 !== y) {
          const e2 = 2 * err;
          if (e2 >= dy) { err += dy; x0 += sx; }
          if (e2 <= dx) { err += dx; y0 += sy; }
          if (x0 !== x || y0 !== y) cells.push([x0, y0]);
        }
      }
      cells.push([x, y]);
    };
    for (const p of pts) push(Math.floor(p.x), Math.floor(p.y));
    let a = null; // the last pixel kept: comparing with a removed one would eat whole diagonals
    for (let i = 0; i < cells.length; i++) {
      const b = cells[i], c = cells[i + 1];
      if (a && c && Math.abs(a[0] - c[0]) === 1 && Math.abs(a[1] - c[1]) === 1 &&
          (b[0] === a[0] || b[1] === a[1]) && (b[0] === c[0] || b[1] === c[1])) continue;
      mark(b[0], b[1]);
      a = b;
    }
  }

  // Thick stroke: the one-pixel line, stamped with a pen of the stroke's width (rounded
  // to whole pixels), like a pixel-art brush. Every stroke comes out exactly its width,
  // wherever it falls on the grid. Pens up to 3 pixels are square, bigger ones round.
  function penLine(pts, width, mark) {
    const n = Math.max(1, Math.round(width));
    if (n === 1) { thinLine(pts, mark); return; }
    const shift = (n - 1) / 2; // the pen's top-left pixel, so the pen sits centred on the line
    const pen = [];
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      if (n <= 3 || Math.hypot(i + 0.5 - n / 2, j + 0.5 - n / 2) <= n / 2) pen.push([i, j]);
    }
    thinLine(pts.map(p => ({ x: p.x - shift, y: p.y - shift })), (x, y) => {
      for (const [i, j] of pen) mark(x + i, y + j);
    });
  }

  // Splits outline parts into the "on" pieces of a dash pattern (lengths in user units).
  function dashed(parts, pattern) {
    const total = pattern.reduce((a, b) => a + b, 0);
    if (!(total > 0)) return parts;
    const on = at => { let m = at % total; for (let i = 0; i < pattern.length; i++) { if (m < pattern[i]) return i % 2 === 0; m -= pattern[i]; } return false; };
    const out = [];
    for (const pts of parts) {
      let cur = null;
      for (const p of pts) {
        if (on(p.at)) { if (!cur) { cur = []; out.push(cur); } cur.push(p); } else cur = null;
      }
    }
    return out;
  }

  // Draws the SVG onto the grid. Returns false if it uses something this can't draw.
  const scaledTries = new WeakMap(); // svg -> how many times it was put off for being scaled
  function pixelSvg(svg) {
    if (svg.querySelector('text, image, use, foreignObject')) return false;
    const rect = svg.getBoundingClientRect();
    const cw = svg.clientWidth || rect.width, ch = svg.clientHeight || rect.height;
    if (!rect.width || !rect.height || !cw || !ch) return true; // not showing; try again when it is
    // Shown scaled (in the middle of a grow-in or pop animation): drawn now, its strokes would
    // be thickened by the scale and stay so once it is full size. Keep the picture it has and
    // try again shortly; after about 2 seconds still scaled, it is drawn as it is.
    const scale = rect.width / cw;
    if (Math.abs(scale - 1) > 0.03) {
      const tries = (scaledTries.get(svg) || 0) + 1;
      if (tries <= 12) {
        scaledTries.set(svg, tries);
        setTimeout(() => queue(svg), 160);
        return true;
      }
    }
    scaledTries.delete(svg);
    const B = settings.block;
    const W = Math.max(1, Math.round(cw / B)), H = Math.max(1, Math.round(ch / B));
    // screen position -> grid pixel (undoing any scaling of the page around the SVG)
    const kx = cw / rect.width / (cw / W), ky = ch / rect.height / (ch / H);
    const buf = new Uint8ClampedArray(W * H * 4);
    const put = (i, j, c) => {
      const o = (j * W + i) * 4, a = c[3], da = buf[o + 3] / 255, oa = a + da * (1 - a);
      if (oa <= 0) return;
      for (let k = 0; k < 3; k++) buf[o + k] = (c[k] * a + buf[o + k] * da * (1 - a)) / oa;
      buf[o + 3] = oa * 255;
    };

    // First what each shape needs (cheap), which also makes the picture's key: the same
    // icon at the same size in the same colours (e.g. a row of identical icons, or one
    // redrawn after a change elsewhere) is drawn once.
    const shapes = [];
    let key = W + 'x' + H + '|' + kx.toFixed(4) + ',' + ky.toFixed(4);
    for (const el of svg.querySelectorAll(SHAPES)) {
      if (el.closest(NOT_DRAWN)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none') continue;
      let opacity = 1;
      for (let n = el; n && n !== svg.parentNode; n = n.parentNode) opacity *= parseFloat(getComputedStyle(n).opacity) || 0;
      const fill = paintColor(cs.fill, opacity * (parseFloat(cs.fillOpacity) || 0));
      const stroke = paintColor(cs.stroke, opacity * (parseFloat(cs.strokeOpacity) || 0));
      if (fill === undefined || stroke === undefined) return false;
      if (!fill && !stroke) continue;
      const m = el.getScreenCTM();
      if (!m) continue;
      const sw = parseFloat(cs.strokeWidth) || 0;
      shapes.push({ el, cs, fill, stroke, m, sw });
      key += '#' + shapeKey(el) + '|' + fill + '|' + stroke + '|' + sw + '|' + cs.fillRule + '|' + cs.vectorEffect + '|' + cs.strokeDasharray
        + '|' + [m.a, m.b, m.c, m.d, m.e - rect.left, m.f - rect.top].map(v => v.toFixed(3)).join(',');
    }
    let url = svgPictures.get(key);
    if (!url) {
    for (const { el, cs, fill, stroke, m, sw } of shapes) {
      const toGrid = (x, y) => ({ x: (m.a * x + m.c * y + m.e - rect.left) * kx, y: (m.b * x + m.d * y + m.f - rect.top) * ky });
      const gridPerUnit = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)) * Math.sqrt(kx * ky);
      const parts = outline(el, toGrid, gridPerUnit);
      if (!parts.length) continue;
      // Tiny shapes (dots, eyes) are centred on the grid first, so two equal dots always
      // come out the same shape instead of depending on where each falls between pixels.
      {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const pts of parts) for (const p of pts) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
        if (x1 - x0 <= 4 && y1 - y0 <= 4) {
          const snap = (lo, hi) => { const n = Math.max(1, Math.round(hi - lo)), c = (lo + hi) / 2; return Math.round(c - n / 2) + n / 2 - c; };
          const dx = snap(x0, x1), dy = snap(y0, y1);
          for (const pts of parts) for (const p of pts) { p.x += dx; p.y += dy; }
        }
      }

      // each shape marks its pixels once, so see-through colours don't build up
      const drawCells = (c, fn) => {
        const seen = new Uint8Array(W * H);
        fn((i, j) => { if (i >= 0 && j >= 0 && i < W && j < H && !seen[j * W + i]) { seen[j * W + i] = 1; put(i, j, c); } });
      };
      if (fill) drawCells(fill, mark => fillCells(parts, W, H, cs.fillRule === 'evenodd', mark));
      if (stroke) {
        if (sw > 0) {
          const width = sw * (cs.vectorEffect === 'non-scaling-stroke' ? Math.sqrt(kx * ky) : gridPerUnit);
          const dash = cs.strokeDasharray && cs.strokeDasharray !== 'none'
            ? cs.strokeDasharray.split(/[\s,]+/).map(parseFloat).filter(v => v >= 0) : null;
          const lines = dash && dash.length ? dashed(parts, dash.length % 2 ? dash.concat(dash) : dash) : parts;
          drawCells(stroke, mark => lines.forEach(pts => penLine(pts, width, mark)));
        }
      }
    }

    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    c.getContext('2d').putImageData(new ImageData(buf, W, H), 0, 0);
    url = c.toDataURL();
    if (svgPictures.size > 500) svgPictures.clear();
    svgPictures.set(key, url);
    }
    if (svgState.get(svg) !== url) {
      svgState.set(svg, url);
      svg.style.setProperty('background', `url("${url}") 0 0 / 100% 100% no-repeat`, 'important');
    }
    svg.classList.add('pxr-svg', 'pxr-px');
    return true;
  }

  function clearSvg(svg) {
    if (!svgState.has(svg)) return;
    svg.style.removeProperty('background');
    svg.classList.remove('pxr-svg', 'pxr-px');
    svgState.delete(svg);
  }

  // ============================================================
  // BACKGROUNDS
  // The paint worklet draws every box's background colour (and single linear
  // gradients), so the browser's own is hidden (clipped to the text, under the
  // worklet's fill). Elements with other background images keep theirs: they are
  // marked .pxr-bgimg.
  // ============================================================
  function markBackgrounds(root) {
    for (const el of [root, ...root.querySelectorAll('*')]) {
      if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
      if (el.classList.contains('pxr-px')) continue;
      const img = getComputedStyle(el).backgroundImage;
      // a single linear-gradient is drawn by the worklet, pixel by pixel; anything else stays
      const has = img !== 'none' && !(img.startsWith('linear-gradient(') && img.indexOf('gradient(', 10) === -1);
      if (has !== el.classList.contains('pxr-bgimg')) el.classList.toggle('pxr-bgimg', has);
    }
  }

  // ---- SVG filters: text ink, inputs (and icons that can't be drawn directly) ----
  const svgRoot = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svgRoot.setAttribute('width', '0'); svgRoot.setAttribute('height', '0');
  svgRoot.setAttribute('aria-hidden', 'true');
  svgRoot.classList.add('px-none');
  svgRoot.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
  const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
  svgRoot.appendChild(defs);

  // Filters are written in fractions of the element's size ("objectBoundingBox"):
  // Chrome doesn't measure plain filter coordinates from each element's corner, so a
  // grid written in px would miss most elements. That makes each filter specific to
  // one element size; they are shared between same-sized elements and dropped when unused.
  let cur = { w: 1, h: 1 };

  // Samples one value per pixel of the grid, and fills the pixel with it. Results:
  //  "col"  the sampled colour, fully opaque
  //  "sum"  the samples spread over their pixel (colour and coverage, scaled down)
  //  "cnt"  how much grid landed in each pixel, scaled the same way
  // Usually exactly one screen pixel per grid pixel is sampled. Inside transformed
  // elements the grid can fall between screen pixels and catch two or four; dividing
  // by "cnt" (via un-premultiplying, and comparisons against it) keeps colours and
  // coverage right either way instead of adding samples up.
  //  average = true:  sample the pixel's average (thin strokes aren't skipped)
  //  average = false: sample one exact screen pixel
  function gridSteps(average, block) {
    const k = dpr(), n = Math.max(1, Math.round(block * k));
    const src = average && n > 1 ? 'avg' : 'SourceGraphic';
    const fx = v => v / cur.w, fy = v => v / cur.h;
    const dot = 1 / k, cell = n / k;
    const ones = new Array(n * n).fill(1).join(' ');
    const spread = (input, result) => `<feConvolveMatrix in="${input}" order="${n}" kernelMatrix="${ones}" divisor="${n * n}"
        targetX="${n - 1}" targetY="${n - 1}" edgeMode="none" preserveAlpha="false" result="${result}"/>`;
    if (n === 1) {
      return `<feOffset in="SourceGraphic" dx="0" dy="0" result="sum"/>
        <feFlood flood-color="#000" flood-opacity="1" result="cnt"/>
        <feComponentTransfer in="sum" result="col"><feFuncA type="linear" slope="0" intercept="1"/></feComponentTransfer>`;
    }
    return `
      <feConvolveMatrix in="SourceGraphic" order="${n}" kernelMatrix="${ones}" divisor="${n * n}"
        targetX="0" targetY="0" edgeMode="none" preserveAlpha="false" result="avg"/>
      <feFlood x="0" y="0" width="${fx(dot)}" height="${fy(dot)}" flood-color="#000" result="dot"/>
      <feComposite in="dot" in2="dot" x="0" y="0" width="${fx(cell)}" height="${fy(cell)}" result="cell"/>
      <feTile in="cell" result="grid"/>
      <feComposite in="${src}" in2="grid" operator="in" result="samples"/>
      ${spread('samples', 'sum')}
      ${spread('grid', 'cnt')}
      <feComponentTransfer in="sum" result="col"><feFuncA type="linear" slope="0" intercept="1"/></feComponentTransfer>`;
  }

  // Keeps "col" where the sampled coverage is at least `level` (0-1): sum - level * cnt > 0.
  const coverSteps = level => `
      <feComposite in="sum" in2="cnt" operator="arithmetic" k1="0" k2="1" k3="${-level}" k4="0" result="diff"/>
      <feComponentTransfer in="diff" result="mask"><feFuncA type="linear" slope="255" intercept="0"/></feComponentTransfer>
      <feComposite in="col" in2="mask" operator="in" result="px"/>`;

  const alphaTable = () => Array.from({ length: 20 }, (_, i) => (i / 20 >= settings.ink ? 1 : 0)).join(' ');

  // Channel value (0-255) -> filter table value. Browsers round filter output down,
  // so aim for the middle of the step to land exactly on the intended value.
  const tv = v => Math.min(1, (v + 0.5) / 255).toFixed(5);

  // Snap every pixel to one of the given colours, chosen by brightness.
  function paletteSteps(input, colors) {
    const pal = colors.map(c => ({ c, y: luma(c) })).sort((a, b) => a.y - b.y);
    const pick = [];
    for (let v = 0; v < 256; v++) {
      let i = 0;
      while (i < pal.length - 1 && v > pal[i].y + (1 - settings.ink) * (pal[i + 1].y - pal[i].y)) i++;
      pick.push(pal[i].c);
    }
    const table = ch => pick.map(c => tv(c[ch])).join(' ');
    return `
      <feColorMatrix in="${input}" type="matrix" values="
        0.299 0.587 0.114 0 0  0.299 0.587 0.114 0 0  0.299 0.587 0.114 0 0  0 0 0 1 0" result="lum"/>
      <feComponentTransfer in="lum">
        <feFuncR type="discrete" tableValues="${table(0)}"/>
        <feFuncG type="discrete" tableValues="${table(1)}"/>
        <feFuncB type="discrete" tableValues="${table(2)}"/>
        <feFuncA type="discrete" tableValues="${alphaTable()}"/>
      </feComponentTransfer>`;
  }

  let filterCache = new Map();          // key -> id
  const filterUsers = new Map();        // id -> number of elements using it
  const elementFilter = new WeakMap();  // element -> id
  let filterCount = 0;

  function defineFilter(key, body) {
    key = `${cur.w}x${cur.h}|${dpr()}|${settings.ink}|${key}`;
    if (filterCache.has(key)) return filterCache.get(key);
    const id = 'pxr' + (++filterCount);
    defs.insertAdjacentHTML('beforeend',
      `<filter id="${id}" x="0" y="0" width="1" height="1" filterUnits="objectBoundingBox"
        primitiveUnits="objectBoundingBox" color-interpolation-filters="sRGB">${body()}</filter>`);
    filterCache.set(key, id);
    return id;
  }

  function useFilter(el, id) {
    const old = elementFilter.get(el);
    if (old === id) return;
    if (id) filterUsers.set(id, (filterUsers.get(id) || 0) + 1);
    if (old) {
      const left = (filterUsers.get(old) || 1) - 1;
      if (left > 0) filterUsers.set(old, left);
      else {
        filterUsers.delete(old);
        document.getElementById(old)?.remove();
        for (const [k, v] of filterCache) if (v === old) filterCache.delete(k);
      }
    }
    if (id) { elementFilter.set(el, id); el.style.setProperty('filter', `url(#${id})`); }
    else { elementFilter.delete(el); el.style.removeProperty('filter'); }
  }

  // text: average each pixel, then ink or not
  const inkFilter = () => defineFilter('ink|' + settings.textBlock, () => gridSteps(true, settings.textBlock) + coverSteps(settings.ink));
  // icons: on the main grid, averaged like text (thin light strokes would vanish if only one screen pixel was sampled)
  const iconFilter = () => defineFilter('icon|' + settings.block, () => gridSteps(true, settings.block) + coverSteps(settings.ink));

  // Inputs hold their text outside the page, so it can't be wrapped. Instead the
  // whole input snaps to the colours it uses (box, border, rim, text, placeholder).
  function inputFilter(el) {
    const cs = getComputedStyle(el);
    const seen = new Map();
    const add = c => { if (c && c[3] > 0) seen.set(c.slice(0, 3).join(','), c.slice(0, 3)); };
    const bg = parseColor(cs.backgroundColor);
    add(bg);
    let bordered = false;
    for (const s of ['Top', 'Right', 'Bottom', 'Left']) {
      if (cs['border' + s + 'Style'] !== 'none' && parseFloat(cs['border' + s + 'Width']) > 0) {
        const c = parseColor(cs['border' + s + 'Color']);
        if (c && c[3] > 0) { add(c); bordered = true; }
      }
    }
    if (bg && bg[3] >= 0.999) add(bordered ? mixTo(bg, 255, settings.crease).concat(1) : mixTo(bg, 0, settings.outline).concat(1));
    add(parseColor(cs.color));
    add(parseColor(getComputedStyle(el, '::placeholder').color));
    (el.dataset.pxExtra || '').split(/\s+/).filter(Boolean).forEach(hex => {
      const hh = hex.replace('#', '');
      const full = hh.length === 3 ? hh.split('').map(c => c + c).join('') : hh;
      add([0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16)).concat(1));
    });
    const colors = [...seen.values()];
    if (!colors.length) return null;
    // colours too close in brightness can't be told apart: keep the input as it is
    const ys = colors.map(luma).sort((a, b) => a - b);
    if (ys.some((y, i) => i && y - ys[i - 1] < 2)) return null;
    const key = colors.map(c => c.join(',')).sort().join(';');
    // text-sized grid: the box inside is already drawn on the coarser grid, which this keeps
    return defineFilter('in|' + settings.textBlock + '|' + key, () => gridSteps(true, settings.textBlock) + coverSteps(0.01) + paletteSteps('px', colors));
  }

  // Gives a text run, icon or input the filter for its current size.
  function applyFilter(el) {
    const r = el.getBoundingClientRect();
    if (!settings.on || !r.width || !r.height || el.closest('.px-none')) { useFilter(el, null); return; }
    cur = { w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100 };
    const id = el.matches('input, textarea') ? inputFilter(el)
      : el.tagName.toLowerCase() === 'svg' ? iconFilter() : inkFilter();
    useFilter(el, id);
  }

  function buildSharedFilters() {
    defs.innerHTML = '';
    filterCache = new Map();
    filterUsers.clear();
  }

  // ============================================================
  // PAGE STYLES
  // ============================================================
  const style = document.createElement('style');
  style.textContent = `
    /* boxes: painted as pixels over the background, in place of the border, under the content */
    /* (:where keeps this rule weak, so the exceptions below win) */
    html.pxr-on :where(*:not(.px-none, .px-none *)),
    html.pxr-on :where(*:not(.px-none, .px-none *))::before,
    html.pxr-on :where(*:not(.px-none, .px-none *))::after {
      border-image: paint(px-box) 0 fill / 0 / 0 0 var(--px-ledge) 0 stretch;
    }
    /* not the page itself (it would get an outline round the whole page), SVG insides
       or anything already drawn as pixels */
    html.pxr-on body, html.pxr-on svg *, html.pxr-on .pxr-px { border-image: none; }
    /* the browser's own background colour is hidden under the worklet's fill (clipped to
       the text, which the fill covers); gradients and images (.pxr-bgimg) stay */
    html.pxr-on :where(body *:not(.px-none, .px-none *, .pxr-bgimg, .pxr-px, svg *)),
    html.pxr-on :where(body *:not(.px-none, .px-none *))::before,
    html.pxr-on :where(body *:not(.px-none, .px-none *))::after {
      -webkit-background-clip: text; background-clip: text;
    }
    /* icons drawn as pixels: the image is the SVG's background; its own shapes are hidden */
    /* boxes drawn as images (see BOXES AS IMAGES): no worklet in there, and what has no
       image of its own (given inline) is left to the browser */
    html.pxr-img #blur-stage *, html.pxr-img #blur-stage *::before, html.pxr-img #blur-stage *::after {
      border-image: none; -webkit-background-clip: border-box; background-clip: border-box;
    }
    html.pxr-ink svg.pxr-svg * { visibility: hidden; }
    /* icons that can't be drawn directly: hard edges, then snapped by their filter */
    html.pxr-ink svg:not(.pxr-svg, .px-none, .px-none *) * { shape-rendering: crispEdges; }
    /* rasters drawn on the pixel grid */
    html.pxr-ink .pxr-px { image-rendering: pixelated; }
    html.pxr-ink img.pxr-px { object-fit: fill !important; }
  `;
  function syncVars() {
    const r = document.documentElement.style;
    r.setProperty('--pxr-block', String(settings.block));
    r.setProperty('--pxr-outline', String(settings.outline));
    r.setProperty('--pxr-highlight', String(settings.crease)); // (the boxes' crease edge)
  }

  // ============================================================
  // APPLYING
  // ============================================================
  const ROOTS = '.px, .px-img';
  const resizeWatch = new ResizeObserver(entries => entries.forEach(e => queue(e.target)));
  const watched = new WeakSet();
  const pending = new Set();
  let frame = 0;
  function queue(el) {
    pending.add(el);
    if (!frame) frame = requestAnimationFrame(flushQueue);
  }
  function flushQueue() {
    frame = 0;
    const els = [...pending]; pending.clear();
    els.forEach(applyOne);
  }
  function watch(el) {
    if (!watched.has(el)) { watched.add(el); resizeWatch.observe(el); }
  }

  function applyOne(el) {
    if (!el.isConnected) return;
    if (el.tagName === 'IMG') {
      watch(el);
      if (!el.dataset.pxrLoad) { el.dataset.pxrLoad = '1'; el.addEventListener('load', () => queue(el)); }
      if (settings.on) pixelImage(el); else clearImage(el);
    } else if (el.tagName.toLowerCase() === 'svg') {
      watch(el);
      if (!settings.on || el.closest('.px-none')) { clearSvg(el); useFilter(el, null); }
      else if (pixelSvg(el)) useFilter(el, null);
      else { clearSvg(el); applyFilter(el); }
    } else if (el.matches('.px-t, input, textarea')) {
      watch(el);
      applyFilter(el);
    } else if (el.matches('.px-img') && el.tagName !== 'CANVAS') {
      watch(el);
      if (settings.on) pixelBackground(el); else clearBackground(el);
    }
  }

  function applyWithin(roots) {
    if (settings.on) {
      const pxRoots = new Set();
      for (const r of roots) {
        const host = r.closest('.px');
        if (host) pxRoots.add(host);
        r.querySelectorAll('.px').forEach(el => pxRoots.add(el));
      }
      pxRoots.forEach(wrapText);
    }
    for (const r of roots) {
      for (const el of [r, ...r.querySelectorAll('img, .px-img, .px-t, svg, input, textarea')]) {
        if (el.tagName === 'IMG' || el.matches('.px-img, .px-t')) applyOne(el);
        else if (el.tagName.toLowerCase() === 'svg' && !el.parentElement?.closest('svg') && el !== svgRoot) applyOne(el);
        else if (el.matches('input, textarea') && el.closest('.px')) applyOne(el);
      }
    }
  }

  // ============================================================
  // BOXES AS IMAGES
  // For where the paint worklet's drawing can't be read (the blur shader's picture): the
  // same painter, run here, draws each box into an ordinary image used as its
  // border-image. ::before and ::after are left to the browser.
  // ============================================================
  let imaged = null; // null, or the element whose descendants get images
  let painter = null, paintProps = null;
  const boxPictures = new Map(); // size and styles -> image url
  const stamped = new Map();     // element -> key of the picture it has

  function boxPainter() {
    if (!painter) {
      let Painter;
      new Function('registerPaint', WORKLET)((name, cls) => { Painter = cls; });
      painter = new Painter();
      paintProps = Painter.inputProperties;
    }
    return painter;
  }
  function unstamp(el) {
    if (!stamped.has(el)) return;
    ['border-image', '-webkit-background-clip', 'background-clip'].forEach(p => el.style.removeProperty(p));
    stamped.delete(el);
  }
  function stamp(el) {
    const w = el.offsetWidth, h = el.offsetHeight;
    if (!w || !h) return unstamp(el);
    const cs = getComputedStyle(el);
    const bg = cs.backgroundColor, image = cs.backgroundImage;
    const filled = image.startsWith('linear-gradient(') || (image === 'none' && bg !== 'rgba(0, 0, 0, 0)');
    const inner = cs.getPropertyValue('--px-inner').trim();
    const ledge = Math.max(0, parseFloat(cs.getPropertyValue('--px-ledge')) || 0);
    const bordered = ['Top', 'Right', 'Bottom', 'Left'].some(s => parseFloat(cs['border' + s + 'Width']) > 0);
    if (!filled && !bordered && !ledge && (!inner || inner === 'none')) return unstamp(el);
    boxPainter();
    const values = paintProps.map(p => cs.getPropertyValue(p).trim());
    const k = devicePixelRatio || 1;
    const key = w + 'x' + h + '@' + k + '|' + values.join('|');
    if (stamped.get(el) === key) return;
    let url = boxPictures.get(key);
    if (!url) {
      const c = document.createElement('canvas');
      c.width = Math.round(w * k); c.height = Math.round((h + ledge) * k);
      const ctx = c.getContext('2d');
      ctx.scale(k, k);
      const props = { get: name => ({ toString: () => values[paintProps.indexOf(name)] }) };
      painter.paint(ctx, { width: w, height: h + ledge }, props);
      url = c.toDataURL();
      if (boxPictures.size > 200) boxPictures.clear();
      boxPictures.set(key, url);
    }
    el.style.setProperty('border-image', `url("${url}") 0 fill / 0 / 0 0 ${ledge}px 0 stretch`, 'important');
    // the browser's own fill goes (clipped to the text, which the picture covers)
    for (const p of ['-webkit-background-clip', 'background-clip']) {
      if (filled) el.style.setProperty(p, 'text', 'important'); else el.style.removeProperty(p);
    }
    stamped.set(el, key);
  }
  function stampBoxes() {
    if (!imaged || !settings.on) { [...stamped.keys()].forEach(unstamp); return; }
    stamped.forEach((key, el) => { if (!imaged.contains(el)) unstamp(el); });
    for (const el of imaged.querySelectorAll('*')) {
      if (el instanceof HTMLElement && !el.matches('img, canvas, video, .px-none, .px-none *')) stamp(el);
    }
  }

  function applyAll() {
    // The page styles that hand boxes to the worklet only switch on once the worklet is
    // loaded: anything painted before then would stay blank.
    document.documentElement.classList.toggle('pxr-on', settings.on && workletReady);
    document.documentElement.classList.toggle('pxr-img', !!imaged && settings.on && workletReady);
    document.documentElement.classList.toggle('pxr-ink', settings.on && workletReady);
    syncVars();
    if (settings.on) markBackgrounds(document.body);
    applyWithin([document.body]);
    stampBoxes();
  }

  // SVGs to redraw when something around them changes colour (hover, class changes)
  function queueSvgs(el) {
    if (!el || el.nodeType !== 1) return;
    const own = el.closest('svg');
    if (own && own !== svgRoot) { queue(own.ownerSVGElement ? own.ownerSVGElement : own); return; }
    el.querySelectorAll('svg').forEach(s => { if (s !== svgRoot && !s.parentElement?.closest('svg')) queue(s); });
  }

  function rebuild() {
    document.querySelectorAll('.px-t, svg, input, textarea').forEach(el => elementFilter.delete(el));
    buildSharedFilters();
    applyAll();
    listeners.forEach(fn => { try { fn(settings.on); } catch (e) { console.error(e); } });
  }

  const restyled = new Set();
  function observeChanges() {
    new MutationObserver(records => {
      const roots = new Set();
      for (const rec of records) {
        if (rec.type === 'attributes') {
          const t = rec.target;
          if (t.tagName === 'IMG' && (rec.attributeName === 'src' || rec.attributeName === 'srcset')) queue(t);
          // something shown again: text in it that was hidden when its filter was made had no
          // size then (so got none), and the browser doesn't always report the new size
          if (rec.attributeName === 'hidden' && !t.hidden && settings.on && t.querySelectorAll) {
            t.querySelectorAll('.px-t, input, textarea').forEach(el => { if (el.matches('.px-t') || el.closest('.px')) queue(el); });
          }
          else if (t.matches && t.matches('input, textarea') && t.closest('.px')) queue(t);
          if (rec.attributeName === 'class' && settings.on) {
            const strip = v => (v || '').replace(/\bpxr-\S+/g, '').replace(/\s+/g, ' ').trim();
            if (strip(rec.oldValue) !== strip(t.getAttribute('class'))) {
              if (t.namespaceURI === 'http://www.w3.org/1999/xhtml') restyled.add(t);
              queueSvgs(t);
            }
          }
          continue;
        }
        if (rec.target.nodeType === 1 && rec.target.closest('svg')) continue;
        // new text inside a .px element (e.g. a button's label being changed)
        const host = rec.target.nodeType === 1 && rec.target.closest('.px');
        if (host && settings.on && [...rec.addedNodes].some(n => n.nodeType === 3 || (n.nodeType === 1 && !n.matches('.px-t')))) roots.add(host);
        for (const node of rec.addedNodes) {
          if (node.nodeType !== 1 || node.parentElement?.closest('svg')) continue;
          roots.add(node);
        }
      }
      if (settings.on) {
        roots.forEach(r => { if (r.namespaceURI === 'http://www.w3.org/1999/xhtml') restyled.add(r); });
        restyled.forEach(markBackgrounds);
      }
      restyled.clear();
      if (roots.size) applyWithin([...roots]);
    }).observe(document.body, {
      childList: true, subtree: true,
      attributes: true, attributeOldValue: true, attributeFilter: ['src', 'srcset', 'class', 'disabled', 'hidden']
    });
    // hover colours on icons
    for (const type of ['pointerover', 'pointerout']) {
      document.addEventListener(type, e => {
        if (!settings.on || !e.target.closest) return;
        const host = e.target.closest('button, a, [role="button"], [role="option"]');
        if (host) queueSvgs(host);
      }, true);
    }
    // inputs change colour on focus (e.g. the placeholder)
    document.addEventListener('focusin', e => { if (e.target.matches && e.target.matches('.px input, .px textarea, input.px, textarea.px')) queue(e.target); });
    document.addEventListener('focusout', e => { if (e.target.matches && e.target.matches('.px input, .px textarea, input.px, textarea.px')) queue(e.target); });
  }

  // Rebuild when screen density changes (browser zoom, moving to another monitor).
  function watchDensity() {
    const mq = matchMedia(`(resolution: ${dpr()}dppx)`);
    mq.addEventListener('change', () => { rebuild(); watchDensity(); }, { once: true });
  }

  const listeners = [];
  let ready = null;
  let workletReady = false;

  function start() {
    if (!supported) return;
    document.head.appendChild(style);
    document.body.appendChild(svgRoot);
    buildSharedFilters();
    syncVars();
    observeChanges();
    watchDensity();
    if (settings.on) applyAll();
  }

  if (supported) {
    // Extra outline settings a page can give an element (see the worklet). Registered so
    // that colours and lengths arrive as plain rgb() and px values.
    const reg = (name, syntax, initialValue) => {
      try { CSS.registerProperty({ name, syntax, inherits: false, initialValue }); } catch (e) { /* already registered */ }
    };
    reg('--px-outline-top', '<color> | none', 'none');
    reg('--px-outline-bottom', '<color> | none', 'none');
    reg('--px-inner', '<color> | none', 'none');
    reg('--px-inner-bottom', '<color> | none', 'none');
    reg('--px-inner-w', '<length>', '0px');
    reg('--px-ledge', '<length>', '0px');
    reg('--px-ledge-color', '<color> | none', 'none');
    reg('--px-ledge-rim', '<length>', '0px');
    reg('--px-ledge-rim-color', '<color> | none', 'none');
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    ready = CSS.paintWorklet.addModule(url)
      .then(() => { workletReady = true; if (settings.on && document.body) rebuild(); })
      .catch(e => console.warn('PixelRender: paint worklet failed', e));
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
  }

  window.PixelRender = {
    settings,
    supported,
    ready,
    applyAll,
    // Call after changing settings.
    rebuild,
    // Turn the effect on or off (ignored where unsupported).
    setEnabled(on) {
      settings.on = !!on && supported;
      if (!supported) return;
      if (!settings.on) {
        document.querySelectorAll('img.pxr-px').forEach(clearImage);
        document.querySelectorAll('.px-img.pxr-px:not(img, canvas)').forEach(clearBackground);
        document.querySelectorAll('.px-t, svg, input, textarea').forEach(el => { if (elementFilter.has(el)) useFilter(el, null); });
        document.querySelectorAll('svg.pxr-svg').forEach(clearSvg);
        document.querySelectorAll('.pxr-bgimg').forEach(el => el.classList.remove('pxr-bgimg'));
      }
      rebuild();
    },
    // Draw the boxes inside root as images instead of with the paint worklet (null: back
    // to the worklet). Call stampBoxes() after anything in there changes.
    useBoxImages(root) {
      imaged = root || null;
      if (supported) applyAll();
    },
    stampBoxes,
    // Redraw a canvas the page has just drawn into, as pixels.
    shade,
    // fn(on) runs whenever the effect is turned on/off or rebuilt, so the page can
    // redraw its canvases (shade() changes a canvas's drawing in place).
    onChange(fn) { listeners.push(fn); },
    filterCount: () => defs.children.length
  };
})();
