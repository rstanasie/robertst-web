"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const S = require("../amphora/shared.js");

const root = path.resolve(__dirname, "../..");
const SOURCES = path.join(root, "content/sanctuary");
const OUT_DIR = path.join(root, "public/images/sanctuary");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "sanctuary-scene-"));

function load(file) {
  const png = S.readPNG(file);
  const px = new Float32Array(png.w * png.h * 3);
  for (let i = 0; i < png.w * png.h; i++) {
    for (let k = 0; k < 3; k++) px[i * 3 + k] = png.px[i * png.channels + k];
  }
  return { w: png.w, h: png.h, px };
}

function blank(w, h) {
  return { w, h, px: new Float32Array(w * h * 3) };
}

const clampTo = (value, low, high) => Math.max(low, Math.min(high, value));

function get(img, x, y, k) {
  return img.px[(clampTo(y, 0, img.h - 1) * img.w + clampTo(x, 0, img.w - 1)) * 3 + k];
}

function crop(img, x0, y0, w, h) {
  const out = blank(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let k = 0; k < 3; k++) out.px[(y * w + x) * 3 + k] = get(img, x + x0, y + y0, k);
    }
  }
  return out;
}

const pingpong = (offset, span) => {
  const period = span * 2;
  const t = ((offset % period) + period) % period;
  return t < span ? t : period - 1 - t;
};

const smooth = (t) => {
  const c = clampTo(t, 0, 1);
  return c * c * (3 - 2 * c);
};

/**
 * Replaces a rectangle with stone copied from a clean strip on the same rows
 * (or, for a vertical strip, the same columns), mirrored back and forth so the
 * joints stay continuous, then blended seamlessly: the difference between the
 * copy and the real picture along the rectangle's edge is spread smoothly
 * across its inside (a membrane, as in Poisson cloning), so the patch takes its
 * colour and brightness from what surrounds it and has no edge of its own.
 */
function patch(img, rect, strips, { free = [] } = {}) {
  const source = { ...img, px: img.px.slice() };
  const pair = Array.isArray(strips) ? strips : [strips, strips];
  const middle = (rect.x0 + rect.x1) / 2;
  const where = (x, y) => {
    const strip = x < middle ? pair[0] : pair[1];
    let sx = x;
    let sy = y;
    if (strip.x0 !== undefined) sx = strip.x0 + pingpong(x - rect.x0, strip.x1 - strip.x0);
    if (strip.y0 !== undefined) sy = strip.y0 + pingpong(y - rect.y0, strip.y1 - strip.y0);
    return [sx, sy];
  };
  // One pixel of margin all round: those cells hold the fixed boundary values.
  const gw = rect.x1 - rect.x0 + 2;
  const gh = rect.y1 - rect.y0 + 2;
  for (let k = 0; k < 3; k++) {
    const d = new Float32Array(gw * gh);
    const fixed = new Uint8Array(gw * gh);
    for (let j = 0; j < gh; j++) {
      for (let i = 0; i < gw; i++) {
        if (i !== 0 && j !== 0 && i !== gw - 1 && j !== gh - 1) continue;
        if (free.includes("bottom") && j === gh - 1 && i > 0 && i < gw - 1) continue;
        const x = rect.x0 - 1 + i;
        const y = rect.y0 - 1 + j;
        const [sx, sy] = where(x, y);
        d[j * gw + i] = get(source, x, y, k) - get(source, sx, sy, k);
        fixed[j * gw + i] = 1;
      }
    }
    // Start from a bilinear guess between the four sides, then relax.
    for (let j = 1; j < gh - 1; j++) {
      for (let i = 1; i < gw - 1; i++) {
        const tx = i / (gw - 1);
        const ty = j / (gh - 1);
        const horizontal = d[j * gw] * (1 - tx) + d[j * gw + gw - 1] * tx;
        const vertical = d[i] * (1 - ty) + d[(gh - 1) * gw + i] * ty;
        d[j * gw + i] = (horizontal + vertical) / 2;
      }
    }
    for (let iteration = 0; iteration < 260; iteration++) {
      for (let j = 1; j < gh - 1; j++) {
        for (let i = 1; i < gw - 1; i++) {
          const n = j * gw + i;
          const average = (d[n - 1] + d[n + 1] + d[n - gw] + d[n + gw]) / 4;
          d[n] += 1.9 * (average - d[n]);
        }
      }
      // A free edge takes whatever is just inside it: no tone is imposed from
      // the far side, which is where something bright (a pedestal) sits.
      if (free.includes("bottom")) {
        for (let i = 1; i < gw - 1; i++) d[(gh - 1) * gw + i] = d[(gh - 2) * gw + i];
      }
    }
    for (let y = rect.y0; y < rect.y1; y++) {
      for (let x = rect.x0; x < rect.x1; x++) {
        const [sx, sy] = where(x, y);
        const offset = d[(y - rect.y0 + 1) * gw + (x - rect.x0 + 1)];
        img.px[(y * img.w + x) * 3 + k] = get(source, sx, sy, k) + offset;
      }
    }
  }
}

