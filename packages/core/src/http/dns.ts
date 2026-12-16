import { lookup, resolve4, resolve6 } from "dns/promises";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { BELZ_CONFIG_DIR } from "../config";
import { vlog } from "../verbose";

interface CacheEntry {
  ip: string;
  expires: number;
  /**
   * The host has no AAAA record, so plain fetch cannot hang on IPv6 and the request is not
   * pinned: Bun reuses a connection only when no `tls` option is set, and a pinned request
   * needs one (SNI), so every pinned request paid a fresh TCP + TLS handshake (~0.3 s).
   */
  v4only?: boolean;
}

const memCache = new Map<string, CacheEntry>();
const TTL_MS = 5 * 60 * 1000;

// The CLI is a short-lived process: an in-memory map alone never survives to the
// next invocation, so every command would re-query DNS. Persist to disk so the
// TTL is actually worth something.
const CACHE_DIR = join(BELZ_CONFIG_DIR, "cache");
const DISK_CACHE_PATH = join(CACHE_DIR, "dns.json");

const ATTEMPTS = 4;
const BACKOFF_MS = 150;
/** How long the A answer waits for the AAAA one (see `CacheEntry.v4only`). */
const AAAA_WAIT_MS = 1_500;

function readDiskCache(): Record<string, CacheEntry> {
  try {
    return JSON.parse(readFileSync(DISK_CACHE_PATH, "utf8")) as Record<string, CacheEntry>;
  } catch {
    return {};
  }
}

function loadCached(host: string): CacheEntry | null {
  const now = Date.now();

  const mem = memCache.get(host);
  if (mem && mem.expires > now) return mem;

  const entry = readDiskCache()[host];
  if (entry && entry.expires > now) {
    memCache.set(host, entry);
    return entry;
  }
  return null;
}

function storeCached(host: string, ip: string, v4only: boolean): void {
  const entry: CacheEntry = { ip, expires: Date.now() + TTL_MS, ...(v4only ? { v4only } : {}) };
  memCache.set(host, entry);
  try {
    const all = readDiskCache();
    all[host] = entry;
    mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(DISK_CACHE_PATH, JSON.stringify(all));
  } catch (err) {
    // A cache write failure must never fail the request.
    vlog(`DNS cache write failed for ${host}`, { error: String(err) });
  }
}

/**
 * Drop `host`'s pinned IPv4 (memory + disk). Called when a request to the
 * pinned IP fails to connect, so a load balancer IP change is picked up at
 * once instead of after the 5-minute TTL.
 */
export function evictIpv4Cache(host: string): void {
  memCache.delete(host);
  try {
    const all = readDiskCache();
    if (!(host in all)) return;
    delete all[host];
    writeFileSync(DISK_CACHE_PATH, JSON.stringify(all));
    vlog(`DNS EVICT ${host}`);
  } catch (err) {
    vlog(`DNS evict failed for ${host}`, { error: String(err) });
  }
}

/**
 * Resolve an A record, retrying across both resolver paths.
 *
 * We need IPv4 specifically (see prepareIpv4Fetch), but an A-only query is the
 * exact thing a flaky upstream resolver is most likely to REFUSE or time out on
 * while still answering AAAA — so a single attempt is not good enough. resolve4()
 * queries via c-ares; lookup() goes through getaddrinfo. They fail independently,
 * so try both before giving up.
 */
type Resolved = { ip: string; v4only?: boolean };
type Ipv4Resolver = (host: string) => string | Resolved | Promise<string | Resolved>;
let resolverOverride: Ipv4Resolver | null = null;

/**
 * Test seam: replace DNS resolution (and bypass the DNS cache) with `resolver`: an IP, or
 * `{ip, v4only}` for a host without AAAA. Pass `null` to restore real resolution. Used by
 * core/testing `fakeFetch` so the IPv4 pinning path runs without touching the network.
 */
