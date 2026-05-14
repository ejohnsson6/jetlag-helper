"""One-off: build the central+northern Italy domain polygon AND filter the
stations / train-routes GeoJSONs down to just what lies inside that domain.
Run after the source files are downloaded; outputs are checked into static/.
"""

from __future__ import annotations

import json
from pathlib import Path

from shapely.geometry import shape, mapping
from shapely.ops import unary_union
from shapely.prepared import prep


ITALY_DIR = Path(__file__).resolve().parent.parent / "static" / "maps" / "italy"
REGIONS_DIR = ITALY_DIR / "regions"

DOMAIN_OUT = ITALY_DIR / "central-northern.json"
STATIONS_OUT = ITALY_DIR / "stations-domain.geojson"
ROUTES_OUT = ITALY_DIR / "routes-domain.geojson"
ADJACENCY_OUT = ITALY_DIR / "adjacency.json"
COASTAL_OUT = ITALY_DIR / "coastal-union.geojson"
BORDER_OUT = ITALY_DIR / "border-union.geojson"

INCLUDED = [
    "valle d'aosta.json", "piemonte.json", "lombardy.json", "liguria.json",
    "trentino-alto adige.json", "veneto.json", "friuli-venezia giulia.json",
    "emilia-romagna.json", "tuscany.json", "umbria.json", "marche.json",
    "san marino.json", "lazio.json", "abruzzo.json",
]

# Classifications, keyed by filename to avoid the en-dash / ü Unicode in the
# OSM-supplied "name" property.
COASTAL_FILES = {
    "liguria.json", "tuscany.json", "lazio.json", "marche.json",
    "abruzzo.json", "emilia-romagna.json", "veneto.json",
    "friuli-venezia giulia.json",
}
BORDER_FILES = {
    "valle d'aosta.json", "piemonte.json", "lombardy.json",
    "trentino-alto adige.json", "veneto.json",
    "friuli-venezia giulia.json", "liguria.json",
}


def load_regions():
    """Return {filename: (geom, region_name)} for every INCLUDED region."""
    out = {}
    for name in INCLUDED:
        gj = json.loads((REGIONS_DIR / name).read_text(encoding="utf-8"))
        feats = gj.get("features", [])
        if not feats:
            continue
        geom = shape(feats[0]["geometry"])
        region_name = feats[0].get("properties", {}).get("name") or name.replace(".json", "")
        out[name] = (geom, region_name)
        print(f"  + {name}  ({region_name})")
    return out


def build_domain(regions):
    geoms = [g for g, _ in regions.values()]
    print(f"Unioning {len(geoms)} geometries…")
    merged = unary_union(geoms)
    DOMAIN_OUT.write_text(json.dumps({
        "type": "FeatureCollection",
        "licence": "Data © OpenStreetMap contributors, ODbL 1.0",
        "features": [{
            "type": "Feature",
            "properties": {"name": "Central + Northern Italy"},
            "geometry": mapping(merged),
        }],
    }), encoding="utf-8")
    print(f"Wrote {DOMAIN_OUT.name} ({DOMAIN_OUT.stat().st_size:,} bytes)")
    return merged


def write_union(regions, files, label, out_path):
    geoms = [regions[f][0] for f in files if f in regions]
    if not geoms:
        return
    merged = unary_union(geoms)
    out_path.write_text(json.dumps({
        "type": "FeatureCollection",
        "licence": "Data © OpenStreetMap contributors, ODbL 1.0",
        "features": [{
            "type": "Feature",
            "properties": {"label": label},
            "geometry": mapping(merged),
        }],
    }, ensure_ascii=False), encoding="utf-8")
    print(f"  wrote {out_path.name}: {len(geoms)} regions "
          f"({out_path.stat().st_size:,} bytes)")


def write_adjacency(regions):
    files = list(regions.keys())
    adj = {}
    for fa in files:
        ga, na = regions[fa]
        neighbors = []
        for fb in files:
            if fa == fb:
                continue
            gb, nb = regions[fb]
            if ga.intersects(gb):
                neighbors.append(nb)
        adj[na] = sorted(neighbors)
    ADJACENCY_OUT.write_text(
        json.dumps(adj, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(f"  wrote {ADJACENCY_OUT.name}: {len(adj)} regions")


def filter_features(src: Path, out: Path, domain_prepared, domain, label: str, *, clip: bool = False):
    """Keep only features whose geometry touches the domain. If ``clip`` is
    True, replace each kept feature's geometry with its intersection with the
    domain — used for train routes so dangling tracks outside the domain are
    trimmed off."""
    print(f"Filtering {label} ({src.name}, {src.stat().st_size:,} bytes)…")
    gj = json.loads(src.read_text(encoding="utf-8"))
    kept = []
    for feat in gj.get("features", []):
        geom_data = feat.get("geometry")
        if not geom_data:
            continue
        try:
            geom = shape(geom_data)
        except Exception:
            continue
        if not domain_prepared.intersects(geom):
            continue
        if clip:
            try:
                clipped = geom.intersection(domain)
            except Exception:
                continue
            if clipped.is_empty:
                continue
            new_feat = {
                "type": "Feature",
                "properties": feat.get("properties", {}),
                "geometry": mapping(clipped),
            }
            kept.append(new_feat)
        else:
            kept.append(feat)
    out_gj = {
        "type": "FeatureCollection",
        "licence": gj.get("licence")
            or gj.get("copyright")
            or "Data © OpenStreetMap contributors, ODbL 1.0",
        "features": kept,
    }
    out.write_text(json.dumps(out_gj), encoding="utf-8")
    print(f"  kept {len(kept)} / {len(gj.get('features', []))} features -> "
          f"{out.name} ({out.stat().st_size:,} bytes)")


def main() -> None:
    regions = load_regions()
    domain = build_domain(regions)
    prepared = prep(domain)
    filter_features(ITALY_DIR / "export.geojson", STATIONS_OUT, prepared, domain, "stations")
    filter_features(ITALY_DIR / "train-routes.geojson", ROUTES_OUT, prepared, domain, "train routes", clip=True)
    write_union(regions, COASTAL_FILES, "coastal", COASTAL_OUT)
    write_union(regions, BORDER_FILES, "international border", BORDER_OUT)
    write_adjacency(regions)


if __name__ == "__main__":
    main()
