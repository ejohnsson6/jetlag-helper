/* Jet Lag: Hide & Seek helper — client logic.
 *
 * Each "constraint" is a record on the server. The map shows the raw shape of
 * each constraint plus a derived "mask" — everything outside the running
 * intersection of allowed regions is shaded dark, so the lit area is where
 * the hider can still be.
 */

const SESSION_INPUT = document.getElementById("session");
const COUNT_BADGE = document.getElementById("count-badge");
const LIST = document.getElementById("constraint-list");
const INSTRUCTIONS = document.getElementById("instructions");
const TOAST = document.getElementById("toast");

const map = L.map("map", { zoomControl: true }).setView([42.5, 12.5], 6);
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  attribution: "&copy; OpenStreetMap contributors",
  maxZoom: 18,
}).addTo(map);

const shapeLayer = L.layerGroup().addTo(map);
const maskLayer = L.layerGroup().addTo(map);
const markerLayer = L.layerGroup().addTo(map);
const domainLayer = L.layerGroup().addTo(map);   // Italy outline
const regionsLayer = L.layerGroup();              // region overlays (toggleable)
const stationsLayer = L.layerGroup();             // train stations (toggleable)
const routesLayer = L.layerGroup();               // train routes (toggleable)

let constraints = [];
let mode = null;          // current "adding a question" mode
let pending = null;       // mid-flow data (e.g. first click of thermometer)
let saveTimer = null;

const WORLD = turf.polygon([[
  [-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85],
]]);

// The playable domain — Italy. Loaded async from /static/maps/italy/...
let DOMAIN = null;        // turf Feature<Polygon|MultiPolygon>
let DOMAIN_BBOX = null;   // [minLng, minLat, maxLng, maxLat]

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

function toast(msg, ms = 1800) {
  TOAST.textContent = msg;
  TOAST.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => TOAST.classList.add("hidden"), ms);
}

function setInstructions(text) {
  INSTRUCTIONS.textContent = text;
}

function clearActiveButtons() {
  document.querySelectorAll(".qbtn").forEach((b) => b.classList.remove("active"));
}

/* ---------- geometry helpers ---------- */

// Build a GeoJSON polygon for the half-plane "closer to B than A",
// clipped to the WORLD rectangle.
//
// Coordinates come in as [lng, lat]. Because 1° lng ≠ 1° lat in km
// (longitude shrinks by cos(latitude)), the bisector must be computed
// in a metric-equivalent frame, not raw lng/lat — otherwise the
// half-plane gets visibly skewed for any diagonal movement.
//
// We use a local equirectangular projection: x' = lng · cos(midLat),
// y' = lat. The bisector is correct in x',y' for distances around the
// midpoint, which is the only place we need it to be accurate.
function halfPlanePolygon(a, b) {
  const midLat = (a[1] + b[1]) / 2;
  const k = Math.cos(midLat * Math.PI / 180) || 1;
  const proj = (p) => [p[0] * k, p[1]];
  const unproj = (p) => [p[0] / k, p[1]];

  const A = proj(a), B = proj(b);
  const mx = (A[0] + B[0]) / 2;
  const my = (A[1] + B[1]) / 2;
  const dx = B[0] - A[0];
  const dy = B[1] - A[1];
  // Signed distance to bisector along the A→B direction in projected
  // space. Positive ⇒ on B's (favored) side.
  const score = (x, y) => (x - mx) * dx + (y - my) * dy;

  // Walk WORLD CCW in projected space, keep favored corners, insert
  // bisector crossings.
  const corners = [
    [-180, -85], [180, -85], [180, 85], [-180, 85],
  ].map(proj);

  const out = [];
  for (let i = 0; i < 4; i++) {
    const p1 = corners[i];
    const p2 = corners[(i + 1) % 4];
    const s1 = score(p1[0], p1[1]);
    const s2 = score(p2[0], p2[1]);
    if (s1 >= 0) out.push(unproj(p1));
    if ((s1 >= 0) !== (s2 >= 0)) {
      const t = s1 / (s1 - s2);
      const ix = p1[0] + t * (p2[0] - p1[0]);
      const iy = p1[1] + t * (p2[1] - p1[1]);
      out.push(unproj([ix, iy]));
    }
  }
  if (out.length < 3) return null;
  out.push(out[0]);
  return turf.polygon([out]);
}

