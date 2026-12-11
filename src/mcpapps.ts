// Third-party training apps connected through their MCP servers: MySwimPro (swim programming) and
// Stryd (running power). Each is signed in once with OAuth 2.0 (dynamic client registration + PKCE);
// tokens stay in the server-side state and the server's tools are offered to the coach, prefixed per
// app (`swimpro_`, `stryd_`). Tokens never reach the browser.
import { createHash, randomBytes } from 'node:crypto';
import type { State } from './engine/plan.ts';

export type AppId = 'swimpro' | 'stryd';
export const APP_IDS: AppId[] = ['swimpro', 'stryd'];
export const isAppId = (x: unknown): x is AppId => x === 'swimpro' || x === 'stryd';
interface AppDef { label: string; url: () => string; scopes: string[]; prefix: string }
export const APPS: Record<AppId, AppDef> = {
  swimpro: { label: 'MySwimPro', url: () => process.env.SWIMPRO_MCP_URL || 'https://mcp.myswimpro.com/mcp', prefix: 'swimpro_',
    scopes: ['workouts:read', 'workouts:write', 'plan:read', 'plan:write', 'activities:read', 'activities:write', 'pools:read'] },
  // offline_access is what lets Stryd's server issue a refresh token.
  stryd: { label: 'Stryd', url: () => process.env.STRYD_MCP_URL || 'https://mcp.endurance.stryd.com/mcp', prefix: 'stryd_',
    scopes: ['offline_access', 'endurance:activities:read', 'endurance:activities:location', 'endurance:activities:fit', 'endurance:workouts:write', 'endurance:activities:write'] },
};
const TIMEOUT = 25_000;
const MAX_RESULT = 20_000;

export interface McpTool { name: string; description: string; input_schema: any; readOnly: boolean }
export interface McpAppState {
  client?: { id: string; secret?: string; redirectUri: string };
  pending?: { state: string; verifier: string; redirectUri: string; at: number };
  token?: { access: string; refresh?: string; expires: number; scope?: string };
  tools?: McpTool[];
  connectedAt?: string;
  error?: string;
}
export class McpAppError extends Error {}
const stateOf = (s: State, a: AppId): McpAppState | undefined => s[a];

const b64url = (b: Buffer) => b.toString('base64url');
const bound = (s: unknown, n: number) => String(s ?? '').slice(0, n);
const label = (a: AppId) => APPS[a].label;
const urlOf = (a: AppId) => APPS[a].url();

async function http(a: AppId, url: string, init: RequestInit = {}): Promise<Response> {
  try { return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) }); }
  catch (e: any) { throw new McpAppError(`Could not reach ${label(a)} (${e?.cause?.code ?? e?.name ?? 'network error'}).`); }
}
async function json(a: AppId, url: string, init?: RequestInit): Promise<any> {
  const r = await http(a, url, init);
  const text = await r.text();
  let data: any; try { data = JSON.parse(text); } catch { data = undefined; }
  if (!r.ok) throw new McpAppError(`${label(a)} returned ${r.status}${data?.error_description ? `: ${bound(data.error_description, 200)}` : data?.error ? `: ${bound(typeof data.error === 'string' ? data.error : data.error?.message, 200)}` : ''}.`);
  if (data === undefined) throw new McpAppError(`${label(a)} returned something unexpected.`);
  return data;
}

