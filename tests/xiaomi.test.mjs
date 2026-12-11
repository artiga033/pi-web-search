import test from 'node:test';
import assert from 'node:assert/strict';
import { callApiStream, getProviderKind } from '../src/api.ts';
import { webSearch } from '../src/web_search.ts';
import { getWebSearchModel } from '../src/utils.ts';
import { createMockCtx, withWebSearchConfig } from './helpers.mjs';
import { makeResponse } from './fixtures.mjs';

const model = {
  id: 'mimo-v2.6-pro', provider: 'xiaomi', api: 'openai-completions',
  baseUrl: 'https://api.xiaomimimo.com/v1', maxTokens: 131072, headers: {},
};
const body = { contents: [{ parts: [{ text: 'Latest Node.js LTS release' }] }] };

function errorResponse(status, message) {
  return new Response(JSON.stringify({ error: { message, type: 'invalid_request_error' } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function annotations() {
  return [
    {
      type: 'url_citation',
      url: 'https://nodejs.org/en/about/previous-releases?utm_source=test',
      title: 'Node.js Previous Releases',
      summary: 'Release schedule and active LTS versions.',
      site_name: 'Node.js',
      publish_time: '2026-09-21T08:32:25.0000000',
    },
    {
      type: 'url_citation',
      url: 'https://example.com/node-lts',
      title: 'Node.js LTS Guide',
      summary: 'Overview of current Node.js LTS support.',
      site_name: 'Example Docs',
      publish_time: '2026-09-15T00:00:00.0000000',
    },
  ];
}

function searchChunks() {
  return [
    { data: { choices: [{ index: 0, delta: { role: 'assistant', content: '', annotations: annotations() } }] } },
    { data: { choices: [{ index: 0, delta: { content: 'Node.js 24 is the active LTS release, ' } }] } },
    { data: { choices: [{ index: 0, delta: { content: 'with maintenance continuing through 2028.' }, finish_reason: 'stop' }] } },
    { data: { choices: [], usage: { prompt_tokens: 1476, completion_tokens: 60, total_tokens: 1536, web_search_usage: { tool_usage: 3, page_usage: 3 } } } },
  ];
}

test('Xiaomi detection matches built-in Xiaomi openai-completions providers', () => {
  assert.equal(getProviderKind(model), 'xiaomi');
  for (const provider of ['xiaomi-token-plan-cn', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-sgp']) {
    assert.equal(getProviderKind({ ...model, provider }), 'xiaomi', provider);
  }
  assert.equal(getProviderKind({ ...model, api: 'anthropic-messages' }), 'anthropic');
  assert.equal(getProviderKind({ ...model, provider: 'other' }), 'unsupported');
});

test('Xiaomi request sends the web_search tool, honors baseUrl overrides, and reports progress', async (t) => {
  const controller = new AbortController();
  const updates = [];
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    urls.push(url);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer test-key');
    assert.equal(init.headers['Content-Type'], 'application/json');
    assert.equal(init.headers.Accept, 'text/event-stream');
    assert.equal(init.signal, controller.signal);
    const request = JSON.parse(init.body);
    assert.equal(request.model, 'mimo-v2.6-pro');
    assert.deepEqual(request.messages, [{ role: 'user', content: 'Latest Node.js LTS release' }]);
    assert.deepEqual(request.tools, [{ type: 'web_search', max_keyword: 3, force_search: true, limit: 5 }]);
    assert.equal(request.tool_choice, 'auto');
    assert.deepEqual(request.thinking, { type: 'disabled' });
    assert.equal(request.stream, true);
    assert.deepEqual(request.stream_options, { include_usage: true });
    return makeResponse(searchChunks());
  });

  const result = await callApiStream(
    createMockCtx('test-key'),
    { ...model, baseUrl: 'https://api.xiaomimimo.com/v1/' },
    body,
    (update) => updates.push(update),
    controller.signal,
  );
  assert.equal(result.providerKind, 'xiaomi');
  assert.equal(updates[0].details.searching, true);
  assert.equal(updates.at(-1).content[0].text, 'Node.js 24 is the active LTS release, with maintenance continuing through 2028.');

  await callApiStream(
    createMockCtx('test-key', model, undefined, 'https://proxy.example.test/mimo/v1/'),
    model,
    body,
    undefined,
    controller.signal,
  );
  assert.deepEqual(urls, [
    'https://api.xiaomimimo.com/v1/chat/completions',
    'https://proxy.example.test/mimo/v1/chat/completions',
  ]);
});

test('Xiaomi stream collects sources, text, and web_search_usage', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => makeResponse(searchChunks()));

  const result = await callApiStream(createMockCtx('test-key'), model, body);

  assert.equal(result.providerKind, 'xiaomi');
  assert.equal(result.text, 'Node.js 24 is the active LTS release, with maintenance continuing through 2028.');
  assert.equal(result.nativeSearchUsed, true);
  assert.deepEqual(result.nativeSearchEvents, ['xiaomi.url_citation', 'xiaomi.web_search']);
  assert.equal(result.nativeSearchCalls.length, 1);
  assert.equal(result.nativeSearchCalls[0].provider, 'xiaomi');
  assert.deepEqual(result.nativeSearchCalls[0].urls, [
    'https://nodejs.org/en/about/previous-releases?utm_source=test',
    'https://example.com/node-lts',
  ]);
  assert.deepEqual(result.nativeSearchCalls[0].raw.web_search_usage, { tool_usage: 3, page_usage: 3 });

  assert.equal(result.sources.length, 2);
  assert.equal(result.sources[0].title, 'Node.js Previous Releases');
  assert.equal(result.sources[0].url, 'https://nodejs.org/en/about/previous-releases');
  assert.equal(result.citations[0].citedText, 'Release schedule and active LTS versions.');
  assert.equal(result.citations[0].pageAge, '2026-09-21T08:32:25.0000000');
  assert.equal(result.searchResults[0].source, 'xiaomi.url_citation');
  assert.equal(result.searchResults[0].raw.site_name, 'Node.js');
});

test('Xiaomi stream deduplicates repeated annotations, handles nested citations, and stays ungrounded without them', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => makeResponse([
    { data: { choices: [{ index: 0, delta: { content: 'Answer', annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com/nested?utm_source=a', title: 'Nested' } }] } }] } },
    { data: { choices: [{ index: 0, delta: {}, message: { annotations: [
      { type: 'url_citation', url: 'https://example.com/nested?utm_source=b', title: 'Nested' },
      { type: 'url_citation', url: 'https://example.com/nested?utm_source=a', title: 'Nested' },
      { type: 'url_citation', url: 'https://example.com/message', title: 'Message' },
    ] }, finish_reason: 'stop' }] } },
  ]));
  const result = await callApiStream(createMockCtx('test-key'), model, body);
  assert.deepEqual(result.sources.map((source) => source.url), ['https://example.com/nested', 'https://example.com/message']);
  assert.deepEqual(result.nativeSearchCalls[0].urls, [
    'https://example.com/nested?utm_source=a',
    'https://example.com/nested?utm_source=b',
    'https://example.com/message',
  ]);
  assert.equal(result.nativeSearchUsed, true);

  t.mock.method(globalThis, 'fetch', async () => makeResponse([
    { data: { choices: [{ index: 0, delta: { content: 'Plain answer' }, finish_reason: 'stop' }] } },
    { data: { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } } },
  ]));
  const plain = await callApiStream(createMockCtx('test-key'), model, body);
  assert.equal(plain.text, 'Plain answer');
  assert.deepEqual(plain.sources, []);
  assert.equal(plain.nativeSearchUsed, false);
  assert.deepEqual(plain.citations, []);
});

test('Xiaomi thinking follows the configured thinking level', async (t) => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    seen.push(JSON.parse(init.body).thinking);
    return makeResponse(searchChunks());
  });
  for (const level of [undefined, 'off', 'low', 'high']) {
    await callApiStream(createMockCtx('test-key'), model, body, undefined, undefined, level);
  }
  assert.deepEqual(seen, [
    { type: 'disabled' },
    { type: 'disabled' },
    { type: 'enabled' },
    { type: 'enabled' },
  ]);
});

