// MySwimPro integration over its MCP server (https://mcp.myswimpro.com/mcp, beta).
// The app signs in once with OAuth 2.0 (dynamic client registration + PKCE), keeps the tokens in the
// server-side state, and exposes the server's tools to the coach, prefixed `swimpro_`. Tokens never
// reach the browser.
import { createHash, randomBytes } from 'node:crypto';
import type { State } from './engine/plan.ts';

export const MCP_URL = () => process.env.SWIMPRO_MCP_URL || 'https://mcp.myswimpro.com/mcp';
export const SCOPES = ['workouts:read', 'workouts:write', 'plan:read', 'plan:write', 'activities:read', 'activities:write', 'pools:read'];
export const TOOL_PREFIX = 'swimpro_';
const TIMEOUT = 25_000;
const MAX_RESULT = 20_000;

export interface McpTool { name: string; description: string; input_schema: any; readOnly: boolean }
export interface SwimProState {
  client?: { id: string; secret?: string; redirectUri: string };
  pending?: { state: string; verifier: string; redirectUri: string; at: number };
  token?: { access: string; refresh?: string; expires: number; scope?: string };
  tools?: McpTool[];
  connectedAt?: string;
  error?: string;
}
export class SwimProError extends Error {}

const b64url = (b: Buffer) => b.toString('base64url');
const bound = (s: unknown, n: number) => String(s ?? '').slice(0, n);

async function http(url: string, init: RequestInit = {}): Promise<Response> {
  try { return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) }); }
  catch (e: any) { throw new SwimProError(`Could not reach MySwimPro (${e?.cause?.code ?? e?.name ?? 'network error'}).`); }
}
async function json(url: string, init?: RequestInit): Promise<any> {
  const r = await http(url, init);
  const text = await r.text();
  let data: any; try { data = JSON.parse(text); } catch { data = undefined; }
  if (!r.ok) throw new SwimProError(`MySwimPro returned ${r.status}${data?.error_description ? `: ${bound(data.error_description, 200)}` : data?.error ? `: ${bound(data.error, 200)}` : ''}.`);
  if (data === undefined) throw new SwimProError('MySwimPro returned something unexpected.');
  return data;
}

interface AuthMeta { authorization_endpoint: string; token_endpoint: string; registration_endpoint?: string; revocation_endpoint?: string }
let metaCache: { at: number; meta: AuthMeta } | undefined;
/** Find the OAuth endpoints: via the resource's metadata when it has any, else the standard path on its host. */
export async function discover(): Promise<AuthMeta> {
  if (metaCache && Date.now() - metaCache.at < 3_600_000) return metaCache.meta;
  const origin = new URL(MCP_URL()).origin;
  let issuer = origin;
  try {
    const pr = await http(`${origin}/.well-known/oauth-protected-resource`, { headers: { Accept: 'application/json' } });
    if ((pr.headers.get('content-type') ?? '').includes('json')) { const d = await pr.json(); if (typeof d?.authorization_servers?.[0] === 'string') issuer = d.authorization_servers[0]; }
  } catch { /* fall back to the resource's own host */ }
  const urls = [`${issuer.replace(/\/$/, '')}/.well-known/oauth-authorization-server`, `${origin}/.well-known/oauth-authorization-server`];
  let meta: any;
  for (const u of urls) { try { meta = await json(u, { headers: { Accept: 'application/json' } }); if (meta?.authorization_endpoint) break; } catch { /* try next */ } }
  if (!meta?.authorization_endpoint || !meta.token_endpoint) throw new SwimProError('MySwimPro did not publish its sign-in endpoints.');
  for (const k of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint', 'revocation_endpoint']) if (meta[k] && new URL(meta[k]).protocol !== 'https:' && !process.env.SWIMPRO_MCP_URL) throw new SwimProError('MySwimPro published an insecure endpoint; refusing to sign in.');
  metaCache = { at: Date.now(), meta };
  return meta;
}

export const connected = (s: State) => !!s.swimpro?.token;

/** Step 1: register this app (once per redirect address) and return the MySwimPro sign-in URL. */
export async function startAuth(s: State, redirectUri: string): Promise<string> {
  const meta = await discover();
  const sp = (s.swimpro ??= {});
  if (!meta.registration_endpoint) throw new SwimProError('MySwimPro does not allow new apps to register, so this app cannot sign in.');
  if (sp.client?.redirectUri !== redirectUri) {
    const reg = await json(meta.registration_endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client_name: 'Triathlon Coach', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: SCOPES.join(' ') }),
    });
    if (!reg.client_id) throw new SwimProError('MySwimPro did not accept the app registration.');
    sp.client = { id: String(reg.client_id), secret: reg.client_secret ? String(reg.client_secret) : undefined, redirectUri };
  }
  const verifier = b64url(randomBytes(48));
  const state = b64url(randomBytes(24));
  sp.pending = { state, verifier, redirectUri, at: Date.now() };
  const u = new URL(meta.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code', client_id: sp.client.id, redirect_uri: redirectUri, scope: SCOPES.join(' '), state,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', resource: MCP_URL(),
  }).toString();
  return u.toString();
}

