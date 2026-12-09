// Minimal client for the Gemini API (Google AI Studio keys), over plain fetch.
// Request and response shapes follow the public REST API: `contents` of role/parts, a top-level
// `systemInstruction` and `tools`, `candidates[].content` back, and SSE for streaming.
// Thought signatures on parts are kept exactly as received: the API needs them returned with the
// function-call turn they belong to.

export class GeminiError extends Error {
  status: number;
  /** Google's own status string, e.g. RESOURCE_EXHAUSTED */
  apiStatus?: string;
  constructor(status: number, message: string, apiStatus?: string) { super(message); this.status = status; this.apiStatus = apiStatus; }
}

export interface GPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; id?: string; response: Record<string, unknown> };
  [k: string]: unknown;
}
export interface GContent { role: 'user' | 'model'; parts: GPart[] }
export interface GResult { content: GContent | null; finishReason?: string; blockReason?: string }

const base = () => (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Base delay between retries; tests shorten it. */
const retryUnit = () => Number(process.env.GEMINI_RETRY_MS ?? 1000);

async function fail(res: Response): Promise<never> {
  let message = `Gemini API error ${res.status}`, apiStatus: string | undefined;
  try {
    const j: any = await res.json();
    if (j?.error?.message) message = String(j.error.message);
    apiStatus = j?.error?.status;
  } catch { /* not JSON */ }
  throw new GeminiError(res.status, message, apiStatus);
}

/** One request, retried a couple of times on the transient errors Google returns when a model is busy. */
async function request(key: string, path: string, init: { method: 'GET' | 'POST'; body?: unknown; timeoutMs: number }, retries = 2): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${base()}${path}`, {
        method: init.method,
        // The key goes in a header, never in the URL, so it cannot end up in a log line.
        headers: { 'x-goog-api-key': key, ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(init.timeoutMs),
      });
    } catch (e: any) {
      if (attempt < retries) { await sleep(retryUnit() * 0.8 * 2 ** attempt); continue; }
      throw new GeminiError(0, `Could not reach the Gemini API (${e?.cause?.code || e?.name || 'network error'}).`);
    }
    if (res.ok) return res;
    if ([429, 500, 503].includes(res.status) && attempt < retries) { await sleep(retryUnit() * 2 ** attempt); continue; }
    return fail(res);
  }
}

export interface GeminiModel { id: string; label: string }
/** Models this key can call for chat. Doubles as the check that a pasted key works. */
export async function listModels(key: string): Promise<GeminiModel[]> {
  const out: GeminiModel[] = [];
  let token = '';
  for (let page = 0; page < 5; page++) {
    const res = await request(key, `/models?pageSize=200${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, { method: 'GET', timeoutMs: 20000 }, 1);
    const j: any = await res.json();
    for (const m of j.models ?? []) {
      const methods: string[] = m.supportedGenerationMethods ?? m.supportedActions ?? [];
      const id = String(m.name ?? '').replace(/^models\//, '');
      if (id.startsWith('gemini') && methods.includes('generateContent') && !/embedding|aqa|tts|image|live|audio|robotics|computer-use/.test(id)) out.push({ id, label: m.displayName || id });
    }
    token = j.nextPageToken || '';
    if (!token) break;
  }
  return out;
}

/**
 * Models in order of preference for a coach where accuracy and reasoning matter more than cost or
 * speed: Neon (frontier, interactive), then Carbon (deepest reasoning, slower), then Hydrogen
 * (general purpose). Argon is deprecated in favour of Carbon and Neon, so it is never chosen.
 */
export const PREFERRED_MODELS = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen'];
export function pickModel(models: GeminiModel[]): string | undefined {
  const ids = models.map((m) => m.id).filter((id) => !/argon/.test(id));
  for (const id of PREFERRED_MODELS) if (ids.includes(id)) return id;
  const score = (id: string) => {
    const v = id.match(/^gemini-(\d+(?:\.\d+)?)/);
    if (!v) return 0;
    const family = /lite/.test(id) ? 0 : /flash/.test(id) ? 3 : /pro/.test(id) ? 2 : 1;
    const preview = /preview|exp/.test(id) ? -0.5 : 0;
    return Number(v[1]) * 10 + family + preview;
  };
  return [...ids].sort((a, b) => score(b) - score(a))[0];
}