// Allowed region polygon for a single constraint.
function allowedRegion(c) {
  if (c.type === "radar") {
    const circle = turf.circle([c.center[1], c.center[0]], c.radiusKm, {
      steps: 96, units: "kilometers",
    });
    if (c.answer === "inside") return circle;
    // outside → world minus circle
    return turf.difference(WORLD, circle);
  }
  if (c.type === "thermometer") {
    // a = start, b = end (in [lng, lat] order for turf)
    const a = [c.start[1], c.start[0]];
    const b = [c.end[1], c.end[0]];
    if (c.answer === "hotter") return halfPlanePolygon(a, b);
    if (c.answer === "colder") return halfPlanePolygon(b, a);
    return WORLD; // "same" — no info
  }
  if (c.type === "matching") {
    const ring = c.polygon.map(([lat, lng]) => [lng, lat]);
    if (ring.length < 3) return WORLD;
    if (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1]) {
      ring.push(ring[0]);
    }
    const poly = turf.polygon([ring]);
    if (c.answer === "inside") return poly;
    return turf.difference(WORLD, poly);
  }
  return WORLD;
}

/* ---------- rendering ---------- */

function renderShapes() {
  shapeLayer.clearLayers();
  markerLayer.clearLayers();

  constraints.forEach((c) => {
    if (c.type === "radar") {
      L.circle(c.center, {
        radius: c.radiusKm * 1000,
        color: c.answer === "inside" ? "#4a7bd6" : "#d6764a",
        weight: 2,
        fillOpacity: 0.05,
      }).addTo(shapeLayer)
        .bindTooltip(`Radar ${c.radiusKm}km — ${c.answer}`);
    } else if (c.type === "thermometer") {
      L.polyline([c.start, c.end], {
        color: c.answer === "hotter" ? "#e25555" : "#4ab8d6",
        weight: 3,
        dashArray: "6 4",
      }).addTo(shapeLayer);
      L.circleMarker(c.start, { radius: 5, color: "#aaa", fillColor: "#aaa", fillOpacity: 1 })
        .addTo(shapeLayer).bindTooltip("start");
      L.circleMarker(c.end, { radius: 5, color: "#fff", fillColor: "#fff", fillOpacity: 1 })
        .addTo(shapeLayer).bindTooltip(`end (${c.answer})`);
    } else if (c.type === "matching") {
      L.polygon(c.polygon, {
        color: c.answer === "inside" ? "#4a7bd6" : "#d6764a",
        weight: 2,
        fillOpacity: 0.05,
      }).addTo(shapeLayer).bindTooltip(`Region — ${c.answer}`);
    } else if (c.type === "marker") {
      L.marker(c.pos).addTo(markerLayer).bindPopup(c.label || "Pin");
    }
  });
}

function renderMask() {
  maskLayer.clearLayers();

  const filtering = constraints.filter((c) => c.type !== "marker");

  // Always start the candidate area at the playable domain (Italy when loaded).
  // Before domain loads, fall back to WORLD so the app still functions.
  let candidate = DOMAIN || WORLD;

  for (const c of filtering) {
    const allowed = allowedRegion(c);
    if (!allowed) { candidate = null; break; }
    try {
      candidate = turf.intersect(candidate, allowed);
    } catch (e) {
      console.warn("intersect failed", e);
      candidate = null;
    }
    if (!candidate) break;
  }

  if (!candidate) {
    // No candidate area — shade everything
    L.geoJSON(WORLD, {
      style: { color: "#000", weight: 0, fillColor: "#000", fillOpacity: 0.55 },
      interactive: false,
    }).addTo(maskLayer);
    if (filtering.length > 0) {
      toast("No region matches all constraints — check your answers");
    }
    return;
  }

  // Mask = world minus candidate. This darkens both areas outside the domain
  // (Italy) and the parts of the domain that the constraints rule out.
  let mask;
  try {
    mask = turf.difference(WORLD, candidate);
  } catch (e) {
    mask = null;
  }
  if (mask) {
    L.geoJSON(mask, {
      style: { color: "#000", weight: 0, fillColor: "#000", fillOpacity: 0.55 },
      interactive: false,
    }).addTo(maskLayer);
  }

  // Outline the candidate area only when constraints have narrowed it
  // (otherwise it just retraces the Italy outline).
  if (filtering.length > 0) {
    L.geoJSON(candidate, {
      style: { color: "#7fe07f", weight: 2, fill: false },
      interactive: false,
    }).addTo(maskLayer);
  }
}

