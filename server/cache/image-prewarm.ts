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
 * the instant `loadBookBySlug`/`loadExamBySlug` resolves in `generateMetadata()` gives
 * Next.js's built-in `.next/cache/images` optimizer an ~800-1200ms head start before
 * Googlebot even parses the `<img>` tag, with ZERO milliseconds added to HTML TTFB.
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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOOPBACK_WARM_TIMEOUT_MS);
    try {
      const res = await fetch(loopbackUrl, {
        method: 'GET',
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          Accept: 'image/webp,image/*,*/*;q=0.8',
          'User-Agent': 'ExamDash-Internal-ImageWarmer/1.0',
        },
      });
      await res.arrayBuffer().catch(() => undefined);
      if (res.ok) {
        const doneAt = Date.now();
        pruneWarmCache(doneAt);
        warmedImageCache.set(cacheKey, doneAt + WARM_TTL_MS);
      }
    } catch {
      // Never impact SSR if loopback warm-up times out or runs during build
    } finally {
      clearTimeout(timer);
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
