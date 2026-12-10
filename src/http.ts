/** Small fetch layer: timeout, one retry, a short cache, and stale data if upstream is down. */
export class UpstreamError extends Error {}

const cache = new Map<string, { at: number; data: unknown }>();
const inflight = new Map<string, Promise<unknown>>();
const TTL = Number(process.env.FLUID_CACHE_MS ?? 30_000);

async function once(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000), headers: { accept: "application/json", "user-agent": "fluid-mcp-server", ...(init?.headers ?? {}) } });
  if (!res.ok) throw new UpstreamError(`${new URL(url).host} returned ${res.status} for ${new URL(url).pathname}`);
  return res.json();
}

export async function getJson<T>(url: string, opts: { ttl?: number; headers?: Record<string, string> } = {}): Promise<T> {
  const ttl = opts.ttl ?? TTL;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttl) return hit.data as T;
  const running = inflight.get(url);
  if (running) return running as Promise<T>;
  const p = (async () => {
    try {
      let data: unknown;
      try {
        data = await once(url, { headers: opts.headers });
      } catch {
        data = await once(url, { headers: opts.headers });
      }
      cache.set(url, { at: Date.now(), data });
      return data;
    } catch (e) {
      if (hit) return hit.data; // better a minute old than nothing
      throw e instanceof UpstreamError ? e : new UpstreamError(`${new URL(url).host} is unreachable: ${(e as Error).message}`);
    } finally {
      inflight.delete(url);
    }
  })();
  inflight.set(url, p);
  return p as Promise<T>;
}

export async function postJson<T>(url: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(url, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json", accept: "application/json", ...headers } });
  const text = await res.text();
  if (!res.ok) throw new UpstreamError(`${new URL(url).host} returned ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}
