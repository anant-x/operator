// Reads and writes the flat XML Info.plist the build writes (string and boolean values).
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export function parsePlist(xml) {
  const out = {};
  const re = /<key>([^<]*)<\/key>\s*(?:<string>([\s\S]*?)<\/string>|<(true|false)\s*\/>|<integer>(-?\d+)<\/integer>)/g;
  let m;
  while ((m = re.exec(String(xml)))) {
    const key = unesc(m[1]);
    out[key] = m[2] !== undefined ? unesc(m[2]) : m[3] !== undefined ? m[3] === 'true' : Number(m[4]);
  }
  return out;
}

export function renderPlist(dict) {
  const rows = Object.entries(dict).map(([k, v]) => `<key>${esc(k)}</key>` + (typeof v === 'boolean' ? (v ? '<true/>' : '<false/>') : `<string>${esc(v)}</string>`));
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n${rows.join('\n')}\n</dict></plist>\n`;
}
