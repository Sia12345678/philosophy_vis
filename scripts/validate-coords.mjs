import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { polygonContains } from "d3";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const philosophers = JSON.parse(
  fs.readFileSync(path.join(root, "src/data/philosophers.json"), "utf8"),
).philosophers;
const eras = JSON.parse(
  fs.readFileSync(path.join(root, "src/data/eras.json"), "utf8"),
).eras;

const basemaps = new Map();
const loadBasemap = (file) => {
  if (!basemaps.has(file)) {
    basemaps.set(
      file,
      JSON.parse(fs.readFileSync(path.join(root, "public/basemaps", file), "utf8")),
    );
  }
  return basemaps.get(file);
};

// Longitude/latitude polygons are small enough that a planar point-in-polygon
// test is reliable and, unlike d3.geoContains, does not depend on ring winding.
function ringContains(rings, point) {
  if (!Array.isArray(rings?.[0]) || rings[0].length < 3) return false;
  if (!polygonContains(rings[0], point)) return false;
  for (let index = 1; index < rings.length; index += 1) {
    const hole = rings[index];
    if (Array.isArray(hole) && hole.length >= 3 && polygonContains(hole, point)) {
      return false;
    }
  }
  return true;
}

function geometryContains(geometry, point) {
  if (!geometry) return false;
  if (geometry.type === "Polygon") return ringContains(geometry.coordinates, point);
  if (geometry.type === "MultiPolygon") {
    return geometry.coordinates.some((polygon) => ringContains(polygon, point));
  }
  return false;
}

function onLand(basemap, lng, lat) {
  return basemap.features.some((feature) =>
    geometryContains(feature.geometry, [lng, lat]),
  );
}

const errors = [];
const allErasBasemaps = [...new Set(eras.map((era) => era.basemap))];

for (const philosopher of philosophers) {
  const { lat, lng, zh } = philosopher.location;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    errors.push(`${philosopher.id}: invalid coordinates ${lat},${lng}`);
    continue;
  }
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    errors.push(`${philosopher.id}: out-of-range coordinates ${lat},${lng}`);
    continue;
  }

  // A person fades out 80 years before birth / after death, so their marker
  // can be shown on every basemap intersecting this window.
  const visibleFrom = philosopher.birth - 80;
  const visibleTo = philosopher.death + 80;
  const relevantEras = eras.filter(
    (era) => era.to >= visibleFrom && era.from <= visibleTo,
  );
  const required = new Set(relevantEras.map((era) => era.basemap));
  required.add("world_2010.geojson");

  for (const basemapFile of required) {
    if (!onLand(loadBasemap(basemapFile), lng, lat)) {
      const era = eras.find((item) => item.basemap === basemapFile);
      errors.push(
        `${philosopher.id} (${philosopher.name_zh}, ${zh}): ${lat},${lng} falls in water on ${basemapFile}${era ? ` (${era.id})` : ""}`,
      );
    }
  }
}

if (errors.length) {
  console.error(`Coordinate validation failed (${errors.length}):\n${errors.join("\n")}`);
  process.exit(1);
}

console.log(
  `Coordinate validation passed: ${philosophers.length} philosophers on land across ${allErasBasemaps.length} era basemaps.`,
);
