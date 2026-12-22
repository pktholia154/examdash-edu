import type { Metadata } from 'next';
import { notFound, permanentRedirect } from 'next/navigation';
import React from 'react';
import {
  getCachedLiveBooksPage,
  getCachedLiveCollectionCount,
  getCachedLiveExamsPage,
  getCachedPublishedReviewAggregates,
} from '../server/cache/catalog-cache';
import { scheduleCatalogThumbnailsPrewarm } from '../server/cache/image-prewarm';
import type { CatalogPageResult } from '../server/repositories/catalog-repository';
import { parseStrictPageParam } from '../lib/catalog/facets';
import { buildReviewTargetKey } from '../lib/reviews/validation';
import {
  buildCanonicalAlternates,
  buildSiteOgUrl,
  getCanonicalOrigin,
} from '../lib/seo/schema';
import {
  toCatalogCardDTO,
  type PublicBookDTO,
  type PublicExamDTO,
  type ReviewAggregateBadge,
} from '../lib/types/catalog';
import { HomeSearchBar } from '../features/catalog/search-hero';
import { InstallAppCallout } from '../features/pwa/install-banner';
import { KpiStrip } from '../features/catalog/kpi-strip';
import { BookCarouselSection } from '../features/catalog/book-carousel';
import { CatalogSection } from '../features/catalog/catalog-section';
import { ServerPagination } from '../components/ui/server-pagination';
import { ErrorState } from '../components/ui/state-blocks';
import { HomeComplianceSection } from '../components/legal/home-compliance-section';
import {
  buildBestsellerBooksShelf,
  buildLatestBooksShelf,
} from '../lib/catalog/carousel-shelves';

export const revalidate = 60;