const cubic = (p0, p1, p2, p3, t) =>
  p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));

function upscale(img, factor) {
  const w = Math.round(img.w * factor);
  const h = Math.round(img.h * factor);
  const out = blank(w, h);
  for (let y = 0; y < h; y++) {
    const fy = (y + 0.5) / factor - 0.5;
    const y0 = Math.floor(fy);
    const ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = (x + 0.5) / factor - 0.5;
      const x0 = Math.floor(fx);
      const tx = fx - x0;
      for (let k = 0; k < 3; k++) {
        const rows = [];
        for (let j = -1; j <= 2; j++) {
          rows.push(
            cubic(get(img, x0 - 1, y0 + j, k), get(img, x0, y0 + j, k), get(img, x0 + 1, y0 + j, k), get(img, x0 + 2, y0 + j, k), tx),
          );
        }
        out.px[(y * w + x) * 3 + k] = cubic(rows[0], rows[1], rows[2], rows[3], ty);
      }
    }
  }
  return out;
}

function sharpen(img, amount) {
  const source = img.px.slice();
  const at = (x, y, k) => source[(clampTo(y, 0, img.h - 1) * img.w + clampTo(x, 0, img.w - 1)) * 3 + k];
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      for (let k = 0; k < 3; k++) {
        const centre = at(x, y, k);
        const blur =
          (4 * centre + 2 * (at(x - 1, y, k) + at(x + 1, y, k) + at(x, y - 1, k) + at(x, y + 1, k)) +
            at(x - 1, y - 1, k) + at(x + 1, y - 1, k) + at(x - 1, y + 1, k) + at(x + 1, y + 1, k)) / 16;
        img.px[(y * img.w + x) * 3 + k] = centre + (centre - blur) * amount;
      }
    }
  }
}

/**
 * Grows the art outward so wider and narrower screens see more sanctuary
 * rather than a stretched picture.
 *
 * The mockups darken toward their own edges and the phone one cuts its
 * columns in half, so the outer half of each column is rebuilt first: the lit
 * inner half mirrored across the column's axis and shaded as a cylinder
 * turning away. Beyond the rebuilt column the wall and beam continue from a
 * clean strip on the same rows, matched in brightness to the stone they meet,
 * and only then fall gradually into the sanctuary's shadow.
 */
