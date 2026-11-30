import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateSwrState,
  extractPreloadNextImageUrls,
} from './crawl-resilience';
import { NextRequest } from 'next/server';
import { middleware } from '../../middleware';
import {
  buildCanonicalAlternates,
  buildItemCoverSchemaImage,
  inferImageMimeType,
} from './schema';
import { buildLoopbackNextImageUrl } from '../../server/cache/image-prewarm';
import { parseStrictPageParam } from '../catalog/facets';
import {
  buildPaginationHref,
  buildVisiblePageNumbers,
} from '../../components/ui/server-pagination';

test('evaluateSwrState distinguishes fresh, stale, and expired windows', () => {
  assert.equal(evaluateSwrState(null, 1000), 'expired');

  const window = { freshUntilMs: 61_000, staleUntilMs: 601_000 };
  assert.equal(evaluateSwrState(window, 10_000), 'fresh');
  assert.equal(evaluateSwrState(window, 60_999), 'fresh');
  assert.equal(evaluateSwrState(window, 61_000), 'stale');
  assert.equal(evaluateSwrState(window, 600_999), 'stale');
  assert.equal(evaluateSwrState(window, 601_000), 'expired');
});

test('extractPreloadNextImageUrls parses HTML entities and prioritizes 2x DPR preload variants', () => {
  const html = `
    <html>
      <head>
        <link rel="preload" as="image" imageSrcSet="/_next/image?url=https%3A%2F%2Ffirebasestorage.googleapis.com%2Fv0%2Fb%2Fcover.png&amp;w=128&amp;q=75 1x, /_next/image?url=https%3A%2F%2Ffirebasestorage.googleapis.com%2Fv0%2Fb%2Fcover.png&amp;w=256&amp;q=75 2x" fetchPriority="high" />
        <link rel="preload" as="image" href="https://evil.example.com/_next/image?url=x&amp;w=128&amp;q=75" />
      </head>
      <body>
        <img src="/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Flogo.abc.png&amp;w=96&amp;q=75" loading="eager" />
      </body>
    </html>
  `;

  const urls = extractPreloadNextImageUrls(html, 'https://exam-dash.com', 3);
  assert.equal(urls.length, 3);
  assert.equal(
    urls[0],
    'https://exam-dash.com/_next/image?url=https%3A%2F%2Ffirebasestorage.googleapis.com%2Fv0%2Fb%2Fcover.png&w=256&q=75'
  );
  assert.equal(
    urls[1],
    'https://exam-dash.com/_next/image?url=https%3A%2F%2Ffirebasestorage.googleapis.com%2Fv0%2Fb%2Fcover.png&w=128&q=75'
  );
  assert.equal(
    urls[2],
    'https://exam-dash.com/_next/image?url=%2F_next%2Fstatic%2Fmedia%2Flogo.abc.png&w=96&q=75'
  );
});

test('extractPreloadNextImageUrls rejects non-Next-Image paths and external origins', () => {
  const html = `
    <link rel="preload" as="image" href="https://attacker.com/secret.png" />
    <link rel="preload" as="image" href="/api/v1/private" />
    <img src="/_next/image?url=%2Flogo.png&amp;w=96&amp;q=75" loading="lazy" />
  `;

  const urls = extractPreloadNextImageUrls(html, 'https://exam-dash.com', 3);
  assert.deepEqual(urls, []);
});

