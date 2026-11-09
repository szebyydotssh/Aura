// ════════════════════════════════════════════════════════════════
//  Aura — music player front-end
// ════════════════════════════════════════════════════════════════
import { ic } from "./icons.js";
import { genCover, coverAccent, strHash } from "./covers.js";

const TAURI = window.__TAURI__;
const invoke = TAURI?.core?.invoke;
const toAsset = (p) => (TAURI?.core?.convertFileSrc ? TAURI.core.convertFileSrc(p) : p);
const appWindow = TAURI?.window?.getCurrentWindow?.();
if (!TAURI) document.body.classList.add("no-tauri");

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const listen = TAURI?.event?.listen;

// ── persistence ────────────────────────────────────────────────
const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem("aura:" + k);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try { localStorage.setItem("aura:" + k, JSON.stringify(v)); } catch {}
  },
};

// ── state ──────────────────────────────────────────────────────
const savedSource = store.get("source", "all");
const upgradeCoverUrl = (url, size = 544) => {
  if (!url || typeof url !== "string") return url;
  if ((url.includes("googleusercontent.com") || url.includes("ggpht.com")) && url.includes("=w")) {
    return url.replace(/=w\d+-h\d+[^/]*$/, `=w${size}-h${size}-l95-rj`);
  }
  if (url.includes("i.ytimg.com/vi/") && url.endsWith("/mqdefault.jpg")) {
    return url.replace("/mqdefault.jpg", "/hqdefault.jpg");
  }
  return url;
};

const S = {
  local: [],
  yt: new Map(
    store.get("ytCache", []).map((t) => [
      t.id,
      { ...t, coverUrl: upgradeCoverUrl(t.coverUrl || t.cover, 544) },
    ])
  ),
  ytResults: [],
  ytSearching: false,
  ytQuery: "",
  tracks: [],
  byId: new Map(),
  albums: new Map(),
  artists: new Map(),
  mixes: [],
  folders: store.get("folders", []),
  source: ["all", "yt", "local"].includes(savedSource) ? savedSource : "all",
  liked: store.get("liked", []).filter((id) => !String(id).startsWith("demo-")), // ordered, newest first
  playlists: store.get("playlists", []).map((p) => ({
    ...p,
    tracks: (p.tracks || []).filter((id) => !String(id).startsWith("demo-")),
  })),
  durations: store.get("durations", {}),
  base: [], queue: [], qi: -1,
  context: null,
  shuffle: store.get("shuffle", false),
  repeat: store.get("repeat", "off"),
  volume: store.get("volume", 0.8),
  muted: false,
  playing: false,
  pos: 0,
  dur: 0,
  vlists: [],
  route: { name: "home" },
  back: [], fwd: [],
  libTab: "playlists",
  sideSort: store.get("sideSort", "recent"),
  colors: new Map(),
  rightOpen: store.get("rightOpen", true),
  lyricsMode: store.get("lyricsMode", "word"), // "word" | "line"
  lyricsRom: store.get("lyricsRom", false),
  lyricsOffsets: store.get("lyricsOffsets", {}),
  customLyrics: store.get("customLyrics", {}),
  curLyrics: null,
  activeLineIdx: -1,
  scanning: false,
};