function extend(img, ext, bands, columns) {
  const w = img.w + ext.left + ext.right;
  const h = img.h + ext.top + ext.bottom;
  const out = blank(w, h);
  const bandAt = (y) => bands.find((band) => y >= band.y0 && y < band.y1) ?? bands[bands.length - 1];
  const lum = (r, g, b) => r * 0.3 + g * 0.59 + b * 0.11;

  const columnAt = (cx, sy) =>
    columns.find(
      (c) =>
        sy >= c.y0 &&
        sy <= c.y1 &&
        (c.side === "left" ? cx <= c.axis && cx >= c.axis - c.reach : cx >= c.axis && cx <= c.axis + c.reach),
    );
  const sideColumn = (side, sy) => columns.find((c) => c.side === side && sy >= c.y0 && sy <= c.y1);
  // Low-passed luminance, so tone can be compared without the fluting.
  const blurred = (() => {
    const lumMap = new Float32Array(img.w * img.h);
    for (let i = 0; i < img.w * img.h; i++) lumMap[i] = lum(img.px[i * 3], img.px[i * 3 + 1], img.px[i * 3 + 2]);
    const radius = 10;
    const tmp = new Float32Array(lumMap.length);
    const out = new Float32Array(lumMap.length);
    for (let y = 0; y < img.h; y++) {
      for (let x = 0; x < img.w; x++) {
        let sum = 0;
        for (let d = -radius; d <= radius; d++) sum += lumMap[y * img.w + clampTo(x + d, 0, img.w - 1)];
        tmp[y * img.w + x] = sum / (radius * 2 + 1);
      }
    }
    for (let y = 0; y < img.h; y++) {
      for (let x = 0; x < img.w; x++) {
        let sum = 0;
        for (let d = -radius; d <= radius; d++) sum += tmp[clampTo(y + d, 0, img.h - 1) * img.w + x];
        out[y * img.w + x] = sum / (radius * 2 + 1);
      }
    }
    return (x, y) => out[clampTo(y, 0, img.h - 1) * img.w + clampTo(x, 0, img.w - 1)];
  })();

  // Broad light only (pools under the braziers, shadows of the columns), so a
  // copied stretch of floor can carry its joints and grain without its light.
  const broad = (() => {
    const lumMap = new Float32Array(img.w * img.h);
    for (let i = 0; i < img.w * img.h; i++) lumMap[i] = lum(img.px[i * 3], img.px[i * 3 + 1], img.px[i * 3 + 2]);
    const radius = 60;
    const pass = (src, horizontal) => {
      const dst = new Float32Array(src.length);
      const lines = horizontal ? img.h : img.w;
      const length = horizontal ? img.w : img.h;
      for (let line = 0; line < lines; line++) {
        const idx = (i) => (horizontal ? line * img.w + clampTo(i, 0, length - 1) : clampTo(i, 0, length - 1) * img.w + line);
        let sum = 0;
        for (let i = -radius; i <= radius; i++) sum += src[idx(i)];
        for (let i = 0; i < length; i++) {
          dst[idx(i)] = sum / (radius * 2 + 1);
          sum += src[idx(i + radius + 1)] - src[idx(i - radius)];
        }
      }
      return dst;
    };
    const out = pass(pass(lumMap, true), false);
    return (x, y) => out[clampTo(y, 0, img.h - 1) * img.w + clampTo(x, 0, img.w - 1)];
  })();

  // The outer half of a column. Where the painting has it, keep its own
  // fluting and only lift its tone to what the lit half, turned away, would
  // be; where the painting is cut off, rebuild it from the lit half.
  const rebuilt = (c, cx, sy, k) => {
    const mirrored = 2 * c.axis - cx;
    const offset = Math.abs(cx - c.axis);
    const turn = 1 - 0.32 * smooth(offset / c.reach);
    // Capitals and bases are carved symmetrically, so they are rebuilt whole
    // from the lit half; mixing painted and mirrored carving doubles it.
    const carved = (c.carved ?? []).some(([y0, y1]) => sy >= y0 && sy <= y1);
    if (carved) {
      const own = cx >= 0 && cx < img.w ? smooth(1 - offset / 22) : 0;
      return get(img, cx, sy, k) * own + get(img, mirrored, sy, k) * turn * (1 - own);
    }
    if (cx >= 0 && cx < img.w) {
      const target = blurred(mirrored, sy) * turn;
      const gain = clampTo(target / Math.max(4, blurred(cx, sy)), 0.7, 2.4);
      const settle = smooth(offset / 30);
      return get(img, cx, sy, k) * (1 + (gain - 1) * settle);
    }
    return get(img, mirrored, sy, k) * turn;
  };
  const stripY = (band, sy) => (band.vrange ? band.vrange[0] + pingpong(sy - band.y0, band.vrange[1] - band.vrange[0]) : sy);
  const stripX = (band, side, cx, boundary) => {
    const strip = side === "left" ? band.left : band.right;
    const span = strip[1] - strip[0];
    return side === "left"
      ? strip[0] + pingpong(boundary - cx - 1, span)
      : strip[1] - 1 - pingpong(cx - boundary - 1, span);
  };

  // Per-row, per-channel offset that makes the continued wall meet the stone
  // beside the column at the same tone, fading out with distance so the strip
  // keeps its own texture further away.
  const offsets = { left: [], right: [] };
  for (const side of ["left", "right"]) {
    for (let k = 0; k < 3; k++) {
      const raw = new Float32Array(img.h);
      for (let sy = 0; sy < img.h; sy++) {
        const c = sideColumn(side, sy);
        if (!c) continue;
        const boundary = side === "left" ? c.axis - c.reach : c.axis + c.reach;
        const band = bandAt(sy);
        let diff = 0;
        for (let d = 0; d < 8; d++) {
          const cx = side === "left" ? boundary + d : boundary - d;
          const outside = side === "left" ? boundary - 1 - d : boundary + 1 + d;
          diff += rebuilt(c, cx, sy, k) - get(img, stripX(band, side, outside, boundary), stripY(band, sy), k);
        }
        raw[sy] = diff / 8;
      }
      const smoothed = new Float32Array(img.h);
      for (let sy = 0; sy < img.h; sy++) {
        let sum = 0;
        let n = 0;
        for (let j = Math.max(0, sy - 8); j <= Math.min(img.h - 1, sy + 8); j++) {
          sum += raw[j];
          n++;
        }
        smoothed[sy] = sum / n;
      }
      offsets[side].push(smoothed);
    }
  }

  for (let y = 0; y < h; y++) {
    const cy = y - ext.top;
    let sy = cy;
    let verticalShade = 1;
    let topStrip = null;
    if (cy < 0) {
      sy = pingpong(-cy - 1, 40);
      verticalShade = 1 - 0.55 * smooth(-cy / ext.top);
      topStrip = ext.topStrip;
    } else if (cy >= img.h) {
      sy = img.h - 1 - pingpong(cy - img.h, 60);
      verticalShade = 1 - 0.5 * smooth((cy - img.h + 1) / ext.bottom);
    }
    const band = bandAt(sy);
    for (let x = 0; x < w; x++) {
      const cx = x - ext.left;
      const o = (y * w + x) * 3;
      if (topStrip) {
        const sx = topStrip[0] + pingpong(x, topStrip[1] - topStrip[0]);
        for (let k = 0; k < 3; k++) out.px[o + k] = get(img, sx, sy, k) * verticalShade;
        continue;
      }
      const column = columnAt(cx, sy);
      if (column) {
        for (let k = 0; k < 3; k++) out.px[o + k] = rebuilt(column, cx, sy, k) * verticalShade;
        continue;
      }
      if (cx >= 0 && cx < img.w) {
        for (let k = 0; k < 3; k++) out.px[o + k] = get(img, cx, sy, k) * verticalShade;
        continue;
      }
      const side = cx < 0 ? "left" : "right";
      const c = sideColumn(side, sy);
      const boundary = c ? (side === "left" ? c.axis - c.reach : c.axis + c.reach) : side === "left" ? 0 : img.w - 1;
      const distance = Math.abs(cx - boundary);
      const room = side === "left" ? ext.left + boundary : ext.right + (img.w - 1 - boundary);
      const fall = 1 - 0.45 * smooth(distance / Math.max(1, room));
      let sx;
      let ry = sy;
      const decay = Math.exp(-distance / 70);
      if (c) {
        sx = stripX(band, side, cx, boundary);
        ry = stripY(band, sy);
      } else {
        sx = side === "left" ? pingpong(-cx - 1, 120) : img.w - 1 - pingpong(cx - img.w, 120);
      }
      if (band.floor) {
        // The floor is in perspective, so a mirrored copy turns its diagonal
        // joints into chevrons. It is continued instead by repeating a wide
        // stretch of real floor without flipping it, so every joint keeps its
        // direction, and each repeat is cross-faded into the last.
        const { span, fade } = band.floor;
        const reach = side === "left" ? -cx - 1 : cx - img.w;
        const n = Math.floor(reach / span);
        const t = reach - n * span;
        const at = (offset) => (side === "left" ? fade + span - 1 - offset : img.w - fade - span + offset);
        const mirrorAt = side === "left" ? t : img.w - 1 - t;
        const previous = n === 0 ? mirrorAt : side === "left" ? fade - 1 - t : img.w - fade + t;
        const blend = t < fade ? smooth(t / fade) : 1;
        const edgeTone = broad(side === "left" ? 0 : img.w - 1, ry);
        const flatten = (sx2) => edgeTone / Math.max(4, broad(sx2, ry));
        for (let k = 0; k < 3; k++) {
          const value =
            get(img, at(t), ry, k) * flatten(at(t)) * blend + get(img, previous, ry, k) * flatten(previous) * (1 - blend);
          out.px[o + k] = value * fall * verticalShade;
        }
        continue;
      }
      for (let k = 0; k < 3; k++) {
        const offset = c ? offsets[side][k][sy] * decay : 0;
        out.px[o + k] = (get(img, sx, ry, k) + offset) * fall * verticalShade;
      }
    }
  }
  return out;
}

