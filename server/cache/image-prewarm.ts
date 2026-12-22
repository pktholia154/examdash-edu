import http from 'node:http';
import { after } from 'next/server';

/**
 * In-flight SSR Hero Image Pre-Warmer (`server/cache/image-prewarm.ts`):
 *
 * On a brand-new cold book/exam URL, Googlebot WRS fetches HTML first (~650ms) and
 * immediately requests `/_next/image?url=...&w=256&q=75` (~150-300ms later). Without
 * pre-warming, a cold Firebase Storage fetch + `sharp` WebP encode takes 2.1-3.4s *after*
 * HTML arrives, which can trip GSC Live Test's first-crawl timeout (`Other error`).
 *
 * Starting a deduplicated loopback warm-up (`http://127.0.0.1:${PORT}/_next/image`)
 * over native `node:http` (bypassing Next.js's patched `fetch` so ISR routes with
 * `revalidate` + `generateStaticParams` never trip `DYNAMIC_SERVER_USAGE` 500 errors)
 * gives Next.js's `.next/cache/images` optimizer a head start before Googlebot parses
 * the `<img>` tag, with ZERO milliseconds added to HTML TTFB.
 */

const ALLOWED_REMOTE_HOSTS = new Set([
  'firebasestorage.googleapis.com',
  'storage.googleapis.com',
  'picsum.photos',
]);

const WARM_TTL_MS = 30 * 60 * 1000; // 30 minutes per container instance
const MAX_WARM_CACHE_ENTRIES = 600;
const LOOPBACK_WARM_TIMEOUT_MS = 4500;

const warmedImageCache = new Map<string, number>();
const inflightWarms = new Map<string, Promise<void>>();

export function isAllowedPrewarmImageSource(rawUrl: string): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (ALLOWED_REMOTE_HOSTS.has(parsed.hostname)) return true;
    if (parsed.hostname.endsWith('.googleusercontent.com')) return true;
    return false;
  } catch {
    return false;
  }
}

export function buildLoopbackNextImageUrl(
  imageUrl: string,
  width: number,
  quality = 75,
  port?: string | number
): string | null {
  const cleanUrl = (imageUrl || '').trim();
  if (!isAllowedPrewarmImageSource(cleanUrl)) return null;
  if (!Number.isInteger(width) || width <= 0 || width > 1200) return null;

  const parsedPort = Number(port ?? process.env.PORT ?? 3000);
  const safePort =
    Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536
      ? parsedPort
      : 3000;

  return `http://127.0.0.1:${safePort}/_next/image?url=${encodeURIComponent(
    cleanUrl
  )}&w=${width}&q=${quality}`;
}

function pruneWarmCache(now: number): void {
  if (warmedImageCache.size < MAX_WARM_CACHE_ENTRIES) return;
  for (const [key, expiresAt] of warmedImageCache.entries()) {
    if (expiresAt <= now || warmedImageCache.size >= MAX_WARM_CACHE_ENTRIES) {
      warmedImageCache.delete(key);
    }
    if (warmedImageCache.size < Math.floor(MAX_WARM_CACHE_ENTRIES * 0.8)) {
      break;
    }
  }
}

function requestLoopbackImage(loopbackUrl: string): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(loopbackUrl);
  } catch {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: Number(parsed.port) || 3000,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        timeout: LOOPBACK_WARM_TIMEOUT_MS,
        headers: {
          Accept: 'image/webp,image/*,*/*;q=0.8',
          'User-Agent': 'ExamDash-Internal-ImageWarmer/1.0',
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const ok = statusCode >= 200 && statusCode < 300;
        // Drain body so the underlying socket closes cleanly and the image finishes writing to cache
        res.on('data', () => {});
        res.on('end', () => finish(ok));
        res.on('error', () => finish(false));
      }
    );

    req.on('timeout', () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => {
      finish(false);
    });
    req.end();
  });
}