test('Xiaomi web_search keeps the URL list in the prompt and formats the source list', async (t) => {
  const current = { ...model, id: 'local-chat', provider: 'local', baseUrl: 'https://example.test/v1' };
  const ctx = createMockCtx('key', current, undefined, undefined, { models: [current, model] });
  let sent;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    sent = JSON.parse(init.body);
    return makeResponse(searchChunks());
  });

  await withWebSearchConfig({ provider: 'xiaomi', model: model.id }, async () => {
    assert.equal(await getWebSearchModel(ctx), model);
    const result = await webSearch('test', {
      query: 'Latest Node.js LTS release',
      urls: ['https://nodejs.org/en/about/previous-releases'],
    }, new AbortController().signal, undefined, ctx);
    assert.equal(result.details.providerKind, 'xiaomi');
    assert.equal(result.details.nativeSearchUsed, true);
    assert.match(result.details.model, /mimo-v2\.6-pro/);
    assert.match(result.content[0].text, /## Sources\n1\. \[Node\.js Previous Releases\]/);
    assert.match(sent.messages[0].content, /Also analyze these URLs:\nhttps:\/\/nodejs\.org\/en\/about\/previous-releases/);
    assert.deepEqual(sent.tools, [{ type: 'web_search', max_keyword: 3, force_search: true, limit: 5 }]);
  });
});