async function tokenRequest(s: State, params: Record<string, string>): Promise<NonNullable<SwimProState['token']>> {
  const meta = await discover();
  const c = s.swimpro!.client!;
  const form = new URLSearchParams({ ...params, client_id: c.id, resource: MCP_URL() });
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (c.secret) form.set('client_secret', c.secret);
  const d = await json(meta.token_endpoint, { method: 'POST', headers, body: form.toString() });
  if (!d.access_token) throw new SwimProError('MySwimPro did not issue an access token.');
  return { access: String(d.access_token), refresh: d.refresh_token ? String(d.refresh_token) : params.refresh_token, expires: Date.now() + (Number(d.expires_in) > 0 ? Number(d.expires_in) : 3600) * 1000, scope: d.scope ? String(d.scope) : undefined };
}

/** Step 2: the redirect back from MySwimPro. Checks the state value, swaps the code for tokens, loads the tool list. */
export async function finishAuth(s: State, q: URLSearchParams): Promise<void> {
  const sp = s.swimpro;
  const p = sp?.pending;
  if (q.get('error')) { if (sp) sp.pending = undefined; throw new SwimProError(q.get('error') === 'access_denied' ? 'You declined access on MySwimPro.' : `MySwimPro refused the sign-in (${bound(q.get('error'), 60)}).`); }
  if (!sp?.client || !p || Date.now() - p.at > 10 * 60_000) throw new SwimProError('That sign-in expired or was not started here. Start again from Setup.');
  const given = Buffer.from(q.get('state') ?? ''), want = Buffer.from(p.state);
  if (given.length !== want.length || !given.equals(want)) throw new SwimProError('The sign-in response did not match the request. Start again from Setup.');
  const code = q.get('code');
  if (!code) throw new SwimProError('MySwimPro sent no authorisation code.');
  sp.pending = undefined;
  sp.token = await tokenRequest(s, { grant_type: 'authorization_code', code, redirect_uri: p.redirectUri, code_verifier: p.verifier });
  sp.connectedAt = new Date().toISOString();
  sp.error = undefined;
  await refreshTools(s);
}

export async function disconnect(s: State): Promise<void> {
  const t = s.swimpro?.token;
  if (t) { try { const meta = await discover(); if (meta.revocation_endpoint) await http(meta.revocation_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t.refresh ?? t.access, client_id: s.swimpro!.client!.id }).toString() }); } catch { /* best effort */ } }
  sessions.clear();
  s.swimpro = s.swimpro?.client ? { client: s.swimpro.client } : undefined;
}

/** A valid access token, refreshed when it is about to expire. Signing out cleanly when refresh fails. */
async function accessToken(s: State, force = false): Promise<string> {
  const sp = s.swimpro;
  if (!sp?.token) throw new SwimProError('MySwimPro is not connected. Connect it under Setup.');
  if (!force && sp.token.expires - Date.now() > 60_000) return sp.token.access;
  if (!sp.token.refresh || !sp.client) { sp.token = undefined; sp.error = 'MySwimPro sign-in expired. Connect it again under Setup.'; throw new SwimProError(sp.error); }
  try { sp.token = await tokenRequest(s, { grant_type: 'refresh_token', refresh_token: sp.token.refresh }); sp.error = undefined; }
  catch (e: any) {
    if (/ 4\d\d/.test(e.message)) { sp.token = undefined; sp.error = 'MySwimPro sign-in expired. Connect it again under Setup.'; throw new SwimProError(sp.error); }
    throw e;
  }
  return sp.token.access;
}

// ---------------- MCP over streamable HTTP ----------------
const sessions = new Map<string, string>(); // MCP session id per server URL, kept in memory
let rpcId = 0;

/** A response is either one JSON message or an SSE stream carrying it. */
async function readRpc(r: Response, id: number): Promise<any> {
  const text = await r.text();
  const ctype = r.headers.get('content-type') ?? '';
  const msgs: any[] = [];
  if (ctype.includes('text/event-stream')) {
    for (const block of text.split(/\n\n+/)) {
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (data) { try { msgs.push(JSON.parse(data)); } catch { /* skip */ } }
    }
  } else if (text.trim()) { try { const d = JSON.parse(text); msgs.push(...(Array.isArray(d) ? d : [d])); } catch { throw new SwimProError('MySwimPro sent an unreadable reply.'); } }
  return msgs.find((m) => m.id === id) ?? msgs.at(-1);
}