/**
 * The upper face of the pedestal's slab, seen from just above, so the vase's
 * foot has a surface to stand on rather than an edge. Textured from the
 * slab's own front face and lit a shade brighter, as a top face would be.
 */
function slabTop(img, x0, x1, edge, depth) {
  const source = img.px.slice();
  const at = (x, y, k) => source[(clampTo(y, 0, img.h - 1) * img.w + clampTo(x, 0, img.w - 1)) * 3 + k];
  for (let row = 0; row < depth; row++) {
    const y = edge - depth + row;
    const t = row / depth;
    const inset = (1 - t) * depth * 0.15;
    for (let x = Math.round(x0 + inset); x <= Math.round(x1 - inset); x++) {
      const end = Math.min(x - (x0 + inset), x1 - inset - x);
      const alpha = smooth(end / 3) * (row === 0 ? 0.5 : 1);
      const shade = 1.04 - 0.1 * t;
      for (let k = 0; k < 3; k++) {
        const i = (y * img.w + x) * 3 + k;
        const stone = at(x, edge + 2 + Math.round(t * depth * 0.5), k) * shade;
        img.px[i] = img.px[i] * (1 - alpha) + stone * alpha;
      }
    }
  }
  for (let x = Math.round(x0); x <= Math.round(x1); x++) {
    for (let k = 0; k < 3; k++) {
      const i = (edge * img.w + x) * 3 + k;
      img.px[i] = img.px[i] * 0.92;
    }
  }
}