/**
 * Generation settings that depend on the model. Gemini 4 models take a thinking level (HIGH here)
 * and reject the older thinking budget; they also ignore temperature and the other sampling
 * parameters, so none is sent. Thinking tokens count against the output limit, so Gemini 3 and 4
 * get a generous one.
 */
export function generationConfigFor(model: string): Record<string, unknown> {
  const cfg: Record<string, unknown> = {};
  if (/^gemini-[34]/.test(model)) cfg.maxOutputTokens = 32768;
  if (/^gemini-4-/.test(model)) cfg.thinkingConfig = { thinkingLevel: 'HIGH' };
  return cfg;
}

/** Join neighbouring plain-text fragments from a stream; parts carrying a signature stay as they came. */
export function mergeParts(parts: GPart[]): GPart[] {
  const plain = (p: GPart) => typeof p.text === 'string' && !p.thought && !p.thoughtSignature && Object.keys(p).length === 1;
  const out: GPart[] = [];
  for (const p of parts) {
    const prev = out.at(-1);
    if (prev && plain(prev) && plain(p)) prev.text += p.text!;
    else out.push({ ...p });
  }
  return out;
}

/**
 * One model turn. With onText the reply is streamed and text is passed on as it arrives; either way
 * the complete content comes back, ready to be stored and replayed.
 */
export async function generate(key: string, model: string, body: Record<string, unknown>, onText?: (t: string) => void): Promise<GResult> {
  const id = encodeURIComponent(model);
  if (!onText) {
    const res = await request(key, `/models/${id}:generateContent`, { method: 'POST', body, timeoutMs: 180000 });
    const j: any = await res.json();
    const cand = j.candidates?.[0];
    return { content: cand?.content?.parts?.length ? { role: 'model', parts: mergeParts(cand.content.parts) } : null, finishReason: cand?.finishReason, blockReason: j.promptFeedback?.blockReason };
  }
  const res = await request(key, `/models/${id}:streamGenerateContent?alt=sse`, { method: 'POST', body, timeoutMs: 300000 });
  const parts: GPart[] = [];
  let finishReason: string | undefined, blockReason: string | undefined, buf = '';
  const dec = new TextDecoder();
  const take = (line: string) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let j: any;
    try { j = JSON.parse(data); } catch { return; }
    if (j.promptFeedback?.blockReason) blockReason = j.promptFeedback.blockReason;
    const cand = j.candidates?.[0];
    if (cand?.finishReason) finishReason = cand.finishReason;
    for (const p of cand?.content?.parts ?? []) {
      parts.push(p);
      if (typeof p.text === 'string' && p.text && !p.thought) onText(p.text);
    }
  };
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.search(/\r?\n/)) >= 0) { take(buf.slice(0, i)); buf = buf.slice(buf[i] === '\r' ? i + 2 : i + 1); }
    }
    take(buf);
  } catch (e: any) {
    throw new GeminiError(0, `The connection to the Gemini API dropped mid-reply (${e?.cause?.code || e?.name || 'network error'}).`);
  }
  return { content: parts.length ? { role: 'model', parts: mergeParts(parts) } : null, finishReason, blockReason };
}

/** Convert the coach's tool definitions (JSON Schema objects) into Gemini function declarations. */
export function functionDeclarations(tools: { name: string; description?: string; input_schema: any }[]) {
  return tools.map((t) => {
    const props = t.input_schema?.properties ?? {};
    // Gemini rejects an object schema with no properties, so a tool without arguments declares none.
    return { name: t.name, description: t.description ?? '', ...(Object.keys(props).length ? { parameters: t.input_schema } : {}) };
  });
}
