'use strict';

// Rider location store: a lat/lng grid index (the same idea as Redis GEO /
// PostGIS GiST, in-process). Writes are O(1): one bucket move at most.
// Nearest queries scan only the buckets inside the search radius and refine
// with exact haversine distances, so a ping every 5s per rider stays cheap
// and dispatch never scans the whole city.

const CELL_DEG = 0.02; // ~2.2 km cells

function haversineKm(a, b) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

class GeoIndex {
  constructor() {
    this.cells = new Map(); // "latCell:lngCell" -> Set<id>
    this.positions = new Map(); // id -> {lat, lng, key}
  }

  key(lat, lng) {
    return `${Math.floor(lat / CELL_DEG)}:${Math.floor(lng / CELL_DEG)}`;
  }

  upsert(id, lat, lng) {
    const key = this.key(lat, lng);
    const prev = this.positions.get(id);
    if (prev && prev.key !== key) {
      const bucket = this.cells.get(prev.key);
      if (bucket) {
        bucket.delete(id);
        if (bucket.size === 0) this.cells.delete(prev.key);
      }
    }
    if (!this.cells.has(key)) this.cells.set(key, new Set());
    this.cells.get(key).add(id);
    this.positions.set(id, { lat, lng, key });
  }

  remove(id) {
    const prev = this.positions.get(id);
    if (!prev) return;
    const bucket = this.cells.get(prev.key);
    if (bucket) {
      bucket.delete(id);
      if (bucket.size === 0) this.cells.delete(prev.key);
    }
    this.positions.delete(id);
  }

  clear() {
    this.cells.clear();
    this.positions.clear();
  }

  // All ids within radiusKm of (lat, lng), sorted by exact distance.
  nearby(lat, lng, radiusKm) {
    const dLat = radiusKm / 111.32;
    const dLng = radiusKm / (111.32 * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
    const latMin = Math.floor((lat - dLat) / CELL_DEG);
    const latMax = Math.floor((lat + dLat) / CELL_DEG);
    const lngMin = Math.floor((lng - dLng) / CELL_DEG);
    const lngMax = Math.floor((lng + dLng) / CELL_DEG);
    const out = [];
    const cellCount = (latMax - latMin + 1) * (lngMax - lngMin + 1);
    if (cellCount > 10000) {
      // Very large radius: scanning positions directly is cheaper.
      for (const [id, p] of this.positions) {
        const distanceKm = haversineKm({ lat, lng }, p);
        if (distanceKm <= radiusKm) out.push({ id, distanceKm });
      }
    } else {
      for (let i = latMin; i <= latMax; i++) {
        for (let j = lngMin; j <= lngMax; j++) {
          const bucket = this.cells.get(`${i}:${j}`);
          if (!bucket) continue;
          for (const id of bucket) {
            const p = this.positions.get(id);
            const distanceKm = haversineKm({ lat, lng }, p);
            if (distanceKm <= radiusKm) out.push({ id, distanceKm });
          }
        }
      }
    }
    out.sort((a, b) => a.distanceKm - b.distanceKm);
    return out;
  }
}

const geo = new GeoIndex();

module.exports = { GeoIndex, geo, haversineKm };