function write(name, img, quality = 84) {
  const header = `P7\nWIDTH ${img.w}\nHEIGHT ${img.h}\nDEPTH 3\nMAXVAL 255\nTUPLTYPE RGB\nENDHDR\n`;
  const bytes = Buffer.alloc(img.w * img.h * 3);
  for (let i = 0; i < bytes.length; i++) bytes[i] = clampTo(Math.round(img.px[i]), 0, 255);
  const pam = path.join(scratch, `${name}.pam`);
  fs.writeFileSync(pam, Buffer.concat([Buffer.from(header), bytes]));
  const out = path.join(OUT_DIR, `${name}.webp`);
  execFileSync("cwebp", ["-quiet", "-q", String(quality), "-m", "6", "-sharp_yuv", pam, "-o", out]);
  console.log(`  ${name}.webp  ${img.w}x${img.h}  ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
}

const portrait = load(path.join(SOURCES, "mockup-portrait.png"));
const triptych = load(path.join(SOURCES, "mockup-triptych.png"));

// Desktop: the wide panel of the triptych.
{
  const art = crop(triptych, 807, 142, 925, 690);
  patch(art, { x0: 38, y0: 6, x1: 212, y1: 52 }, { x0: 0, x1: 36 });
  patch(art, { x0: 718, y0: 8, x1: 890, y1: 50 }, { x0: 890, x1: 926 });
  patch(art, { x0: 252, y0: 104, x1: 676, y1: 236 }, [{ x0: 115, x1: 248 }, { x0: 680, x1: 812 }]);
  patch(art, { x0: 136, y0: 438, x1: 206, y1: 511 }, { x0: 212, x1: 262 });
  patch(art, { x0: 720, y0: 438, x1: 794, y1: 511 }, { x0: 660, x1: 715 });
  patch(art, { x0: 360, y0: 232, x1: 566, y1: 492 }, [{ x0: 110, x1: 245 }, { x0: 685, x1: 815 }], { free: ["bottom"] });
  patch(art, { x0: 360, y0: 590, x1: 568, y1: 682 }, [{ x0: 130, x1: 330 }, { x0: 596, x1: 796 }]);
  const big = upscale(art, 2);
  sharpen(big, 0.45);
  slabTop(big, 776, 1068, 983, 15);
  const bands = [
    { y0: 0, y1: 124, left: [0, 70], right: [1782, 1852] },
    { y0: 124, y1: 210, left: [220, 360], right: [1492, 1632] },
    { y0: 210, y1: 900, left: [212, 250], right: [1600, 1640], vrange: [330, 860] },
    { y0: 900, y1: 1170, left: [440, 600], right: [1252, 1412] },
    { y0: 1170, y1: 1382, left: [220, 600], right: [1252, 1632], floor: { span: 380, fade: 50 } },
  ];
  const columns = [
    { side: "left", axis: 92, reach: 100, y0: 112, y1: 1162, carved: [[112, 262], [1030, 1162]] },
    { side: "right", axis: 1755, reach: 100, y0: 112, y1: 1162, carved: [[112, 262], [1030, 1162]] },
  ];
  write("scene-desktop", extend(big, { left: 732, right: 732, top: 60, bottom: 80, topStrip: [0, 70] }, bands, columns), 80);
}

// Tablet: the middle panel of the triptych.
{
  const art = crop(triptych, 305, 157, 472, 674);
  patch(art, { x0: 18, y0: 6, x1: 162, y1: 42 }, { y0: 0, y1: 6 });
  patch(art, { x0: 332, y0: 6, x1: 462, y1: 42 }, { y0: 0, y1: 6 });
  patch(art, { x0: 78, y0: 124, x1: 404, y1: 240 }, [{ x0: 66, x1: 78, y0: 160, y1: 236 }, { x0: 404, x1: 414, y0: 160, y1: 236 }]);
  patch(art, { x0: 150, y0: 242, x1: 330, y1: 485 }, [{ x0: 122, x1: 150, y0: 424, y1: 456 }, { x0: 330, x1: 358, y0: 424, y1: 456 }], { free: ["bottom"] });
  patch(art, { x0: 68, y0: 458, x1: 116, y1: 514 }, { x0: 120, x1: 150 });
  patch(art, { x0: 358, y0: 458, x1: 407, y1: 514 }, { x0: 325, x1: 355 });
  patch(art, { x0: 160, y0: 584, x1: 322, y1: 662 }, [{ x0: 60, x1: 160 }, { x0: 322, x1: 422 }]);
  const big = upscale(art, 2.5);
  sharpen(big, 0.5);
  slabTop(big, 432, 755, 1206, 17);
  const bands = [
    { y0: 0, y1: 238, left: [0, 75], right: [1113, 1188] },
    { y0: 238, y1: 312, left: [175, 350], right: [838, 1013] },
    { y0: 312, y1: 1402, left: [205, 330], right: [850, 975], vrange: [420, 580] },
    { y0: 1402, y1: 1685, left: [305, 400], right: [788, 883], floor: { span: 100, fade: 40 } },
  ];
  const columns = [
    { side: "left", axis: 58, reach: 72, y0: 210, y1: 1470, carved: [[210, 385], [1340, 1470]] },
    { side: "right", axis: 1125, reach: 72, y0: 210, y1: 1470, carved: [[210, 385], [1340, 1470]] },
  ];
  write("scene-tablet", extend(big, { left: 380, right: 380, top: 60, bottom: 60, topStrip: [0, 70] }, bands, columns), 80);
}

// Mobile: the approved portrait.
{
  const art = crop(portrait, 0, 0, 910, 1729);
  patch(art, { x0: 64, y0: 28, x1: 194, y1: 86 }, { x0: 196, x1: 226 });
  patch(art, { x0: 736, y0: 28, x1: 858, y1: 86 }, { x0: 690, x1: 734 });
  patch(art, { x0: 122, y0: 222, x1: 808, y1: 416 }, [{ x0: 52, x1: 120 }, { x0: 810, x1: 858 }]);
  patch(art, { x0: 236, y0: 418, x1: 674, y1: 1109 }, [{ x0: 62, x1: 118 }, { x0: 804, x1: 848 }], { free: ["bottom"] });
  patch(art, { x0: 96, y0: 1270, x1: 184, y1: 1384 }, { x0: 186, x1: 236 });
  patch(art, { x0: 724, y0: 1270, x1: 812, y1: 1384 }, { x0: 674, x1: 722 });
  patch(art, { x0: 306, y0: 1518, x1: 604, y1: 1664 }, { y0: 1376, y1: 1516 });
  slabTop(art, 260, 646, 1109, 17);
  sharpen(art, 0.25);
  const bands = [
    { y0: 0, y1: 160, left: [0, 40], right: [870, 910] },
    { y0: 160, y1: 1460, left: [52, 110], right: [800, 858] },
    { y0: 1460, y1: 1729, left: [52, 110], right: [800, 858], floor: { span: 110, fade: 40 } },
  ];
  const columns = [
    { side: "left", axis: 4, reach: 56, y0: 0, y1: 1420, carved: [[0, 160], [1330, 1420]] },
    { side: "right", axis: 906, reach: 56, y0: 0, y1: 1420, carved: [[0, 160], [1330, 1420]] },
  ];
  write("scene-mobile", extend(art, { left: 90, right: 90, top: 120, bottom: 120, topStrip: [200, 300] }, bands, columns), 82);
}

fs.rmSync(scratch, { recursive: true, force: true });