interface AuthMeta { authorization_endpoint: string; token_endpoint: string; registration_endpoint?: string; revocation_endpoint?: string }
const metaCache = new Map<AppId, { at: number; url: string; meta: AuthMeta }>();
/** Find the OAuth endpoints: via the resource's metadata when it has any, else the standard path on its host. */
export async function discover(a: AppId): Promise<AuthMeta> {
  const hit = metaCache.get(a);
  if (hit && hit.url === urlOf(a) && Date.now() - hit.at < 3_600_000) return hit.meta;
  const origin = new URL(urlOf(a)).origin;
  let issuer = origin;
  try {
    const pr = await http(a, `${origin}/.well-known/oauth-protected-resource`, { headers: { Accept: 'application/json' } });
    if ((pr.headers.get('content-type') ?? '').includes('json')) { const d = await pr.json(); if (typeof d?.authorization_servers?.[0] === 'string') issuer = d.authorization_servers[0]; }
  } catch { /* fall back to the resource's own host */ }
  const urls = [`${issuer.replace(/\/$/, '')}/.well-known/oauth-authorization-server`, `${origin}/.well-known/oauth-authorization-server`];
  let meta: any;
  for (const u of urls) { try { meta = await json(a, u, { headers: { Accept: 'application/json' } }); if (meta?.authorization_endpoint) break; } catch { /* try next */ } }
  if (!meta?.authorization_endpoint || !meta.token_endpoint) throw new McpAppError(`${label(a)} did not publish its sign-in endpoints.`);
  // Real servers must use HTTPS for sign-in; plain HTTP is only allowed when the server itself is (local test doubles).
  if (new URL(urlOf(a)).protocol === 'https:') for (const k of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint', 'revocation_endpoint']) if (meta[k] && new URL(meta[k]).protocol !== 'https:') throw new McpAppError(`${label(a)} published an insecure endpoint; refusing to sign in.`);
  metaCache.set(a, { at: Date.now(), url: urlOf(a), meta });
  return meta;
}

export const connected = (s: State, a: AppId) => !!stateOf(s, a)?.token;

/** Step 1: register this app (once per redirect address) and return the sign-in URL. */
export async function startAuth(s: State, a: AppId, redirectUri: string): Promise<string> {
  const meta = await discover(a);
  const sp = (s[a] ??= {});
  if (!meta.registration_endpoint) throw new McpAppError(`${label(a)} does not allow new apps to register, so this app cannot sign in.`);
  const scope = APPS[a].scopes.join(' ');
  if (sp.client?.redirectUri !== redirectUri) {
    const reg = await json(a, meta.registration_endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client_name: 'Triathlon Coach', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope }),
    });
    if (!reg.client_id) throw new McpAppError(`${label(a)} did not accept the app registration.`);
    sp.client = { id: String(reg.client_id), secret: reg.client_secret ? String(reg.client_secret) : undefined, redirectUri };
  }
  const verifier = b64url(randomBytes(48));
  const state = b64url(randomBytes(24));
  sp.pending = { state, verifier, redirectUri, at: Date.now() };
  const u = new URL(meta.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code', client_id: sp.client.id, redirect_uri: redirectUri, scope, state,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', resource: urlOf(a),
  }).toString();
  return u.toString();
}

async function tokenRequest(s: State, a: AppId, params: Record<string, string>): Promise<NonNullable<McpAppState['token']>> {
  const meta = await discover(a);
  const c = stateOf(s, a)!.client!;
  const form = new URLSearchParams({ ...params, client_id: c.id, resource: urlOf(a) });
  if (c.secret) form.set('client_secret', c.secret);
  const d = await json(a, meta.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: form.toString() });
  if (!d.access_token) throw new McpAppError(`${label(a)} did not issue an access token.`);
  return { access: String(d.access_token), refresh: d.refresh_token ? String(d.refresh_token) : params.refresh_token, expires: Date.now() + (Number(d.expires_in) > 0 ? Number(d.expires_in) : 3600) * 1000, scope: d.scope ? String(d.scope) : undefined };
}

/** Step 2: the redirect back from the app. Checks the state value, swaps the code for tokens, loads the tool list. */
export async function finishAuth(s: State, a: AppId, q: URLSearchParams): Promise<void> {
  const sp = stateOf(s, a);
  const p = sp?.pending;
  if (q.get('error')) { if (sp) sp.pending = undefined; throw new McpAppError(q.get('error') === 'access_denied' ? `You declined access on ${label(a)}.` : `${label(a)} refused the sign-in (${bound(q.get('error'), 60)}).`); }
  if (!sp?.client || !p || Date.now() - p.at > 10 * 60_000) throw new McpAppError('That sign-in expired or was not started here. Start again from Setup.');
  const given = Buffer.from(q.get('state') ?? ''), want = Buffer.from(p.state);
  if (given.length !== want.length || !given.equals(want)) throw new McpAppError('The sign-in response did not match the request. Start again from Setup.');
  const code = q.get('code');
  if (!code) throw new McpAppError(`${label(a)} sent no authorisation code.`);
  sp.pending = undefined;
  sp.token = await tokenRequest(s, a, { grant_type: 'authorization_code', code, redirect_uri: p.redirectUri, code_verifier: p.verifier });
  sp.connectedAt = new Date().toISOString();
  sp.error = undefined;
  sessions.delete(urlOf(a));
  await refreshTools(s, a);
}

export async function disconnect(s: State, a: AppId): Promise<void> {
  const sp = stateOf(s, a);
  const t = sp?.token;
  if (t && sp?.client) { try { const meta = await discover(a); if (meta.revocation_endpoint) await http(a, meta.revocation_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t.refresh ?? t.access, client_id: sp.client.id }).toString() }); } catch { /* best effort */ } }
  sessions.delete(urlOf(a));
  s[a] = sp?.client ? { client: sp.client } : undefined;
}