// ── helpers ────────────────────────────────────────────────────
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmt = (s) => {
  if (!isFinite(s) || s <= 0) return "–:––";
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};
const fmtLong = (s) => {
  const m = Math.round(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)} hr ${m % 60} min` : `${m} min`;
};
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const shuffleArr = (a) => {
  a = [...a];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const seeded = (seed) => () => ((seed = (Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x6d2b79f5) >>> 0) / 4294967296);
const dur = (t) => t?.duration || S.durations[t?.id] || 0;
const albumKey = (t) => `${t.album}\u0001${t.albumArtist || t.artist}`.toLowerCase();
const cover = (t, size = 320) => {
  if (t?.coverUrl) return upgradeCoverUrl(t.coverUrl, size);
  const key = t ? `${t.album}|${t.artist}` : "aura";
  const url = genCover(key, t?.album || t?.title);
  if (!S.colors.has(url)) S.colors.set(url, coverAccent(key));
  return url;
};
const isLiked = (id) => S.liked.includes(id);
const cur = () => S.byId.get(S.queue[S.qi]);
const visible = () => S.tracks.filter((t) => S.source === "all" || t.kind === S.source);

// ════════════════════════════════════════════════════════════════
//  Library
// ════════════════════════════════════════════════════════════════
function applyLocal(raw) {
  S.local = raw.map((t) => ({
    ...t,
    kind: "local",
    src: t.path,
    coverUrl: t.cover ? toAsset(t.cover) : null,
  }));
  rebuild();
}

function registerYtTracks(rawList, { save = true } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const ids = [];
  rawList.forEach((r, idx) => {
    const existing = S.yt.get(r.id);
    const t = {
      id: r.id,
      kind: "yt",
      title: r.title,
      artist: r.artist,
      album: r.album || r.title,
      src: r.src || `yt:${r.videoId}`,
      videoId: r.videoId,
      coverUrl: upgradeCoverUrl(r.cover || r.coverUrl || null, 544),
      duration: r.duration || existing?.duration || 0,
      trackNo: idx + 1,
      added: existing?.added || now - idx,
    };
    S.yt.set(t.id, t);
    S.byId.set(t.id, t);
    ids.push(t.id);
  });
  if (save && S.yt.size) {
    const recentYt = [...S.yt.values()].slice(-120);
    store.set("ytCache", recentYt);
  }
  return ids;
}

let ytSearchSeq = 0;
async function searchYouTube(q) {
  const query = q.trim();
  if (!invoke || query.length < 2) {
    S.ytSearching = false;
    return;
  }
  const seq = ++ytSearchSeq;
  S.ytSearching = true;
  S.ytQuery = query.toLowerCase();
  if (S.route.name === "search") renderView();
  try {
    const res = await invoke("yt_search", { query });
    if (seq !== ytSearchSeq) return;
    S.ytResults = registerYtTracks(res);
    S.ytSearching = false;
    rebuild();
  } catch (e) {
    if (seq !== ytSearchSeq) return;
    S.ytSearching = false;
    if (S.route.name === "search") renderView();
  }
}

function rebuild() {
  S.tracks = [...S.yt.values(), ...S.local];
  S.byId = new Map(S.tracks.map((t) => [t.id, t]));
  const pool = visible();

  S.albums = new Map();
  S.artists = new Map();
  for (const t of pool) {
    const k = albumKey(t);
    if (!S.albums.has(k)) S.albums.set(k, { key: k, name: t.album, artist: t.artist, tracks: [], cover: null, added: 0 });
    const a = S.albums.get(k);
    a.tracks.push(t.id);
    a.cover ||= t.coverUrl;
    a.added = Math.max(a.added, t.added || 0);

    if (!S.artists.has(t.artist)) S.artists.set(t.artist, { name: t.artist, tracks: [], cover: null });
    const ar = S.artists.get(t.artist);
    ar.tracks.push(t.id);
    ar.cover ||= t.coverUrl;
  }
  for (const a of S.albums.values()) {
    a.tracks.sort((x, y) => (S.byId.get(x).trackNo || 0) - (S.byId.get(y).trackNo || 0));
    a.cover ||= cover(S.byId.get(a.tracks[0]));
  }
  for (const a of S.artists.values()) a.cover ||= cover(S.byId.get(a.tracks[0]));

  buildMixes(pool);
  S.liked = S.liked.filter((id) => S.byId.has(id));
  renderSidebar();
  renderView();
  renderQueuePanel();
}

function buildMixes(pool) {
  const day = Math.floor(Date.now() / 86400000);
  const rand = seeded(day);
  const artists = [...S.artists.values()].sort((a, b) => b.tracks.length - a.tracks.length);
  S.mixes = [];
  if (!pool.length) return;
  const all = pool.map((t) => t.id);
  const pick = (arr, n) => [...arr].sort(() => rand() - 0.5).slice(0, n);

  S.mixes.push({ id: "foryou", title: "For you", sub: "Based on your taste", tracks: [...new Set([...S.liked.filter((id) => all.includes(id)), ...pick(all, 40)])].slice(0, 50) });
  const count = Math.min(6, Math.max(1, Math.ceil(artists.length / 2)));
  for (let i = 0; i < count; i++) {
    const seedArtists = artists.filter((_, j) => j % count === i).slice(0, 3);
    const core = seedArtists.flatMap((a) => a.tracks);
    const extra = pick(all.filter((id) => !core.includes(id)), Math.max(6, 20 - core.length));
    S.mixes.push({
      id: `daily-${i + 1}`,
      title: `Daily Mix ${i + 1}`,
      sub: seedArtists.map((a) => a.name).join(", ") || "A little bit of everything",
      tracks: shuffleArr([...core, ...extra]).slice(0, 40),
      seedArtists: seedArtists.map((a) => a.name),
    });
  }
}

async function scanLibrary({ silent = false } = {}) {
  if (!invoke || !S.folders.length) {
    applyLocal([]);
    return;
  }
  setScanning(true);
  try {
    const raw = await invoke("scan_library", { dirs: S.folders });
    store.set("libCache", raw);
    applyLocal(raw);
    if (!silent) toast(`Library updated · ${plural(raw.length, "track")}`, "check");
  } catch (e) {
    toast(`Scan failed: ${e}`, "x");
  } finally {
    setScanning(false);
  }
}

function setScanning(on) {
  S.scanning = on;
  $("#brandChip").classList.toggle("busy", on);
  updateBrandChip();
}

async function addFolder() {
  if (!TAURI?.dialog) return toast("Folder picking needs the desktop app", "x");
  const picked = await TAURI.dialog.open({ directory: true, multiple: true, title: "Add music folder" });
  if (!picked) return;
  const list = (Array.isArray(picked) ? picked : [picked]).filter((p) => !S.folders.includes(p));
  if (!list.length) return;
  S.folders.push(...list);
  store.set("folders", S.folders);
  await scanLibrary();
  if ($("#modal").classList.contains("open")) openSettings();
}

// ════════════════════════════════════════════════════════════════
//  Collections
// ════════════════════════════════════════════════════════════════
function getCollection(ref) {
  const [type, ...rest] = ref.split(":");
  const key = rest.join(":");
  switch (type) {
    case "album": {
      const a = S.albums.get(key);
      return a && { type: "Album", title: a.name, sub: `<b class="t-link" data-go="artist:${esc(a.artist)}">${esc(a.artist)}</b>`, cover: a.cover, tracks: a.tracks, noAlbum: true };
    }
    case "artist": {
      const a = S.artists.get(key);
      return a && { type: "Artist", title: a.name, sub: `${plural(new Set(a.tracks.map((id) => S.byId.get(id).album)).size, "album")}`, cover: a.cover, tracks: a.tracks, round: true };
    }
    case "mix": {
      const m = S.mixes.find((x) => x.id === key);
      return m && { type: "Mix", title: m.title, sub: esc(m.sub), covers: mixCovers(m), tracks: m.tracks };
    }
    case "liked":
      return { type: "Playlist", title: "Liked songs", sub: "Your favourites, all in one place", icon: "liked", tracks: S.liked.filter((id) => S.byId.has(id)) };
    case "all":
      return { type: "Library", title: "All songs", sub: "Everything in your library", icon: "all", tracks: visible().sort((a, b) => (b.added || 0) - (a.added || 0)).map((t) => t.id) };
    case "playlist": {
      const p = S.playlists.find((x) => x.id === key);
      if (!p) return null;
      const tracks = p.tracks.filter((id) => S.byId.has(id));
      return { type: "Playlist", title: p.name, sub: "Your playlist", covers: tracks.length >= 4 ? tracks.slice(0, 4).map((id) => cover(S.byId.get(id))) : null, cover: tracks[0] ? cover(S.byId.get(tracks[0])) : null, icon: tracks.length ? null : "plain", tracks, playlist: p };
    }
    case "queue":
      return { type: "Queue", title: "Queue", tracks: S.queue.slice(S.qi + 1) };
  }
  return null;
}

function mixCovers(m) {
  const seen = new Set();
  const out = [];
  for (const id of m.tracks) {
    const c = cover(S.byId.get(id));
    if (!seen.has(c)) { seen.add(c); out.push(c); }
    if (out.length === 4) break;
  }
  while (out.length && out.length < 4) out.push(out[out.length % Math.max(1, out.length)]);
  return out;
}

function artHtml(c) {
  if (c.covers?.length === 4) return `<div class="collage">${c.covers.map((u) => `<img src="${u}" loading="lazy" decoding="async" alt="">`).join("")}</div>`;
  if (c.icon === "liked") return `<div class="lib-thumb liked" style="width:100%;height:100%;border-radius:0">${ic("heart")}</div>`;
  if (c.icon === "all") return `<div class="lib-thumb all" style="width:100%;height:100%;border-radius:0">${ic("music")}</div>`;
  if (c.cover) return `<img src="${c.cover}" loading="lazy" decoding="async" alt="">`;
  return `<div class="lib-thumb plain" style="width:100%;height:100%;border-radius:0">${ic("music")}</div>`;
}

// ════════════════════════════════════════════════════════════════
//  Navigation & views
// ════════════════════════════════════════════════════════════════
function navigate(route, { push = true } = {}) {
  if (push && JSON.stringify(route) === JSON.stringify(S.route)) return;
  if (push) {
    S.back.push(S.route);
    S.fwd = [];
  }
  S.route = route;
  renderView();
  $("#scroller").scrollTop = 0;
  onScroll();
  if (route.name !== "search") $("#search").value = "";
  updateNav();
  renderSidebarActive();
}
function goBack() {
  if (!S.back.length) return;
  S.fwd.push(S.route);
  navigate(S.back.pop(), { push: false });
  updateNav();
}
function goFwd() {
  if (!S.fwd.length) return;
  S.back.push(S.route);
  navigate(S.fwd.pop(), { push: false });
}
function updateNav() {
  $("#navBack").disabled = !S.back.length;
  $("#navFwd").disabled = !S.fwd.length;
}

function renderView() {
  S.vlists = [];
  const r = S.route;
  const v = $("#view");
  if (r.name === "home") v.innerHTML = homeView();
  else if (r.name === "search") v.innerHTML = searchView(r.q || "");
  else if (r.name === "col") v.innerHTML = collectionView(r.ref);
  else v.innerHTML = homeView();
  mountVirtualLists();
  markPlaying();
  tintHero();
  setupShelves();
}

function emptyLibrary() {
  return `<div class="empty">
    <div class="empty-ic">${ic("music")}</div>
    <h2>Your library is empty</h2>
    <p>Search YouTube Music above or add a folder with your local music to get started.</p>
    <div class="actions">
      <button class="btn primary" data-action="add-folder">${ic("folderPlus")} Add music folder</button>
    </div></div>`;
}

function shelf(title, icon, items, { tiles = false } = {}) {
  if (!items.length) return "";
  if (tiles) return `<section class="shelf"><div class="shelf-head"><h2>${ic(icon)}${esc(title)}</h2></div><div class="tiles">${items.join("")}</div></section>`;
  return `<section class="shelf">
    <div class="shelf-head"><h2>${ic(icon)}${esc(title)}</h2>
      <div class="shelf-nav"><button class="icon-btn" data-scroll="-1">${ic("chevLeft")}</button><button class="icon-btn" data-scroll="1">${ic("chevRight")}</button></div>
    </div><div class="shelf-row">${items.join("")}</div></section>`;
}

function card({ title, sub, art, go, play, round, badge, color }, i) {
  return `<div class="card ${round ? "round" : ""}" data-go="${esc(go)}" data-ref="${esc(play)}" style="--i:${i}${color ? `;--c:${color}` : ""}">
    <div class="art">${art}${badge ? `<span class="mix-badge">${esc(badge)}</span>` : ""}
      <button class="card-play" data-play="${esc(play)}" aria-label="Play">${ic("play")}</button></div>
    <div class="c-title">${esc(title)}</div><div class="c-sub">${esc(sub)}</div></div>`;
}

function trackTile(t, i, list) {
  return `<div class="tile" data-track="${t.id}" data-list="${esc(list)}" style="--i:${i}">
    <div class="tile-art"><img src="${cover(t, 160)}" width="58" height="58" loading="lazy" decoding="async" alt=""><div class="tile-hover">${ic("play")}<span class="eq"><i></i><i></i><i></i></span></div></div>
    <div class="tile-meta"><div class="tile-title">${esc(t.title)}</div><div class="tile-sub">${esc(t.artist)}</div></div></div>`;
}

function homeView() {
  const pool = visible();
  if (!pool.length) return emptyLibrary();
  const h = new Date().getHours();
  const greet = h < 5 ? "Late night vibes" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";

  const mixCards = S.mixes.map((m, i) =>
    card({ title: m.title, sub: m.sub, art: `<div class="collage">${mixCovers(m).map((u) => `<img src="${u}" loading="lazy" decoding="async" alt="">`).join("")}</div>`, go: `col:mix:${m.id}`, play: `mix:${m.id}`, badge: i === 0 ? "Made for you" : "Daily" }, i)
  );

  const quick = [];
  quick.push(`<div class="tile" data-go="col:liked" style="--i:0"><div class="tile-art tile-liked">${ic("heart")}</div><div class="tile-meta"><div class="tile-title">Liked songs</div><div class="tile-sub">${plural(S.liked.length, "song")}</div></div></div>`);
  const rand = seeded(Math.floor(Date.now() / 3600000));
  const quickTracks = [...pool].sort(() => rand() - 0.5).slice(0, 8);
  quickTracks.forEach((t, i) => quick.push(trackTile(t, i + 1, "all")));

  const recent = [...pool].sort((a, b) => (b.added || 0) - (a.added || 0)).slice(0, 16);
  const recentCards = recent.map((t, i) => card({ title: t.title, sub: t.artist, art: `<img src="${cover(t)}" loading="lazy" decoding="async" alt="">`, go: `col:album:${albumKey(t)}`, play: `track:${t.id}` }, i));

  const albums = [...S.albums.values()].sort((a, b) => b.added - a.added).slice(0, 18);
  const albumCards = albums.map((a, i) => card({ title: a.name, sub: a.artist, art: `<img src="${a.cover}" loading="lazy" decoding="async" alt="">`, go: `col:album:${a.key}`, play: `album:${a.key}` }, i));

  const artists = [...S.artists.values()].sort((a, b) => b.tracks.length - a.tracks.length).slice(0, 18);
  const artistCards = artists.map((a, i) => card({ title: a.name, sub: "Artist", art: `<img src="${a.cover}" loading="lazy" decoding="async" alt="">`, go: `col:artist:${a.name}`, play: `artist:${a.name}`, round: true }, i));

  const playlists = S.playlists.map((p, i) => {
    const c = getCollection(`playlist:${p.id}`);
    return card({ title: p.name, sub: plural(c.tracks.length, "song"), art: artHtml(c), go: `col:playlist:${p.id}`, play: `playlist:${p.id}` }, i);
  });

  return `
    <div class="greeting"><h1>${greet}</h1><p>${plural(pool.length, "track")} · ${plural(S.albums.size, "album")} · ${plural(S.artists.size, "artist")}</p></div>
    ${shelf("For you", "sparkles", mixCards)}
    ${shelf("Quick picks", "home", quick, { tiles: true })}
    ${shelf("Recently added", "flame", recentCards)}
    ${shelf("Your playlists", "list", playlists)}
    ${shelf("Albums", "disc", albumCards)}
    ${shelf("Artists", "user", artistCards)}`;
}

function renderSingleRow(id, i, listRef, { noAlbum = false, offset = 0 } = {}) {
  const t = S.byId.get(id);
  if (!t) return "";
  const curId = cur()?.id;
  return `<div class="row ${t.id === curId ? "playing" : ""}" data-track="${t.id}" data-list="${esc(listRef)}" data-pos="${i + offset}">
    <span class="idx"><span class="n">${i + 1 + offset}</span><span class="eq"><i></i><i></i><i></i></span><span class="row-play">${ic("play")}</span></span>
    <span class="t-main"><img src="${cover(t, 160)}" width="40" height="40" loading="lazy" decoding="async" alt=""><span><b>${esc(t.title)}</b><small><span class="t-link" data-go="col:artist:${esc(t.artist)}">${esc(t.artist)}</span></small></span></span>
    ${noAlbum ? "" : `<span class="t-album"><span class="t-link" data-go="col:album:${esc(albumKey(t))}">${esc(t.album)}</span></span>`}
    <span class="t-dur"><button class="icon-btn like-btn ${isLiked(t.id) ? "on" : ""}" data-like="${t.id}">${ic("heart")}</button><span>${fmt(dur(t))}</span></span>
  </div>`;
}

// Virtualized DOM tracklist: only mounts rows visible in #scroller's viewport
function trackRows(ids, listRef, { noAlbum = false, compact = false, offset = 0 } = {}) {
  if (!ids.length) return `<div class="empty" style="padding:50px 20px"><div class="empty-ic">${ic("music")}</div><h2>Nothing here yet</h2><p>Right-click any song to add it here.</p></div>`;
  const rowH = compact ? 52 : 56;
  const idx = S.vlists.length;
  S.vlists.push({ ids, listRef, noAlbum, compact, offset, rowH, start: -1, end: -1, wrap: null, slice: null });
  return `<div class="tracklist ${noAlbum ? "no-album" : ""} ${compact ? "compact" : ""}">
    ${compact ? "" : `<div class="tl-head"><span style="justify-self:center">#</span><span>Title</span>${noAlbum ? "" : "<span>Album</span>"}<span class="r">${ic("clock")}</span></div>`}
    <div class="tl-vwrap" data-vlist="${idx}" style="height:${ids.length * rowH}px"><div class="tl-vslice"></div></div></div>`;
}

function mountVirtualLists() {
  $$("[data-vlist]").forEach((wrap) => {
    const vl = S.vlists[Number(wrap.dataset.vlist)];
    if (!vl) return;
    vl.wrap = wrap;
    vl.slice = $(".tl-vslice", wrap);
  });
  updateVirtualLists(true);
}

function updateVirtualLists(force = false) {
  if (!S.vlists.length) return;
  const sc = $("#scroller");
  const scRect = sc.getBoundingClientRect();
  const viewH = sc.clientHeight || 800;
  for (const vl of S.vlists) {
    if (!vl.wrap || !vl.slice) continue;
    const rect = vl.wrap.getBoundingClientRect();
    const relTop = scRect.top - rect.top;
    const first = Math.floor(relTop / vl.rowH);
    const visibleCount = Math.ceil(viewH / vl.rowH);
    const start = Math.max(0, first - 3);
    const end = Math.min(vl.ids.length, first + visibleCount + 3);
    if (!force && start === vl.start && end === vl.end) continue;
    vl.start = start;
    vl.end = end;
    vl.slice.style.transform = `translateY(${start * vl.rowH}px)`;
    let html = "";
    for (let i = start; i < end; i++) {
      html += renderSingleRow(vl.ids[i], i, vl.listRef, vl);
    }
    vl.slice.innerHTML = html;
  }
}

function collectionView(ref) {
  if (ref === "queue") return queueView();
  const c = getCollection(ref);
  if (!c) return `<div class="empty"><div class="empty-ic">${ic("x")}</div><h2>Not found</h2><p>This item is no longer in your library.</p></div>`;
  const total = c.tracks.reduce((s, id) => s + dur(S.byId.get(id)), 0);
  const colorSrc = c.cover || c.covers?.[0] || "";
  const pl = c.playlist;
  return `
    <div class="col-hero" data-color="${esc(colorSrc)}" data-fallback="${c.icon === "liked" ? "#6a5cff" : c.icon === "all" ? "#0e7a5f" : ""}">
      <div class="col-art ${c.round ? "round" : ""}">${artHtml(c)}</div>
      <div class="col-info">
        <span class="kicker">${c.type}</span>
        <h1 class="col-title">${esc(c.title)}</h1>
        <p class="col-sub">${c.sub} · ${plural(c.tracks.length, "song")}${total ? `, ${fmtLong(total)}` : ""}</p>
      </div>
    </div>
    <div class="col-actions">
      <button class="big-play" data-play="${esc(ref)}" data-tip="Play">${ic("play")}</button>
      <button class="icon-btn lg" data-shuffle-play="${esc(ref)}" data-tip="Shuffle play">${ic("shuffle")}</button>
      ${pl ? `<button class="icon-btn lg" data-action="rename-playlist" data-id="${pl.id}" data-tip="Rename">${ic("edit")}</button>
              <button class="icon-btn lg" data-action="delete-playlist" data-id="${pl.id}" data-tip="Delete">${ic("trash")}</button>` : ""}
    </div>
    ${trackRows(c.tracks, ref, { noAlbum: c.noAlbum })}`;
}

function queueView() {
  const t = cur();
  const next = S.queue.slice(S.qi + 1);
  return `
    <div class="greeting"><h1>Queue</h1><p>${plural(next.length, "song")} up next${S.shuffle ? " · shuffled" : ""}</p></div>
    ${t ? `<h3 class="section-title">Now playing</h3>${trackRows([t.id], "queue-now", { compact: true })}` : ""}
    <h3 class="section-title" style="margin-top:24px">Next up</h3>
    ${next.length ? trackRows(next, "queue", { compact: true, offset: 0 }) : `<div class="q-empty">Your queue is empty. Right-click songs to add them.</div>`}`;
}

function searchView(q) {
  const pool = visible();
  const ql = q.trim().toLowerCase();
  if (!ql) {
    const albums = [...S.albums.values()].slice(0, 18).map((a, i) => card({ title: a.name, sub: a.artist, art: `<img src="${a.cover}" loading="lazy" decoding="async" alt="">`, go: `col:album:${a.key}`, play: `album:${a.key}` }, i));
    const artists = [...S.artists.values()].slice(0, 18).map((a, i) => card({ title: a.name, sub: "Artist", art: `<img src="${a.cover}" loading="lazy" decoding="async" alt="">`, go: `col:artist:${a.name}`, play: `artist:${a.name}`, round: true }, i));
    return `<div class="greeting"><h1>Search</h1><p>Search YouTube Music or your library</p></div>${shelf("Browse artists", "user", artists)}${shelf("Browse albums", "disc", albums)}`;
  }
  const terms = ql.split(/\s+/);
  const score = (s) => {
    s = s.toLowerCase();
    return s === ql ? 3 : s.startsWith(ql) ? 2 : s.includes(ql) ? 1 : 0;
  };
  const localMatches = pool
    .filter((t) => terms.every((w) => `${t.title} ${t.artist} ${t.album}`.toLowerCase().includes(w)))
    .sort((a, b) => score(b.title) * 2 + score(b.artist) - (score(a.title) * 2 + score(a.artist)));

  const ytMatches =
    (S.source === "all" || S.source === "yt") && S.ytQuery === ql
      ? S.ytResults.map((id) => S.byId.get(id)).filter(Boolean)
      : [];

  const seenIds = new Set();
  const songs = [];
  for (const t of [...ytMatches, ...localMatches]) {
    if (!seenIds.has(t.id)) {
      seenIds.add(t.id);
      songs.push(t);
    }
  }

  const artists = [...S.artists.values()].filter((a) => a.name.toLowerCase().includes(ql)).sort((a, b) => score(b.name) - score(a.name));
  const albums = [...S.albums.values()].filter((a) => `${a.name} ${a.artist}`.toLowerCase().includes(ql)).sort((a, b) => score(b.name) - score(a.name));

  if (!songs.length && !artists.length && !albums.length) {
    if (S.ytSearching) {
      return `<div class="empty"><div class="empty-ic">${ic("search")}</div><h2>Searching YouTube Music for “${esc(q)}”…</h2><p>Fetching tracks and album covers with RustyPipe.</p></div>`;
    }
    return `<div class="empty"><div class="empty-ic">${ic("search")}</div><h2>No results for “${esc(q)}”</h2><p>Check the spelling, or try fewer or different keywords.</p></div>`;
  }

  let top;
  const bestArtist = artists[0];
  if ( songs[0] && songs[0].kind === "yt" ) {
    const t = songs[0];
    top = `<div class="top-result" data-track="${t.id}" data-list="search" data-color="${esc(cover(t))}"><img src="${cover(t)}" width="92" height="92" loading="lazy" decoding="async" alt=""><h3>${esc(t.title)}</h3><p><b>YouTube Music</b>${esc(t.artist)}</p><button class="card-play" data-play="track:${t.id}">${ic("play")}</button></div>`;
  } else if (bestArtist && score(bestArtist.name) >= (songs[0] ? score(songs[0].title) : 0))
    top = `<div class="top-result round" data-go="col:artist:${esc(bestArtist.name)}" data-color="${esc(bestArtist.cover)}"><img src="${bestArtist.cover}" width="92" height="92" loading="lazy" decoding="async" alt=""><h3>${esc(bestArtist.name)}</h3><p><b>Artist</b>${plural(bestArtist.tracks.length, "song")}</p><button class="card-play" data-play="artist:${esc(bestArtist.name)}">${ic("play")}</button></div>`;
  else if (songs[0]) {
    const t = songs[0];
    top = `<div class="top-result" data-track="${t.id}" data-list="search" data-color="${esc(cover(t))}"><img src="${cover(t)}" width="92" height="92" loading="lazy" decoding="async" alt=""><h3>${esc(t.title)}</h3><p><b>Song</b>${esc(t.artist)}</p><button class="card-play" data-play="track:${t.id}">${ic("play")}</button></div>`;
  } else {
    const a = albums[0];
    top = `<div class="top-result" data-go="col:album:${esc(a.key)}" data-color="${esc(a.cover)}"><img src="${a.cover}" width="92" height="92" loading="lazy" decoding="async" alt=""><h3>${esc(a.name)}</h3><p><b>Album</b>${esc(a.artist)}</p><button class="card-play" data-play="album:${esc(a.key)}">${ic("play")}</button></div>`;
  }
  S.searchResults = songs.map((t) => t.id);
  const songsLabel = S.ytSearching ? "Songs · Searching YouTube…" : "Songs";
  return `
    <div class="search-grid">
      <div><h3 class="section-title">Top result</h3>${top}</div>
      <div><h3 class="section-title">${songsLabel}</h3>${trackRows(S.searchResults.slice(0, 4), "search", { compact: true, noAlbum: true })}</div>
    </div>
    ${shelf("Artists", "user", artists.slice(0, 16).map((a, i) => card({ title: a.name, sub: "Artist", art: `<img src="${a.cover}" loading="lazy" decoding="async" alt="">`, go: `col:artist:${a.name}`, play: `artist:${a.name}`, round: true }, i)))}
    ${shelf("Albums", "disc", albums.slice(0, 16).map((a, i) => card({ title: a.name, sub: a.artist, art: `<img src="${a.cover}" loading="lazy" decoding="async" alt="">`, go: `col:album:${a.key}`, play: `album:${a.key}` }, i)))}
    ${songs.length > 4 ? `<h3 class="section-title">All songs</h3>${trackRows(S.searchResults, "search")}` : ""}`;
}

// ── shelves: arrow scrolling + edge mask ───────────────────────
function setupShelves() {
  $$(".shelf-row").forEach((row) => {
    const upd = () => row.classList.toggle("at-end", row.scrollLeft + row.clientWidth >= row.scrollWidth - 4);
    row.addEventListener("scroll", upd, { passive: true });
    upd();
  });
}

// ── tint collection heroes from cover colours ─────────────────
function tintHero() {
  $$("[data-color]").forEach(async (el) => {
    const src = el.dataset.color;
    const fb = el.dataset.fallback;
    if (fb) return el.style.setProperty("--hero", fb);
    if (!src) return;
    const c = await getColor(src);
    el.style.setProperty("--hero", c);
  });
}

// ════════════════════════════════════════════════════════════════
//  Sidebar
// ════════════════════════════════════════════════════════════════
function renderSidebar() {
  const el = $("#libList");
  let items = [];
  const pool = visible();
  if (S.libTab === "playlists") {
    items.push({ go: "col:liked", thumb: `<div class="lib-thumb liked">${ic("heart")}</div>`, title: "Liked songs", sub: `${ic("pin")}${plural(S.liked.length, "song")}`, pinned: true });
    items.push({ go: "col:all", thumb: `<div class="lib-thumb all">${ic("music")}</div>`, title: "All songs", sub: plural(pool.length, "track"), pinned: true });
    let pls = S.playlists.map((p) => {
      const c = getCollection(`playlist:${p.id}`);
      return { go: `col:playlist:${p.id}`, thumb: `<div class="lib-thumb">${artHtml(c)}</div>`, title: p.name, sub: `Playlist · ${plural(c.tracks.length, "track")}`, sortKey: p.name, t: p.created };
    });
    const mixes = S.mixes.map((m) => ({ go: `col:mix:${m.id}`, thumb: `<div class="lib-thumb"><div class="collage">${mixCovers(m).map((u) => `<img src="${u}" alt="">`).join("")}</div></div>`, title: m.title, sub: `Mix · ${plural(m.tracks.length, "track")}`, sortKey: m.title, t: 0 }));
    pls = [...pls, ...mixes];
    if (S.sideSort === "az") pls.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
    items.push(...pls);
  } else if (S.libTab === "albums") {
    let al = [...S.albums.values()];
    al.sort(S.sideSort === "az" ? (a, b) => a.name.localeCompare(b.name) : (a, b) => b.added - a.added);
    items = al.map((a) => ({ go: `col:album:${a.key}`, thumb: `<div class="lib-thumb"><img src="${a.cover}" loading="lazy" alt=""></div>`, title: a.name, sub: `${esc(a.artist)}` }));
  } else {
    let ar = [...S.artists.values()];
    ar.sort(S.sideSort === "az" ? (a, b) => a.name.localeCompare(b.name) : (a, b) => b.tracks.length - a.tracks.length);
    items = ar.map((a) => ({ go: `col:artist:${a.name}`, thumb: `<div class="lib-thumb round"><img src="${a.cover}" loading="lazy" alt=""></div>`, title: a.name, sub: `Artist · ${plural(a.tracks.length, "track")}` }));
  }
  el.innerHTML = items.length
    ? items
        .map(
          (it, i) => `<div class="lib-item" data-go="${esc(it.go)}" data-ref="${esc(it.go.replace(/^col:/, ""))}" style="--i:${Math.min(i, 20)}">${it.thumb}
      <div class="lib-meta"><div class="lib-title">${esc(it.title)}</div><div class="lib-sub">${it.sub}</div></div><span class="lib-eq eq" hidden><i></i><i></i><i></i></span></div>`
        )
        .join("")
    : `<div class="lib-empty">Nothing here yet.<br/>Add a music folder to fill this up.</div>`;
  renderSidebarActive();
}

function renderSidebarActive() {
  const go = S.route.name === "col" ? `col:${S.route.ref}` : "";
  $$(".lib-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.go === go);
    const eq = $(".lib-eq", el);
    if (eq) eq.hidden = !(S.context && el.dataset.ref === S.context);
  });
}

function moveInk(container, ink, active) {
  if (!active) return;
  ink.style.width = active.offsetWidth + "px";
  ink.style.transform = `translateX(${active.offsetLeft}px)`;
}

// ════════════════════════════════════════════════════════════════
//  Playback engine
// ════════════════════════════════════════════════════════════════
function resolveRef(ref) {
  if (ref.startsWith("track:")) {
    const id = ref.slice(6);
    const t = S.byId.get(id);
    if (!t) return null;
    const a = S.albums.get(albumKey(t));
    return { ids: a ? a.tracks : [id], start: id, ctx: a ? `album:${a.key}` : null };
  }
  if (ref === "search") return { ids: S.searchResults || [], ctx: null };
  const c = getCollection(ref);
  return c ? { ids: c.tracks, ctx: ref } : null;
}

function playContext(ids, startId, ctx, { shuffle = null } = {}) {
  ids = ids.filter((id) => S.byId.has(id));
  if (!ids.length) return toast("Nothing to play here", "x");
  if (shuffle !== null) setShuffle(shuffle, { silent: true });
  const start = startId ?? (S.shuffle ? ids[Math.floor(Math.random() * ids.length)] : ids[0]);
  S.base = ids;
  S.queue = S.shuffle ? [start, ...shuffleArr(ids.filter((id) => id !== start))] : [...ids];
  S.qi = S.queue.indexOf(start);
  S.context = ctx;
  loadCurrent(true);
}

function playRef(ref, opts = {}) {
  const r = resolveRef(ref);
  if (!r) return;
  // clicking play on the collection that's already playing toggles pause
  if (!r.start && S.context === r.ctx && r.ctx && cur() && opts.shuffle == null) return togglePlay();
  playContext(r.ids, r.start, r.ctx, opts);
}

function playFromList(listRef, id, pos) {
  if (listRef === "queue") {
    S.qi = S.qi + 1 + Number(pos);
    return loadCurrent(true);
  }
  if (listRef === "queue-now") return togglePlay();
  if (cur()?.id === id) return togglePlay();
  const r = resolveRef(listRef);
  if (!r) return;
  playContext(r.ids, id, r.ctx);
}

let loadToken = 0;
let errorStreak = 0;
let isBtnLoading = false;
function loadCurrent(autoplay, startAt = 0) {
  const t = cur();
  if (!t) return;
  const tok = ++loadToken;
  S.pos = startAt;
  S.dur = dur(t);
  setPlaying(autoplay);
  if (autoplay && t.kind === "yt") {
    isBtnLoading = true;
    $$(".play-btn").forEach((b) => b.classList.add("loading"));
  }
  invoke?.("audio_load", { src: t.src, autoplay, startAt });
  updateNowPlaying(tok);
  saveSession();
}

function play() {
  if (!cur()) {
    const pool = visible();
    if (pool.length) playContext(pool.map((t) => t.id), null, "all");
    return;
  }
  setPlaying(true);
  invoke?.("audio_play");
}
function pause() {
  setPlaying(false);
  invoke?.("audio_pause");
}
const togglePlay = () => (S.playing ? pause() : play());

function seekTo(sec) {
  const d = S.dur || dur(cur());
  S.pos = Math.max(0, Math.min(d || 0, sec));
  invoke?.("audio_seek", { position: S.pos });
  setProgress(d ? S.pos / d : 0);
  updateTimes(true);
  syncLyrics(S.pos, true);
}

function next(auto = false) {
  if (!S.queue.length) return;
  if (auto && S.repeat === "one") {
    seekTo(0);
    return play();
  }
  if (S.qi < S.queue.length - 1) S.qi++;
  else if (S.repeat === "all" || !auto) {
    if (S.shuffle) S.queue = shuffleArr(S.base);
    S.qi = 0;
  } else {
    setPlaying(false);
    seekTo(0);
    return;
  }
  loadCurrent(true);
}
function prev() {
  if (S.pos > 3 || S.qi <= 0) {
    seekTo(0);
    if (!S.playing) play();
    return;
  }
  S.qi--;
  loadCurrent(true);
}

function setShuffle(on, { silent = false } = {}) {
  S.shuffle = on;
  store.set("shuffle", on);
  if (S.queue.length) {
    const id = S.queue[S.qi];
    if (on) S.queue = [...S.queue.slice(0, S.qi + 1), ...shuffleArr(S.queue.slice(S.qi + 1))];
    else {
      S.queue = [...S.base];
      S.qi = Math.max(0, S.queue.indexOf(id));
    }
  }
  updateModes();
  renderQueuePanel();
  if (!silent) toast(on ? "Shuffle on" : "Shuffle off", "shuffle");
}
function cycleRepeat() {
  S.repeat = { off: "all", all: "one", one: "off" }[S.repeat];
  store.set("repeat", S.repeat);
  updateModes();
  toast({ off: "Repeat off", all: "Repeating queue", one: "Repeating this song" }[S.repeat], "repeat");
}

function playNext(id) {
  if (!cur()) return playContext([id], id, null);
  S.queue.splice(S.qi + 1, 0, id);
  S.base.splice(S.base.indexOf(S.queue[S.qi]) + 1, 0, id);
  renderQueuePanel();
  refreshQueueView();
  toast("Playing next", "listPlus");
}
function addToQueue(id) {
  if (!cur()) return playContext([id], id, null);
  S.queue.push(id);
  S.base.push(id);
  renderQueuePanel();
  refreshQueueView();
  toast("Added to queue", "listPlus");
}
function removeFromQueue(pos) {
  const i = S.qi + 1 + pos;
  const [id] = S.queue.splice(i, 1);
  const bi = S.base.lastIndexOf(id);
  if (bi > -1) S.base.splice(bi, 1);
  renderQueuePanel();
  refreshQueueView();
}
function refreshQueueView() {
  if (S.route.name === "col" && S.route.ref === "queue") renderView();
}

// ── native Rust audio IPC listener (throttled to 4 Hz / 250 ms) ─
listen?.("audio:tick", ({ payload }) => {
  if (!payload) return;
  if (isBtnLoading) {
    isBtnLoading = false;
    $$(".play-btn").forEach((b) => b.classList.remove("loading"));
  }
  if (payload.error) {
    if (cur()) toast(`Can't play “${cur().title}”`, "x");
    if (++errorStreak < Math.min(5, S.queue.length)) setTimeout(() => next(), 700);
    else setPlaying(false);
    return;
  }
  errorStreak = 0;
  if (S.sleepUntil > 0 && Date.now() >= S.sleepUntil) {
    S.sleepUntil = 0;
    updateSleepBtnUI();
    pause();
    toast("Sleep timer paused playback", "clock");
    return;
  }
  if (payload.ended) {
    if (S.sleepUntil === -1) {
      S.sleepUntil = 0;
      updateSleepBtnUI();
      setPlaying(false);
      seekTo(0);
      toast("Sleep timer ended after track", "clock");
      return;
    }
    return next(true);
  }
  S.pos = payload.position || 0;
  if (payload.duration > 0) {
    S.dur = payload.duration;
    const t = cur();
    if (t && !t.duration) {
      S.durations[t.id] = payload.duration;
      store.set("durations", S.durations);
      $$(`.row[data-track="${t.id}"] .t-dur > span`).forEach((s) => (s.textContent = fmt(payload.duration)));
    }
  }
  if (payload.playing !== S.playing) setPlaying(payload.playing);
  // Window minimized / hidden: keep state current but skip all DOM + lyrics work.
  if (document.hidden) return;
  if (!seekDragging) setProgress(S.dur ? S.pos / S.dur : 0);
  updateTimes();
  syncLyrics(S.pos);
});

