import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { mergeParts, pickModel, functionDeclarations, generationConfigFor } from '../src/gemini.ts';

const TODAY = '2026-11-11';
const gem = { requests: [] as any[], headers: [] as any[], urls: [] as string[], fail: null as null | { status: number; message: string; apiStatus?: string; times: number } };
let fake: Server, app: Server, base: string, dir: string;

before(async () => {
  fake = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url!, 'http://x');
    gem.urls.push(req.url!); gem.headers.push(req.headers);
    const json = (status: number, data: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const error = (status: number, message: string, apiStatus = 'INVALID_ARGUMENT') => json(status, { error: { code: status, message, status: apiStatus } });
    if (req.headers['x-goog-api-key'] !== 'g-key' && req.headers['x-goog-api-key'] !== 'g-key-2') return error(400, 'API key not valid. Please pass a valid API key.');
    if (req.method === 'GET' && url.pathname === '/v1beta/models') {
      return json(200, { models: [
        { name: 'models/gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-4-neon', displayName: 'Gemini 4 Neon', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-4-carbon', displayName: 'Gemini 4 Carbon', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-4-argon', displayName: 'Gemini 4 Argon', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/gemini-3.5-flash-image', displayName: 'Image', supportedGenerationMethods: ['generateContent'] },
      ] });
    }
    const body = JSON.parse(raw || '{}');
    gem.requests.push(body);
    const stream = url.pathname.endsWith(':streamGenerateContent');
    if (gem.fail && gem.fail.times > 0) { gem.fail.times--; return error(gem.fail.status, gem.fail.message, gem.fail.apiStatus); }
    const last = body.contents.at(-1);
    const answered = last.parts.some((p: any) => p.functionResponse);
    const userText: string = last.parts.map((p: any) => p.text ?? '').join(' ');
    const reply = (parts: any[], finishReason = 'STOP') => {
      if (!stream) return json(200, { candidates: [{ content: { role: 'model', parts }, finishReason }], usageMetadata: { totalTokenCount: 5 } });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (c: any) => res.write(`data: ${JSON.stringify(c)}\r\n\r\n`);
      for (const p of parts) {
        if (typeof p.text === 'string' && !p.thoughtSignature) for (const piece of p.text.match(/.{1,9}/gs) ?? []) chunk({ candidates: [{ content: { role: 'model', parts: [{ text: piece }] } }] });
        else chunk({ candidates: [{ content: { role: 'model', parts: [p] } }] });
      }
      chunk({ candidates: [{ content: { role: 'model', parts: [] }, finishReason }], usageMetadata: {} });
      res.end();
    };
    if (/blocked please/.test(userText)) return json(200, { promptFeedback: { blockReason: 'SAFETY' } });
    if (answered && /polarised/.test(JSON.stringify(body.contents))) return reply([{ text: 'Done: polarised intensity from next week.' }]);
    if (!answered && /Switch me to polarised/.test(userText)) return reply([{ functionCall: { name: 'set_protocol', args: { intensity_model: 'polarised', strength_per_week: 3 }, id: 'call-p' } }]);
    if (answered) return reply([{ text: 'Moved your long ride to Sunday.' }]);
    if (/Move my long ride/.test(userText)) {
      const id = /id (\S+) \| bike \| Long ride/.exec(body.contents[0].parts[0].text ?? last.parts[0].text)?.[1];
      return reply([{ text: 'Shifting it.' }, { functionCall: { name: 'move_session', args: { id, date: '2026-11-15' }, id: 'call-1' }, thoughtSignature: 'sig-gem-1' }]);
    }
    return reply([{ text: 'It is a rebuild week: frequency first.' }]);
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  process.env.GEMINI_BASE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1beta`;
  process.env.GEMINI_RETRY_MS = '5';
  delete process.env.ANTHROPIC_API_KEY; delete process.env.GEMINI_API_KEY; delete process.env.GOOGLE_API_KEY;
  dir = mkdtempSync(join(tmpdir(), 'tri-gem-'));
  const { createApp } = await import('../src/server.ts');
  app = createApp({ dataDir: dir, today: () => TODAY }).server;
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
after(() => { app.close(); fake.close(); rmSync(dir, { recursive: true, force: true }); });

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() as any };
};

test('helpers: stream fragments merge but signed parts stay whole; model pick; function declarations', () => {
  assert.deepEqual(mergeParts([{ text: 'Shi' }, { text: 'fting' }, { functionCall: { name: 'x' }, thoughtSignature: 's' }, { text: 'a' }, { text: 'b' }, { text: 'sig', thoughtSignature: 't' }]),
    [{ text: 'Shifting' }, { functionCall: { name: 'x' }, thoughtSignature: 's' }, { text: 'ab' }, { text: 'sig', thoughtSignature: 't' }]);
  assert.equal(pickModel([{ id: 'gemini-3.5-flash-lite', label: '' }, { id: 'gemini-3.5-flash', label: '' }, { id: 'gemini-3.1-pro-preview', label: '' }]), 'gemini-3.5-flash');
  const m = (...ids: string[]) => ids.map((id) => ({ id, label: '' }));
  assert.equal(pickModel(m('gemini-3.5-flash', 'gemini-4-hydrogen')), 'gemini-4-hydrogen');
  assert.equal(pickModel(m('gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-3.5-flash')), 'gemini-4-neon', 'Neon first for accuracy');
  assert.equal(pickModel(m('gemini-4-hydrogen', 'gemini-4-carbon')), 'gemini-4-carbon');
  assert.equal(pickModel(m('gemini-4-argon', 'gemini-3.5-flash')), 'gemini-3.5-flash', 'deprecated Argon is never chosen');
  assert.deepEqual(generationConfigFor('gemini-4-neon'), { maxOutputTokens: 32768, thinkingConfig: { thinkingLevel: 'HIGH' } });
  assert.deepEqual(generationConfigFor('gemini-3.5-flash'), { maxOutputTokens: 32768 });
  assert.deepEqual(generationConfigFor('gemini-2.5-flash'), {}, 'older models get their defaults (no thinking level, no large output limit)');
  assert.equal(pickModel([]), undefined);
  const d = functionDeclarations([{ name: 'a', description: 'd', input_schema: { type: 'object', properties: {} } }, { name: 'b', input_schema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] } }]);
  assert.equal('parameters' in d[0], false, 'Gemini rejects an object schema with no properties');
  assert.deepEqual(d[1].parameters.required, ['x']);
});

test('saving a Gemini key checks it with Google, picks a model, switches the coach, and never puts the key in a URL', async () => {
  const bad = await api('PUT', '/api/coach/key', { provider: 'gemini', apiKey: 'nope' });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /Google rejected that key/);
  assert.equal((await api('GET', '/api/state')).data.coach.configured, false);
  const ok = await api('PUT', '/api/coach/key', { provider: 'gemini', apiKey: 'g-key' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual(ok.data.models.map((m: any) => m.id), ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon'], 'only chat-capable Gemini models are offered');
  assert.equal(ok.data.model, 'gemini-4-neon', 'Neon is the default');
  assert.ok(gem.urls.every((u) => !u.includes('g-key') && !u.includes('key=')), 'the key travels in a header');
  const { data } = await api('GET', '/api/state');
  assert.equal(data.coach.provider, 'gemini');
  assert.equal(data.coach.label, 'Gemini');
  assert.equal(data.coach.configured, true);
  assert.deepEqual(data.coach.providers, { anthropic: false, gemini: true });
  assert.ok(!JSON.stringify(data).includes('g-key'), 'the key never reaches the browser');
  assert.equal((await api('PUT', '/api/coach/provider', { provider: 'anthropic' })).status, 400, 'cannot switch to a provider without a key');
  assert.equal((await api('PUT', '/api/coach/model', { model: 'gemini-3.5-flash' })).status, 200);
  assert.equal((await api('PUT', '/api/coach/model', { model: 'bad model!' })).status, 400);
  const listed = await api('GET', '/api/coach/models');
  assert.equal(listed.data.selected, 'gemini-3.5-flash');
  assert.equal(listed.data.models.length, 6);
});

test('a Gemini turn: tools are declared, the plan changes, thought signatures and tool results are replayed, and it is undoable', async () => {
  await api('POST', '/api/plan/generate', {});
  const before = (await api('GET', '/api/state')).data;
  const ride = before.sessions.find((x: any) => x.workout.name === 'Long ride' && x.date <= '2026-11-15');
  await api('PATCH', `/api/sessions/${ride.id}`, { date: '2026-11-14' });
  gem.requests.length = 0;
  const r = await api('POST', '/api/coach', { message: 'Move my long ride to Sunday please' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.reply, 'Shifting it.\n\nMoved your long ride to Sunday.');
  assert.equal(r.data.changes.length, 1);
  const [first, second] = gem.requests;
  assert.match(first.systemInstruction.parts[0].text, /^You are the coach/);
  assert.deepEqual(first.generationConfig, { maxOutputTokens: 32768 }, 'Gemini 3 models: a large output limit, no thinking level');
  assert.ok(first.systemInstruction.parts[0].text.includes('<athlete_profile>') && /Thresholds: bike FTP/.test(first.systemInstruction.parts[0].text), 'the unchanging athlete profile sits in the system prompt');
  assert.doesNotMatch(first.contents[0].parts[0].text, /Thresholds: bike FTP|Settings: max/, 'the per-message context carries only what changes');
  assert.ok(first.systemInstruction.parts[0].text.indexOf('<athlete_profile>') > first.systemInstruction.parts[0].text.indexOf('Style:'), 'rules first, profile after');
  const decls = first.tools[0].functionDeclarations;
  for (const n of ['move_session', 'replace_workout', 'add_session', 'get_history', 'set_day_availability', 'replan']) assert.ok(decls.some((d: any) => d.name === n), n);
  assert.equal('parameters' in decls.find((d: any) => d.name === 'get_season'), false);
  assert.deepEqual(decls.find((d: any) => d.name === 'move_session').parameters.required, ['id', 'date']);
  assert.match(first.contents[0].parts[0].text, /^<context>\nToday: Wed 2026-11-11/);
  assert.equal(first.contents[0].parts[1].text, 'Move my long ride to Sunday please');
  // the model's turn comes back verbatim (signature included), followed by the tool result
  assert.equal(second.contents.length, 3);
  assert.deepEqual(second.contents[1].parts.map((p: any) => Object.keys(p).sort()), [['text'], ['functionCall', 'thoughtSignature']]);
  assert.equal(second.contents[1].parts[1].thoughtSignature, 'sig-gem-1');
  const fr = second.contents[2].parts[0].functionResponse;
  assert.equal(fr.name, 'move_session');
  assert.equal(fr.id, 'call-1');
  assert.match(fr.response.result, /Moved\./);
  assert.equal(second.contents[2].role, 'user');
  let { data } = await api('GET', '/api/state');
  assert.equal(data.sessions.find((x: any) => x.id === ride.id).date, '2026-11-15');
  assert.deepEqual(data.coach.messages, [{ role: 'user', text: 'Move my long ride to Sunday please' }, { role: 'assistant', text: 'Shifting it.\n\nMoved your long ride to Sunday.' }]);
  assert.equal(data.undo.label, 'Changes made by the coach');
  await api('POST', '/api/undo', {});
  assert.equal((await api('GET', '/api/state')).data.sessions.find((x: any) => x.id === ride.id).date, '2026-11-14');
});

test('a streamed Gemini reply arrives in pieces, stored text is merged, and the tool loop still runs', async () => {
  await api('DELETE', '/api/coach');
  const before = (await api('GET', '/api/state')).data;
  const ride = before.sessions.find((x: any) => x.workout.name === 'Long ride' && x.date <= '2026-11-15');
  gem.requests.length = 0;
  const res = await fetch(base + '/api/coach/stream', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'Move my long ride to Sunday please' }) });
  const events = (await res.text()).split('\n\n').filter(Boolean).map((l) => JSON.parse(l.replace(/^data: /, '')));
  const pieces = events.filter((e) => e.type === 'text').map((e) => e.text);
  assert.ok(pieces.length > 3);
  assert.equal(pieces.join(''), 'Shifting it.\n\nMoved your long ride to Sunday.');
  assert.equal(events.at(-1).type, 'done');
  assert.ok(gem.urls.some((u) => u.includes(':streamGenerateContent?alt=sse')));
  const replay = gem.requests.at(-1).contents[1].parts;
  assert.equal(replay[0].text, 'Shifting it.', 'fragments were merged into one part');
  assert.equal(replay[1].thoughtSignature, 'sig-gem-1');
  await api('POST', '/api/undo', {});
  assert.equal((await api('GET', '/api/state')).data.sessions.find((x: any) => x.id === ride.id).date <= '2026-11-15', true);
});

test('Gemini errors become plain messages, transient ones are retried, and failed turns leave no trace', async () => {
  await api('DELETE', '/api/coach');
  const ask = (message: string) => api('POST', '/api/coach', { message });
  gem.fail = { status: 503, message: 'The model is overloaded.', apiStatus: 'UNAVAILABLE', times: 1 };
  const retried = await ask('Why is this week structured this way?');
  assert.equal(retried.status, 200, 'one 503 is retried and succeeds');
  assert.match(retried.data.reply, /rebuild week/);
  const kept = (await api('GET', '/api/state')).data.coach.messages.length;
  assert.equal(kept, 2);
  gem.fail = { status: 429, message: 'Quota exceeded', apiStatus: 'RESOURCE_EXHAUSTED', times: 5 };
  const limited = await ask('and next week?');
  assert.equal(limited.status, 502);
  assert.match(limited.data.error, /rate-limiting this key or its quota/);
  gem.fail = { status: 400, message: 'API key not valid. Please pass a valid API key.', times: 1 };
  assert.match((await ask('again')).data.error, /Google rejected the Gemini API key/);
  gem.fail = { status: 404, message: 'models/x is not found', apiStatus: 'NOT_FOUND', times: 1 };
  assert.match((await ask('again')).data.error, /model is not available to this key/);
  gem.fail = { status: 503, message: 'overloaded', apiStatus: 'UNAVAILABLE', times: 9 };
  assert.match((await ask('again')).data.error, /overloaded or unavailable/);
  gem.fail = null;
  assert.equal((await api('GET', '/api/state')).data.coach.messages.length, kept, 'failed turns were rolled back');
  const blocked = await ask('blocked please');
  assert.equal(blocked.status, 200);
  assert.equal(blocked.data.reply, 'I can’t help with that request.');
  assert.equal((await api('GET', '/api/state')).data.coach.messages.length, kept, 'a blocked prompt is not kept in the history');
});

test('Claude and Gemini keep separate conversations and can be switched between', async () => {
  assert.equal((await api('PUT', '/api/coach/key', { provider: 'anthropic', apiKey: 'sk-ant-test' })).status, 200);
  let { data } = await api('GET', '/api/state');
  assert.equal(data.coach.provider, 'gemini', 'adding a second key does not silently switch');
  assert.deepEqual(data.coach.providers, { anthropic: true, gemini: true });
  assert.equal(data.coach.messages.length, 2);
  await api('PUT', '/api/coach/provider', { provider: 'anthropic' });
  data = (await api('GET', '/api/state')).data;
  assert.equal(data.coach.label, 'Claude');
  assert.deepEqual(data.coach.messages, [], 'Claude has its own, empty, conversation');
  await api('PUT', '/api/coach/provider', { provider: 'gemini' });
  assert.equal((await api('GET', '/api/state')).data.coach.messages.length, 2, 'the Gemini conversation is still there');
  // removing the Gemini key falls back to Claude; the key is gone from state
  assert.equal((await api('PUT', '/api/coach/key', { provider: 'gemini', apiKey: '' })).status, 200);
  data = (await api('GET', '/api/state')).data;
  assert.equal(data.coach.provider, 'anthropic');
  assert.deepEqual(data.coach.providers, { anthropic: true, gemini: false });
});

test('Gemini 4 models: high thinking level, no sampling parameters, no thinking budget; the system prompt is identical between messages so it can be cached', async () => {
  assert.equal((await api('PUT', '/api/coach/key', { provider: 'gemini', apiKey: 'g-key' })).status, 200); // the previous test removed it
  assert.equal((await api('GET', '/api/state')).data.coach.model, 'gemini-4-neon');
  await api('DELETE', '/api/coach');
  gem.requests.length = 0;
  await api('POST', '/api/coach', { message: 'Why is this week structured this way?' });
  await api('POST', '/api/coach', { message: 'And what about next week?' });
  const [a, b] = gem.requests;
  assert.deepEqual(a.generationConfig, { maxOutputTokens: 32768, thinkingConfig: { thinkingLevel: 'HIGH' } });
  for (const k of ['temperature', 'topP', 'topK', 'top_p', 'top_k']) assert.ok(!(k in a.generationConfig), `${k} is not sent`);
  assert.ok(!JSON.stringify(a).includes('thinkingBudget'));
  assert.equal(a.systemInstruction.parts[0].text, b.systemInstruction.parts[0].text, 'identical system prompt on every message');
  assert.deepEqual(b.contents.slice(0, 2), [a.contents[0], { role: 'model', parts: [{ text: 'It is a rebuild week: frequency first.' }] }], 'history is replayed unchanged, new content only appended');
  assert.equal(b.contents.length, 3);
});

test('through Gemini the coach changes a plan rule, the following weeks are re-planned, and undo restores it', async () => {
  await api('PUT', '/api/coach/key', { provider: 'gemini', apiKey: 'g-key' });
  await api('DELETE', '/api/coach');
  await api('POST', '/api/plan/generate', {});
  const before = (await api('GET', '/api/state')).data;
  assert.equal(before.profile.protocol ?? null, null);
  gem.requests.length = 0;
  const r = await api('POST', '/api/coach', { message: 'Switch me to polarised training and three strength sessions a week' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.reply, 'Done: polarised intensity from next week.');
  assert.ok(r.data.changes.some((c: string) => /Plan rules: defaults .* → polarised intensity, 3 strength sessions\/week/.test(c)));
  assert.ok(r.data.changes.includes('Re-planned the following weeks with the new settings.'));
  const toolResult = gem.requests[1].contents.at(-1).parts[0].functionResponse;
  assert.equal(toolResult.name, 'set_protocol');
  assert.match(toolResult.response.result, /call replan with scope "week"/);
  let { data } = await api('GET', '/api/state');
  assert.deepEqual(data.profile.protocol, { intensityModel: 'polarised', strengthPerWeek: 3 });
  const week2 = data.sessions.filter((x: any) => x.date >= '2026-11-16' && x.date <= '2026-11-22');
  assert.equal(week2.filter((x: any) => x.sport === 'strength').length, 3, 'next week has three strength sessions');
  // (this plan is still in the return-to-training block, which keeps its own gentle intensity under either model)
  assert.equal(data.undo.label, 'Changes made by the coach');
  await api('POST', '/api/undo', {});
  data = (await api('GET', '/api/state')).data;
  assert.equal(data.profile.protocol ?? null, null, 'the rule is back to its default');
  assert.equal(data.sessions.filter((x: any) => x.date >= '2026-11-16' && x.date <= '2026-11-22' && x.sport === 'strength').length, 2, 'and the plan was rebuilt to match');
});

test('every tool schema is valid for Gemini: no empty objects, arrays have items, nothing unsupported', async () => {
  const { TOOLS } = await import('../src/coach.ts');
  const { functionDeclarations } = await import('../src/gemini.ts');
  const decls = functionDeclarations(TOOLS as any);
  assert.equal(decls.length, 18);
  const walk = (node: any, path: string) => {
    if (!node || typeof node !== 'object') return;
    for (const bad of ['additionalProperties', '$ref', 'oneOf', 'anyOf', 'allOf', 'minimum', 'maximum', 'default']) assert.ok(!(bad in node), `${path}: ${bad} is not supported`);
    if (Array.isArray(node.type)) assert.fail(`${path}: type unions are not supported`);
    if (node.type === 'object') assert.ok(node.properties && Object.keys(node.properties).length, `${path}: object schema needs properties`);
    if (node.type === 'array') assert.ok(node.items, `${path}: array needs items`);
    for (const [k, v] of Object.entries(node.properties ?? {})) walk(v, `${path}.${k}`);
    if (node.items) walk(node.items, `${path}[]`);
  };
  for (const d of decls) {
    assert.ok(d.description.length > 20, `${d.name} has a description`);
    if ('parameters' in d) walk(d.parameters, d.name);
  }
  const names = decls.map((d: any) => d.name);
  for (const n of ['update_settings', 'set_thresholds', 'set_weekly_availability', 'set_protocol', 'set_strength_template', 'set_strength_session', 'set_notes']) assert.ok(names.includes(n), n);
  assert.equal(new Set(names).size, names.length);
});
