import assert from 'node:assert/strict';
import test from 'node:test';
import { tools } from '../src/tools.js';
const call = (name, args) => tools.find(t => t.name === name).handler(args);
const demo = { id: 'test', title: 'Video', durationMs: 6000, href: '/work-single/abc', src: 'PRIVATE',
  moments: [{ source: 'chapter', text: 'PR', startMs: 2250, endMs: 3000, href: 'https://github.com/kubernetes-client/java/pull/4868' },
    { source: 'caption', text: 'Next', startMs: 3000, endMs: 4000, href: 'https://untrusted.example/PRIVATE' },
    { source: 'caption', text: 'PRIVATE', startMs: -1, endMs: 9999 }] };

test('public video tools bound time ranges and expose only allowed evidence and links', async t => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://www.yuqi.site/api/videos');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(Object.keys(JSON.parse(init.body)), ['query']);
    return Response.json({ schemaVersion: 1, items: [demo, {...demo,id:'second'}] });
  });
  const result = await call('search_videos', { query: 'PR #4868', limit: 1 });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].watchUrl, 'https://www.yuqi.site/videos?video=test&t=2.25');
  assert.equal(result.results[0].matches[0].pullRequestUrl, demo.moments[0].href);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  assert.equal((await call('list_videos', {limit:1})).nextOffset, 1);
  assert.equal((await call('get_video', {videoId:'test',startMs:3000})).moments.length, 1);
  assert.equal((await call('get_video', {videoId:'test',endMs:3000})).moments.length, 1);
  assert.equal((await call('get_video', {videoId:'missing'})).status, 'NOT_FOUND');
  await assert.rejects(call('get_video', {videoId:'test',startMs:3000,endMs:2000}), RangeError);
});

test('catalog outages and malformed results cannot become a successful empty search', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response('', {status:503}));
  await assert.rejects(call('list_videos', {}));
  mock.mock.mockImplementation(async () => Response.json({schemaVersion:1,items:[{...demo,id:'../bad'}]}));
  await assert.rejects(call('list_videos', {}));
  mock.mock.mockImplementation(async () => Response.json({schemaVersion:1,items:[],partial:true}));
  assert.equal((await call('search_videos', {query:'Kafka'})).status, 'PARTIAL');
});
