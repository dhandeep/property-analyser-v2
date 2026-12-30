// Version strings, ordered so that digit runs compare as numbers:
//   "2" < "10", "v2" < "v10", "2026-01-05T09:00:00.000Z" < "2026-12-29T00:00:00.000Z".
// DynamoDB sorts the sort key byte by byte ("10" < "9"), so "latest" is picked here.

export const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,63}$/;

const chunks = s => String(s).match(/\d+|\D+/g) || [];

export function compareVersions(a, b) {
  const x = chunks(a), y = chunks(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined) return -1;
    if (y[i] === undefined) return 1;
    const dx = /^\d/.test(x[i]), dy = /^\d/.test(y[i]);
    if (dx && dy) {
      const nx = x[i].replace(/^0+(?=\d)/, ''), ny = y[i].replace(/^0+(?=\d)/, '');
      if (nx.length !== ny.length) return nx.length < ny.length ? -1 : 1;
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (x[i] !== y[i]) {
      return x[i] < y[i] ? -1 : 1;
    }
  }
  return a < b ? -1 : a > b ? 1 : 0; // e.g. "01" vs "1": stable, deterministic
}

export const newestFirst = versions => [...versions].sort((a, b) => compareVersions(b, a));

// Default version for an upload: full ISO-8601 UTC, e.g. 2026-12-29T00:00:00.000Z
export const timestampVersion = (d = new Date()) => d.toISOString();