// ════════════════════════════════════════════════════════════════
//  Now-playing UI
// ════════════════════════════════════════════════════════════════
function setPlaying(on) {
  S.playing = on;
  document.body.classList.toggle("is-playing", on);
  if (on && cur()) {
    lastLineAnchorTime = (S.pos || 0) - Number(S.lyricsOffsets[cur().id] || 0);
    lastLineAnchorWall = performance.now();
  }
  $$(".play-btn").forEach((b) => (b.dataset.tip = on ? "Pause" : "Play"));
  if (!on && isBtnLoading) {
    isBtnLoading = false;
    $$(".play-btn").forEach((b) => b.classList.remove("loading"));
  }
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = on ? "playing" : "paused";
  updateBrandChip();
}

function swapImg(container, src) {
  if (!container) return;
  const old = $$("img", container);
  if (old.length && old[old.length - 1].getAttribute("src") === src) return;
  const img = new Image();
  img.decoding = "async";
  img.alt = "";
  img.onload = img.onerror = () => {
    requestAnimationFrame(() => img.classList.add("show"));
    old.forEach((o) => {
      o.classList.add("out");
      o.classList.remove("show");
      setTimeout(() => o.remove(), 420);
    });
  };
  img.src = src;
  container.appendChild(img);
}

// Paints a heavily blurred cover onto a tiny canvas ONCE per track. The browser then only
// upscales a static texture, instead of re-running a full-screen CSS blur every frame.
// (Drawing cross-origin images is allowed; we never read pixels back, so tainting is irrelevant.)
const blurImgCache = new Map();
function loadImg(src) {
  if (blurImgCache.has(src)) return blurImgCache.get(src);
  const p = new Promise((res) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => res(img);
    img.onerror = () => res(null);
    img.src = src;
  });
  if (blurImgCache.size > 24) blurImgCache.delete(blurImgCache.keys().next().value);
  blurImgCache.set(src, p);
  return p;
}
async function paintBlur(canvas, src, { blur = 3, filter = "saturate(1.6)", fade = null } = {}) {
  if (!canvas || !src) return;
  canvas.dataset.src = src;
  const img = await loadImg(src);
  if (!img || canvas.dataset.src !== src) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width, h = canvas.height;
  const pad = blur * 3;
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, w, h);
  ctx.filter = `blur(${blur}px) ${filter}`;
  ctx.drawImage(img, -pad, -pad, w + pad * 2, h + pad * 2);
  ctx.filter = "none";
  if (fade === "corner") {
    // bake the bottom-right ambient fade into the texture (no CSS mask needed)
    const g = ctx.createRadialGradient(w, h, 0, w, h, Math.max(w, h));
    g.addColorStop(0, "rgba(0,0,0,1)");
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.globalCompositeOperation = "destination-in";
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "source-over";
  }
}