test('Xiaomi reports HTTP and stream errors clearly', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => errorResponse(401, 'invalid api key'));
  await assert.rejects(callApiStream(createMockCtx('test-key'), model, body), /authentication failed \(401\): invalid api key/);

  t.mock.method(globalThis, 'fetch', async () => errorResponse(403, 'web_search plugin not activated'));
  await assert.rejects(callApiStream(createMockCtx('test-key'), model, body), /Enable the Web Search plugin/);

  t.mock.method(globalThis, 'fetch', async () => errorResponse(500, 'internal error'));
  await assert.rejects(callApiStream(createMockCtx('test-key'), model, body), /Xiaomi MiMo web_search error \(500\): internal error/);

  t.mock.method(globalThis, 'fetch', async () => makeResponse([{ data: { error: { message: 'stream failed' } } }]));
  await assert.rejects(callApiStream(createMockCtx('test-key'), model, body), /stream failed/);
});

test('Xiaomi handles auth headers, env API keys, and missing credentials', async (t) => {
  const seenAuth = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    seenAuth.push(init.headers.Authorization);
    return makeResponse(searchChunks());
  });

  await callApiStream(createMockCtx(undefined, model, { Authorization: 'Bearer header-key' }), model, body);
  await callApiStream(createMockCtx('fallback-key', model, { Authorization: '' }), model, body);

  const prevXiaomi = process.env.XIAOMI_API_KEY;
  const prevCn = process.env.XIAOMI_TOKEN_PLAN_CN_API_KEY;
  process.env.XIAOMI_API_KEY = 'env-key';
  process.env.XIAOMI_TOKEN_PLAN_CN_API_KEY = 'tp-cn-key';
  t.after(() => {
    if (prevXiaomi === undefined) delete process.env.XIAOMI_API_KEY; else process.env.XIAOMI_API_KEY = prevXiaomi;
    if (prevCn === undefined) delete process.env.XIAOMI_TOKEN_PLAN_CN_API_KEY; else process.env.XIAOMI_TOKEN_PLAN_CN_API_KEY = prevCn;
  });

  await callApiStream(createMockCtx(undefined, model), model, body);
  await callApiStream(createMockCtx(undefined, model), { ...model, provider: 'xiaomi-token-plan-cn' }, body);
  assert.deepEqual(seenAuth, ['Bearer header-key', 'Bearer fallback-key', 'Bearer env-key', 'Bearer tp-cn-key']);

  delete process.env.XIAOMI_API_KEY;
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('must not fetch'));
  await assert.rejects(callApiStream(createMockCtx(undefined), model, body), /No Xiaomi MiMo API key/);
  assert.equal(fetch.mock.callCount(), 0);
});
