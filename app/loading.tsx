import React from 'react';

export default function RouteLoading() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading page content"
      className="ed-container py-6 sm:py-8 max-md:py-4 space-y-6 max-md:space-y-4"
    >
      {/* Top Bar / Search Bar Skeleton */}
      <div className="h-14 max-md:h-12 w-full rounded-[var(--radius-card)] ed-skeleton" />

      {/* Section Header Skeleton */}
      <div className="space-y-2 pb-3 border-b border-[var(--border-subtle)]">
        <div className="h-6 w-48 rounded-md ed-skeleton" />
        <div className="h-4 w-72 max-w-full rounded-md ed-skeleton" />
      </div>

      {/* Horizontal Carousel Row Skeleton */}
      <div className="grid grid-cols-3 sm:grid-cols-5 lg:grid-cols-7 gap-3 sm:gap-4">
        {Array.from({ length: 7 }).map((_, idx) => (
          <div
            key={idx}
            className={
              idx >= 5
                ? 'hidden lg:flex flex-col gap-2'
                : idx >= 3
                  ? 'hidden sm:flex flex-col gap-2'
                  : 'flex flex-col gap-2'
            }
          >
            <div className="w-full aspect-[3/4] rounded-[var(--radius-thumb)] ed-skeleton" />
            <div className="h-3.5 w-3/4 rounded ed-skeleton" />
            <div className="h-3 w-full rounded ed-skeleton" />
            <div className="h-3 w-1/2 rounded ed-skeleton" />
          </div>
        ))}
      </div>

      {/* List Cards Skeleton */}
      <div className="space-y-3 pt-2">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div
            key={idx}
            className="flex items-start gap-3.5 rounded-[var(--radius-card)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 sm:p-4"
          >
            <div className="w-[84px] h-[112px] md:w-[90px] md:h-[120px] shrink-0 rounded-[var(--radius-thumb)] ed-skeleton" />
            <div className="flex-1 min-w-0 space-y-2.5 pt-1">
              <div className="h-4 w-3/4 rounded ed-skeleton" />
              <div className="h-3.5 w-1/2 rounded ed-skeleton" />
              <div className="h-3 w-2/3 rounded ed-skeleton" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