let lastQueueKey = "";
async function updateNowPlaying(tok) {
  const t = cur();
  if (!t) return;
  const hiSrc = cover(t, 544);
  const blurSrc = cover(t, 120);
  swapImg($("#pArt"), cover(t, 160));
  swapImg($("#npArt"), hiSrc);
  if ($("#fs").classList.contains("open")) {
    swapImg($("#fsArt"), hiSrc);
    paintBlur($("#fsBg"), blurSrc, { blur: 4, filter: "saturate(1.6) brightness(0.6)" });
  }
  paintBlur($("#npGlow"), blurSrc, { blur: 3, filter: "saturate(1.7)" });
  paintBlur($("#ambCanvas"), blurSrc, { blur: 4, filter: "saturate(1.5)", fade: "corner" });

  const meta = $(".p-meta");
  meta.classList.remove("swap");
  void meta.offsetWidth;
  meta.classList.add("swap");
  $("#pTitle").textContent = t.title;
  $("#pArtist").textContent = t.artist;
  $("#npTitle").innerHTML = `<span>${esc(t.title)}</span>`;
  $("#npArtist").textContent = t.artist;
  $("#fsTitle").textContent = t.title;
  $("#fsArtist").textContent = `${t.artist} — ${t.album}`;
  $("#fsKicker").textContent = S.context ? `Playing from ${getCollection(S.context)?.title ?? "your library"}` : "Now playing";
  if ($("#fsQualityText")) $("#fsQualityText").textContent = t.kind === "yt" ? "YOUTUBE MUSIC · HQ STREAM" : "LOCAL AUDIO · LOSSLESS/HQ";
  if ($("#fsSourceTag")) $("#fsSourceTag").textContent = t.kind === "yt" ? "YouTube Music" : "Local Library";
  if ($("#fsDurTag")) $("#fsDurTag").textContent = fmt(dur(t) || S.dur || 0);
  if ($("#fsPosBadge")) $("#fsPosBadge").textContent = S.queue.length ? `Track ${S.qi + 1} of ${S.queue.length}` : "Now playing";
  document.title = `${t.title} · ${t.artist}`;
  setupMarquee($("#npTitle"));
  updateLike();
  markPlaying();
  renderQueuePanel();
  if ($("#fs").classList.contains("open")) renderFsDetails();
  refreshQueueView();
  renderSidebarActive();
  updateTimes(true);
  setProgress(0);
  loadLyricsForTrack(t);

  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album });
  }

  const color = await getColor(blurSrc);
  if (tok === loadToken) document.body.style.setProperty("--accent", color);
}

function setupMarquee(el) {
  el.classList.remove("run");
  requestAnimationFrame(() => {
    const span = el.firstElementChild;
    const over = span.offsetWidth - el.clientWidth;
    if (over > 4) {
      el.style.setProperty("--shift", `${-over}px`);
      el.style.setProperty("--dur", `${Math.max(6, over / 18)}s`);
      el.classList.add("run");
    }
  });
}

function markPlaying() {
  const id = cur()?.id;
  $$("[data-track]").forEach((el) => el.classList.toggle("playing", el.dataset.track === id));
  $$(".card[data-ref]").forEach((el) => el.classList.toggle("playing", !!S.context && el.dataset.ref === S.context));
}

function updateLike() {
  const t = cur();
  const on = !!t && isLiked(t.id);
  $("#pLike").classList.toggle("on", on);
  $("#pLike").dataset.tip = on ? "Remove from Liked" : "Like";
  $("#fsLike")?.classList.toggle("on", on);
  if ($("#fsLike")) $("#fsLike").dataset.tip = on ? "Remove from Liked" : "Like";
}

function updateModes() {
  $$('[data-act="shuffle"]').forEach((b) => b.classList.toggle("on", S.shuffle));
  $$('[data-act="repeat"]').forEach((b) => {
    b.classList.toggle("on", S.repeat !== "off");
    b.innerHTML = ic("repeat") + (S.repeat === "one" ? `<span class="one">1</span>` : "");
  });
}

function updateBrandChip() {
  const t = cur();
  $("#brandChipText").textContent = S.scanning ? "Scanning…" : S.playing && t ? "Now playing" : t ? "Paused" : "Library";
}

function renderQueuePanel() {
  const el = $("#npQueue");
  const next = S.queue.slice(S.qi + 1, S.qi + 25);
  const key = next.join(",");
  if (key !== lastQueueKey || !el.children.length) {
    lastQueueKey = key;
    const html = next.length
      ? next
          .map((id, i) => {
            const t = S.byId.get(id);
            return t
              ? `<div class="q-item" data-track="${t.id}" data-list="queue" data-pos="${i}"><img src="${cover(t, 160)}" width="38" height="38" alt="" loading="lazy" decoding="async"><div class="tile-meta"><div class="tile-title">${esc(t.title)}</div><div class="tile-sub">${esc(t.artist)}</div></div><button class="q-rm" data-rmq="${i}" data-tip="Remove">${ic("x")}</button></div>`
              : "";
          })
          .join("")
      : `<div class="q-empty">${cur() ? "Nothing queued up next" : "Play something to fill the queue"}</div>`;
    el.innerHTML = html;
    if ($("#fsQueueList")) $("#fsQueueList").innerHTML = html;
  }
  if ($("#fsQueueCount")) $("#fsQueueCount").textContent = plural(Math.max(0, S.queue.length - S.qi - 1), "song");
  renderFsUpNext();
}

function renderFsUpNext() {
  const box = $("#fsUpNext");
  if (!box) return;
  const nextId = S.queue[S.qi + 1] ?? (S.repeat === "all" && S.queue.length > 1 ? S.queue[0] : null);
  const nt = nextId ? S.byId.get(nextId) : null;
  if (!nt) {
    box.innerHTML = "";
    return;
  }
  box.innerHTML = `
    <div class="fs-un-left">
      <img src="${cover(nt, 160)}" width="34" height="34" alt="" decoding="async">
      <div style="min-width:0">
        <div class="fs-un-kicker">Up Next</div>
        <div class="fs-un-title">${esc(nt.title)} · <span style="color:var(--muted)">${esc(nt.artist)}</span></div>
      </div>
    </div>
    <span style="color:var(--muted);font-size:11.5px;font-variant-numeric:tabular-nums">${fmt(dur(nt))}</span>`;
}

function renderFsDetails() {
  const t = cur();
  const grid = $("#fsMetaGrid");
  if (!grid || !t) return;
  const d = dur(t) || S.dur || 0;
  const off = Number(S.lyricsOffsets[t.id] || 0);
  grid.innerHTML = `
    <div class="fs-stat"><small>Source</small><b>${t.kind === "yt" ? "YouTube Music (AAC)" : "Local Audio"}</b></div>
    <div class="fs-stat"><small>Duration</small><b>${fmt(d)}</b></div>
    <div class="fs-stat"><small>Artist</small><b>${esc(t.artist)}</b></div>
    <div class="fs-stat"><small>Album</small><b>${esc(t.album || t.title)}</b></div>
    <div class="fs-stat"><small>Lyrics Source</small><b>${esc(S.curLyrics?.source || "Auto Sync")}</b></div>
    <div class="fs-stat"><small>Output Engine</small><b>CPAL Native · 48 kHz</b></div>`;

  const links = $("#fsQuickLinks");
  if (links) {
    links.innerHTML = `
      <button class="btn" data-fsgo="artist:${esc(t.artist)}">${ic("user")}<span>Go to Artist</span></button>
      <button class="btn" data-fsgo="col:album:${esc(albumKey(t))}">${ic("disc")}<span>Go to Album</span></button>
      <button class="btn" data-fsact="sync-lyrics">${ic("clock")}<span>Offset (${off >= 0 ? "+" : ""}${off.toFixed(1)}s)</span></button>
      <button class="btn" data-fsact="edit-lyrics">${ic("edit")}<span>Edit Lyrics</span></button>
      ${t.videoId ? `<button class="btn" data-fsact="copy-yt">${ic("sparkles")}<span>Copy Link</span></button>` : ""}`;
  }

  const relEl = $("#fsRelatedList");
  if (relEl) {
    const artistLower = (t.artist || "").toLowerCase();
    const sameArtist = S.tracks.filter((x) => x.id !== t.id && (x.artist || "").toLowerCase() === artistLower);
    const others = S.tracks.filter((x) => x.id !== t.id && (x.artist || "").toLowerCase() !== artistLower);
    const rel = [...sameArtist, ...others].slice(0, 12);
    relEl.innerHTML = rel.length
      ? rel
          .map(
            (rt) =>
              `<div class="q-item" data-track="${rt.id}" data-list="pool"><img src="${cover(rt)}" width="38" height="38" alt="" loading="lazy" decoding="async"><div class="tile-meta"><div class="tile-title">${esc(rt.title)}</div><div class="tile-sub">${esc(rt.artist)}</div></div><button class="q-rm" data-qadd="${rt.id}" data-tip="Play next" style="opacity:.65">${ic("listPlus")}</button></div>`
          )
          .join("")
      : `<div class="q-empty">Search or play more tracks to see recommendations</div>`;
  }
}

// ── synchronized lyrics ────────────────────────────────────────
const CYR_MAP = {
  а:"a",б:"b",в:"v",г:"g",д:"d",е:"e",ё:"yo",ж:"zh",з:"z",и:"i",й:"y",к:"k",л:"l",м:"m",н:"n",о:"o",п:"p",р:"r",с:"s",т:"t",у:"u",ф:"f",х:"kh",ц:"ts",ч:"ch",ш:"sh",щ:"shch",ъ:"",ы:"y",ь:"",э:"e",ю:"yu",я:"ya",
  А:"A",Б:"B",В:"V",Г:"G",Д:"D",Е:"E",Ё:"Yo",Ж:"Zh",З:"Z",И:"I",Й:"Y",К:"K",Л:"L",М:"M",Н:"N",О:"O",П:"P",Р:"R",С:"S",Т:"T",У:"U",Ф:"F",Х:"Kh",Ц:"Ts",Ч:"Ch",Ш:"Sh",Щ:"Shch",Ъ:"",Ы:"Y",Ь:"",Э:"E",Ю:"Yu",Я:"Ya",
};
function romanizeText(str) {
  if (!/[а-яА-ЯёЁ]/.test(str)) return "";
  let out = "";
  for (const ch of str) out += CYR_MAP[ch] !== undefined ? CYR_MAP[ch] : ch;
  return out;
}

