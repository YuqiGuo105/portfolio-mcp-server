const site = 'https://www.yuqi.site';
const clean = (s, limit) => typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, limit) : '';
const watch = (id, ms = 0) => site + '/videos?video=' + id + '&t=' + ms / 1000;

function video(row) {
  if (typeof row?.id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(row.id)
      || !Number.isSafeInteger(row.durationMs) || row.durationMs <= 0 || !clean(row.title, 160)
      || !Array.isArray(row.moments)) throw new Error('Invalid video catalog');
  const moments = row.moments.slice(0, 330).flatMap(m => {
    if (!['chapter', 'caption'].includes(m?.source) || !Number.isSafeInteger(m.startMs)
      || !Number.isSafeInteger(m.endMs) || m.startMs < 0 || m.endMs > row.durationMs
      || m.startMs >= m.endMs || !clean(m.text, 400)) return [];
    const pr = typeof m.href === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(m.href);
    return [{ source: m.source, text: clean(m.text, 400), startMs: m.startMs, endMs: m.endMs,
      watchUrl: watch(row.id, m.startMs), ...(pr ? { pullRequestUrl: m.href } : {}) }];
  });
  const related = typeof row.href === 'string' && /^\/(work|blog)-single\/[a-f0-9-]+$/.test(row.href);
  return { videoId: row.id, title: clean(row.title, 160), summary: clean(row.summary, 500),
    durationMs: row.durationMs, watchUrl: watch(row.id, moments[0]?.startMs),
    ...(related ? { relatedUrl: site + row.href } : {}), moments };
}

// The site owns publication checks and bilingual ranking. Only send a query to
// the fixed first-party endpoint. Never forward credentials or media URLs.
async function catalog(query) {
  const res = await fetch(site + '/api/videos', { method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(6500) });
  if (!res.ok) throw new Error('Video library unavailable');
  const bytes = [];
  let size = 0;
  for await (const part of res.body) {
    size += part.length;
    if (size > 1000000) throw new Error('Video catalog too large');
    bytes.push(part);
  }
  const data = JSON.parse(Buffer.concat(bytes).toString());
  if (data?.schemaVersion !== 1 || !Array.isArray(data.items) || data.items.length > 51) throw new Error('Invalid video response');
  return { items: data.items.map(video), partial: Boolean(data.partial) };
}

export async function listVideos({ offset = 0, limit = 10 } = {}) {
  const { items, partial } = await catalog('');
  return { total: items.length, partial, items: items.slice(offset, offset + limit).map(({moments, ...item}) =>
    ({ ...item, watchUrl: watch(item.videoId), momentCount: moments.length })),
    nextOffset: offset + limit < items.length ? offset + limit : null };
}

export async function searchVideos({ query, limit = 5 }) {
  const { items, partial } = await catalog(query);
  return { query, total: items.length, partial, status: partial ? 'PARTIAL' : items.length ? 'FOUND' : 'NO_MATCH',
    results: items.slice(0, limit).map(({ moments, ...item }) => ({ ...item, matches: moments.slice(0, 3) })) };
}

export async function getVideo({ videoId, startMs = 0, endMs, offset = 0 }) {
  if (endMs != null && endMs <= startMs) throw new RangeError('Invalid time range');
  const { items, partial } = await catalog('');
  const found = items.find(item => item.videoId === videoId);
  if (!found) return { status: 'NOT_FOUND' };
  if (startMs >= found.durationMs) return { status: 'OUT_OF_RANGE', durationMs: found.durationMs };
  const moments = found.moments.filter(m => m.endMs > startMs && (endMs == null || m.startMs < endMs));
  return { ...found, status: partial ? 'PARTIAL' : 'FOUND', watchUrl: watch(videoId, startMs),
    moments: moments.slice(offset, offset + 30), nextOffset: offset + 30 < moments.length ? offset + 30 : null };
}