function renderList() {
  LIST.innerHTML = "";
  COUNT_BADGE.textContent = constraints.length;
  constraints.forEach((c) => {
    const li = document.createElement("li");
    const left = document.createElement("div");
    left.innerHTML = `<b>${labelFor(c)}</b><div class="meta">${detailFor(c)}</div>`;
    const right = document.createElement("div");
    right.className = "actions";
    const focusBtn = document.createElement("button");
    focusBtn.textContent = "⌖";
    focusBtn.title = "Center on this";
    focusBtn.onclick = () => focusOn(c);
    const delBtn = document.createElement("button");
    delBtn.textContent = "✕";
    delBtn.className = "del";
    delBtn.title = "Delete";
    delBtn.onclick = () => removeConstraint(c.id);
    right.appendChild(focusBtn);
    right.appendChild(delBtn);
    li.appendChild(left);
    li.appendChild(right);
    LIST.appendChild(li);
  });
}

function labelFor(c) {
  return {
    radar: "Radar",
    thermometer: "Thermometer",
    matching: "Region",
    marker: "Pin",
  }[c.type] || c.type;
}

function detailFor(c) {
  if (c.type === "radar") return `${c.radiusKm} km · ${c.answer}`;
  if (c.type === "thermometer") return `start → end · ${c.answer}`;
  if (c.type === "matching") return `${c.polygon.length} pts · ${c.answer}`;
  if (c.type === "marker") return c.label || "(no label)";
  return "";
}

function focusOn(c) {
  if (c.type === "radar") map.setView(c.center, 8);
  else if (c.type === "thermometer") map.fitBounds([c.start, c.end], { padding: [50, 50] });
  else if (c.type === "matching") map.fitBounds(c.polygon, { padding: [50, 50] });
  else if (c.type === "marker") map.setView(c.pos, 10);
}

function redraw() {
  renderShapes();
  renderMask();
  renderList();
  scheduleSave();
}

/* ---------- modal helper ---------- */

function modal(html) {
  return new Promise((resolve) => {
    const bg = document.createElement("div");
    bg.className = "modal-bg";
    bg.innerHTML = `<div class="modal">${html}</div>`;
    document.body.appendChild(bg);
    bg.querySelector(".cancel").onclick = () => { bg.remove(); resolve(null); };
    bg.querySelector(".primary").onclick = () => {
      const fd = {};
      bg.querySelectorAll("[data-field]").forEach((el) => { fd[el.dataset.field] = el.value; });
      bg.remove();
      resolve(fd);
    };
    bg.querySelector("input,select")?.focus();
  });
}

/* ---------- modes ---------- */

function activate(type, btn) {
  cancelMode();
  mode = type;
  btn.classList.add("active");
  if (type === "radar") {
    setInstructions("Click on the map to set the radar center.");
  } else if (type === "thermometer") {
    setInstructions("Click your START position (where you began this question).");
    pending = { step: 1 };
  } else if (type === "matching") {
    setInstructions("Draw a polygon: click to add points, double-click to finish.");
    startPolygonDraw();
  } else if (type === "marker") {
    setInstructions("Click on the map to drop a pin.");
  }
}

function cancelMode() {
  mode = null;
  pending = null;
  clearActiveButtons();
  setInstructions("Pick a question type above.");
  if (drawer) { drawer.disable(); drawer = null; }
  // Wipe any in-progress visual hint (e.g. thermometer start marker).
  renderShapes();
}

async function handleMapClick(e) {
  const ll = [e.latlng.lat, e.latlng.lng];
  if (mode === "radar") {
    const res = await modal(`
      <h3>Radar question</h3>
      <label>Radius (km)</label>
      <input data-field="radius" type="number" value="50" min="0.1" step="0.1" />
      <label>Hider's answer</label>
      <select data-field="answer">
        <option value="inside">Yes — within radius</option>
        <option value="outside">No — outside radius</option>
      </select>
      <div class="row">
        <button class="cancel">Cancel</button>
        <button class="primary">Add</button>
      </div>
    `);
    if (!res) { cancelMode(); return; }
    const r = parseFloat(res.radius);
    if (!(r > 0)) { toast("Invalid radius"); cancelMode(); return; }
    constraints.push({ id: uid(), type: "radar", center: ll, radiusKm: r, answer: res.answer });
    cancelMode();
    redraw();
  } else if (mode === "thermometer") {
    if (pending.step === 1) {
      pending.start = ll;
      pending.step = 2;
      setInstructions("Now click your END position (where you arrived).");
      // visual hint
      L.circleMarker(ll, { radius: 5, color: "#aaa" }).addTo(shapeLayer);
    } else if (pending.step === 2) {
      pending.end = ll;
      const res = await modal(`
        <h3>Thermometer question</h3>
        <p style="margin:0 0 8px;color:#9aa3ad;font-size:12px;">
          Compared to your start, is the hider closer or further from your end?
        </p>
        <label>Hider's answer</label>
        <select data-field="answer">
          <option value="hotter">Hotter (closer at end)</option>
          <option value="colder">Colder (further at end)</option>
        </select>
        <div class="row">
          <button class="cancel">Cancel</button>
          <button class="primary">Add</button>
        </div>
      `);
      if (!res) { cancelMode(); redraw(); return; }
      constraints.push({
        id: uid(), type: "thermometer",
        start: pending.start, end: pending.end, answer: res.answer,
      });
      cancelMode();
      redraw();
    }
  } else if (mode === "marker") {
    const res = await modal(`
      <h3>Pin / Note</h3>
      <label>Label</label>
      <input data-field="label" type="text" placeholder="e.g. spotted JR sign" />
      <div class="row">
        <button class="cancel">Cancel</button>
        <button class="primary">Add</button>
      </div>
    `);
    if (!res) { cancelMode(); return; }
    constraints.push({ id: uid(), type: "marker", pos: ll, label: res.label || "" });
    cancelMode();
    redraw();
  }
}