const SIGNED_OUT = (a: AppId) => `${label(a)} sign-in expired. Connect it again under Setup.`;
/** A valid access token, refreshed when it is about to expire; signs out cleanly when refresh fails. */
async function accessToken(s: State, a: AppId, force = false): Promise<string> {
  const sp = stateOf(s, a);
  if (!sp?.token) throw new McpAppError(`${label(a)} is not connected. Connect it under Setup.`);
  if (!force && sp.token.expires - Date.now() > 60_000) return sp.token.access;
  if (!sp.token.refresh || !sp.client) { sp.token = undefined; sp.error = SIGNED_OUT(a); throw new McpAppError(sp.error); }
  try { sp.token = await tokenRequest(s, a, { grant_type: 'refresh_token', refresh_token: sp.token.refresh }); sp.error = undefined; }
  catch (e: any) {
    if (/ 4\d\d/.test(e.message)) { sp.token = undefined; sp.error = SIGNED_OUT(a); throw new McpAppError(sp.error); }
    throw e;
  }
  return sp.token.access;
}

// ---------------- MCP over streamable HTTP ----------------
const sessions = new Map<string, string>(); // MCP session id per server URL, kept in memory
let rpcId = 0;

/** A response is either one JSON message or an SSE stream carrying it. */
async function readRpc(a: AppId, r: Response, id: number): Promise<any> {
  const text = await r.text();
  const ctype = r.headers.get('content-type') ?? '';
  const msgs: any[] = [];
  if (ctype.includes('text/event-stream')) {
    for (const block of text.split(/\n\n+/)) {
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (data) { try { msgs.push(JSON.parse(data)); } catch { /* skip */ } }
    }
  } else if (text.trim()) { try { const d = JSON.parse(text); msgs.push(...(Array.isArray(d) ? d : [d])); } catch { throw new McpAppError(`${label(a)} sent an unreadable reply.`); } }
  return msgs.find((m) => m.id === id) ?? msgs.at(-1);
}

async function rpc(s: State, a: AppId, method: string, params: unknown, opts: { notify?: boolean; retried?: boolean } = {}): Promise<any> {
  const url = urlOf(a);
  const id = opts.notify ? 0 : ++rpcId;
  const post = async (force: boolean) => {
    const token = await accessToken(s, a, force);
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, 'MCP-Protocol-Version': '2025-06-18' };
    const sid = sessions.get(url); if (sid && method !== 'initialize') headers['Mcp-Session-Id'] = sid;
    return http(a, url, { method: 'POST', headers, body: JSON.stringify(opts.notify ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params }) });
  };
  let r = await post(false);
  if (r.status === 401) r = await post(true); // token revoked or expired early: refresh once
  if (r.status === 401) { const sp = stateOf(s, a); if (sp) { sp.token = undefined; sp.error = SIGNED_OUT(a); } throw new McpAppError(SIGNED_OUT(a)); }
  if (r.status === 404 && method !== 'initialize' && !opts.retried) { sessions.delete(url); await handshake(s, a); return rpc(s, a, method, params, { ...opts, retried: true }); }
  if (method === 'initialize') { const sid = r.headers.get('mcp-session-id'); if (sid) sessions.set(url, sid); }
  if (opts.notify) { await r.text().catch(() => ''); return undefined; }
  if (!r.ok) throw new McpAppError(`${label(a)} returned ${r.status}.`);
  const m = await readRpc(a, r, id);
  if (m?.error) throw new McpAppError(bound(m.error.message ?? `${label(a)} reported an error.`, 300));
  return m?.result;
}
async function handshake(s: State, a: AppId) {
  await rpc(s, a, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'triathlon-coach', version: '1.0.0' } });
  await rpc(s, a, 'notifications/initialized', undefined, { notify: true });
}
async function call(s: State, a: AppId, method: string, params: unknown) {
  if (!sessions.has(urlOf(a))) await handshake(s, a);
  return rpc(s, a, method, params);
}

/** Tool names the model sees: prefixed per app, and limited to the characters every provider accepts. */
export const toolName = (a: AppId, n: string) => `${APPS[a].prefix}${n.replace(/[^a-zA-Z0-9_]/g, '_')}`.slice(0, 64);

export async function refreshTools(s: State, a: AppId): Promise<McpTool[]> {
  const out: McpTool[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 5; i++) {
    const r = await call(s, a, 'tools/list', cursor ? { cursor } : {});
    for (const t of r?.tools ?? []) {
      if (typeof t?.name !== 'string') continue;
      out.push({
        name: t.name,
        description: bound(`[${label(a)}${t.annotations?.readOnlyHint === true ? '' : ' — can change data'}] ${t.description ?? t.title ?? ''}`, 1200),
        input_schema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
        readOnly: t.annotations?.readOnlyHint === true,
      });
    }
    cursor = r?.nextCursor;
    if (!cursor) break;
  }
  (s[a] ??= {}).tools = out;
  return out;
}