function parseCustomLrcText(raw, totalDur = 180) {
  const lines = [];
  for (const row of raw.split(/\r?\n/)) {
    const s = row.trim();
    if (!s) continue;
    const m = s.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/);
    if (m) {
      const time = parseInt(m[1], 10) * 60 + parseFloat(m[2]);
      const text = m[3].trim();
      if (text) lines.push({ time, text });
    } else if (!s.startsWith("[")) {
      lines.push({ time: null, text: s });
    }
  }
  if (!lines.length) return null;
  const synced = lines.some((l) => l.time !== null);
  const step = Math.max(2.5, (totalDur || 180) / (lines.length + 1));
  const out = lines.map((l, i) => {
    const start = l.time !== null ? l.time : i * step;
    const nextStart = lines[i + 1]?.time ?? (start + step);
    const end = Math.max(start + 0.5, Math.min(nextStart, start + 7.5));
    const span = Math.max(0.35, end - start - 0.12);
    const rawWords = l.text.split(/\s+/).filter(Boolean);
    const totalChars = Math.max(1, rawWords.reduce((a, w) => a + w.length, 0));
    let acc = 0;
    const words = rawWords.map((w) => {
      const wStart = start + span * (acc / totalChars);
      acc += w.length;
      const wEnd = start + span * (acc / totalChars);
      return { start: wStart, end: wEnd, text: w };
    });
    return { time: start, end, text: l.text, words };
  });
  return { synced, source: "Custom", lines: out };
}

let lyricsReqToken = 0;
async function loadLyricsForTrack(t) {
  const el = $("#npLyrics");
  const fsElLyr = $("#fsLyrics");
  if (!el || !t) return;
  const reqId = ++lyricsReqToken;
  S.activeLineIdx = -1;
  S.curLyrics = null;
  el.classList.toggle("word-mode", S.lyricsMode === "word");
  fsElLyr?.classList.toggle("word-mode", S.lyricsMode === "word");

  if (S.customLyrics[t.id]) {
    const parsed = parseCustomLrcText(S.customLyrics[t.id], dur(t) || S.dur || 180);
    if (parsed) {
      S.curLyrics = { trackId: t.id, ...parsed };
      renderLyricsDOM();
      renderFsDetails();
      syncLyrics(S.pos, true);
      return;
    }
  }

  const loadingHtml = `<div class="lyr-empty">Searching lyrics…</div>`;
  el.innerHTML = loadingHtml;
  if (fsElLyr) fsElLyr.innerHTML = loadingHtml;
  if (!invoke) {
    const unavailHtml = `<div class="lyr-empty">Lyrics unavailable</div>`;
    el.innerHTML = unavailHtml;
    if (fsElLyr) fsElLyr.innerHTML = unavailHtml;
    return;
  }

  try {
    const data = await invoke("get_lyrics", {
      title: t.title,
      artist: t.artist,
      duration: dur(t) || S.dur || 0,
      videoId: t.videoId || null,
      filePath: t.kind === "local" ? t.src : null,
    });
    if (reqId !== lyricsReqToken || cur()?.id !== t.id) return;
    S.curLyrics = { trackId: t.id, ...data };
    renderLyricsDOM();
    renderFsDetails();
    syncLyrics(S.pos, true);
  } catch {
    if (reqId !== lyricsReqToken) return;
    const noneHtml = `<div class="lyr-empty">No lyrics found for “${esc(t.title)}”</div>`;
    el.innerHTML = noneHtml;
    if (fsElLyr) fsElLyr.innerHTML = noneHtml;
  }
}

let userLyricsScrollUntil = 0;
for (const sel of ["#npLyrics", "#fsLyrics"]) {
  $(sel)?.addEventListener(
    "wheel",
    () => {
      userLyricsScrollUntil = performance.now() + 2800;
    },
    { passive: true }
  );
}

function smoothScrollLyrics(el, targetTop, immediate = false) {
  if (!el) return;
  const clamped = Math.max(0, Math.min(targetTop, el.scrollHeight - el.clientHeight));
  if (Math.abs(el.scrollTop - clamped) < 2) return;
  if (immediate) {
    el.scrollTop = clamped;
  } else {
    el.scrollTo({ top: clamped, behavior: "smooth" });
  }
}

function renderLyricsDOM() {
  const el = $("#npLyrics");
  const fsLyr = $("#fsLyrics");
  if (!el) return;
  const isWord = S.lyricsMode === "word";
  el.classList.toggle("word-mode", isWord);
  fsLyr?.classList.toggle("word-mode", isWord);
  for (const b of [$("#lyrModeBtn"), $("#fsWordBtn")]) {
    if (b) {
      b.classList.toggle("on", isWord);
      b.textContent = isWord ? "Word" : "Line";
    }
  }
  $("#lyrRomBtn")?.classList.toggle("on", S.lyricsRom);
  $("#fsRomBtn")?.classList.toggle("on", S.lyricsRom);

  const lyr = S.curLyrics;
  if (!lyr || !lyr.lines?.length) {
    const emptyHtml = `<div class="lyr-empty">${cur() ? "No lyrics found" : "Play a song to see synchronized lyrics"}</div>`;
    el.innerHTML = emptyHtml;
    if (fsLyr) fsLyr.innerHTML = emptyHtml;
    return;
  }

  const hasIntro = lyr.lines[0].time > 3.5;
  const introDots = hasIntro ? `<div class="lyr-dots"><i></i><i></i><i></i></div>` : "";

  const html =
    introDots +
    lyr.lines
      .map((line, i) => {
        const wordsHtml = (line.words?.length ? line.words : [{ start: line.time, end: line.end, text: line.text }])
          .map((w, wi) => `<span class="lyr-w" data-w="${wi}">${esc(w.text)}</span>`)
          .join(" ");
        const rom = S.lyricsRom ? romanizeText(line.text) : "";
        const romHtml = rom ? `<span class="lyr-rom">${esc(rom)}</span>` : "";
        return `<div class="lyr-line" data-lidx="${i}" data-time="${line.time}">${wordsHtml}${romHtml}</div>`;
      })
      .join("");
  el.innerHTML = html;
  if (fsLyr) fsLyr.innerHTML = html;
  S.activeLineIdx = -2;
}

let lastLineAnchorTime = -999;
let lastLineAnchorWall = 0;

function applyWordTimings(activeEl, words, tPos, resetAnim = false) {
  if (!activeEl || !words?.length) return;
  const spans = activeEl.querySelectorAll(".lyr-w");
  for (let w = 0; w < words.length; w++) {
    const span = spans[w];
    if (!span) continue;
    const wd = words[w];
    const durSec = Math.max(0.14, wd.end - wd.start);
    const delaySec = wd.start - tPos;
    span.style.setProperty("--w-dur", `${durSec.toFixed(3)}s`);
    span.style.setProperty("--w-delay", `${delaySec.toFixed(3)}s`);
  }
  if (resetAnim) {
    activeEl.classList.remove("active");
    void activeEl.offsetWidth;
    activeEl.classList.add("active");
  }
}

function syncLyricsContainer(container, lines, prevIdx, idx, tPos, forceScroll, reanchorOnly) {
  if (!container) return;
  const introDots = container.querySelector(".lyr-dots");
  if (introDots) introDots.classList.toggle("show", idx === -1 && tPos >= 0);

  if (!reanchorOnly) {
    for (const oldIdx of [prevIdx - 1, prevIdx, prevIdx + 1]) {
      if (oldIdx >= 0) {
        const node = container.querySelector(`.lyr-line[data-lidx="${oldIdx}"]`);
        if (node) node.classList.remove("active", "near");
      }
    }
    for (const nearIdx of [idx - 1, idx + 1]) {
      if (nearIdx >= 0 && nearIdx < lines.length) {
        container.querySelector(`.lyr-line[data-lidx="${nearIdx}"]`)?.classList.add("near");
      }
    }
  }

  if (idx >= 0) {
    const activeEl = container.querySelector(`.lyr-line[data-lidx="${idx}"]`);
    if (activeEl) {
      if (S.lyricsMode === "word") {
        applyWordTimings(activeEl, lines[idx].words, tPos, reanchorOnly);
      }
      if (!reanchorOnly) activeEl.classList.add("active");
      if ((forceScroll || !reanchorOnly) && (forceScroll || performance.now() > userLyricsScrollUntil)) {
        const targetTop = activeEl.offsetTop - container.clientHeight * 0.35 + activeEl.offsetHeight * 0.5;
        smoothScrollLyrics(container, targetTop, forceScroll);
      }
    }
  } else if (forceScroll) {
    smoothScrollLyrics(container, 0, true);
  }
}

function syncLyrics(pos, forceScroll = false) {
  const lyr = S.curLyrics;
  const t = cur();
  if (!lyr || !lyr.lines?.length || !t || lyr.trackId !== t.id) return;
  const el = S.rightOpen && !S.npShowQueue ? $("#npLyrics") : null;
  const fsOpen = $("#fs")?.classList.contains("open") && (!S.fsTab || S.fsTab === "lyrics");
  const fsLyr = fsOpen ? $("#fsLyrics") : null;
  if (!el && !fsLyr) return;

  const offset = Number(S.lyricsOffsets[t.id] || 0);
  const tPos = (pos || 0) - offset;
  const lines = lyr.lines;

  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (tPos + 0.08 >= lines[i].time) idx = i;
    else break;
  }

  const lineChanged = idx !== S.activeLineIdx;
  if (lineChanged) {
    const prevIdx = S.activeLineIdx;
    S.activeLineIdx = idx;
    if (el) syncLyricsContainer(el, lines, prevIdx, idx, tPos, forceScroll, false);
    if (fsLyr) syncLyricsContainer(fsLyr, lines, prevIdx, idx, tPos, forceScroll, false);
    lastLineAnchorTime = tPos;
    lastLineAnchorWall = performance.now();
  } else if (idx >= 0 && S.lyricsMode === "word") {
    const expectedPos = lastLineAnchorTime + (S.playing ? (performance.now() - lastLineAnchorWall) / 1000 : 0);
    if (forceScroll || Math.abs(tPos - expectedPos) > 0.35) {
      if (el) syncLyricsContainer(el, lines, idx, idx, tPos, forceScroll, true);
      if (fsLyr) syncLyricsContainer(fsLyr, lines, idx, idx, tPos, forceScroll, true);
      lastLineAnchorTime = tPos;
      lastLineAnchorWall = performance.now();
    }
  }
}

function openLyricsSyncModal() {
  const t = cur();
  if (!t) return toast("Play a track first", "music");
  const curOff = Number(S.lyricsOffsets[t.id] || 0);
  openModal(
    `<h2>Lyrics timing offset</h2><p class="hint">Fine-tune lyrics synchronization for “${esc(t.title)}”.</p>
     <div style="display:flex;align-items:center;justify-content:center;gap:10px;margin:18px 0">
       <button class="btn" data-off="-0.5">-0.5s</button>
       <button class="btn" data-off="-0.1">-0.1s</button>
       <strong id="offVal" style="min-width:68px;text-align:center;font-size:16px">${curOff >= 0 ? "+" : ""}${curOff.toFixed(1)}s</strong>
       <button class="btn" data-off="0.1">+0.1s</button>
       <button class="btn" data-off="0.5">+0.5s</button>
     </div>
     <div class="row-actions"><button class="btn" id="offReset">Reset</button><button class="btn primary" data-close>Done</button></div>`,
    (m) => {
      const updateOff = (val) => {
        const rounded = Math.round(val * 10) / 10;
        if (rounded === 0) delete S.lyricsOffsets[t.id];
        else S.lyricsOffsets[t.id] = rounded;
        store.set("lyricsOffsets", S.lyricsOffsets);
        $("#offVal", m).textContent = `${rounded >= 0 ? "+" : ""}${rounded.toFixed(1)}s`;
        $("#lyrSyncBtn")?.classList.toggle("on", rounded !== 0);
        syncLyrics(S.pos, true);
      };
      $$("[data-off]", m).forEach((b) => (b.onclick = () => updateOff(Number(S.lyricsOffsets[t.id] || 0) + Number(b.dataset.off))));
      $("#offReset", m).onclick = () => updateOff(0);
      $("[data-close]", m).onclick = closeModal;
    }
  );
}

function openLyricsEditModal() {
  const t = cur();
  if (!t) return toast("Play a track first", "music");
  const existing =
    S.customLyrics[t.id] ||
    (S.curLyrics?.lines || []).map((l) => `[${String(Math.floor(l.time / 60)).padStart(2, "0")}:${(l.time % 60).toFixed(2).padStart(5, "0")}] ${l.text}`).join("\n");
  openModal(
    `<h2>Edit lyrics</h2><p class="hint">Paste LRC timestamps (<code>[mm:ss.xx] line</code>) or plain lyrics for “${esc(t.title)}”.</p>
     <textarea class="field" id="lyrArea" rows="9" style="font-family:monospace;font-size:12.5px;resize:vertical">${esc(existing)}</textarea>
     <div class="row-actions">
       <button class="btn" id="lyrClear">Reset to auto</button>
       <button class="btn" data-close>Cancel</button>
       <button class="btn primary" id="lyrSave">Save</button>
     </div>`,
    (m) => {
      $("[data-close]", m).onclick = closeModal;
      $("#lyrClear", m).onclick = () => {
        delete S.customLyrics[t.id];
        store.set("customLyrics", S.customLyrics);
        closeModal();
        loadLyricsForTrack(t);
        toast("Reverted to automatic lyrics", "refresh");
      };
      $("#lyrSave", m).onclick = () => {
        const val = $("#lyrArea", m).value.trim();
        if (val) S.customLyrics[t.id] = val;
        else delete S.customLyrics[t.id];
        store.set("customLyrics", S.customLyrics);
        closeModal();
        loadLyricsForTrack(t);
        toast("Lyrics saved", "check");
      };
    }
  );
}

