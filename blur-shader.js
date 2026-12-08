// The screen blur as a shader: one blur whose radius changes smoothly from pixel to pixel,
// instead of stacked layers fading over each other.
//
// It needs "HTML in canvas" (Chrome): the whole app is moved inside a <canvas>, stays live
// and clickable there, and is handed to WebGL as a picture each time it changes.
//
// It has no settings of its own. Every frame it reads the layered blur's current values
// from .screen-blur and its <i> layers (index.html), so the shape, drift, patches and the
// change into the chat view are the same in both.
window.BlurShader = (() => {
  const LAYERS = 5;
  const SOFT = 5; // the most things the blur can be eased off over at once
  // the blur is eased off over these: the voice and camera interfaces, and windows lying
  // on top of other windows (.blur-soft, set by the page)
  const SOFT_ON = '.device, .camera-wrap, .blur-soft';

  const supported = (() => {
    if (!('content' in HTMLCanvasElement.prototype) || !window.WebGL2RenderingContext) return false;
    return 'texElementSubImage2D' in WebGL2RenderingContext.prototype
      && 'updateElementGeometry' in HTMLCanvasElement.prototype;
  })();

  const VERT = `#version 300 es
    void main() {
      vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
      gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
    }`;

  // Run twice: across, then down.
  const FRAG = `#version 300 es
    precision highp float;
    uniform sampler2D src;
    uniform vec2 size;       // canvas, device pixels
    uniform vec2 dir;        // (1,0) or (0,1)
    uniform bool flipOut;    // the last pass turns the picture the right way up
    uniform vec2 centre;     // of the clear area, 0-1 from the top left
    uniform float breathe;
    uniform float curve;     // 1: as the layers; higher: leaves clear more slowly
    uniform float reach;     // how much nearer the centre the blur starts than the layers'
    uniform vec2 patchAt[3];
    uniform float blurPx[${LAYERS}];
    uniform vec2 ring[${LAYERS}];    // from, to
    uniform vec3 patchSize[${LAYERS}]; // width, height, solid part
    uniform vec4 softBox[${SOFT}];   // left, top, right, bottom, canvas pixels from the top left
    uniform float softAmount[${SOFT}]; // 0-1, as it comes and goes
    uniform float softKeep;           // the share of the blur left over such a thing
    uniform float softEdge;           // how far outside it the blur comes back, pixels
    out vec4 colour;

    float patchAlpha(vec2 uv, vec2 at, vec3 s) {
      float t = length((uv - at) / max(s.xy, vec2(0.001)));
      if (s.z >= 0.999) return t <= s.z ? 1.0 : 0.0;
      return 1.0 - clamp((t - s.z) / (1.0 - s.z), 0.0, 1.0);
    }

    // the blur radius (a Gaussian's sigma) at a place on the screen
    float sigmaAt(vec2 uv) {
      float d = length((uv - centre) / vec2(0.72, 0.68));
      // stretch the rise inwards: the far end (the corners, 1.48) stays where it is, and
      // the start (0.52) moves in by "reach"
      d = 1.48 - (1.48 - d) * 0.96 / (0.96 + reach);
      float sum = 0.0, edge = 0.0, most = 0.0; // here; here without patches; at its strongest
      for (int i = 0; i < ${LAYERS}; i++) {
        float from = ring[i].x - breathe, to = ring[i].y - breathe;
        float a = clamp((d - from) / max(to - from, 0.001), 0.0, 1.0);
        float p = 0.0;
        for (int j = 0; j < 3; j++) {
          float q = patchAlpha(uv, patchAt[j], patchSize[i]);
          p += q * (1.0 - p);
        }
        float s = a * p * blurPx[i];
        sum += s * s;
        edge += a * a * blurPx[i] * blurPx[i];
        most += blurPx[i] * blurPx[i];
      }
      if (most <= 0.0) return 0.0;
      // bend the way out from the centre towards an exponential rise, keeping both ends:
      // clear stays clear and the strongest blur stays as strong
      return sqrt(sum) * pow(sqrt(edge / most), curve - 1.0);
    }

    void main() {
      // the picture is stored top row first, so rows count down from the top throughout
      vec2 at = gl_FragCoord.xy;
      if (flipOut) at.y = size.y - at.y;
      vec2 uv = at / size;
      float sigma = sigmaAt(uv);
      float soft = 0.0;
      for (int i = 0; i < ${SOFT}; i++) {
        vec2 out2 = max(max(softBox[i].xy - at, at - softBox[i].zw), 0.0);
        soft = max(soft, softAmount[i] * (1.0 - smoothstep(0.0, softEdge, length(out2))));
      }
      sigma *= mix(1.0, softKeep, soft);
      if (sigma < 0.25) { colour = textureLod(src, uv, 0.0); return; }
      // 25 samples over three sigmas each way; when they sit far apart, read them from
      // a smaller copy of the picture so nothing is skipped
      float stepPx = max(1.0, sigma * 3.0 / 12.0);
      float lod = max(0.0, log2(stepPx) - 0.5);
      vec4 total = vec4(0.0);
      float weight = 0.0;
      for (int k = -12; k <= 12; k++) {
        float o = float(k) * stepPx;
        float w = exp(-0.5 * o * o / (sigma * sigma));
        total += textureLod(src, uv + dir * o / size, lod) * w;
        weight += w;
      }
      colour = total / weight;
    }`;

  let on = null; // everything belonging to the running shader

  // the layered blur's values, as they are right now
  function readParams(blurEl) {
    const num = (style, name) => parseFloat(style.getPropertyValue(name)) || 0;
    const root = getComputedStyle(blurEl);
    const pct = name => num(root, name) / 100;
    const blurPx = [], ring = [], patchSize = [];
    for (const layer of blurEl.children) {
      const s = getComputedStyle(layer);
      blurPx.push(num(s, '--b') * (num(root, '--shader-strength') || 1));
      ring.push(num(s, '--from') / 100, num(s, '--to') / 100);
      patchSize.push(num(s, '--pw') / 100, num(s, '--ph') / 100, num(s, '--pk') / 100);
    }
    return {
      ...readSoft(devicePixelRatio || 1),
      softKeep: num(root, '--shader-soft-keep'),
      softEdge: 1.5 * parseFloat(getComputedStyle(document.documentElement).fontSize) * (devicePixelRatio || 1),
      centre: [pct('--blur-x'), pct('--blur-y')], breathe: pct('--blur-k'),
      curve: num(root, '--shader-curve') || 1, reach: num(root, '--shader-reach'),
      patchAt: [pct('--p1x'), pct('--p1y'), pct('--p2x'), pct('--p2y'), pct('--p3x'), pct('--p3y')],
      blurPx, ring, patchSize
    };
  }

  // where those things are now, each easing in or out as it joins or leaves
  const softAmounts = new Map();
  function readSoft(k) {
    const wanted = new Set(document.querySelectorAll(SOFT_ON));
    // a newcomer is eased off at once (a window that pops up would otherwise show blurred
    // and then sharpen); only leaving fades
    wanted.forEach(el => { if (!softAmounts.has(el)) softAmounts.set(el, 1); });
    const found = [];
    softAmounts.forEach((was, el) => {
      const r = el.getBoundingClientRect(), target = wanted.has(el) ? 1 : 0;
      let a = was + (target - was) * 0.08;
      if (Math.abs(target - a) < 0.01) a = target;
      if (!r.width || (!a && !target)) { softAmounts.delete(el); return; }
      softAmounts.set(el, a);
      found.push({ box: [r.left * k, r.top * k, r.right * k, r.bottom * k].map(Math.round), a });
    });
    found.sort((p, q) => q.a - p.a);
    const boxes = new Array(SOFT * 4).fill(-1e5), amounts = new Array(SOFT).fill(0);
    found.slice(0, SOFT).forEach((f, i) => { boxes.splice(i * 4, 4, ...f.box); amounts[i] = f.a; });
    return { softBox: boxes, softAmount: amounts };
  }

  function program(gl) {
    const make = (type, code) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, code); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, make(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, make(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  function texture(gl) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  // move elements (they keep their listeners and contents), keeping focus
  function move(nodes, into, before) {
    const focused = document.activeElement;
    nodes.forEach(n => into.insertBefore(n, before || null));
    if (focused && focused !== document.body && focused.isConnected) focused.focus({ preventScroll: true });
  }

  // Chrome can draw a canvas or video that sits inside the drawn part in the wrong place (a
  // second picture of it near the screen's top left). So in shader mode those are hidden
  // altogether, and a plain box holding a copy of their picture stands exactly where each is.
  const copies = new Map(); // canvas or video -> { box, frame (video), at (last copy) }
  function copyOf(el) {
    let c = copies.get(el);
    if (!c) {
      const box = document.createElement('div');
      box.className = 'shader-copy px-none';
      box.setAttribute('aria-hidden', 'true');
      el.after(box);
      el.classList.add('shader-copied');
      copies.set(el, c = { box, frame: null, at: 0 });
    }
    return c;
  }
  // keep a copy's box on top of its original, in the same shape
  function place(el, c) {
    const shown = el.isConnected && el.offsetWidth > 0;
    const s = shown ? getComputedStyle(el) : null;
    const css = !shown ? 'display:none' :
      `left:${el.offsetLeft}px;top:${el.offsetTop}px;width:${el.offsetWidth}px;height:${el.offsetHeight}px;` +
      `transform:${s.transform};transform-origin:${s.transformOrigin};border-radius:${s.borderRadius};` +
      `opacity:${s.opacity};z-index:${s.zIndex};image-rendering:${s.imageRendering}`;
    if (c.css !== css) { c.css = css; c.box.style.cssText = css; if (c.picture) c.box.style.backgroundImage = c.picture; }
  }
  function show(el, url) {
    const c = copyOf(el);
    c.picture = `url("${url}")`;
    c.box.style.backgroundImage = c.picture;
    place(el, c);
  }
  // the page calls this after drawing into a canvas
  function mirror(canvas) {
    if (on && canvas.width && canvas.height) show(canvas, canvas.toDataURL());
  }
  // every frame: the boxes follow their originals, and live video is copied 15 times a second
  function follow(stage, now) {
    for (const v of stage.querySelectorAll('video')) {
      const w = v.offsetWidth, h = v.offsetHeight;
      // (a video the page keeps invisible, only as a source, needs no copy)
      if (w < 8 || h < 8 || !v.videoWidth || (!copies.has(v) && getComputedStyle(v).opacity === '0')) continue;
      const c = copyOf(v);
      if (now - c.at < 66) continue;
      c.at = now;
      const f = c.frame || (c.frame = document.createElement('canvas'));
      if (f.width !== w || f.height !== h) { f.width = w; f.height = h; }
      // cropped to fill the box, as the video itself is
      const k = Math.max(w / v.videoWidth, h / v.videoHeight);
      f.getContext('2d').drawImage(v, (w - v.videoWidth * k) / 2, (h - v.videoHeight * k) / 2, v.videoWidth * k, v.videoHeight * k);
      show(v, f.toDataURL('image/jpeg', 0.85));
    }
    copies.forEach((c, el) => place(el, c));
  }
  function removeCopies() {
    copies.forEach((c, el) => { c.box.remove(); el.classList.remove('shader-copied'); });
    copies.clear();
  }

  // onFail is called if the browser turns out not to manage it after all
  function enable(onFail) {
    if (on || !supported) return;
    const blurEl = document.querySelector('.screen-blur');
    const canvas = document.createElement('canvas');
    canvas.id = 'blur-canvas';
    canvas.setAttribute('content', 'drawable');
    const stage = document.createElement('div');
    stage.id = 'blur-stage';
    stage.setAttribute('drawable', '');
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false });
    if (!gl) { onFail && onFail(new Error('no WebGL2')); return; }

    let prog, uniforms;
    try { prog = program(gl); } catch (e) { onFail && onFail(e); return; }
    uniforms = {};
    for (const n of ['src', 'size', 'dir', 'flipOut', 'centre', 'breathe', 'curve', 'reach', 'patchAt', 'blurPx', 'ring', 'patchSize', 'softBox', 'softAmount', 'softKeep', 'softEdge'])
      uniforms[n] = gl.getUniformLocation(prog, n);

    const page = texture(gl), half = texture(gl), target = gl.createFramebuffer();
    let width = 0, height = 0, uploaded = false, lastKey = '', raf = 0;

    function resize() {
      const k = devicePixelRatio || 1;
      const w = Math.round(innerWidth * k), h = Math.round(innerHeight * k);
      if (w === width && h === height) return;
      width = w; height = h;
      canvas.width = w; canvas.height = h;
      for (const t of [page, half]) {
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.generateMipmap(gl.TEXTURE_2D);
      }
      uploaded = false; lastKey = '';
      canvas.requestPaint();
    }

    function draw(params) {
      const k = devicePixelRatio || 1;
      gl.useProgram(prog);
      gl.viewport(0, 0, width, height);
      gl.uniform1i(uniforms.src, 0);
      gl.uniform2f(uniforms.size, width, height);
      gl.uniform2fv(uniforms.centre, params.centre);
      gl.uniform1f(uniforms.breathe, params.breathe);
      gl.uniform1f(uniforms.curve, params.curve);
      gl.uniform1f(uniforms.reach, params.reach);
      gl.uniform2fv(uniforms.patchAt, params.patchAt);
      gl.uniform1fv(uniforms.blurPx, params.blurPx.map(b => b * k));
      gl.uniform2fv(uniforms.ring, params.ring);
      gl.uniform3fv(uniforms.patchSize, params.patchSize);
      gl.uniform4fv(uniforms.softBox, params.softBox);
      gl.uniform1fv(uniforms.softAmount, params.softAmount);
      gl.uniform1f(uniforms.softKeep, params.softKeep);
      gl.uniform1f(uniforms.softEdge, params.softEdge);
      // across, into the half-done picture
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, half, 0);
      gl.bindTexture(gl.TEXTURE_2D, page);
      gl.uniform2f(uniforms.dir, 1, 0);
      gl.uniform1i(uniforms.flipOut, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      // down, onto the screen
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, half);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.uniform2f(uniforms.dir, 0, 1);
      gl.uniform1i(uniforms.flipOut, 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function render(force) {
      if (!uploaded) return;
      const params = readParams(blurEl);
      const key = JSON.stringify(params);
      if (!force && key === lastKey) return; // nothing has moved
      lastKey = key;
      draw(params);
    }

    let restamp = 0, restamped = 0;
    function onPaint() {
      // at most 20 times a second, the last change always included
      if (!restamp) restamp = setTimeout(() => {
        restamp = 0; restamped = performance.now();
        window.PixelRender?.stampBoxes();
      }, Math.max(0, restamped + 50 - performance.now()));
      try {
        gl.bindTexture(gl.TEXTURE_2D, page);
        gl.texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, stage, { width, height });
        gl.generateMipmap(gl.TEXTURE_2D);
        // where the app is, for the mouse: exactly where it is drawn
        canvas.updateElementGeometry(stage, { canvasTransform: new DOMMatrix() });
        uploaded = true;
        render(true);
      } catch (e) {
        // the first paint can come before the page is ready to be read; later ones count
        if (uploaded) { console.warn('blur shader:', e); }
      }
    }

    const children = [...document.body.children]
      // (.above-screen: the corner controls, which stay out of the blur)
      .filter(n => n !== blurEl && n.tagName !== 'SCRIPT' && !n.classList.contains('above-screen'));
    const anchor = document.createComment('app');
    document.body.insertBefore(anchor, children[0]);
    canvas.addEventListener('paint', onPaint);
    canvas.appendChild(stage);
    document.body.insertBefore(canvas, anchor);
    move(children, stage);
    // anything added to the page later (the pixel filters' definitions) joins it: filters
    // only reach the picture if they are inside the drawn part
    const adopt = new MutationObserver(() => {
      const late = [...document.body.children].filter(n => n.tagName === 'svg');
      if (late.length) { move(late, stage); children.push(...late); }
    });
    adopt.observe(document.body, { childList: true });
    document.documentElement.classList.add('blur-shader');
    // boxes drawn by a paint worklet don't come through in the picture, so there they are
    // drawn as images instead, again whenever something in the picture changes
    window.PixelRender?.useBoxImages(stage);

    function tick(now) { follow(stage, now); render(false); raf = requestAnimationFrame(tick); }
    addEventListener('resize', resize);
    resize();
    canvas.requestPaint();
    raf = requestAnimationFrame(tick);
    // canvases already drawn (all but the wallpaper, which fills the screen from its
    // corner and so lands right); once `on` is set, below
    queueMicrotask(() => stage.querySelectorAll('canvas:not(#sky)').forEach(mirror));
    const watchdog = setTimeout(() => {
      if (!uploaded) { disable(); onFail && onFail(new Error('the page could not be drawn')); }
    }, 2000);

    on = {
      stop() {
        cancelAnimationFrame(raf); clearTimeout(watchdog);
        removeEventListener('resize', resize);
        canvas.removeEventListener('paint', onPaint);
        adopt.disconnect();
        move(children, document.body, anchor);
        anchor.remove(); canvas.remove();
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        removeCopies();
        document.documentElement.classList.remove('blur-shader');
        clearTimeout(restamp); restamp = 0;
        window.PixelRender?.useBoxImages(null);
      }
    };
  }

  function disable() {
    if (!on) return;
    on.stop(); on = null;
  }

  return { supported, enable, disable, mirror };
})();
