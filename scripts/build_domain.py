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

INCLUDED = [
    "valle d'aosta.json", "piemonte.json", "lombardy.json", "liguria.json",
    "trentino-alto adige.json", "veneto.json", "friuli-venezia giulia.json",
    "emilia-romagna.json", "tuscany.json", "umbria.json", "marche.json",
    "san marino.json", "lazio.json", "abruzzo.json",
]


def build_domain():
    geoms = []
    for name in INCLUDED:
        gj = json.loads((REGIONS_DIR / name).read_text(encoding="utf-8"))
        for feat in gj.get("features", []):
            geoms.append(shape(feat["geometry"]))
        print(f"  + {name}")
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
    print(f"Wrote {DOMAIN_OUT} ({DOMAIN_OUT.stat().st_size:,} bytes)")
    return merged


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
    domain = build_domain()
    prepared = prep(domain)
    filter_features(ITALY_DIR / "export.geojson", STATIONS_OUT, prepared, domain, "stations")
    filter_features(ITALY_DIR / "train-routes.geojson", ROUTES_OUT, prepared, domain, "train routes", clip=True)


if __name__ == "__main__":
    main()