// ── progress ───────────────────────────────────────────────────
const seekEl = $("#seek");
const fsSeekEl = $("#fsSeek");
const tCurEls = $$(".t-cur");
const tDurEls = $$(".t-dur");
let lastSec = -1;
let lastDur = -1;
let lastProg = -1;
function setProgress(p) {
  const q = Math.round(p * 1000) / 1000;
  if (q === lastProg) return;
  lastProg = q;
  seekEl.style.setProperty("--p", q);
  if ($("#fs").classList.contains("open")) fsSeekEl.style.setProperty("--p", q);
}
function updateTimes(force = false) {
  const sec = Math.floor(S.pos || 0);
  if (sec === lastSec && !force) return;
  lastSec = sec;
  const d = Math.floor(S.dur || dur(cur()) || 0);
  const curStr = sec > 0 ? fmt(sec) : "0:00";
  for (const e of tCurEls) e.textContent = curStr;
  if (d !== lastDur || force) {
    lastDur = d;
    const durStr = fmt(d);
    for (const e of tDurEls) e.textContent = durStr;
  }
  if (sec % 15 === 0) saveSession();
  if (force && "mediaSession" in navigator && isFinite(d) && d > 0) {
    try { navigator.mediaSession.setPositionState({ duration: d, position: Math.min(S.pos, d), playbackRate: 1 }); } catch {}
  }
}

// ── sliders ────────────────────────────────────────────────────
let seekDragging = false;
function makeSlider(el, { onInput, onCommit, tip }) {
  const frac = (e) => {
    const r = $(".s-track", el).getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  el.addEventListener("pointermove", (e) => {
    const f = frac(e);
    el.style.setProperty("--h", f);
    const t = $(".s-tip", el);
    if (t && tip) t.textContent = tip(f);
  });
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    el.setPointerCapture(e.pointerId);
    el.classList.add("drag");
    const f = frac(e);
    el.style.setProperty("--p", f);
    onInput?.(f, true);
    const move = (ev) => {
      const f2 = frac(ev);
      el.style.setProperty("--p", f2);
      el.style.setProperty("--h", f2);
      onInput?.(f2);
    };
    const up = (ev) => {
      el.classList.remove("drag");
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      onCommit?.(frac(ev));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  });
}

$$(".seekbar").forEach((el) =>
  makeSlider(el, {
    tip: (f) => fmt(f * (S.dur || dur(cur()) || 0)).replace("–:––", "0:00"),
    onInput: (f) => {
      seekDragging = true;
      setProgress(f);
      const d = S.dur || dur(cur()) || 0;
      $$(".t-cur").forEach((e) => (e.textContent = fmt(f * d).replace("–:––", "0:00")));
    },
    onCommit: (f) => {
      seekDragging = false;
      const d = S.dur || dur(cur()) || 0;
      if (d) seekTo(f * d);
    },
  })
);

const volEl = $("#vol");
const fsVolEl = $("#fsVol");
function setVolume(v, { save = true } = {}) {
  S.volume = Math.max(0, Math.min(1, v));
  if (S.volume > 0) S.muted = false;
  const eff = S.muted ? 0 : S.volume;
  invoke?.("audio_volume", { volume: eff });
  volEl.style.setProperty("--p", eff);
  fsVolEl?.style.setProperty("--p", eff);
  const n = S.muted || S.volume === 0 ? "volumeX" : S.volume < 0.5 ? "volume1" : "volume";
  $("#muteBtn").innerHTML = ic(n);
  if ($("#fsMuteBtn")) $("#fsMuteBtn").innerHTML = ic(n);
  if (save) store.set("volume", S.volume);
}
makeSlider(volEl, { onInput: (f) => setVolume(f, { save: false }), onCommit: (f) => setVolume(f) });
if (fsVolEl) makeSlider(fsVolEl, { onInput: (f) => setVolume(f, { save: false }), onCommit: (f) => setVolume(f) });
function toggleMute() {
  S.muted = !S.muted;
  if (!S.muted && S.volume === 0) S.volume = 0.5;
  setVolume(S.volume);
}

// ── session restore ────────────────────────────────────────────
let saveTimer;
function saveSession() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => store.set("session", { queue: S.queue, base: S.base, qi: S.qi, ctx: S.context, time: S.pos || 0 }), 300);
}
function restoreSession() {
  const s = store.get("session", null);
  if (!s || !s.queue?.length) return;
  const q = s.queue.filter((id) => S.byId.has(id));
  if (!q.length || !S.byId.has(s.queue[s.qi])) return;
  S.queue = q;
  S.base = (s.base || q).filter((id) => S.byId.has(id));
  S.qi = q.indexOf(s.queue[s.qi]);
  S.context = s.ctx;
  loadCurrent(false, s.time || 0);
}

// ════════════════════════════════════════════════════════════════
//  Colours
// ════════════════════════════════════════════════════════════════
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}
const colorCanvas = document.createElement("canvas");
colorCanvas.width = colorCanvas.height = 16;
const colorCtx = colorCanvas.getContext("2d", { willReadFrequently: true });

function getColor(url) {
  if (S.colors.has(url)) return Promise.resolve(S.colors.get(url));
  if (url.startsWith("http://") || url.startsWith("https://")) {
    const col = coverAccent(url);
    S.colors.set(url, col);
    return Promise.resolve(col);
  }
  const fallback = () => `hsl(${strHash(url) % 360} 70% 66%)`;
  return new Promise((res) => {
    const img = new Image();
    if (!url.startsWith("data:")) img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        colorCtx.drawImage(img, 0, 0, 16, 16);
        const d = colorCtx.getImageData(0, 0, 16, 16).data;
        let R = 0, G = 0, B = 0, W = 0;
        for (let i = 0; i < d.length; i += 4) {
          const [, s, l] = rgbToHsl(d[i], d[i + 1], d[i + 2]);
          const w = s * s * (1 - Math.abs(l - 0.55) * 1.6) + 0.01;
          if (w <= 0) continue;
          R += d[i] * w; G += d[i + 1] * w; B += d[i + 2] * w; W += w;
        }
        if (!W) return res(fallback());
        let [h, s, l] = rgbToHsl(R / W, G / W, B / W);
        s = Math.max(0.45, Math.min(0.9, s * 1.3));
        l = Math.max(0.58, Math.min(0.74, l));
        const col = `hsl(${Math.round(h)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%)`;
        S.colors.set(url, col);
        res(col);
      } catch {
        res(fallback());
      }
    };
    img.onerror = () => res(fallback());
    img.src = url;
  });
}

// ════════════════════════════════════════════════════════════════
//  Likes & playlists
// ════════════════════════════════════════════════════════════════
function toggleLike(id, btn) {
  if (!id) return;
  const on = !isLiked(id);
  S.liked = on ? [id, ...S.liked] : S.liked.filter((x) => x !== id);
  store.set("liked", S.liked);
  $$(`[data-like="${id}"]`).forEach((b) => b.classList.toggle("on", on));
  if (btn) {
    btn.classList.remove("burst");
    void btn.offsetWidth;
    btn.classList.add("burst");
  }
  updateLike();
  const likedSub = $('.lib-item[data-go="col:liked"] .lib-sub');
  if (likedSub) likedSub.innerHTML = `${ic("pin")}${plural(S.liked.length, "song")}`;
  const likedTile = $('.tile[data-go="col:liked"] .tile-sub');
  if (likedTile) likedTile.textContent = plural(S.liked.length, "song");
  if (S.route.name === "col" && S.route.ref === "liked") renderView();
  toast(on ? "Added to Liked songs" : "Removed from Liked songs", "heart");
}

function savePlaylists() {
  store.set("playlists", S.playlists);
  renderSidebar();
}
function createPlaylist(withTrack) {
  promptModal({ title: "New playlist", hint: "Give your playlist a name. You can rename it anytime.", value: `My playlist #${S.playlists.length + 1}`, cta: "Create" }, (name) => {
    const p = { id: Date.now().toString(36), name, tracks: withTrack ? [withTrack] : [], created: Date.now() };
    S.playlists.unshift(p);
    savePlaylists();
    toast(`Created “${name}”`, "check");
    navigate({ name: "col", ref: `playlist:${p.id}` });
  });
}
function addToPlaylist(pid, id) {
  const p = S.playlists.find((x) => x.id === pid);
  if (!p) return;
  if (p.tracks.includes(id)) return toast(`Already in “${p.name}”`, "check");
  p.tracks.push(id);
  savePlaylists();
  toast(`Added to “${p.name}”`, "check");
  if (S.route.ref === `playlist:${pid}`) renderView();
}
function removeFromPlaylist(pid, id) {
  const p = S.playlists.find((x) => x.id === pid);
  if (!p) return;
  p.tracks = p.tracks.filter((x) => x !== id);
  savePlaylists();
  renderView();
}

// ════════════════════════════════════════════════════════════════
//  Overlays: toast, tooltip, context menu, modal, full screen
// ════════════════════════════════════════════════════════════════
function toast(msg, icon = "check") {
  const el = document.createElement("div");
  el.className = "toast";
  el.innerHTML = `${ic(icon)}<span>${esc(msg)}</span>`;
  const box = $("#toasts");
  box.appendChild(el);
  while (box.children.length > 3) box.firstElementChild.remove();
  setTimeout(() => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 400);
  }, 2400);
}

// tooltips
const tipEl = $("#tooltip");
let tipTimer;
document.addEventListener("pointerover", (e) => {
  const t = e.target.closest("[data-tip]");
  clearTimeout(tipTimer);
  if (!t) return tipEl.classList.remove("show");
  tipTimer = setTimeout(() => {
    tipEl.textContent = t.dataset.tip;
    const r = t.getBoundingClientRect();
    const w = tipEl.offsetWidth;
    const above = r.top > 60;
    tipEl.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + "px";
    tipEl.style.top = (above ? r.top - 34 : r.bottom + 8) + "px";
    tipEl.classList.add("show");
  }, 450);
});
document.addEventListener("pointerdown", () => {
  clearTimeout(tipTimer);
  tipEl.classList.remove("show");
});

// context menu
const ctxEl = $("#ctx");
function openCtx(x, y, html) {
  ctxEl.innerHTML = html;
  ctxEl.classList.remove("open");
  ctxEl.style.left = "0px";
  ctxEl.style.top = "0px";
  const w = ctxEl.offsetWidth, h = ctxEl.offsetHeight;
  const left = Math.min(x, innerWidth - w - 8);
  const top = y + h > innerHeight - 8 ? Math.max(8, y - h) : y;
  ctxEl.style.left = left + "px";
  ctxEl.style.top = top + "px";
  ctxEl.style.transformOrigin = `${x - left}px ${y - top}px`;
  requestAnimationFrame(() => ctxEl.classList.add("open"));
}
const closeCtx = () => ctxEl.classList.remove("open");
const ci = (act, icon, label, data = "", cls = "") => `<button class="ctx-item ${cls}" data-ctx="${act}" ${data}>${ic(icon)}<span>${esc(label)}</span></button>`;

function trackMenu(t, listRef, pos) {
  const liked = isLiked(t.id);
  const pl = listRef?.startsWith("playlist:") ? listRef.slice(9) : null;
  let h = `<div class="ctx-head"><img src="${cover(t)}" alt=""><div class="tile-meta"><div class="tile-title">${esc(t.title)}</div><div class="tile-sub">${esc(t.artist)}</div></div></div>`;
  h += ci("play", "play", "Play", `data-id="${t.id}" data-list="${esc(listRef || "")}" data-pos="${pos ?? ""}"`);
  h += ci("next", "listPlus", "Play next", `data-id="${t.id}"`);
  h += ci("queue", "list", "Add to queue", `data-id="${t.id}"`);
  h += `<div class="ctx-sep"></div>`;
  h += ci("like", "heart", liked ? "Remove from Liked songs" : "Save to Liked songs", `data-id="${t.id}"`);
  h += `<div class="ctx-label">Add to playlist</div>`;
  h += ci("newpl", "plus", "New playlist…", `data-id="${t.id}"`);
  S.playlists.slice(0, 6).forEach((p) => (h += ci("addpl", "music", p.name, `data-id="${t.id}" data-pid="${p.id}"`)));
  h += `<div class="ctx-sep"></div>`;
  h += ci("goalbum", "disc", "Go to album", `data-key="${esc(albumKey(t))}"`);
  h += ci("goartist", "user", "Go to artist", `data-name="${esc(t.artist)}"`);
  if (pl) h += ci("rmpl", "trash", "Remove from this playlist", `data-id="${t.id}" data-pid="${pl}"`, "danger");
  if (listRef === "queue") h += ci("rmq", "x", "Remove from queue", `data-pos="${pos}"`, "danger");
  return h;
}

