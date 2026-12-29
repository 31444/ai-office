/*
 * Nexus — 月白登录页的粒子标志背景。
 * 只负责视觉；账号流程在 index.html 的登录门中。
 * 4,000 余次逐粒子图像绘制在软件渲染设备上很慢，所以这里使用批量矢量绘制：
 * 约 3,200 个由透明标志取样得到的核心粒子，加上三层低透明度的光晕。
 */
(() => {
  "use strict";

  const LOGO_SRC = "./login-mark.png";
  const TAU = Math.PI * 2;
  const CYCLE = 15.5;
  const GATHER_START = 1.0;
  const GATHER_END = 5.0;
  const BURST_START = 8.6;
  const BURST_END = 10.0;
  const STATIC_TIME = 6.9;
  const TONE_COUNT = 12;
  const SAMPLE_STEP = 16;
  const HALO_FRACTION = 0.3;
  const HALO_BANDS = 3;
  const HALO_LAYERS = 3;
  const HALO_LAYER_RADII = [1.0, 0.68, 0.4];
  const HALO_LAYER_WEIGHTS = [0.3, 0.62, 1.0];
  const HALO_ALPHAS = [0.034, 0.062, 0.098];
  const FRAME_MS = 1000 / 60;
  const DAY_STOPS = [
    [0.0, [7, 23, 46]],
    [0.35, [21, 52, 94]],
    [0.66, [43, 89, 152]],
    [1.0, [90, 137, 199]],
  ];

  const gate = document.getElementById("authGate");
  const hero = document.getElementById("gateHero");
  const canvas = document.getElementById("gateFx");
  if (!gate || !hero || !canvas) {
    return;
  }
  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) {
    return;
  }
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const S = {
    ready: false,
    active: gate.dataset.state !== "hidden",
    manual: reducedMotion,
    time: reducedMotion ? STATIC_TIME : 0,
    raf: 0,
    startedAt: 0,
    lastDraw: 0,
    frames: 0,
    lastDrawMs: 0,
    W: 0,
    H: 0,
    DPR: 1,
    particles: [],
    aspect: 1.02,
    haloRgb: [],
    coreCss: [],
    buckets: [],
    bufX: null,
    bufY: null,
    bufAlpha: null,
    bufD: null,
    bufHalo: null,
    scatterCache: new Map(),
    layout: { top: 0, bottom: 0, availW: 0, availH: 0, size: 200, cx: 0, cy: 0 },
  };

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const lerp = (from, to, amount) => from + (to - from) * amount;
  const smooth = (value) => value * value * (3 - 2 * value);
  const easeInOutCubic = (value) =>
    value < 0.5 ? 4 * value * value * value : 1 - Math.pow(-2 * value + 2, 3) / 2;

  function hash32(number) {
    let value = number | 0;
    value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
    value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
    value ^= value >>> 16;
    return (value >>> 0) / 4294967296;
  }

  function rnd(index, salt, cycle = 0) {
    return hash32(
      Math.imul(index + 1, 0x9e3779b1) ^
        Math.imul(salt + 31, 0x85ebca6b) ^
        Math.imul(cycle + 1, 0xc2b2ae35)
    );
  }

  function rgbString(rgb, alpha) {
    return `rgba(${Math.round(rgb[0])},${Math.round(rgb[1])},${Math.round(rgb[2])},${alpha})`;
  }

  function mixRgb(from, to, amount) {
    return [
      lerp(from[0], to[0], amount),
      lerp(from[1], to[1], amount),
      lerp(from[2], to[2], amount),
    ];
  }

  function sampleStops(stops, position) {
    const t = clamp(position, 0, 1);
    for (let index = 0; index < stops.length - 1; index += 1) {
      const left = stops[index];
      const right = stops[index + 1];
      if (t <= right[0]) {
        const span = right[0] - left[0] || 1;
        return mixRgb(left[1], right[1], (t - left[0]) / span);
      }
    }
    return stops[stops.length - 1][1].slice();
  }

  function buildPalette() {
    S.haloRgb = [];
    S.coreCss = [];
    for (let tone = 0; tone < TONE_COUNT; tone += 1) {
      const rgb = sampleStops(DAY_STOPS, tone / (TONE_COUNT - 1));
      const glowRgb = mixRgb(rgb, [68, 136, 235], 0.34);
      S.haloRgb.push(glowRgb);
      S.coreCss.push(
        `rgb(${Math.round(rgb[0])},${Math.round(rgb[1])},${Math.round(rgb[2])})`
      );
    }
  }

  function scatterPosition(index, cycle, channel) {
    let cloud = S.scatterCache.get(cycle);
    if (!cloud) {
      cloud = { x: new Float32Array(S.particles.length), y: new Float32Array(S.particles.length) };
      for (let i = 0; i < S.particles.length; i += 1) {
        const flip = rnd(i, 211, cycle) < 0.5;
        const u = rnd(i, 101, cycle);
        const v = rnd(i, 103, cycle);
        cloud.x[i] = (-0.035 + 1.07 * (flip ? 1 - u : u)) * S.W;
        cloud.y[i] = (-0.035 + 1.07 * v) * S.H;
      }
      S.scatterCache.set(cycle, cloud);
      if (S.scatterCache.size > 4) {
        const oldest = S.scatterCache.keys().next().value;
        S.scatterCache.delete(oldest);
      }
    }
    return channel === "x" ? cloud.x[index] : cloud.y[index];
  }

  function scatterXY(particle, index, cycle, time) {
    const drift = particle.driftAmp;
    return {
      x:
        scatterPosition(index, cycle, "x") +
        Math.sin(time * particle.driftSpeed + particle.phase) * drift,
      y:
        scatterPosition(index, cycle, "y") +
        Math.cos(time * particle.driftSpeed * 0.83 + particle.phase * 1.7) * drift * 0.8,
    };
  }

  function cyclePose(cycle) {
    const base = S.layout.size;
    const logoHeight = base * S.aspect;
    const rangeX = Math.max(0, (S.layout.availW - base * 1.1) / 2) * 0.82;
    const rangeY = Math.max(0, (S.layout.availH - logoHeight * 1.1) / 2) * 0.82;
    const presets = [
      [0.0, -0.22, -0.024, 1.0],
      [0.74, 0.46, 0.052, 0.965],
      [-0.76, 0.23, -0.055, 1.022],
      [0.4, -0.5, 0.036, 0.982],
      [-0.5, 0.52, -0.04, 1.012],
      [0.84, -0.2, 0.028, 0.972],
    ];
    let preset;
    if (cycle < presets.length) {
      preset = presets[cycle];
    } else {
      preset = [
        (rnd(cycle, 301, 17) * 2 - 1) * 0.8,
        (rnd(cycle, 303, 17) * 2 - 1) * 0.68,
        (rnd(cycle, 307, 17) * 2 - 1) * 0.065,
        0.955 + rnd(cycle, 311, 17) * 0.08,
      ];
    }
    return {
      dx: preset[0] * rangeX,
      dy: preset[1] * rangeY,
      rot: preset[2],
      scale: preset[3],
    };
  }

  function getPose(cycle, localTime) {
    const pose = cyclePose(cycle);
    const base = S.layout.size;
    const breatheX = Math.sin(localTime * 0.82 + cycle * 1.37) * base * 0.013;
    const breatheY = Math.cos(localTime * 0.74 + cycle * 0.91) * base * 0.010;
    const breath = 1 + Math.sin(localTime * 0.9 + cycle * 1.1) * 0.008;
    const rotation = pose.rot + Math.sin(localTime * 0.62 + cycle * 0.73) * 0.011;
    return {
      cx: S.layout.cx + pose.dx + breatheX,
      cy: S.layout.cy + pose.dy + breatheY,
      size: base * pose.scale * breath,
      rot: rotation,
      cos: Math.cos(rotation),
      sin: Math.sin(rotation),
    };
  }

  function makeTarget(P, pose, time, jitterScale) {
    const jitterX = Math.sin(time * P.twSpeed + P.phase * 5.3) * P.jitter * jitterScale;
    const jitterY = Math.cos(time * P.twSpeed * 0.86 + P.phase * 3.1) * P.jitter * jitterScale;
    const nx = P.nx + P.jx;
    const ny = P.ny + P.jy;
    const x = nx * pose.cos - ny * pose.sin;
    const y = nx * pose.sin + ny * pose.cos;
    return {
      x: pose.cx + x * pose.size + jitterX,
      y: pose.cy + y * pose.size + jitterY,
    };
  }

  function buildParticles(image) {
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    const buffer = document.createElement("canvas");
    buffer.width = width;
    buffer.height = height;
    const bufferContext = buffer.getContext("2d", { willReadFrequently: true });
    bufferContext.drawImage(image, 0, 0);
    const pixels = bufferContext.getImageData(0, 0, width, height).data;
    const particles = [];
    const buckets = Array.from({ length: TONE_COUNT }, () => []);

    for (let y = Math.floor(SAMPLE_STEP / 2); y < height; y += SAMPLE_STEP) {
      for (let x = Math.floor(SAMPLE_STEP / 2); x < width; x += SAMPLE_STEP) {
        const offset = (y * width + x) * 4;
        const alpha = pixels[offset + 3];
        const red = pixels[offset];
        const green = pixels[offset + 1];
        const blue = pixels[offset + 2];
        const luminance = (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
        if (alpha < 160 || luminance >= 246 / 255) {
          continue;
        }

        const index = particles.length;
        const darkness = clamp((luminance - 0.06) / 0.84, 0, 1);
        const toneIndex = clamp(Math.round(darkness * (TONE_COUNT - 1)), 0, TONE_COUNT - 1);
        const bias = rnd(index, 1);
        const large = rnd(index, 2) < 0.016;
        const glow = large || rnd(index, 31) < HALO_FRACTION;
        const scatterSize = (large ? 2.7 : 0.88) + rnd(index, 11) * 1.02;
        const logoSize = (large ? 2.75 : 1.28) + bias * 1.04;

        particles.push({
          index,
          nx: (x - width / 2) / width,
          ny: (y - height / 2) / width,
          jx: (rnd(index, 21) - 0.5) * 0.009,
          jy: (rnd(index, 22) - 0.5) * 0.009,
          tone: toneIndex,
          bias,
          large,
          glow,
          scatterSize,
          logoSize,
          scatterAlpha: (large ? 0.27 : 0.22) + rnd(index, 12) * 0.48,
          logoAlpha: 0.77 + bias * 0.23,
          delay: rnd(index, 3) * 0.34,
          swirlAngle: rnd(index, 4) * TAU,
          swirlDir: rnd(index, 5) < 0.5 ? -1 : 1,
          swirlMag: 9 + rnd(index, 6) * 31,
          phase: rnd(index, 7) * TAU,
          twSpeed: 0.8 + rnd(index, 8) * 1.7,
          driftSpeed: 0.24 + rnd(index, 9) * 0.42,
          driftAmp: 4 + rnd(index, 10) * 9,
          jitter: 0.34 + rnd(index, 13) * 0.6,
        });
        buckets[toneIndex].push(index);
      }
    }

    S.aspect = height / width;
    S.particles = particles;
    S.buckets = buckets;
    const count = particles.length;
    S.bufX = new Float32Array(count);
    S.bufY = new Float32Array(count);
    S.bufAlpha = new Float32Array(count);
    S.bufD = new Float32Array(count);
    S.bufHalo = new Float32Array(count);
    S.scatterCache.clear();
  }

  function configureCanvas() {
    S.DPR = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.max(1, Math.round(S.W * S.DPR));
    const pixelHeight = Math.max(1, Math.round(S.H * S.DPR));
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
  }

  function measure() {
    const heroRect = hero.getBoundingClientRect();
    if (heroRect.height < 40) {
      return;
    }
    S.W = window.innerWidth;
    S.H = window.innerHeight;
    const top = Math.max(heroRect.top + 8, 10);
    const bottom = Math.max(top + 50, heroRect.bottom - 4);
    const availH = bottom - top;
    const availW = Math.min(Math.max(260, S.W - 48), 336);
    const size = Math.max(112, Math.min(availW * 0.72, availH * 0.78, 326));
    S.layout = {
      top,
      bottom,
      availW,
      availH,
      size,
      cx: S.W / 2,
      cy: top + availH / 2,
    };
    S.scatterCache.clear();
    configureCanvas();
  }

  function drawAura(pose, strength) {
    if (strength <= 0.004) {
      return;
    }
    const radius = Math.max(150, pose.size * 1.28);
    const gradient = ctx.createRadialGradient(
      pose.cx,
      pose.cy,
      pose.size * 0.06,
      pose.cx,
      pose.cy,
      radius
    );
    gradient.addColorStop(0, `rgba(82,142,240,${0.13 * strength})`);
    gradient.addColorStop(0.34, `rgba(96,154,245,${0.06 * strength})`);
    gradient.addColorStop(0.7, `rgba(93,148,232,${0.016 * strength})`);
    gradient.addColorStop(1, "rgba(93,148,232,0)");
    ctx.fillStyle = gradient;
    ctx.fillRect(pose.cx - radius, pose.cy - radius, radius * 2, radius * 2);
  }

  function record(P, x, y, alpha, diameter, halo) {
    const index = P.index;
    S.bufX[index] = x;
    S.bufY[index] = y;
    S.bufAlpha[index] = alpha;
    S.bufD[index] = diameter;
    S.bufHalo[index] = halo;
  }

  function flushFrame() {
    const groupCount = TONE_COUNT * HALO_BANDS * HALO_LAYERS;
    const paths = new Array(groupCount);
    for (let slot = 0; slot < groupCount; slot += 1) {
      paths[slot] = new Path2D();
    }

    const particles = S.particles;
    for (let index = 0; index < particles.length; index += 1) {
      const P = particles[index];
      if (!P.glow) {
        continue;
      }
      const strength = clamp(S.bufAlpha[index], 0, 1);
      if (strength < 0.1) {
        continue;
      }
      const haloRadius = S.bufHalo[index] * 0.4;
      if (haloRadius < 0.55) {
        continue;
      }
      const band = Math.min(HALO_BANDS - 1, Math.floor(strength * HALO_BANDS));
      const x = S.bufX[index];
      const y = S.bufY[index];
      for (let layer = 0; layer < HALO_LAYERS; layer += 1) {
        const radius = haloRadius * HALO_LAYER_RADII[layer];
        const path = paths[(P.tone * HALO_BANDS + band) * HALO_LAYERS + layer];
        path.moveTo(x + radius, y);
        path.arc(x, y, radius, 0, TAU);
      }
    }

    for (let tone = 0; tone < TONE_COUNT; tone += 1) {
      const rgb = S.haloRgb[tone];
      for (let band = 0; band < HALO_BANDS; band += 1) {
        const baseAlpha = HALO_ALPHAS[band];
        for (let layer = 0; layer < HALO_LAYERS; layer += 1) {
          const path = paths[(tone * HALO_BANDS + band) * HALO_LAYERS + layer];
          ctx.fillStyle = rgbString(rgb, baseAlpha * HALO_LAYER_WEIGHTS[layer]);
          ctx.fill(path);
        }
      }
    }

    for (let tone = 0; tone < TONE_COUNT; tone += 1) {
      ctx.fillStyle = S.coreCss[tone];
      const bucket = S.buckets[tone];
      for (let slot = 0; slot < bucket.length; slot += 1) {
        const index = bucket[slot];
        const alpha = S.bufAlpha[index];
        if (alpha <= 0.004) {
          continue;
        }
        const diameter = S.bufD[index];
        if (diameter <= 0.2) {
          continue;
        }
        ctx.globalAlpha = alpha > 1 ? 1 : alpha;
        ctx.beginPath();
        ctx.arc(S.bufX[index], S.bufY[index], diameter * 0.5, 0, TAU);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }

  function drawFrame(time) {
    if (!S.ready) {
      return;
    }
    const width = S.W;
    const height = S.H;
    ctx.setTransform(S.DPR, 0, 0, S.DPR, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, width, height);

    const cycle = Math.floor(time / CYCLE);
    const local = time - cycle * CYCLE;
    const particles = S.particles;
    const sizeScale = clamp(S.W / 390, 0.88, 1.3);
    const scatterHalo = 5.0;
    const logoHalo = 3.45;
    const holdRamp = smooth(clamp((local - GATHER_END) / 0.8, 0, 1));

    let auraStrength = 0;
    let auraPose = null;
    if (local >= GATHER_START && local < BURST_END) {
      if (local < GATHER_END) {
        const progress = (local - GATHER_START) / (GATHER_END - GATHER_START);
        auraStrength = Math.pow(progress, 2.1) * 0.9;
        auraPose = getPose(cycle, local);
      } else if (local < BURST_START) {
        auraStrength = 0.9 + 0.08 * Math.sin((local - GATHER_END) * 1.5);
        auraPose = getPose(cycle, local);
      } else {
        const q = (local - BURST_START) / (BURST_END - BURST_START);
        auraStrength =
          (0.9 + 0.08 * Math.sin((BURST_START - GATHER_END) * 1.5)) *
          Math.pow(1 - q, 2.1);
        auraPose = getPose(cycle, BURST_START);
      }
      if (auraPose) {
        drawAura(auraPose, auraStrength);
      }
    }

    if (local < GATHER_START || local >= BURST_END) {
      const scatterCycle = local >= BURST_END ? cycle + 1 : cycle;
      for (let index = 0; index < particles.length; index += 1) {
        const P = particles[index];
        const position = scatterXY(P, index, scatterCycle, time);
        const twinkle = Math.sin(time * P.twSpeed + P.phase * 2.1);
        const alpha = P.scatterAlpha * (0.82 + 0.18 * twinkle);
        const diameter = P.scatterSize * sizeScale * (0.94 + 0.08 * twinkle);
        record(P, position.x, position.y, alpha, diameter, diameter * scatterHalo);
      }
      flushFrame();
      return;
    }

    if (local < GATHER_END) {
      const progress = (local - GATHER_START) / (GATHER_END - GATHER_START);
      const pose = getPose(cycle, local);
      const poseScale = clamp(pose.size / 230, 0.78, 1.35);
      for (let index = 0; index < particles.length; index += 1) {
        const P = particles[index];
        const start = scatterXY(P, index, cycle, time);
        const localProgress = clamp((progress - P.delay) / (1 - P.delay), 0, 1);
        const eased = easeInOutCubic(localProgress);
        const target = makeTarget(P, pose, time, poseScale);
        const arc = Math.sin(Math.PI * localProgress);
        const angle = P.swirlAngle + P.swirlDir * localProgress * 1.6;
        const swirl = arc * P.swirlMag * poseScale * (1 - 0.36 * progress);
        const x = lerp(start.x, target.x, eased) + Math.cos(angle) * swirl;
        const y = lerp(start.y, target.y, eased) + Math.sin(angle) * swirl;
        const twinkle = Math.sin(time * P.twSpeed + P.phase * 2.1);
        const startDiameter = P.scatterSize * sizeScale * (0.94 + 0.08 * twinkle);
        const startAlpha = P.scatterAlpha * (0.82 + 0.18 * twinkle);
        const logoDiameter = P.logoSize * (pose.size / 230);
        const alpha = lerp(startAlpha, P.logoAlpha, smooth(eased));
        const diameter = lerp(startDiameter, logoDiameter, eased);
        const halo = diameter * lerp(scatterHalo, logoHalo, eased);
        record(P, x, y, alpha, diameter, halo);
      }
      flushFrame();
      return;
    }

    if (local < BURST_START) {
      const pose = getPose(cycle, local);
      const poseScale = clamp(pose.size / 230, 0.78, 1.35);
      for (let index = 0; index < particles.length; index += 1) {
        const P = particles[index];
        const target = makeTarget(P, pose, time, poseScale);
        const shimmer = holdRamp * Math.sin(time * P.twSpeed * 1.35 + P.phase * 3.2);
        const alpha = clamp(P.logoAlpha * (1 + 0.035 * shimmer), 0, 1);
        const diameter = P.logoSize * (pose.size / 230) * (1 + 0.055 * shimmer);
        const halo =
          diameter *
          logoHalo *
          (1 + 0.025 * holdRamp * Math.sin(time * P.twSpeed * 0.8 + P.phase));
        record(P, target.x, target.y, alpha, diameter, halo);
      }
      flushFrame();
      return;
    }

    const burst = (local - BURST_START) / (BURST_END - BURST_START);
    const burstEase = 1 - Math.pow(1 - burst, 2.55);
    const burstArc = Math.sin(Math.PI * burst);
    const originPose = getPose(cycle, BURST_START);
    const originScale = clamp(originPose.size / 230, 0.78, 1.35);
    const originTime = cycle * CYCLE + BURST_START;
    for (let index = 0; index < particles.length; index += 1) {
      const P = particles[index];
      const origin = makeTarget(P, originPose, originTime, originScale);
      const destination = scatterXY(P, index, cycle + 1, time);
      const angle = P.swirlAngle + P.swirlDir * burst * 1.7;
      const swirl = burstArc * P.swirlMag * sizeScale * 1.28;
      const x = lerp(origin.x, destination.x, burstEase) + Math.cos(angle) * swirl;
      const y = lerp(origin.y, destination.y, burstEase) + Math.sin(angle) * swirl;
      const originShimmer = Math.sin(originTime * P.twSpeed * 1.35 + P.phase * 3.2);
      const startAlpha = clamp(P.logoAlpha * (1 + 0.035 * originShimmer), 0, 1);
      const startDiameter =
        P.logoSize * (originPose.size / 230) * (1 + 0.055 * originShimmer);
      const startHalo =
        startDiameter *
        logoHalo *
        (1 + 0.025 * Math.sin(originTime * P.twSpeed * 0.8 + P.phase));
      const twinkle = Math.sin(time * P.twSpeed + P.phase * 2.1);
      const endAlpha = P.scatterAlpha * (0.82 + 0.18 * twinkle);
      const endDiameter = P.scatterSize * sizeScale * (0.94 + 0.08 * twinkle);
      const endHalo = endDiameter * scatterHalo;
      const alpha = lerp(startAlpha, endAlpha, smooth(burstEase));
      const diameter = lerp(startDiameter, endDiameter, burstEase) * (1 + 0.12 * burstArc);
      const halo = lerp(startHalo, endHalo, burstEase) * (1 + 0.08 * burstArc);
      record(P, x, y, alpha, diameter, halo);
    }
    flushFrame();
  }

  let measureFrame = 0;
  function scheduleMeasure() {
    if (measureFrame) {
      return;
    }
    measureFrame = window.requestAnimationFrame(() => {
      measureFrame = 0;
      if (!S.active) {
        return;
      }
      measure();
      if (S.ready && S.manual) {
        drawFrame(S.time);
      }
    });
  }

  function tick(now) {
    if (!S.active) {
      S.raf = 0;
      return;
    }
    S.raf = window.requestAnimationFrame(tick);
    if (!S.startedAt) {
      S.startedAt = now;
      S.lastDraw = 0;
    }
    const elapsed = now - S.startedAt;
    if (elapsed - S.lastDraw < FRAME_MS - 3) {
      return;
    }
    S.lastDraw = elapsed;
    S.time = elapsed / 1000;
    const drawStart = performance.now();
    drawFrame(S.time);
    S.lastDrawMs = performance.now() - drawStart;
    S.frames += 1;
  }

  function startLoop() {
    if (!S.ready || !S.active || S.raf) {
      return;
    }
    if (S.manual) {
      S.time = STATIC_TIME;
      drawFrame(S.time);
      return;
    }
    S.startedAt = 0;
    S.lastDraw = 0;
    S.time = 0;
    S.raf = window.requestAnimationFrame(tick);
  }

  function setActive(active) {
    const next = Boolean(active);
    if (next) {
      if (S.active && (S.manual || S.raf)) {
        return;
      }
      S.active = true;
      if (!S.ready) {
        return;
      }
      measure();
      startLoop();
      return;
    }
    S.active = false;
    if (S.raf) {
      window.cancelAnimationFrame(S.raf);
      S.raf = 0;
    }
  }

  async function boot() {
    buildPalette();
    measure();
    const image = new Image();
    image.decoding = "async";
    const loaded = new Promise((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("login-mark.png load failed"));
    });
    image.src = LOGO_SRC;
    try {
      await loaded;
      if (image.decode) {
        await image.decode().catch(() => {});
      }
      buildParticles(image);
    } catch (error) {
      console.warn("[Nexus login scene]", error);
      return;
    }
    measure();
    S.ready = true;
    if (S.active) {
      startLoop();
    }
  }

  window.addEventListener("resize", scheduleMeasure, { passive: true });
  window.addEventListener("orientationchange", scheduleMeasure, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", scheduleMeasure, { passive: true });
  }
  if (window.ResizeObserver) {
    new ResizeObserver(scheduleMeasure).observe(hero);
  }

  window.NexusLoginFx = {
    get ready() {
      return S.ready;
    },
    get active() {
      return S.active;
    },
    get particleCount() {
      return S.particles.length;
    },
    setActive,
    refresh: scheduleMeasure,
    get debug() {
      return {
        ready: S.ready,
        active: S.active,
        manual: S.manual,
        time: S.time,
        frames: S.frames,
        lastDrawMs: S.lastDrawMs,
        canvas: [canvas.width, canvas.height],
        layout: S.layout,
      };
    },
  };

  boot();
})();