async function rpc(s: State, method: string, params: unknown, opts: { notify?: boolean; retried?: boolean } = {}): Promise<any> {
  const url = MCP_URL();
  const id = opts.notify ? 0 : ++rpcId;
  const post = async (force: boolean) => {
    const token = await accessToken(s, force);
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, 'MCP-Protocol-Version': '2025-06-18' };
    const sid = sessions.get(url); if (sid && method !== 'initialize') headers['Mcp-Session-Id'] = sid;
    return http(url, { method: 'POST', headers, body: JSON.stringify(opts.notify ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params }) });
  };
  let r = await post(false);
  if (r.status === 401) r = await post(true); // token revoked or expired early: refresh once
  if (r.status === 401) { if (s.swimpro) { s.swimpro.token = undefined; s.swimpro.error = 'MySwimPro sign-in expired. Connect it again under Setup.'; } throw new SwimProError('MySwimPro sign-in expired. Connect it again under Setup.'); }
  if (r.status === 404 && method !== 'initialize' && !opts.retried) { sessions.delete(url); await handshake(s); return rpc(s, method, params, { ...opts, retried: true }); }
  if (method === 'initialize') { const sid = r.headers.get('mcp-session-id'); if (sid) sessions.set(url, sid); }
  if (opts.notify) { await r.text().catch(() => ''); return undefined; }
  if (!r.ok) throw new SwimProError(`MySwimPro returned ${r.status}.`);
  const m = await readRpc(r, id);
  if (m?.error) throw new SwimProError(bound(m.error.message ?? 'MySwimPro reported an error.', 300));
  return m?.result;
}
async function handshake(s: State) {
  await rpc(s, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'triathlon-coach', version: '1.0.0' } });
  await rpc(s, 'notifications/initialized', undefined, { notify: true });
}
async function call(s: State, method: string, params: unknown) {
  if (!sessions.has(MCP_URL())) await handshake(s);
  return rpc(s, method, params);
}

/** Tool names the model sees: prefixed, and limited to the characters every provider accepts. */
export const toolName = (n: string) => `${TOOL_PREFIX}${n.replace(/[^a-zA-Z0-9_]/g, '_')}`.slice(0, 64);

export async function refreshTools(s: State): Promise<McpTool[]> {
  const out: McpTool[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 5; i++) {
    const r = await call(s, 'tools/list', cursor ? { cursor } : {});
    for (const t of r?.tools ?? []) {
      if (typeof t?.name !== 'string') continue;
      out.push({
        name: t.name,
        description: bound(`[MySwimPro${t.annotations?.readOnlyHint === true ? '' : ' — can change data'}] ${t.description ?? t.title ?? ''}`, 1200),
        input_schema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
        readOnly: t.annotations?.readOnlyHint === true,
      });
    }
    cursor = r?.nextCursor;
    if (!cursor) break;
  }
  (s.swimpro ??= {}).tools = out;
  return out;
}

/** The coach-facing tools, with unique prefixed names. */
export function swimProTools(s: State): (McpTool & { id: string })[] {
  if (!s.swimpro?.token) return [];
  const seen = new Set<string>();
  return (s.swimpro.tools ?? []).flatMap((t) => { const id = toolName(t.name); if (seen.has(id)) return []; seen.add(id); return [{ ...t, id }]; });
}
export const isSwimProTool = (name: string) => name.startsWith(TOOL_PREFIX);

export async function callSwimProTool(s: State, name: string, args: unknown): Promise<string> {
  const t = swimProTools(s).find((x) => x.id === name);
  if (!t) throw new SwimProError('MySwimPro is not connected or has no such tool.');
  const r = await call(s, 'tools/call', { name: t.name, arguments: args && typeof args === 'object' ? args : {} });
  const text = (r?.content ?? []).map((c: any) => (c?.type === 'text' ? String(c.text) : `[${c?.type ?? 'content'} omitted]`)).join('\n') || (r?.structuredContent ? JSON.stringify(r.structuredContent) : '(no output)');
  const clipped = text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}\n…(output cut at ${MAX_RESULT} characters)` : text;
  if (r?.isError) throw new SwimProError(clipped);
  return clipped;
}

/** What the browser may know: no tokens or secrets. */
export function swimProView(s: State) {
  const sp = s.swimpro;
  return { connected: !!sp?.token, connectedAt: sp?.connectedAt ?? null, scope: sp?.token?.scope ?? null, error: sp?.error ?? null, tools: (sp?.tools ?? []).map((t) => ({ name: t.name, readOnly: t.readOnly })) };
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
  return out;
}
