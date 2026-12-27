export function km(a, b) {
  const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 +
    Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
// road distance ~1.3 x straight line, city rider ~20 km/h
export const travelSeconds = (a, b) => Math.round((km(a, b) * 1.3 / 20) * 3600);
