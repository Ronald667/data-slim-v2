export default async function handler(req, res) {
  const target = req.query.url;
  if (!target) return res.status(400).send('No url');

  let parsed;
  try {
    parsed = new URL(target);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return res.status(400).send('Invalid protocol');
    }
  } catch {
    return res.status(400).send('Invalid url');
  }

  try {
    const r = await fetch(parsed.toString(), { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const text = await r.text();
    const rawBytes = Buffer.byteLength(text, 'utf8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'X-DataSlim-Raw-Bytes');
    res.setHeader('X-DataSlim-Raw-Bytes', String(rawBytes));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(text);
  } catch (e) {
    res.status(500).send('Failed: ' + (e?.message || e));
  }
}