test('inferImageMimeType accurately detects .jpg, .jpeg, .png, .webp, and percent-encoded Firebase Storage URLs', () => {
  assert.equal(
    inferImageMimeType(
      'https://firebasestorage.googleapis.com/v0/b/examdash-ed.firebasestorage.app/o/public%2Fcovers%2FZ1049_odisha-otet.jpg?alt=media&token=abc'
    ),
    'image/jpeg'
  );
  assert.equal(
    inferImageMimeType(
      'https://firebasestorage.googleapis.com/v0/b/examdash-ed.firebasestorage.app/o/public%2Fcovers%2FZ1383_cuet-pg-yoga.PNG?alt=media&token=abc'
    ),
    'image/png'
  );
  assert.equal(inferImageMimeType('/covers/sample.jpeg'), 'image/jpeg');
  assert.equal(inferImageMimeType('/covers/sample.webp?v=2'), 'image/webp');
  assert.equal(inferImageMimeType('/covers/no-extension'), undefined);
  assert.equal(
    inferImageMimeType('/covers/no-extension', 'image/jpeg'),
    'image/jpeg'
  );

  const jpgSchema = buildItemCoverSchemaImage({
    pageUrl: 'https://exam-dash.com/books/odisha-otet',
    title: 'Odisha OTET',
    fallbackDescription: 'Solved papers',
    imageUrl:
      'https://firebasestorage.googleapis.com/v0/b/examdash-ed.firebasestorage.app/o/public%2Fcovers%2FZ1049.jpg?alt=media&token=abc',
  }) as Record<string, unknown>;
  assert.equal(jpgSchema.encodingFormat, 'image/jpeg');
});

test('buildLoopbackNextImageUrl allows Firebase Storage .jpg/.png and blocks external SSRF hosts', () => {
  const jpgUrl =
    'https://firebasestorage.googleapis.com/v0/b/examdash-ed.firebasestorage.app/o/public%2Fcovers%2FZ1049.jpg?alt=media&token=abc';
  const built = buildLoopbackNextImageUrl(jpgUrl, 256, 75, 8080);
  assert.equal(
    built,
    `http://127.0.0.1:8080/_next/image?url=${encodeURIComponent(jpgUrl)}&w=256&q=75`
  );
  assert.equal(
    buildLoopbackNextImageUrl('https://evil.example.com/x.jpg', 256, 75, 8080),
    null
  );
  assert.equal(
    buildLoopbackNextImageUrl('http://169.254.169.254/latest/meta-data', 256, 75, 8080),
    null
  );
});

test('root home pagination emits clean canonicals, hrefs, middleware 301 for /?page=1, and strict page validation', async () => {
  assert.equal(buildPaginationHref('/', 1), '/');
  assert.equal(buildPaginationHref('/', 2), '/?page=2');
  assert.equal(buildPaginationHref('/', 20), '/?page=20');

  assert.equal(buildCanonicalAlternates('/').canonical, 'https://exam-dash.com');
  assert.equal(
    buildCanonicalAlternates('/?page=2').canonical,
    'https://exam-dash.com/?page=2'
  );

  assert.deepEqual(parseStrictPageParam(undefined), { kind: 'ok', page: 1 });
  assert.deepEqual(parseStrictPageParam('1'), { kind: 'redirect_page_1' });
  assert.deepEqual(parseStrictPageParam('2'), { kind: 'ok', page: 2 });
  assert.deepEqual(parseStrictPageParam('0'), { kind: 'invalid' });
  assert.deepEqual(parseStrictPageParam('-3'), { kind: 'invalid' });
  assert.deepEqual(parseStrictPageParam('abc'), { kind: 'invalid' });

  assert.deepEqual(buildVisiblePageNumbers(1, 20), [1, 2, 3, 'ellipsis-end', 20]);
  assert.deepEqual(buildVisiblePageNumbers(2, 20), [1, 2, 3, 'ellipsis-end', 20]);
  assert.deepEqual(buildVisiblePageNumbers(5, 20), [
    1,
    'ellipsis-start',
    4,
    5,
    6,
    'ellipsis-end',
    20,
  ]);

  const page1Req = new NextRequest('https://exam-dash.com/?page=1');
  const page1Res = await middleware(page1Req);
  assert.equal(page1Res.status, 301);
  assert.equal(page1Res.headers.get('location'), 'https://exam-dash.com/');
});

test('image-prewarm avoids Next.js-patched no-store fetch so ISR detail routes never crash with 500', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const source = fs.readFileSync(
    path.join(process.cwd(), 'server/cache/image-prewarm.ts'),
    'utf8'
  );
  assert.match(source, /import\s+http\s+from\s+['"]node:http['"]/);
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  assert.doesNotMatch(source, /cache\s*:\s*['"]no-store['"]/);
});