map.on("click", handleMapClick);

/* ---------- polygon drawing for matching ---------- */

let drawer = null;

function startPolygonDraw() {
  drawer = new L.Draw.Polygon(map, {
    shapeOptions: { color: "#9bd06a", weight: 2 },
    allowIntersection: false,
    showArea: false,
  });
  drawer.enable();
}

map.on(L.Draw.Event.CREATED, async (e) => {
  if (mode !== "matching") return;
  const ring = e.layer.getLatLngs()[0].map((p) => [p.lat, p.lng]);
  const res = await modal(`
    <h3>Region question</h3>
    <label>Hider's answer</label>
    <select data-field="answer">
      <option value="inside">Inside this region</option>
      <option value="outside">Outside this region</option>
    </select>
    <div class="row">
      <button class="cancel">Cancel</button>
      <button class="primary">Add</button>
    </div>
  `);
  if (!res) { cancelMode(); redraw(); return; }
  constraints.push({ id: uid(), type: "matching", polygon: ring, answer: res.answer });
  cancelMode();
  redraw();
});

/* ---------- buttons ---------- */

document.querySelectorAll(".qbtn").forEach((btn) => {
  btn.addEventListener("click", () => activate(btn.dataset.type, btn));
});

document.getElementById("clear-all").addEventListener("click", () => {
  if (constraints.length === 0) return;
  if (!confirm("Clear all constraints?")) return;
  constraints = [];
  redraw();
});

document.getElementById("reload-btn").addEventListener("click", loadState);
SESSION_INPUT.addEventListener("change", loadState);

function removeConstraint(id) {
  constraints = constraints.filter((c) => c.id !== id);
  redraw();
}

/* ---------- persistence ---------- */

function sessionId() {
  return encodeURIComponent(SESSION_INPUT.value.trim() || "default");
}

let hasSavedView = false;

async function loadState() {
  try {
    const r = await fetch(`/api/state?session=${sessionId()}`);
    const data = await r.json();
    constraints = data.constraints || [];
    if (data.view) {
      map.setView([data.view.lat, data.view.lng], data.view.zoom);
      hasSavedView = true;
    } else {
      hasSavedView = false;
    }
    redraw();
    toast(`Loaded ${constraints.length} constraint(s)`);
  } catch (e) {
    console.error(e);
    toast("Failed to load session");
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveState, 400);
}