export type CoachTool = McpTool & { id: string; app: AppId };
/** Every connected app's tools, with unique prefixed names, for the coach. */
export function mcpTools(s: State): CoachTool[] {
  const seen = new Set<string>();
  return APP_IDS.flatMap((a) => (stateOf(s, a)?.token ? (stateOf(s, a)!.tools ?? []) : []).flatMap((t): CoachTool[] => { const id = toolName(a, t.name); if (seen.has(id)) return []; seen.add(id); return [{ ...t, id, app: a }]; }));
}
export const isMcpTool = (name: string) => APP_IDS.some((a) => name.startsWith(APPS[a].prefix));

/** Run one app tool. The result is returned wrapped as data, naming where it came from. */
export async function callMcpTool(s: State, name: string, args: unknown): Promise<{ text: string; readOnly: boolean; app: AppId }> {
  const t = mcpTools(s).find((x) => x.id === name);
  if (!t) throw new McpAppError('That app is not connected or has no such tool.');
  const r = await call(s, t.app, 'tools/call', { name: t.name, arguments: args && typeof args === 'object' ? args : {} });
  const text = (r?.content ?? []).map((c: any) => (c?.type === 'text' ? String(c.text) : `[${c?.type ?? 'content'} omitted]`)).join('\n') || (r?.structuredContent ? JSON.stringify(r.structuredContent) : '(no output)');
  const clipped = text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}\n…(output cut at ${MAX_RESULT} characters)` : text;
  if (r?.isError) throw new McpAppError(clipped);
  return { text: clipped, readOnly: t.readOnly, app: t.app };
}

/** What the browser may know: no tokens or secrets. */
export function mcpView(s: State) {
  return Object.fromEntries(APP_IDS.map((a) => {
    const sp = stateOf(s, a);
    return [a, { label: label(a), connected: !!sp?.token, connectedAt: sp?.connectedAt ?? null, scope: sp?.token?.scope ?? null, error: sp?.error ?? null, tools: (sp?.tools ?? []).map((t) => ({ name: t.name, readOnly: t.readOnly })) }];
  }));
}

/** Gemini accepts a subset of JSON Schema: strip the parts it rejects. */
export function geminiSchema(x: any): any {
  if (Array.isArray(x)) return x.map(geminiSchema);
  if (!x || typeof x !== 'object') return x;
  const out: any = {};
  for (const [k, v] of Object.entries(x)) {
    if (['$schema', '$id', '$defs', 'definitions', 'additionalProperties', 'default', 'examples', 'title', 'const', 'patternProperties', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'pattern', 'multipleOf'].includes(k)) continue;
    out[k] = k === 'properties' && v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, geminiSchema(pv)])) : geminiSchema(v);
  }
  if (Array.isArray(out.type)) out.type = out.type.find((t: string) => t !== 'null') ?? 'string';
  if (out.anyOf || out.oneOf) { const alt = (out.anyOf ?? out.oneOf).find((a: any) => a?.type && a.type !== 'null'); delete out.anyOf; delete out.oneOf; Object.assign(out, alt ?? { type: 'string' }); }
  // Gemini takes enums only on strings, and rejects empty or repeated values.
  if (Array.isArray(out.enum)) {
    const vals = [...new Set(out.enum.filter((e: unknown) => e !== null && e !== undefined && e !== '').map(String))];
    if (out.type && out.type !== 'string') { if (vals.length) out.description = `${out.description ? `${out.description} ` : ''}Allowed values: ${vals.join(', ')}.`; delete out.enum; }
    else if (vals.length) { out.enum = vals; out.type = 'string'; }
    else delete out.enum;
  }
  if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
    for (const [pk, pv] of Object.entries<any>(out.properties)) {
      if (!pv || typeof pv !== 'object') { delete out.properties[pk]; continue; }
      if (!pv.type) pv.type = 'string'; // a parameter must say what it is
      if (pv.type === 'object' && !Object.keys(pv.properties ?? {}).length) delete out.properties[pk]; // Gemini rejects an object with nothing in it
    }
    if (Array.isArray(out.required)) { out.required = out.required.filter((r: string) => r in out.properties); if (!out.required.length) delete out.required; }
  } else if (Array.isArray(out.required)) delete out.required;
  if (out.type === 'array' && !out.items) out.items = { type: 'string' };
  return out;
}