function warmSingleWidth(imageUrl: string, width: number, quality = 75): Promise<void> {
  const loopbackUrl = buildLoopbackNextImageUrl(imageUrl, width, quality);
  if (!loopbackUrl) return Promise.resolve();

  const cacheKey = `${width}:${quality}:${imageUrl}`;
  const now = Date.now();
  const cachedExpiry = warmedImageCache.get(cacheKey);
  if (cachedExpiry && cachedExpiry > now) {
    return Promise.resolve();
  }

  const existing = inflightWarms.get(cacheKey);
  if (existing) return existing;

  const task = (async () => {
    try {
      const ok = await requestLoopbackImage(loopbackUrl);
      if (ok) {
        const doneAt = Date.now();
        pruneWarmCache(doneAt);
        warmedImageCache.set(cacheKey, doneAt + WARM_TTL_MS);
      }
    } catch {
      // Never impact SSR/ISR if loopback warm-up times out or runs during build
    } finally {
      inflightWarms.delete(cacheKey);
    }
  })();

  inflightWarms.set(cacheKey, task);
  return task;
}

/**
 * Starts warming a detail page's hero cover IMMEDIATELY during SSR (non-blocking),
 * chaining `widths` sequentially (2x smartphone DPR `256` first, then 1x `128`) so
 * Firebase Storage is never double-fetched in parallel. Registers the running promise
 * with Next.js `after()` so Cloud Run keeps CPU allocated until optimization finishes.
 */
export function scheduleHeroImagePrewarm(
  imageUrl?: string | null,
  widths: readonly number[] = [256, 128]
): void {
  if (process.env.NODE_ENV !== 'production') return;
  const cleanUrl = (imageUrl || '').trim();
  if (!isAllowedPrewarmImageSource(cleanUrl) || widths.length === 0) return;

  // Kick off immediately (during SSR, giving an ~800ms+ head start before Googlebot parses HTML)
  const warmChain = (async () => {
    for (const width of widths) {
      await warmSingleWidth(cleanUrl, width, 75);
    }
  })();

  try {
    after(() => warmChain);
  } catch {
    // Safe fallback if invoked outside a Next.js request scope (e.g. build/tests)
    void warmChain;
  }
}

/**
 * Warms up to 4 shared below-the-fold related thumbnail covers (`w=96`) after SSR
 * finishes. Deduplicated per container instance so shared top-4 covers warm only once.
 */
export function scheduleRelatedThumbnailsPrewarm(
  imageUrls: readonly (string | undefined | null)[]
): void {
  if (process.env.NODE_ENV !== 'production') return;
  const uniqueUrls = Array.from(
    new Set(
      imageUrls
        .map((u) => (u || '').trim())
        .filter((u) => isAllowedPrewarmImageSource(u))
    )
  ).slice(0, 4);

  if (uniqueUrls.length === 0) return;

  const task = async () => {
    for (const url of uniqueUrls) {
      await warmSingleWidth(url, 96, 75);
    }
  };

  try {
    after(task);
  } catch {
    // Safe outside request scope
  }
}

/**
 * Warms up to `maxUrls` top visible catalog thumbnails sequentially in `.next/cache/images`
 * via Next.js `after()` so Cloud Run keeps `.next/cache/images` warm without blocking SSR TTFB
 * or saturating the 2-vCPU container with parallel sharp encodes.
 */
export function scheduleCatalogThumbnailsPrewarm(
  imageUrls: readonly (string | undefined | null)[],
  widths: readonly number[] = [384, 192],
  maxUrls = 6
): void {
  if (process.env.NODE_ENV !== 'production') return;
  if (widths.length === 0 || maxUrls <= 0) return;

  const uniqueUrls = Array.from(
    new Set(
      imageUrls
        .map((u) => (u || '').trim())
        .filter((u) => isAllowedPrewarmImageSource(u))
    )
  ).slice(0, maxUrls);

  if (uniqueUrls.length === 0) return;

  const task = async () => {
    for (const width of widths) {
      for (const url of uniqueUrls) {
        await warmSingleWidth(url, width, 75);
      }
    }
  };

  try {
    after(task);
  } catch {
    // Safe outside request scope
  }
}