async function saveState() {
  const center = map.getCenter();
  const body = {
    constraints,
    view: { lat: center.lat, lng: center.lng, zoom: map.getZoom() },
  };
  try {
    await fetch(`/api/state?session=${sessionId()}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    console.warn("save failed", e);
  }
}

map.on("moveend zoomend", scheduleSave);

/* ---------- map overlays (Italy domain + optional layers) ---------- */

const MAP_BASE = "/static/maps/italy";
const REGION_FILES = [
  "abruzzo.json", "emilia-romagna.json", "friuli-venezia giulia.json",
  "lazio.json", "liguria.json", "lombardy.json", "marche.json",
  "piemonte.json", "san marino.json", "trentino-alto adige.json",
  "tuscany.json", "umbria.json", "valle d'aosta.json", "veneto.json",
];

async function loadDomain() {
  const status = document.getElementById("domain-status");
  try {
    // The playable domain is the precomputed union of all 14 region files
    // (central + northern Italy, including Lazio and Abruzzo). The union is
    // done offline by scripts/build_domain.py — doing it in-browser with
    // turf.union choked on the 14 detailed polygons.
    const r = await fetch(`${MAP_BASE}/central-northern.json`);
    const gj = await r.json();
    const feat = gj.features?.[0];
    if (!feat) throw new Error("no feature in central-northern.json");
    DOMAIN = turf.feature(feat.geometry);
    DOMAIN_BBOX = turf.bbox(DOMAIN);

    L.geoJSON(DOMAIN, {
      style: { color: "#4a7bd6", weight: 1.5, fill: false, opacity: 0.7 },
      interactive: false,
    }).addTo(domainLayer);

    const [minLng, minLat, maxLng, maxLat] = DOMAIN_BBOX;
    const bounds = L.latLngBounds([minLat, minLng], [maxLat, maxLng]);
    const center = map.getCenter();
    if (!hasSavedView || !bounds.contains(center)) {
      map.fitBounds(bounds, { padding: [20, 20] });
    }
    status.textContent = "ready";
    status.style.color = "#7fe07f";
    redraw();
  } catch (e) {
    console.error("failed to load domain", e);
    status.textContent = "failed";
    status.style.color = "#e57373";
    toast("Couldn't load map — falling back to world");
  }
}

let regionsLoaded = false;
async function loadRegions() {
  if (regionsLoaded) return;
  await Promise.all(REGION_FILES.map(async (f) => {
    try {
      const r = await fetch(`${MAP_BASE}/regions/${encodeURIComponent(f)}`);
      const gj = await r.json();
      L.geoJSON(gj, {
        style: { color: "#9aa3ad", weight: 1, fill: false, opacity: 0.7 },
        interactive: true,
        onEachFeature: (feat, layer) => {
          const name = feat.properties?.name;
          if (name) layer.bindTooltip(name);
        },
      }).addTo(regionsLayer);
    } catch (e) { console.warn("region load failed", f, e); }
  }));
  regionsLoaded = true;
}

let stationsLoaded = false;
async function loadStations() {
  if (stationsLoaded) return;
  try {
    const r = await fetch(`${MAP_BASE}/stations-domain.geojson`);
    const gj = await r.json();
    L.geoJSON(gj, {
      pointToLayer: (_f, latlng) => L.circleMarker(latlng, {
        radius: 3, color: "#e6b34a", fillColor: "#e6b34a", fillOpacity: 0.9, weight: 1,
      }),
      style: { color: "#e6b34a", weight: 1, fillOpacity: 0.2 },
      onEachFeature: (feat, layer) => {
        const p = feat.properties || {};
        const name = p.name || p["@id"] || "station";
        layer.bindTooltip(name);
      },
    }).addTo(stationsLayer);
    stationsLoaded = true;
  } catch (e) {
    console.error("station load failed", e);
    toast("Couldn't load stations");
  }
}

let routesLoaded = false;
async function loadRoutes() {
  if (routesLoaded) return;
  toast("Loading train routes (~16 MB)…", 3000);
  try {
    const r = await fetch(`${MAP_BASE}/routes-domain.geojson`);
    const gj = await r.json();
    L.geoJSON(gj, {
      // Skip anything that isn't a line — there are occasional stray Points
      // (relation members exported as nodes) we don't want shown as markers.
      filter: (feat) => {
        const t = feat.geometry && feat.geometry.type;
        return t === "LineString" || t === "MultiLineString";
      },
      style: (feat) => {
        let c = feat.properties?.colour || "#e25555";
        if (c && !c.startsWith("#")) c = "#" + c;
        return { color: c, weight: 2, opacity: 0.85, fill: false };
      },
      onEachFeature: (feat, layer) => {
        const p = feat.properties || {};
        const label = p.ref ? `${p.ref} — ${p.name || ""}` : (p.name || "route");
        layer.bindTooltip(label, { sticky: true });
        layer.on("mouseover", () => layer.setStyle({ weight: 5 }));
        layer.on("mouseout", () => layer.setStyle({ weight: 2 }));
      },
    }).addTo(routesLayer);
    routesLoaded = true;
    toast("Train routes loaded");
  } catch (e) {
    console.error("routes load failed", e);
    toast("Couldn't load train routes");
  }
}

function wireToggle(id, layer, loader) {
  const cb = document.getElementById(id);
  cb.addEventListener("change", async () => {
    if (cb.checked) {
      if (loader) await loader();
      layer.addTo(map);
    } else {
      map.removeLayer(layer);
    }
  });
}

wireToggle("toggle-regions", regionsLayer, loadRegions);
wireToggle("toggle-stations", stationsLayer, loadStations);
wireToggle("toggle-routes", routesLayer, loadRoutes);

/* ---------- go ---------- */

(async () => {
  // Load saved view first so loadDomain can decide whether to fit Italy.
  await loadState();
  await loadDomain();
})();