function handleCtx(btn) {
  const d = btn.dataset;
  closeCtx();
  switch (d.ctx) {
    case "play": return d.list ? playFromList(d.list, d.id, d.pos) : playContext([d.id], d.id, null);
    case "next": return playNext(d.id);
    case "queue": return addToQueue(d.id);
    case "like": return toggleLike(d.id);
    case "newpl": return createPlaylist(d.id);
    case "addpl": return addToPlaylist(d.pid, d.id);
    case "goalbum": return navigate({ name: "col", ref: `album:${d.key}` });
    case "goartist": return navigate({ name: "col", ref: `artist:${d.name}` });
    case "rmpl": return removeFromPlaylist(d.pid, d.id);
    case "rmq": return removeFromQueue(Number(d.pos));
    case "playref": return playRef(d.ref);
    case "shuffleref": return playRef(d.ref, { shuffle: true });
    case "queueref": {
      const r = resolveRef(d.ref);
      if (!r) return;
      if (!cur()) return playContext(r.ids, null, r.ctx);
      S.queue.push(...r.ids);
      S.base.push(...r.ids);
      renderQueuePanel();
      return toast(`Added ${plural(r.ids.length, "song")} to queue`, "listPlus");
    }
    case "rename": return renamePlaylist(d.id);
    case "delete": return deletePlaylist(d.id);
  }
}

function collectionMenu(ref) {
  let h = ci("playref", "play", "Play", `data-ref="${esc(ref)}"`);
  h += ci("shuffleref", "shuffle", "Shuffle play", `data-ref="${esc(ref)}"`);
  h += ci("queueref", "list", "Add to queue", `data-ref="${esc(ref)}"`);
  if (ref.startsWith("playlist:")) {
    const id = ref.slice(9);
    h += `<div class="ctx-sep"></div>` + ci("rename", "edit", "Rename", `data-id="${id}"`) + ci("delete", "trash", "Delete playlist", `data-id="${id}"`, "danger");
  }
  return h;
}

// modal
const modalEl = $("#modal");
function openModal(html, onMount) {
  modalEl.innerHTML = `<div class="modal">${html}</div>`;
  requestAnimationFrame(() => modalEl.classList.add("open"));
  onMount?.($(".modal", modalEl));
}
const closeModal = () => modalEl.classList.remove("open");
modalEl.addEventListener("pointerdown", (e) => e.target === modalEl && closeModal());

function promptModal({ title, hint, value = "", cta = "Save" }, done) {
  openModal(
    `<h2>${esc(title)}</h2><p class="hint">${esc(hint)}</p>
     <form id="pmForm"><input class="field" id="pmInput" value="${esc(value)}" maxlength="80" />
     <div class="row-actions"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${esc(cta)}</button></div></form>`,
    (m) => {
      const inp = $("#pmInput", m);
      setTimeout(() => { inp.focus(); inp.select(); }, 60);
      $("[data-close]", m).onclick = closeModal;
      $("#pmForm", m).onsubmit = (e) => {
        e.preventDefault();
        const v = inp.value.trim();
        if (!v) return inp.focus();
        closeModal();
        done(v);
      };
    }
  );
}
function renamePlaylist(id) {
  const p = S.playlists.find((x) => x.id === id);
  if (!p) return;
  promptModal({ title: "Rename playlist", hint: "Pick a new name.", value: p.name }, (name) => {
    p.name = name;
    savePlaylists();
    renderView();
  });
}
function deletePlaylist(id) {
  const p = S.playlists.find((x) => x.id === id);
  if (!p) return;
  openModal(
    `<h2>Delete “${esc(p.name)}”?</h2><p class="hint">This removes the playlist. Your songs stay in your library.</p>
     <div class="row-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="delOk" style="background:#e5484d;color:#fff">Delete</button></div>`,
    (m) => {
      $("[data-close]", m).onclick = closeModal;
      $("#delOk", m).onclick = () => {
        S.playlists = S.playlists.filter((x) => x.id !== id);
        savePlaylists();
        closeModal();
        toast("Playlist deleted", "trash");
        if (S.route.ref === `playlist:${id}`) navigate({ name: "home" });
      };
    }
  );
}

function openSettings() {
  const folders = S.folders.length
    ? S.folders.map((f, i) => `<div class="folder" style="animation-delay:${i * 40}ms">${ic("folder")}<span title="${esc(f)}">${esc(f)}</span><button class="icon-btn sm" data-rmfolder="${i}" data-tip="Remove">${ic("x")}</button></div>`).join("")
    : `<div class="hint" style="margin:0 0 10px">No folders yet.</div>`;
  openModal(
    `<h2>Settings</h2><p class="hint">Manage where Aura looks for music.</p>
     <div class="folder-list">${folders}</div>
      <div style="display:flex;gap:8px;margin-bottom:8px">
        <button class="btn primary" id="setAdd">${ic("folderPlus")} Add folder</button>
        <button class="btn" id="setRescan" ${S.folders.length ? "" : "disabled"}>${ic("refresh")} Rescan</button>
      </div>
      <div class="set-row" style="display:block"><b>Keyboard shortcuts</b>
        <div class="kbd-list" style="margin-top:10px">
          <span>Play / pause</span><kbd>Space</kbd><span>Next / previous</span><kbd>Ctrl ← →</kbd>
          <span>Seek 5s</span><kbd>← →</kbd><span>Volume</span><kbd>↑ ↓</kbd>
          <span>Search</span><kbd>Ctrl K</kbd><span>Like song</span><kbd>L</kbd>
          <span>Full screen player</span><kbd>F</kbd><span>Mute</span><kbd>M</kbd>
        </div></div>
      <div class="row-actions"><button class="btn" data-close>Done</button></div>`,
    (m) => {
      $("[data-close]", m).onclick = closeModal;
      $("#setAdd", m).onclick = addFolder;
      $("#setRescan", m).onclick = () => scanLibrary();
      $$("[data-rmfolder]", m).forEach((b) => (b.onclick = () => {
        S.folders.splice(Number(b.dataset.rmfolder), 1);
        store.set("folders", S.folders);
        scanLibrary({ silent: true });
        openSettings();
      }));
    }
  );
}

// full screen & sleep timer
const fsEl = $("#fs");
function setFsTab(tab) {
  S.fsTab = tab;
  $$("#fsTabs button").forEach((b) => b.classList.toggle("active", b.dataset.fstab === tab));
  if ($("#fsLyrics")) $("#fsLyrics").hidden = tab !== "lyrics";
  if ($("#fsQueuePane")) $("#fsQueuePane").hidden = tab !== "queue";
  if ($("#fsRelatedPane")) $("#fsRelatedPane").hidden = tab !== "related";
  if (tab === "lyrics") {
    S.activeLineIdx = -2;
    syncLyrics(S.pos, true);
  } else if (tab === "related") {
    renderFsDetails();
  }
}
const toggleFs = (on = !fsEl.classList.contains("open")) => {
  if (on && !cur()) return;
  fsEl.classList.toggle("open", on);
  if (on) {
    swapImg($("#fsArt"), cover(cur(), 544));
    paintBlur($("#fsBg"), cover(cur(), 120), { blur: 4, filter: "saturate(1.6) brightness(0.6)" });
    setProgress(S.dur ? S.pos / S.dur : 0);
    renderFsDetails();
    renderFsUpNext();
    updateSleepBtnUI();
    S.activeLineIdx = -2;
    syncLyrics(S.pos, true);
  }
};

function updateSleepBtnUI() {
  const b = $("#fsSleepBtn");
  if (!b) return;
  const active = !!S.sleepUntil;
  b.classList.toggle("on", active);
  if (S.sleepUntil === -1) {
    b.dataset.tip = "Sleep: End of track";
  } else if (S.sleepUntil > 0) {
    const remMin = Math.max(1, Math.ceil((S.sleepUntil - Date.now()) / 60000));
    b.dataset.tip = `Sleep: ${remMin}m left`;
  } else {
    b.dataset.tip = "Sleep timer";
  }
}

function openSleepTimerModal() {
  openModal(
    `<h2>Sleep timer</h2><p class="hint">Automatically pause playback after a set duration.</p>
     <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:16px 0">
       <button class="btn" data-sleep="0">Off</button>
       <button class="btn" data-sleep="15">15 min</button>
       <button class="btn" data-sleep="30">30 min</button>
       <button class="btn" data-sleep="45">45 min</button>
       <button class="btn" data-sleep="60">60 min</button>
       <button class="btn" data-sleep="-1">End of song</button>
     </div>
     <div class="row-actions"><button class="btn" data-close>Cancel</button></div>`,
    (m) => {
      $("[data-close]", m).onclick = closeModal;
      $$("[data-sleep]", m).forEach((b) => {
        b.onclick = () => {
          const v = Number(b.dataset.sleep);
          if (v === 0) {
            S.sleepUntil = 0;
            toast("Sleep timer off", "clock");
          } else if (v === -1) {
            S.sleepUntil = -1;
            toast("Sleep timer: End of track", "clock");
          } else {
            S.sleepUntil = Date.now() + v * 60000;
            toast(`Sleep timer set for ${v} min`, "clock");
          }
          updateSleepBtnUI();
          closeModal();
        };
      });
    }
  );
}

// ════════════════════════════════════════════════════════════════
//  Events
// ════════════════════════════════════════════════════════════════
document.addEventListener("click", (e) => {
  const t = e.target;
  if (!t.closest("#ctx")) closeCtx();

  const rmq = t.closest("[data-rmq]");
  if (rmq) {
    e.stopPropagation();
    removeFromQueue(Number(rmq.dataset.rmq));
    return;
  }

  const qadd = t.closest("[data-qadd]");
  if (qadd) {
    e.stopPropagation();
    playNext(qadd.dataset.qadd);
    return;
  }

  const fsgo = t.closest("[data-fsgo]");
  if (fsgo) {
    toggleFs(false);
    goTo(fsgo.dataset.fsgo);
    return;
  }

  const fsact = t.closest("[data-fsact]");
  if (fsact) {
    const a = fsact.dataset.fsact;
    if (a === "edit-lyrics") openLyricsEditModal();
    else if (a === "sync-lyrics") openLyricsSyncModal();
    else if (a === "copy-yt" && cur()?.videoId) {
      navigator.clipboard?.writeText(`https://music.youtube.com/watch?v=${cur().videoId}`);
      toast("Copied YouTube Music link", "check");
    }
    return;
  }

  const ctxBtn = t.closest("[data-ctx]");
  if (ctxBtn) return handleCtx(ctxBtn);

  const act = t.closest("[data-act]");
  if (act) {
    const a = act.dataset.act;
    if (a === "toggle") togglePlay();
    else if (a === "next") next();
    else if (a === "prev") prev();
    else if (a === "shuffle") setShuffle(!S.shuffle);
    else if (a === "repeat") cycleRepeat();
    return;
  }

  const like = t.closest("[data-like]");
  if (like) return toggleLike(like.dataset.like, like);

  const action = t.closest("[data-action]");
  if (action) {
    const a = action.dataset.action;
    if (a === "add-folder") addFolder();
    else if (a === "rename-playlist") renamePlaylist(action.dataset.id);
    else if (a === "delete-playlist") deletePlaylist(action.dataset.id);
    return;
  }

  const play = t.closest("[data-play]");
  if (play) return playRef(play.dataset.play);
  const sp = t.closest("[data-shuffle-play]");
  if (sp) return playRef(sp.dataset.shufflePlay, { shuffle: true });

  const scroll = t.closest("[data-scroll]");
  if (scroll) {
    const row = $(".shelf-row", scroll.closest(".shelf"));
    row.scrollBy({ left: Number(scroll.dataset.scroll) * row.clientWidth * 0.8, behavior: "smooth" });
    return;
  }

  // links inside rows take precedence over row play
  const link = t.closest(".t-link[data-go]");
  if (link) return goTo(link.dataset.go);

  const lyrLine = t.closest(".lyr-line[data-time]");
  if (lyrLine) {
    const tr = cur();
    const off = tr ? Number(S.lyricsOffsets[tr.id] || 0) : 0;
    const targetSec = Math.max(0, Number(lyrLine.dataset.time) + off);
    seekTo(targetSec);
    if (!S.playing) play();
    return;
  }

  const track = t.closest("[data-track]");
  if (track && !t.closest(".like-btn")) return playFromList(track.dataset.list, track.dataset.track, track.dataset.pos);

  const go = t.closest("[data-go]");
  if (go) return goTo(go.dataset.go);
});

function goTo(go) {
  if (go.startsWith("col:")) navigate({ name: "col", ref: go.slice(4) });
  else if (go.startsWith("artist:")) navigate({ name: "col", ref: go });
  else if (go === "home") navigate({ name: "home" });
}

document.addEventListener("contextmenu", (e) => {
  if (e.target.closest("input, textarea")) return;
  e.preventDefault();
  const track = e.target.closest("[data-track]");
  if (track) {
    const t = S.byId.get(track.dataset.track);
    if (t) openCtx(e.clientX, e.clientY, trackMenu(t, track.dataset.list, track.dataset.pos));
    return;
  }
  const ref = e.target.closest("[data-ref]")?.dataset.ref;
  if (ref && !ref.startsWith("track:")) return openCtx(e.clientX, e.clientY, collectionMenu(ref));
  if (ref?.startsWith("track:")) {
    const t = S.byId.get(ref.slice(6));
    if (t) openCtx(e.clientX, e.clientY, trackMenu(t, null));
    return;
  }
  closeCtx();
});
$("#scroller").addEventListener("scroll", () => { closeCtx(); onScroll(); }, { passive: true });
window.addEventListener("blur", () => { closeCtx(); invoke?.("trim_memory"); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    invoke?.("trim_memory");
  } else {
    // resync UI once when the window comes back
    setProgress(S.dur ? S.pos / S.dur : 0);
    updateTimes(true);
    S.activeLineIdx = -2;
    syncLyrics(S.pos, true);
  }
});
window.addEventListener("resize", () => {
  closeCtx();
  updateVirtualLists(true);
  moveInk($("#libTabs"), $(".tab-ink"), $("#libTabs .active"));
  moveInk($("#sourceSeg"), $(".seg-ink"), $("#sourceSeg .active"));
});

