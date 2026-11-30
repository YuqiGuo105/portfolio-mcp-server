/**
 * The one read path for a single public content record.
 *
 * Reads the published-only projection of admin-service directly: no gateway hop,
 * and no version, indexing-job or audit lookups that a public reader discards.
 * Drafts and missing records are indistinguishable to the caller.
 */

import { invokeGatewayTool, GatewayError } from './gateway-client.js';
import { recordPhase } from './tool-timings.js';

const TYPES = new Set(['PROJECT', 'BLOG', 'LIFE_BLOG', 'EXPERIENCE']);
const ID = /^[a-zA-Z0-9-]{1,80}$/;
const PUBLIC_STATES = ['PUBLISHED', 'ACTIVE'];

/** Fail closed: every stated status must be public, and a project must state one. */
export function publiclyReadable(item, type = item?.sourceType ?? item?.type) {
  if (!item || typeof item !== 'object') return false;
  const visibility = String(item.visibility ?? item.raw?.visibility ?? '').toUpperCase();
  if (['PRIVATE', 'ADMIN', 'OWNER'].includes(visibility)) return false;
  const stated = [item.status, item.raw?.status, item.raw?.publication_status]
    .filter(value => value != null && value !== '').map(value => String(value).toUpperCase());
  if (!stated.length) return String(type ?? '').toUpperCase() !== 'PROJECT';
  return stated.every(status => PUBLIC_STATES.includes(status));
}

/** Returns the public record, or null when it is missing, a draft or private. Throws when unavailable. */
export async function readPublishedContent({ sourceType, sourceId }, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const type = String(sourceType ?? '').toUpperCase().replace(/^LIFE$/, 'LIFE_BLOG');
  const id = String(sourceId ?? '');
  if (!TYPES.has(type) || !ID.test(id)) return null;
  const deadline = Date.now() + timeoutMs;
  const direct = await readProjection(type, id, timeoutMs, fetchImpl);
  if (direct !== undefined) return direct;
  // Rolling upgrade or projection outage: the gateway read, with the same strict filter.
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('Content read timed out');
  let result;
  try {
    result = await invokeGatewayTool('admin.get_content', { sourceType: type, sourceId: id }, undefined, { timeoutMs: remaining, fetchImpl });
  } catch (error) {
    if (error instanceof GatewayError && ([400, 404].includes(error.details?.httpStatus)
        || /Downstream returned HTTP (400|404)\b/.test(error.message))) return null;
    throw error;
  }
  const item = result?.content && typeof result.content === 'object' ? result.content : result;
  return publiclyReadable(item, type) ? item : null;
}

// undefined: this path gave no answer (not configured, older service, failure) — use the fallback.
async function readProjection(type, id, timeoutMs, fetchImpl) {
  const base = process.env.ADMIN_SERVICE_URL?.replace(/\/+$/, '');
  const token = process.env.SEARCH_PROJECTION_ADMIN_SECRET;
  if (!base || !token) return undefined;
  const controller = new AbortController();
  const startedAt = performance.now();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${base}/api/admin/content/search-projection/${type}/${encodeURIComponent(id)}`, {
      headers: { 'X-Admin-Secret': token }, redirect: 'error', cache: 'no-store', signal: controller.signal });
    if (!response.ok) return undefined;
    const body = await response.json();
    if (body?.schemaVersion !== 1 || typeof body.found !== 'boolean') return undefined;
    if (!body.found) return null;
    return publiclyReadable(body.content, type) ? body.content : null;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    recordPhase('content_projection', startedAt, { sourceType: type });
  }
}
