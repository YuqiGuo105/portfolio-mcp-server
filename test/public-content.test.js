import test from 'node:test';
import assert from 'node:assert/strict';
import { publiclyReadable, readPublishedContent } from '../src/public-content.js';

function configured(t) {
  process.env.ADMIN_SERVICE_URL = 'https://admin.internal/';
  process.env.SEARCH_PROJECTION_ADMIN_SECRET = 'projection-secret';
  t.after(() => { delete process.env.ADMIN_SERVICE_URL; delete process.env.SEARCH_PROJECTION_ADMIN_SECRET; });
}
const live = { sourceType: 'PROJECT', sourceId: 'p1', title: 'Live', status: 'PUBLISHED', content: '<p>Body</p>' };

test('a project must state a public status; conflicting statements fail closed', () => {
  assert.equal(publiclyReadable({ sourceType: 'PROJECT' }), false);
  assert.equal(publiclyReadable({ sourceType: 'PROJECT', status: 'PUBLISHED' }), true);
  assert.equal(publiclyReadable({ sourceType: 'PROJECT', raw: { publication_status: 'PUBLISHED' } }), true);
  assert.equal(publiclyReadable({ sourceType: 'PROJECT', status: 'PUBLISHED', raw: { publication_status: 'DRAFT' } }), false);
  assert.equal(publiclyReadable({ sourceType: 'BLOG' }), true);
  assert.equal(publiclyReadable({ sourceType: 'BLOG', status: 'DRAFT' }), false);
  assert.equal(publiclyReadable({ sourceType: 'BLOG', visibility: 'owner' }), false);
  assert.equal(publiclyReadable(null), false);
});

test('reads the published projection directly, with one request and no gateway hop', async t => {
  configured(t);
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push([String(url), init]); return Response.json({ schemaVersion: 1, found: true, content: live }); };
  assert.deepEqual(await readPublishedContent({ sourceType: 'project', sourceId: 'p1' }, { fetchImpl }), live);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'https://admin.internal/api/admin/content/search-projection/PROJECT/p1');
  assert.equal(calls[0][1].headers['X-Admin-Secret'], 'projection-secret');
  assert.equal(calls[0][1].method, undefined);
});

test('a draft, a missing record and a malformed identifier are the same answer', async t => {
  configured(t);
  let calls = 0;
  const hidden = async () => { calls++; return Response.json({ schemaVersion: 1, found: false }); };
  assert.equal(await readPublishedContent({ sourceType: 'PROJECT', sourceId: 'draft' }, { fetchImpl: hidden }), null);
  assert.equal(calls, 1, 'A definite answer must not fall back to the gateway.');
  // Even a service that wrongly answered found:true for a draft is not trusted.
  const wrong = async () => Response.json({ schemaVersion: 1, found: true, content: { ...live, status: 'DRAFT' } });
  assert.equal(await readPublishedContent({ sourceType: 'PROJECT', sourceId: 'p1' }, { fetchImpl: wrong }), null);
  const never = async () => { throw new Error('must not be requested'); };
  assert.equal(await readPublishedContent({ sourceType: 'PROJECT', sourceId: '../users/me' }, { fetchImpl: never }), null);
  assert.equal(await readPublishedContent({ sourceType: 'SECRETS', sourceId: 'p1' }, { fetchImpl: never }), null);
});

test('an older or failing projection falls back to the gateway with the strict filter', async t => {
  configured(t);
  for (const projection of [() => new Response('no route', { status: 500 }), () => Response.json({ items: [] }), () => { throw new TypeError('network'); }]) {
    let item = { sourceType: 'PROJECT', sourceId: 'p1', title: 'Live', raw: { publication_status: 'PUBLISHED' } };
    const urls = [];
    const fetchImpl = async url => { urls.push(String(url));
      return String(url).includes('search-projection') ? projection() : Response.json({ content: item, recentAuditLogs: ['internal'] }); };
    assert.deepEqual(await readPublishedContent({ sourceType: 'PROJECT', sourceId: 'p1' }, { fetchImpl }), item);
    assert.match(urls[1], /\/api\/tools\/admin\.get_content\/invoke$/);
    item = { ...item, raw: { publication_status: 'DRAFT' } };
    assert.equal(await readPublishedContent({ sourceType: 'PROJECT', sourceId: 'p1' }, { fetchImpl }), null);
    item = { sourceType: 'PROJECT', sourceId: 'p1', title: 'Status not stated' };
    assert.equal(await readPublishedContent({ sourceType: 'PROJECT', sourceId: 'p1' }, { fetchImpl }), null);
  }
});

test('gateway not-found is an answer; an outage is an error, never an empty result', async t => {
  const missing = async () => Response.json({ message: 'Downstream returned HTTP 404' }, { status: 502 });
  assert.equal(await readPublishedContent({ sourceType: 'BLOG', sourceId: 'x' }, { fetchImpl: missing }), null);
  const down = async () => Response.json({ message: 'unavailable' }, { status: 503 });
  await assert.rejects(readPublishedContent({ sourceType: 'BLOG', sourceId: 'x' }, { fetchImpl: down }));
});

test('public MCP errors carry no internal tool name, downstream status or payload', async t => {
  const { createServer } = await import('../src/index.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { searchCatalog } = await import('../src/search/service.js');
  searchCatalog.invalidate();
  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async () => Response.json(
    { message: 'Downstream returned HTTP 500', tool: 'admin.search_content', downstreamStatus: 500, internal: 'secret-host' }, { status: 502 }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer({ actor: 'mcp-server:public' });
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientSide);
  t.after(() => { client.close(); searchCatalog.invalidate(); });
  for (const [name, args] of [['get_profile', {}], ['list_projects', {}], ['search_knowledge', { query: 'education' }]]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
    assert.doesNotMatch(JSON.stringify(result), /admin\.|secret-host|downstreamStatus|502|httpStatus/, name);
  }
});