function onScroll() {
  updateVirtualLists();
  const st = $("#scroller").scrollTop;
  const tb = $("#topbar");
  tb.classList.toggle("scrolled", st > 8);
  const isCol = S.route.name === "col" && S.route.ref !== "queue";
  tb.classList.toggle("show-mini", isCol && st > 250);
  if (isCol) {
    const c = getCollection(S.route.ref);
    $("#miniTitle").textContent = c?.title || "";
    $("#miniPlay").dataset.play = S.route.ref;
  }
}

// static buttons
$("#navBack").onclick = goBack;
$("#navFwd").onclick = goFwd;
$("#navHome").onclick = () => navigate({ name: "home" });
$("#settingsBtn").onclick = openSettings;
$("#newPlaylistBtn").onclick = () => createPlaylist();
$("#sortBtn").onclick = () => {
  S.sideSort = S.sideSort === "az" ? "recent" : "az";
  store.set("sideSort", S.sideSort);
  renderSidebar();
  toast(S.sideSort === "az" ? "Sorted A–Z" : "Sorted by recent", "sort");
};
$("#pLike").onclick = (e) => toggleLike(cur()?.id, e.currentTarget);
if ($("#fsLike")) $("#fsLike").onclick = (e) => toggleLike(cur()?.id, e.currentTarget);
if ($("#fsAddPl")) $("#fsAddPl").onclick = () => cur() && createPlaylist(cur().id);
if ($("#fsMore")) {
  $("#fsMore").onclick = (e) => {
    const t = cur();
    if (!t) return;
    const r = e.currentTarget.getBoundingClientRect();
    openCtx(r.left - 180, r.bottom + 8, trackMenu(t, null));
    e.stopPropagation();
  };
}
$("#pArt").onclick = () => toggleFs(true);
$("#npArt").onclick = () => toggleFs(true);
$("#fsBtn").onclick = () => toggleFs(true);
$("#fsClose").onclick = () => toggleFs(false);
$("#muteBtn").onclick = toggleMute;
if ($("#fsMuteBtn")) $("#fsMuteBtn").onclick = toggleMute;
if ($("#fsUpNext")) $("#fsUpNext").onclick = () => next();
if ($("#fsArtist")) {
  $("#fsArtist").onclick = () => {
    if (!cur()) return;
    toggleFs(false);
    navigate({ name: "col", ref: `artist:${cur().artist}` });
  };
}
if ($("#fsKicker")) {
  $("#fsKicker").onclick = () => {
    if (!S.context) return;
    toggleFs(false);
    navigate({ name: "col", ref: S.context });
  };
}
$("#fsTabs")?.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-fstab]");
  if (b) setFsTab(b.dataset.fstab);
});
$("#pTitle").onclick = () => cur() && navigate({ name: "col", ref: `album:${albumKey(cur())}` });
$("#pArtist").onclick = () => cur() && navigate({ name: "col", ref: `artist:${cur().artist}` });
const openQueue = () => (S.route.ref === "queue" ? goBack() : navigate({ name: "col", ref: "queue" }));
$("#queueBtn").onclick = openQueue;
$("#openQueue").onclick = openQueue;
const setRightOpen = (open) => {
  S.rightOpen = open;
  store.set("rightOpen", S.rightOpen);
  $("#app").classList.toggle("right-closed", !S.rightOpen);
  $("#rightBtn").classList.toggle("on", S.rightOpen);
  $("#lyricsBtn")?.classList.toggle("on", S.rightOpen);
  if (S.rightOpen) syncLyrics(S.pos, true);
};
$("#rightBtn").onclick = () => setRightOpen(!S.rightOpen);
$("#lyricsBtn").onclick = () => setRightOpen(!S.rightOpen);
$("#npCloseBtn").onclick = () => setRightOpen(false);
$("#lyrFsBtn").onclick = () => toggleFs(true);
$("#lyrEditBtn").onclick = openLyricsEditModal;
$("#lyrSyncBtn").onclick = openLyricsSyncModal;
if ($("#fsSleepBtn")) $("#fsSleepBtn").onclick = openSleepTimerModal;
if ($("#fsSyncBtn")) $("#fsSyncBtn").onclick = openLyricsSyncModal;
if ($("#fsEditBtn")) $("#fsEditBtn").onclick = openLyricsEditModal;
if ($("#npQueueToggleBtn")) {
  $("#npQueueToggleBtn").onclick = () => {
    S.npShowQueue = !S.npShowQueue;
    $("#npQueueToggleBtn").classList.toggle("on", S.npShowQueue);
    const lyr = $("#npLyrics");
    const qSec = $("#npQueueSec");
    if (lyr) lyr.style.display = S.npShowQueue ? "none" : "";
    if (qSec) qSec.style.display = S.npShowQueue ? "flex" : "none";
    if (!S.npShowQueue) syncLyrics(S.pos, true);
  };
}
if ($("#fsQClearBtn")) {
  $("#fsQClearBtn").onclick = () => {
    if (S.queue.length <= S.qi + 1) return toast("Queue is already empty", "list");
    S.queue.splice(S.qi + 1);
    S.base = [...S.queue];
    renderQueuePanel();
    refreshQueueView();
    toast("Cleared upcoming queue", "trash");
  };
}
if ($("#fsQSaveBtn")) {
  $("#fsQSaveBtn").onclick = () => {
    const ids = S.queue.slice(Math.max(0, S.qi));
    if (!ids.length) return toast("Nothing in queue to save", "list");
    const name = `Queue · ${new Date().toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
    const pl = { id: "pl-" + Date.now().toString(36), title: name, tracks: ids, created: Date.now() };
    S.playlists.unshift(pl);
    store.set("playlists", S.playlists);
    renderSidebar();
    toast(`Saved “${name}” (${ids.length} songs)`, "check");
  };
}
const toggleRomMode = () => {
  S.lyricsRom = !S.lyricsRom;
  store.set("lyricsRom", S.lyricsRom);
  renderLyricsDOM();
  syncLyrics(S.pos, true);
};
const toggleWordLineMode = () => {
  S.lyricsMode = S.lyricsMode === "word" ? "line" : "word";
  store.set("lyricsMode", S.lyricsMode);
  renderLyricsDOM();
  syncLyrics(S.pos, true);
};
$("#lyrRomBtn").onclick = toggleRomMode;
if ($("#fsRomBtn")) $("#fsRomBtn").onclick = toggleRomMode;
$("#lyrModeBtn").onclick = toggleWordLineMode;
if ($("#fsWordBtn")) $("#fsWordBtn").onclick = toggleWordLineMode;

$("#libTabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-tab]");
  if (!b) return;
  $$("#libTabs button").forEach((x) => x.classList.toggle("active", x === b));
  moveInk($("#libTabs"), $(".tab-ink"), b);
  S.libTab = b.dataset.tab;
  renderSidebar();
});
$("#sourceSeg").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-src]");
  if (!b || b.dataset.src === S.source) return;
  $$("#sourceSeg button").forEach((x) => x.classList.toggle("active", x === b));
  moveInk($("#sourceSeg"), $(".seg-ink"), b);
  S.source = b.dataset.src;
  store.set("source", S.source);
  rebuild();
});

// search
let searchTimer;
let ytSearchTimer;
$("#search").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  clearTimeout(ytSearchTimer);
  const q = e.target.value;
  if (q.trim().length >= 2) {
    S.ytSearching = true;
    ytSearchTimer = setTimeout(() => searchYouTube(q), 280);
  } else {
    S.ytSearching = false;
  }
  searchTimer = setTimeout(() => {
    if (S.route.name !== "search") navigate({ name: "search", q }, { transition: true });
    else {
      S.route = { name: "search", q };
      renderView();
    }
    $("#search").value = q;
  }, 110);
});
$("#search").addEventListener("focus", () => {
  if (S.route.name !== "search") navigate({ name: "search", q: $("#search").value });
});
$("#search").addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.target.value = "";
    e.target.blur();
    if (S.route.name === "search") goBack();
  }
  if (e.key === "Enter" && S.searchResults?.length) playContext(S.searchResults, S.searchResults[0], null);
});

// keyboard
document.addEventListener("keydown", (e) => {
  const typing = e.target.closest("input, textarea");
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    toggleFs(false);
    $("#search").focus();
    $("#search").select();
    return;
  }
  if (e.key === "Escape") {
    if (ctxEl.classList.contains("open")) return closeCtx();
    if (modalEl.classList.contains("open")) return closeModal();
    if (fsEl.classList.contains("open")) return toggleFs(false);
  }
  if (typing || modalEl.classList.contains("open")) return;
  if (e.altKey && e.key === "ArrowLeft") return goBack();
  if (e.altKey && e.key === "ArrowRight") return goFwd();
  switch (e.key) {
    case " ": e.preventDefault(); togglePlay(); break;
    case "ArrowRight": e.preventDefault(); e.ctrlKey ? next() : seekTo(S.pos + 5); break;
    case "ArrowLeft": e.preventDefault(); e.ctrlKey ? prev() : seekTo(S.pos - 5); break;
    case "ArrowUp": e.preventDefault(); setVolume(S.volume + 0.05); break;
    case "ArrowDown": e.preventDefault(); setVolume(S.volume - 0.05); break;
    case "l": case "L": toggleLike(cur()?.id, $("#pLike")); break;
    case "m": case "M": toggleMute(); break;
    case "f": case "F": toggleFs(); break;
    case "s": case "S": setShuffle(!S.shuffle); break;
    case "r": case "R": cycleRepeat(); break;
  }
});
window.addEventListener("mouseup", (e) => {
  if (e.button === 3) goBack();
  if (e.button === 4) goFwd();
});

// media session
if ("mediaSession" in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler("play", play);
  ms.setActionHandler("pause", pause);
  ms.setActionHandler("previoustrack", prev);
  ms.setActionHandler("nexttrack", () => next());
  try { ms.setActionHandler("seekto", (d) => seekTo(d.seekTime)); } catch {}
}

// window controls
if (appWindow) {
  $("#winMin").onclick = () => appWindow.minimize();
  $("#winMax").onclick = () => appWindow.toggleMaximize();
  $("#winClose").onclick = () => appWindow.close();
  const syncMax = async () => {
    try { $("#winMax").innerHTML = ic((await appWindow.isMaximized()) ? "restore" : "square"); } catch {}
  };
  appWindow.onResized?.(syncMax);
  syncMax();
}

// ════════════════════════════════════════════════════════════════
//  Boot
// ════════════════════════════════════════════════════════════════
function injectIcons() {
  const set = (sel, name) => $$(sel).forEach((el) => (el.innerHTML = ic(name)));
  set("#settingsBtn", "settings");
  set("#sortBtn", "sort");
  set("#newPlaylistBtn", "listPlus");
  set("#navBack", "chevLeft");
  set("#navFwd", "chevRight");
  set("#navHome", "home");
  set(".search-ic", "search");
  set("#lyrEditBtn", "edit");
  set("#lyrSyncBtn", "clock");
  set("#lyrRomBtn", "translate");
  set("#fsRomBtn", "translate");
  set("#fsSleepBtn", "clock");
  set("#fsSyncBtn", "clock");
  set("#fsEditBtn", "edit");
  set("#lyrFsBtn", "corners");
  set("#npQueueToggleBtn", "list");
  set("#npCloseBtn", "x");
  set("#pLike", "heart");
  set("#fsLike", "heart");
  set("#fsAddPl", "listPlus");
  set("#fsMore", "more");
  set('[data-act="prev"]', "prev");
  set('[data-act="next"]', "next");
  set('[data-act="shuffle"]', "shuffle");
  $$(".play-btn").forEach((b) => (b.innerHTML = ic("play", "i-play") + ic("pause", "i-pause")));
  set("#miniPlay", "play");
  set("#queueBtn", "list");
  set("#lyricsBtn", "music");
  set("#fsBtn", "maximize");
  set("#rightBtn", "panelRight");
  set("#winMin", "minus");
  set("#winMax", "square");
  set("#winClose", "x");
  set("#fsClose", "chevDown");
}

function boot() {
  injectIcons();
  updateModes();
  setVolume(S.volume, { save: false });
  $("#app").classList.toggle("right-closed", !S.rightOpen);
  $("#rightBtn").classList.toggle("on", S.rightOpen);
  $("#lyricsBtn")?.classList.toggle("on", S.rightOpen);
  $("#lyrModeBtn")?.classList.toggle("on", S.lyricsMode === "word");
  if ($("#lyrModeBtn")) $("#lyrModeBtn").textContent = S.lyricsMode === "word" ? "Word" : "Line";
  $("#lyrRomBtn")?.classList.toggle("on", S.lyricsRom);
  $$("#sourceSeg button").forEach((x) => x.classList.toggle("active", x.dataset.src === S.source));
  updateNav();

  applyLocal(store.get("libCache", []));
  restoreSession();
  renderQueuePanel();
  if (!cur()) swapImg($("#npArt"), genCover("aura-idle", "♪"));
  requestAnimationFrame(() => {
    moveInk($("#libTabs"), $(".tab-ink"), $("#libTabs .active"));
    moveInk($("#sourceSeg"), $(".seg-ink"), $("#sourceSeg .active"));
  });
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => {
      moveInk($("#libTabs"), $(".tab-ink"), $("#libTabs .active"));
      moveInk($("#sourceSeg"), $(".seg-ink"), $("#sourceSeg .active"));
    });
    ro.observe($("#libTabs"));
    ro.observe($("#sourceSeg"));
  }
  document.fonts?.ready.then(() => {
    moveInk($("#libTabs"), $(".tab-ink"), $("#libTabs .active"));
    moveInk($("#sourceSeg"), $(".seg-ink"), $("#sourceSeg .active"));
  });
  if (S.folders.length) scanLibrary({ silent: true });
  if (invoke && S.yt.size === 0) {
    invoke("yt_search", { query: "popular hits" })
      .then((res) => {
        if (res?.length) {
          registerYtTracks(res);
          rebuild();
        }
      })
      .catch(() => {});
  }
}

boot();