export function setIpv4ResolverForTesting(resolver: Ipv4Resolver | null): void {
  resolverOverride = resolver;
}

/**
 * True only when DNS says the host has no AAAA record (ENODATA / ENOTFOUND for the AAAA query
 * of a name that has an A record). Any other answer or failure keeps the request pinned.
 */
async function hasNoAaaa(host: string): Promise<boolean> {
  const answer = resolve6(host).then(
    (addresses) => addresses.length === 0,
    (err: { code?: string }) => err?.code === "ENODATA" || err?.code === "ENOTFOUND",
  );
  // A slow AAAA answer must not delay the request: undecided keeps the pin.
  const undecided = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), AAAA_WAIT_MS).unref?.());
  return Promise.race([answer, undecided]);
}

async function resolveIPv4(host: string): Promise<Resolved> {
  if (resolverOverride) {
    const r = await resolverOverride(host);
    return typeof r === "string" ? { ip: r } : r;
  }
  const cached = loadCached(host);
  if (cached) {
    vlog(`DNS HIT ${host} → ${cached.ip}${cached.v4only ? " (no AAAA)" : ""}`);
    return cached;
  }
  const noAaaa = hasNoAaaa(host);

  let lastError: unknown;

  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    try {
      const [address] = await resolve4(host);
      if (address) {
        const v4only = await noAaaa;
        storeCached(host, address, v4only);
        vlog(`DNS RESOLVE ${host} → ${address} (resolve4, attempt ${attempt + 1}${v4only ? ", no AAAA" : ""})`);
        return { ip: address, v4only };
      }
    } catch (err) {
      lastError = err;
    }

    try {
      const { address } = await lookup(host, { family: 4 });
      const v4only = await noAaaa;
      storeCached(host, address, v4only);
      vlog(`DNS RESOLVE ${host} → ${address} (lookup, attempt ${attempt + 1}${v4only ? ", no AAAA" : ""})`);
      return { ip: address, v4only };
    } catch (err) {
      lastError = err;
    }

    if (attempt < ATTEMPTS - 1) {
      await new Promise(resolve => setTimeout(resolve, BACKOFF_MS * (attempt + 1)));
    }
  }

  throw lastError ?? new Error(`Could not resolve an IPv4 address for ${host}`);
}

interface Ipv4FetchPrep {
  url: string;
  init: RequestInit & { tls?: { serverName: string } };
  /** The hostname whose IP was substituted, when the request was pinned. */
  pinnedHost?: string;
}

/**
 * Rewrite a fetch to hit the host's IPv4 address directly.
 *
 * Bun's fetch does not implement happy-eyeballs, so when a host advertises AAAA
 * that black-holes, requests hang on a SYN that never completes. Pinning to IPv4
 * (preserving Host + TLS SNI) dodges that.
 *
 * If resolution fails entirely we hand back the original URL rather than throwing:
 * a request that might hang is still better than a command that cannot run at all,
 * and callers have no fallback of their own.
 */
export async function prepareIpv4Fetch(
  originalUrl: string,
  init: RequestInit = {}
): Promise<Ipv4FetchPrep> {
  const u = new URL(originalUrl);
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return { url: originalUrl, init };
  }
  const host = u.hostname;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) {
    return { url: originalUrl, init };
  }

  let ip: string;
  try {
    const resolved = await resolveIPv4(host);
    // No AAAA: nothing to dodge, and an unpinned request keeps its pooled connection.
    if (resolved.v4only) return { url: originalUrl, init };
    ip = resolved.ip;
  } catch (err) {
    vlog(`DNS FAILED ${host} — falling back to hostname`, { error: String(err) });
    return { url: originalUrl, init };
  }

  u.hostname = ip;
  const headers = new Headers(init.headers);
  headers.set("Host", host);
  return {
    url: u.toString(),
    init: { ...init, headers, tls: { serverName: host } },
    pinnedHost: host,
  };
}
