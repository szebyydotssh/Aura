// Procedural album art — downscaled 120x120 thumbnails for minimal WebView2 bitmap RAM & instant generation.
// Every key always produces the same artwork and accent colour.

export function strHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rng(seed) {
  let s = seed || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MAX_CACHE = 96;
const cache = new Map();
const accentCache = new Map();
const sharedCanvas = document.createElement("canvas");
sharedCanvas.width = sharedCanvas.height = 240;
const sharedCtx = sharedCanvas.getContext("2d", { alpha: false });

export function coverAccent(key) {
  if (accentCache.has(key)) return accentCache.get(key);
  const r = rng(strHash(key));
  const h1 = Math.floor(r() * 360);
  const col = `hsl(${h1} 72% 66%)`;
  accentCache.set(key, col);
  return col;
}

export function genCover(key, label = "") {
  if (cache.has(key)) return cache.get(key);
  const size = 240;
  const sc = size / 120;
  const r = rng(strHash(key));
  const x = sharedCtx;

  const h1 = Math.floor(r() * 360);
  const h2 = (h1 + 30 + r() * 150) % 360;
  if (!accentCache.has(key)) accentCache.set(key, `hsl(${h1} 72% 66%)`);

  const g = x.createLinearGradient(0, 0, size, size);
  g.addColorStop(0, `hsl(${h1} 65% 22%)`);
  g.addColorStop(1, `hsl(${h2} 70% 8%)`);
  x.fillStyle = g;
  x.fillRect(0, 0, size, size);

  // Soft colour blobs via radial gradients
  for (let i = 0; i < 4; i++) {
    const bx = r() * size;
    const by = r() * size;
    const br = size * (0.32 + r() * 0.42);
    const bh = (h1 + r() * 160) % 360;
    const bs = Math.round(65 + r() * 30);
    const bl = Math.round(45 + r() * 20);
    const bg = x.createRadialGradient(bx, by, 0, bx, by, br);
    bg.addColorStop(0, `hsla(${bh}, ${bs}%, ${bl}%, 0.72)`);
    bg.addColorStop(0.55, `hsla(${bh}, ${bs}%, ${bl}%, 0.28)`);
    bg.addColorStop(1, `hsla(${bh}, ${bs}%, ${bl}%, 0)`);
    x.fillStyle = bg;
    x.fillRect(0, 0, size, size);
  }

  const style = Math.floor(r() * 6);
  const cx = size * (0.3 + r() * 0.4), cy = size * (0.3 + r() * 0.4);
  x.strokeStyle = "rgba(255,255,255,0.55)";
  x.fillStyle = "rgba(255,255,255,0.9)";
  x.lineWidth = 1.4 * sc;

  if (style === 0) {
    for (let i = 1; i < 11; i++) {
      x.globalAlpha = 1 - i / 11;
      x.beginPath();
      x.arc(cx, cy, i * 6.5 * sc, 0, Math.PI * 2);
      x.stroke();
    }
  } else if (style === 1) {
    const sr = size * 0.26;
    const sg = x.createLinearGradient(0, cy - sr, 0, cy + sr);
    sg.addColorStop(0, `hsl(${(h1 + 40) % 360} 100% 72%)`);
    sg.addColorStop(1, `hsl(${(h1 + 320) % 360} 90% 58%)`);
    x.fillStyle = sg;
    x.beginPath();
    x.arc(size / 2, cy, sr, 0, Math.PI * 2);
    x.fill();
  } else if (style === 2) {
    const hy = size * 0.58;
    x.strokeStyle = `hsla(${(h1 + 180) % 360}, 100%, 70%, 0.7)`;
    x.lineWidth = 1.1 * sc;
    for (let i = -8; i <= 8; i++) {
      x.beginPath();
      x.moveTo(size / 2 + i * 3 * sc, hy);
      x.lineTo(size / 2 + i * 24 * sc, size);
      x.stroke();
    }
    for (let i = 0; i < 7; i++) {
      const y = hy + (size - hy) * (i / 7) ** 1.8;
      x.beginPath();
      x.moveTo(0, y);
      x.lineTo(size, y);
      x.stroke();
    }
  } else if (style === 3) {
    const ch = (label || key).trim().charAt(0).toUpperCase() || "♪";
    x.font = `900 ${Math.round(size * 0.68)}px Geist, "Segoe UI", sans-serif`;
    x.textAlign = "center";
    x.textBaseline = "middle";
    x.globalAlpha = 0.9;
    x.fillText(ch, size / 2, size * 0.54);
  } else if (style === 4) {
    for (let k = 0; k < 7; k++) {
      x.globalAlpha = 0.25 + k / 11;
      x.beginPath();
      const amp = (5 + r() * 8) * sc, f = (0.04 + r() * 0.03) / sc, ph = r() * 6;
      for (let px = 0; px <= size; px += 4) {
        const py = size * 0.28 + k * 8 * sc + Math.sin(px * f + ph) * amp;
        px === 0 ? x.moveTo(px, py) : x.lineTo(px, py);
      }
      x.stroke();
    }
  } else {
    for (let i = 0; i < 36; i++) {
      const a = r() * Math.PI * 2, d = r() * size * 0.42;
      x.globalAlpha = 0.3 + r() * 0.7;
      x.beginPath();
      x.arc(size / 2 + Math.cos(a) * d, size / 2 + Math.sin(a) * d, (0.8 + r() * 2) * sc, 0, Math.PI * 2);
      x.fill();
    }
  }
  x.globalAlpha = 1;

  // Vignette
  const v = x.createRadialGradient(size / 2, size / 2, size * 0.3, size / 2, size / 2, size * 0.75);
  v.addColorStop(0, "rgba(0,0,0,0)");
  v.addColorStop(1, "rgba(0,0,0,0.45)");
  x.fillStyle = v;
  x.fillRect(0, 0, size, size);

  const url = sharedCanvas.toDataURL("image/jpeg", 0.9);
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  cache.set(key, url);
  return url;
}