const HOME_LIST_LIMIT = 5;
const HOME_CAROUSEL_LIMIT = 12;

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<Metadata> {
  const sp = await searchParams;
  const pageParse = parseStrictPageParam(sp.page);

  if (pageParse.kind === 'invalid') {
    notFound();
  }
  if (pageParse.kind === 'redirect_page_1') {
    permanentRedirect('/');
  }

  const pageNum = pageParse.page;
  if (pageNum > 1) {
    const totalCount = await getCachedLiveCollectionCount('books').catch(
      () => null
    );
    if (
      typeof totalCount === 'number' &&
      (pageNum - 1) * HOME_LIST_LIMIT >= totalCount
    ) {
      notFound();
    }

    const pagePath = `/?page=${pageNum}`;
    const pageUrl = `${getCanonicalOrigin()}${pagePath}`;
    const pageTitle = `Books & Question Banks — Page ${pageNum} | ExamDash`;
    const pageDescription = `Browse page ${pageNum} of verified digital books, question banks, and study guides on ExamDash.`;

    return {
      // Setting metadataBase: null preserves `?page=N` on root `/` alternates
      // (Next.js otherwise strips query strings when URL.pathname === '/').
      metadataBase: null,
      title: { absolute: pageTitle },
      description: pageDescription,
      alternates: buildCanonicalAlternates(pagePath, {
        includeRssFeed: true,
      }),
      openGraph: {
        title: pageTitle,
        description: pageDescription,
        url: pageUrl,
        siteName: 'ExamDash',
        type: 'website',
        images: [
          {
            url: buildSiteOgUrl(),
            width: 512,
            height: 512,
            alt: 'ExamDash — Verified Books, Question Banks & Mock Exam Packs',
            type: 'image/png',
          },
        ],
      },
      twitter: {
        card: 'summary',
        title: pageTitle,
        description: pageDescription,
        images: [buildSiteOgUrl()],
      },
      robots: {
        index: true,
        follow: true,
      },
    };
  }

  return {
    alternates: buildCanonicalAlternates('/', { includeRssFeed: true }),
  };
}

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const pageParse = parseStrictPageParam(sp.page);

  if (pageParse.kind === 'invalid') {
    notFound();
  }
  if (pageParse.kind === 'redirect_page_1') {
    permanentRedirect('/');
  }

  const pageNum = pageParse.page;
  const booksOffset = (pageNum - 1) * HOME_LIST_LIMIT;

  let fetchError: string | null = null;
  let carouselBooksPage: CatalogPageResult<PublicBookDTO> = {
    items: [],
    hasMore: false,
    nextOffset: 0,
  };
  let pagedBooksResult: CatalogPageResult<PublicBookDTO> = {
    items: [],
    hasMore: false,
    nextOffset: booksOffset,
  };
  let examsPage: CatalogPageResult<PublicExamDTO> = {
    items: [],
    hasMore: false,
    nextOffset: 0,
  };
  let booksTotalCount: number | null = null;
  let examsTotalCount: number | null = null;
  let reviewAggregates = new Map<string, ReviewAggregateBadge>();

  try {
    if (pageNum === 1) {
      [carouselBooksPage, examsPage, booksTotalCount, examsTotalCount] =
        await Promise.all([
          getCachedLiveBooksPage({ limit: HOME_CAROUSEL_LIMIT, offset: 0 }),
          getCachedLiveExamsPage({ limit: HOME_LIST_LIMIT, offset: 0 }),
          getCachedLiveCollectionCount('books'),
          getCachedLiveCollectionCount('ExamPackDocument'),
        ]);
      pagedBooksResult = {
        items: carouselBooksPage.items.slice(0, HOME_LIST_LIMIT),
        hasMore:
          carouselBooksPage.items.length > HOME_LIST_LIMIT ||
          carouselBooksPage.hasMore,
        nextOffset: Math.min(HOME_LIST_LIMIT, carouselBooksPage.items.length),
      };
    } else {
      [pagedBooksResult, examsPage, booksTotalCount, examsTotalCount] =
        await Promise.all([
          getCachedLiveBooksPage({ limit: HOME_LIST_LIMIT, offset: booksOffset }),
          getCachedLiveExamsPage({ limit: HOME_LIST_LIMIT, offset: 0 }),
          getCachedLiveCollectionCount('books'),
          getCachedLiveCollectionCount('ExamPackDocument'),
        ]);
    }

    if (pageNum > 1 && pagedBooksResult.items.length === 0) {
      notFound();
    }

    const visibleKeys = [
      ...carouselBooksPage.items.map((b) => buildReviewTargetKey('books', b.id)),
      ...pagedBooksResult.items.map((b) => buildReviewTargetKey('books', b.id)),
      ...examsPage.items.map((e) =>
        buildReviewTargetKey('ExamPackDocument', e.id)
      ),
    ];
    reviewAggregates = await getCachedPublishedReviewAggregates(visibleKeys);
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'digest' in error &&
      typeof (error as { digest?: unknown }).digest === 'string' &&
      ((error as { digest: string }).digest.startsWith('NEXT_HTTP_ERROR_FALLBACK') ||
        (error as { digest: string }).digest.startsWith('NEXT_NOT_FOUND'))
    ) {
      throw error;
    }
    fetchError =
      error instanceof Error
        ? error.message
        : 'Unable to reach Firestore catalog.';
  }

  const exams = examsPage.items;

  const displayBookCount =
    booksTotalCount !== null
      ? Math.max(
          booksOffset + pagedBooksResult.items.length,
          carouselBooksPage.items.length,
          booksTotalCount
        )
      : booksOffset + pagedBooksResult.items.length;
  const displayExamCount =
    examsTotalCount !== null
      ? Math.max(exams.length, examsTotalCount)
      : exams.length;

  const allCarouselSlimBooks = carouselBooksPage.items.map((b) =>
    toCatalogCardDTO(b, reviewAggregates.get(buildReviewTargetKey('books', b.id)))
  );
  const latestCarouselBooks =
    pageNum === 1
      ? buildLatestBooksShelf(allCarouselSlimBooks, HOME_CAROUSEL_LIMIT)
      : [];
  const bestsellerCarouselBooks =
    pageNum === 1
      ? buildBestsellerBooksShelf(allCarouselSlimBooks, HOME_CAROUSEL_LIMIT)
      : [];

  const slimBooksList = pagedBooksResult.items.map((b) =>
    toCatalogCardDTO(b, reviewAggregates.get(buildReviewTargetKey('books', b.id)))
  );

  const booksRangeStart = slimBooksList.length > 0 ? booksOffset + 1 : 0;
  const booksRangeEnd = booksOffset + slimBooksList.length;
  const totalBookPages = Math.max(
    1,
    Math.ceil(displayBookCount / HOME_LIST_LIMIT)
  );
  const booksPaginationSummary =
    slimBooksList.length > 0
      ? `Showing ${booksRangeStart}–${booksRangeEnd} of ${displayBookCount} · Page ${pageNum} of ${totalBookPages}`
      : undefined;

  const slimExams = exams.map((e) =>
    toCatalogCardDTO(
      e,
      reviewAggregates.get(buildReviewTargetKey('ExamPackDocument', e.id))
    )
  );

  if (!fetchError) {
    scheduleCatalogThumbnailsPrewarm(
      [
        ...latestCarouselBooks.slice(0, 6).map((b) => b.imageUrl),
        ...slimBooksList.slice(0, 4).map((b) => b.imageUrl),
      ],
      [384, 192],
      6
    );
  }

  return (
    <>
      <h1 className="sr-only">
        {pageNum > 1
          ? `ExamDash — Verified Books & Question Banks (Page ${pageNum})`
          : 'ExamDash — Verified Books, Question Banks & Full-Length Mock Exam Packs'}
      </h1>

      <div className="ed-container pt-6 sm:pt-7 max-md:pt-3.5">
        <HomeSearchBar
          bookCount={displayBookCount}
          examCount={displayExamCount}
        />
        <InstallAppCallout variant="home" className="mt-3.5 max-md:mt-3" />
      </div>

      {pageNum === 1 && <KpiStrip />}

      {fetchError ? (
        <div className="ed-container py-10">
          <ErrorState
            title="Live catalog connection interrupted"
            message={fetchError}
          />
        </div>
      ) : (
        <>
          {latestCarouselBooks.length > 0 && (
            <BookCarouselSection
              id="latest-books-carousel"
              heading="Latest Books"
              subheading="Newly published study editions and chapterwise question banks"
              items={latestCarouselBooks}
              viewAllHref="/books"
              viewAllLabel="All Books"
              eagerFirstCount={4}
              immediateImageLimit={8}
            />
          )}

          {bestsellerCarouselBooks.length > 0 && (
            <BookCarouselSection
              id="bestsellers-carousel"
              heading="Bestsellers"
              subheading="Top-value practice books and high-demand exam editions"
              items={bestsellerCarouselBooks}
              viewAllHref="/books"
              viewAllLabel="Explore All"
              immediateImageLimit={6}
            />
          )}

          {latestCarouselBooks.length > 0 && (
            <div className="ed-container">
              <hr className="border-[var(--border-subtle)]" />
            </div>
          )}

          <CatalogSection
            key={`home-books-page-${pageNum}`}
            id="books-catalog"
            heading="Books & Question Banks"
            subheading={
              pageNum > 1
                ? `Page ${pageNum} of ${totalBookPages}`
                : undefined
            }
            storageKey="home-books"
            items={slimBooksList}
            viewAllHref="/books"
            viewAllLabel="All Books"
            showFilters={false}
            collectionName="books"
            pageSize={HOME_LIST_LIMIT}
            initialHasMore={false}
            totalCount={booksTotalCount !== null ? displayBookCount : undefined}
            footerSlot={
              <ServerPagination
                basePath="/"
                currentPage={pageNum}
                pageSize={HOME_LIST_LIMIT}
                hasMore={pagedBooksResult.hasMore}
                totalCount={displayBookCount}
                ariaLabel="Books & Question Banks pagination"
                className="!px-0 !max-w-none mt-6 pt-0 pb-0"
                summaryText={booksPaginationSummary}
              />
            }
          />

          <div className="ed-container">
            <hr className="border-[var(--border-subtle)]" />
          </div>

          <CatalogSection
            id="exams-catalog"
            heading="Exam Packs & Mock Test Series"
            storageKey="home-exams"
            items={slimExams}
            viewAllHref="/exams"
            viewAllLabel="All Exam Packs"
            showFilters={false}
            collectionName="ExamPackDocument"
            pageSize={HOME_LIST_LIMIT}
            initialHasMore={examsPage.hasMore}
            initialNextOffset={examsPage.nextOffset}
            totalCount={examsTotalCount !== null ? displayExamCount : undefined}
            loadMoreLabel="Load More Exam Packs"
          />
        </>
      )}

      <HomeComplianceSection />
    </>
  );
}
