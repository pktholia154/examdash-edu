'use client';

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useRouter } from 'next/navigation';
import {
  calculateCartSummary,
  makeCompositeKey,
  makeFirestoreSafeCartKey,
  reconcileCartAgainstOwned,
  type CartSummary,
} from '../../lib/registry/content-type-registry';
import type {
  CartItem,
  CatalogItemDTO,
  CollectionName,
} from '../../lib/types/catalog';
import type { CheckoutItemRef } from '../../lib/payments/checkout-adapter';
import {
  isValidValidityMonthsForCollection,
  resolveValiditySelection,
} from '../../lib/validity/pricing';
import { useAuth } from '../auth/auth-provider';
import { useToast } from '../toast/toast-context';

/**
 * Slim primitive-only purchase target so client islands (e.g. DetailBuyCard)
 * never need to serialize `fullDescription` into RSC hydration payloads.
 */
export interface BuyTargetItem {
  id: string;
  collectionName: CollectionName;
  title: string;
  urlSlug: string;
  currency: string;
  buyPrice: number;
  listPrice: number;
  baseBuyPrice?: number;
  validityMonths?: number;
  validityLabel?: string;
  type?: string;
  authorName?: string;
  language?: string;
  imageUrl?: string;
  imageAlt?: string;
}

interface BuyNowOptions {
  redirectToPurchased?: boolean;
}

interface CartContextValue {
  items: CartItem[];
  summary: CartSummary;
  isOpen: boolean;
  isCheckingOut: boolean;
  openCart: () => void;
  closeCart: () => void;
  isInCart: (compositeKey: string) => boolean;
  getCartItem: (compositeKey: string) => CartItem | undefined;
  addItem: (catalogItem: CatalogItemDTO | BuyTargetItem) => void;
  removeItem: (compositeKey: string) => void;
  clearCart: () => void;
  checkout: () => Promise<boolean>;
  buyNow: (
    targetItem: BuyTargetItem,
    options?: BuyNowOptions
  ) => Promise<boolean>;
  claimFreeItem: (targetItem: BuyTargetItem) => Promise<boolean>;
}

const CartContext = createContext<CartContextValue>({
  items: [],
  summary: {
    itemCount: 0,
    currency: null,
    listTotal: 0,
    buyTotal: 0,
    totalSavings: 0,
    hasCurrencyConflict: false,
  },
  isOpen: false,
  isCheckingOut: false,
  openCart: () => {},
  closeCart: () => {},
  isInCart: () => false,
  getCartItem: () => undefined,
  addItem: () => {},
  removeItem: () => {},
  clearCart: () => {},
  checkout: async () => false,
  buyNow: async () => false,
  claimFreeItem: async () => false,
});

const CART_STORAGE_KEY = 'ed-cart-v1';
const CART_EVENT = 'ed-cart-change';
const EMPTY_RAW = '[]';

function getCartRawSnapshot(): string {
  if (typeof window === 'undefined') return EMPTY_RAW;
  try {
    return localStorage.getItem(CART_STORAGE_KEY) || EMPTY_RAW;
  } catch {
    return EMPTY_RAW;
  }
}

function writeCartStorage(nextItems: CartItem[]) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(nextItems));
  } catch {
    // Ignore storage quota errors
  }
  window.dispatchEvent(new Event(CART_EVENT));
}

export function CartProvider({ children }: { children: React.ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const [isCheckingOut, setIsCheckingOut] = useState(false);
  const router = useRouter();

  const {
    user,
    ownedCompositeKeys,
    signInWithGoogle,
    mergeVerifiedPurchases,
  } = useAuth();
  const { showToast } = useToast();

  const [cartStore, setCartStore] = useState<{
    raw: string;
    hydrated: boolean;
  }>({
    raw: EMPTY_RAW,
    hydrated: false,
  });

  useEffect(() => {
    const syncCart = () => {
      setCartStore({ raw: getCartRawSnapshot(), hydrated: true });
    };
    syncCart();
    window.addEventListener(CART_EVENT, syncCart);
    window.addEventListener('storage', syncCart);
    return () => {
      window.removeEventListener(CART_EVENT, syncCart);
      window.removeEventListener('storage', syncCart);
    };
  }, []);

  const { storedItems, needsValidityMigration } = useMemo<{
    storedItems: CartItem[];
    needsValidityMigration: boolean;
  }>(() => {
    try {
      const parsed = JSON.parse(cartStore.raw);
      if (!Array.isArray(parsed)) {
        return { storedItems: [], needsValidityMigration: false };
      }
      let migrated = false;
      const normalized = (parsed as CartItem[]).map((item) => {
        const basePrice =
          typeof item.baseBuyPrice === 'number' ? item.baseBuyPrice : item.buyPrice;
        const resolved = resolveValiditySelection(
          item.collectionName,
          basePrice,
          item.validityMonths
        );
        if (
          isValidValidityMonthsForCollection(
            item.collectionName,
            item.validityMonths
          ) &&
          typeof item.validityLabel === 'string' &&
          item.validityLabel === resolved.label &&
          typeof item.baseBuyPrice === 'number'
        ) {
          return item;
        }
        migrated = true;
        return {
          ...item,
          baseBuyPrice: basePrice,
          listPrice: resolved.fullPrice,
          buyPrice: resolved.payablePrice,
          validityMonths: resolved.validityMonths,
          validityLabel: resolved.label,
        };
      });
      return { storedItems: normalized, needsValidityMigration: migrated };
    } catch {
      return { storedItems: [], needsValidityMigration: false };
    }
  }, [cartStore.raw]);

  const items = useMemo(
    () => reconcileCartAgainstOwned(storedItems, ownedCompositeKeys).remaining,
    [ownedCompositeKeys, storedItems]
  );

  useEffect(() => {
    if (!cartStore.hydrated) return;
    if (needsValidityMigration || items.length !== storedItems.length) {
      writeCartStorage(items);
    }
  }, [cartStore.hydrated, items, needsValidityMigration, storedItems.length]);

  useEffect(() => {
    if (!isOpen) return;
    const handlePopState = () => {
      setIsOpen(false);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [isOpen]);

  const openCart = useCallback(() => {
    setIsOpen((prev) => {
      if (!prev && typeof window !== 'undefined') {
        window.history.pushState({ edDrawer: 'cart' }, '');
      }
      return true;
    });
  }, []);

  const closeCart = useCallback(() => {
    setIsOpen(false);
  }, []);

  const isInCart = useCallback(
    (compositeKey: string) => items.some((i) => i.compositeKey === compositeKey),
    [items]
  );

  const getCartItem = useCallback(
    (compositeKey: string) =>
      items.find((i) => i.compositeKey === compositeKey),
    [items]
  );

  const addItem = useCallback(
    (catalogItem: CatalogItemDTO | BuyTargetItem) => {
      const compositeKey = makeCompositeKey(
        catalogItem.collectionName,
        catalogItem.id
      );

      if (ownedCompositeKeys.has(compositeKey)) {
        showToast('You already own this resource in your Library.');
        return;
      }

      const rawBaseBuyPrice =
        'baseBuyPrice' in catalogItem &&
        typeof catalogItem.baseBuyPrice === 'number'
          ? catalogItem.baseBuyPrice
          : catalogItem.buyPrice;
      const requestedValidityMonths =
        'validityMonths' in catalogItem &&
        typeof catalogItem.validityMonths === 'number'
          ? catalogItem.validityMonths
          : undefined;

      const resolved = resolveValiditySelection(
        catalogItem.collectionName,
        rawBaseBuyPrice,
        requestedValidityMonths
      );

      const existingItem = items.find(
        (existing) => existing.compositeKey === compositeKey
      );
      if (existingItem) {
        if (
          existingItem.validityMonths === resolved.validityMonths &&
          existingItem.buyPrice === resolved.payablePrice
        ) {
          openCart();
          return;
        }
        const updatedItems = items.map((entry) =>
          entry.compositeKey === compositeKey
            ? {
                ...entry,
                baseBuyPrice: rawBaseBuyPrice,
                listPrice: resolved.fullPrice,
                buyPrice: resolved.payablePrice,
                validityMonths: resolved.validityMonths,
                validityLabel: resolved.label,
              }
            : entry
        );
        writeCartStorage(updatedItems);
        showToast(
          `Updated "${catalogItem.title}" (${resolved.label}) in cart`,
          'success'
        );
        return;
      }

      const incomingCurrency = (catalogItem.currency || 'INR').toUpperCase();
      if (items.length > 0) {
        const activeCurrency = (items[0].currency || 'INR').toUpperCase();
        if (activeCurrency !== incomingCurrency) {
          showToast(
            `Cart currency is locked to ${activeCurrency}. Complete or clear your cart before adding ${incomingCurrency} items.`,
            'danger'
          );
          return;
        }
      }

      const resolvedImageUrl =
        'imageUrl' in catalogItem &&
        typeof catalogItem.imageUrl === 'string' &&
        catalogItem.imageUrl.trim()
          ? catalogItem.imageUrl.trim()
          : undefined;
      const resolvedImageAlt =
        'imageAlt' in catalogItem &&
        typeof catalogItem.imageAlt === 'string' &&
        catalogItem.imageAlt.trim()
          ? catalogItem.imageAlt.trim()
          : 'imageMeta' in catalogItem && catalogItem.imageMeta?.alt
          ? catalogItem.imageMeta.alt
          : undefined;

      const newItem: CartItem = {
        compositeKey,
        firestoreKey: makeFirestoreSafeCartKey(
          catalogItem.collectionName,
          catalogItem.id
        ),
        id: catalogItem.id,
        collectionName: catalogItem.collectionName,
        urlSlug: catalogItem.urlSlug,
        title: catalogItem.title,
        authorName: catalogItem.authorName || 'ExamDash',
        language: catalogItem.language || 'English',
        type:
          catalogItem.type ||
          (catalogItem.collectionName === 'ExamPackDocument' ? 'Exam' : 'Ebook'),
        currency: incomingCurrency,
        baseBuyPrice: rawBaseBuyPrice,
        listPrice: resolved.fullPrice,
        buyPrice: resolved.payablePrice,
        validityMonths: resolved.validityMonths,
        validityLabel: resolved.label,
        ...(resolvedImageUrl ? { imageUrl: resolvedImageUrl } : {}),
        ...(resolvedImageAlt ? { imageAlt: resolvedImageAlt } : {}),
      };

      writeCartStorage([...items, newItem]);
      showToast(`Added "${catalogItem.title}" to cart`, 'success');
    },
    [items, openCart, ownedCompositeKeys, showToast]
  );

  const removeItem = useCallback(
    (compositeKey: string) => {
      writeCartStorage(items.filter((i) => i.compositeKey !== compositeKey));
    },
    [items]
  );

  const clearCart = useCallback(() => {
    writeCartStorage([]);
  }, []);

  const ensureAuthenticatedToken = useCallback(async () => {
    let activeUser = user;
    if (!activeUser) {
      activeUser = await signInWithGoogle();
    }
    if (!activeUser) {
      return null;
    }
    if (!activeUser.emailVerified) {
      showToast(
        'Please sign in with a verified account to complete purchases.',
        'danger'
      );
      return null;
    }
    try {
      const token = await activeUser.getIdToken();
      return { activeUser, token };
    } catch {
      showToast('Authentication session expired. Please sign in again.', 'danger');
      return null;
    }
  }, [showToast, signInWithGoogle, user]);

  const executeFreeClaim = useCallback(
    async (
      refs: CheckoutItemRef[],
      options?: { redirectToPurchased?: boolean; closeDrawer?: boolean }
    ): Promise<boolean> => {
      const session = await ensureAuthenticatedToken();
      if (!session) return false;

      setIsCheckingOut(true);
      try {
        const { claimFreeThroughCheckoutAdapter } = await import(
          '../../lib/payments/checkout-adapter'
        );
        const outcome = await claimFreeThroughCheckoutAdapter({
          refs,
          token: session.token,
        });

        if (outcome.status === 'error') {
          showToast(outcome.message, 'danger');
          return false;
        }
        if (outcome.status === 'cancelled') {
          return false;
        }

        mergeVerifiedPurchases(outcome.purchases);

        const purchasedKeys = new Set(
          outcome.purchases.map((p) =>
            makeCompositeKey(p.collectionName, p.itemId)
          )
        );
        const remaining = items.filter((i) => !purchasedKeys.has(i.compositeKey));
        if (remaining.length !== items.length) {
          writeCartStorage(remaining);
        }

        if (options?.closeDrawer) {
          setIsOpen(false);
        }

        showToast(
          outcome.purchases.length === 1
            ? `Added "${outcome.purchases[0].title}" to your Purchased Library.`
            : `Added ${outcome.purchases.length} free resources to your Purchased Library.`,
          'success'
        );

        if (options?.redirectToPurchased) {
          router.push('/purchased');
        }
        return true;
      } finally {
        setIsCheckingOut(false);
      }
    },
    [ensureAuthenticatedToken, items, mergeVerifiedPurchases, router, showToast]
  );

  const executePaidPurchase = useCallback(
    async (
      refs: CheckoutItemRef[],
      options?: { redirectToPurchased?: boolean; closeDrawer?: boolean }
    ): Promise<boolean> => {
      const session = await ensureAuthenticatedToken();
      if (!session) return false;

      setIsCheckingOut(true);
      try {
        const { purchasePaidThroughCheckoutAdapter } = await import(
          '../../lib/payments/checkout-adapter'
        );
        const outcome = await purchasePaidThroughCheckoutAdapter({
          refs,
          user: session.activeUser,
          initialToken: session.token,
        });

        if (outcome.status === 'cancelled') {
          showToast('Payment cancelled. Your items are still saved.');
          return false;
        }

        if (outcome.status === 'error') {
          showToast(outcome.message, 'danger');
          return false;
        }

        if (outcome.alreadyOwned) {
          showToast('You already own these items in your Purchased Library.');
          if (options?.closeDrawer) setIsOpen(false);
          if (options?.redirectToPurchased !== false) {
            router.push('/purchased');
          }
          return true;
        }

        mergeVerifiedPurchases(outcome.purchases);

        const purchasedKeys = new Set(
          outcome.purchases.map((p) =>
            makeCompositeKey(p.collectionName, p.itemId)
          )
        );
        const remaining = items.filter((i) => !purchasedKeys.has(i.compositeKey));
        if (remaining.length !== items.length) {
          writeCartStorage(remaining);
        }

        if (options?.closeDrawer) {
          setIsOpen(false);
        }

        const count = outcome.purchases.length;
        showToast(
          count === 1
            ? `Payment verified! "${outcome.purchases[0].title}" added to your Purchased Library.`
            : `Payment verified! ${count} items added to your Purchased Library.`,
          'success'
        );

        if (options?.redirectToPurchased !== false) {
          router.push('/purchased');
        }
        return true;
      } finally {
        setIsCheckingOut(false);
      }
    },
    [ensureAuthenticatedToken, items, mergeVerifiedPurchases, router, showToast]
  );

  const claimFreeItem = useCallback(
    async (targetItem: BuyTargetItem): Promise<boolean> => {
      const compositeKey = makeCompositeKey(
        targetItem.collectionName,
        targetItem.id
      );
      if (ownedCompositeKeys.has(compositeKey)) return true;

      return executeFreeClaim(
        [
          {
            collectionName: targetItem.collectionName,
            id: targetItem.id,
            ...(typeof targetItem.validityMonths === 'number'
              ? { validityMonths: targetItem.validityMonths }
              : {}),
          },
        ],
        { redirectToPurchased: false, closeDrawer: false }
      );
    },
    [executeFreeClaim, ownedCompositeKeys]
  );

  const buyNow = useCallback(
    async (
      targetItem: BuyTargetItem,
      options?: BuyNowOptions
    ): Promise<boolean> => {
      const compositeKey = makeCompositeKey(
        targetItem.collectionName,
        targetItem.id
      );
      if (ownedCompositeKeys.has(compositeKey)) {
        if (options?.redirectToPurchased !== false) {
          router.push('/purchased');
        }
        return true;
      }

      const rawBasePrice =
        typeof targetItem.baseBuyPrice === 'number'
          ? targetItem.baseBuyPrice
          : targetItem.buyPrice;

      const ref: CheckoutItemRef = {
        collectionName: targetItem.collectionName,
        id: targetItem.id,
        ...(typeof targetItem.validityMonths === 'number'
          ? { validityMonths: targetItem.validityMonths }
          : {}),
      };

      if (rawBasePrice === 0) {
        return executeFreeClaim([ref], {
          redirectToPurchased: options?.redirectToPurchased === true,
        });
      }

      return executePaidPurchase([ref], {
        redirectToPurchased: options?.redirectToPurchased !== false,
        closeDrawer: false,
      });
    },
    [executeFreeClaim, executePaidPurchase, ownedCompositeKeys, router]
  );

  const checkout = useCallback(async (): Promise<boolean> => {
    if (items.length === 0) return false;
    const summaryCheck = calculateCartSummary(items);
    if (summaryCheck.hasCurrencyConflict) {
      showToast(
        'Please resolve mixed currencies in your cart before checkout.',
        'danger'
      );
      return false;
    }

    const refs: CheckoutItemRef[] = items.map((i) => ({
      collectionName: i.collectionName,
      id: i.id,
      ...(typeof i.validityMonths === 'number'
        ? { validityMonths: i.validityMonths }
        : {}),
    }));

    if (summaryCheck.buyTotal <= 0) {
      return executeFreeClaim(refs, {
        redirectToPurchased: true,
        closeDrawer: true,
      });
    }

    return executePaidPurchase(refs, {
      redirectToPurchased: true,
      closeDrawer: true,
    });
  }, [executeFreeClaim, executePaidPurchase, items, showToast]);

  const summary = useMemo(() => calculateCartSummary(items), [items]);

  const contextValue = useMemo<CartContextValue>(
    () => ({
      items,
      summary,
      isOpen,
      isCheckingOut,
      openCart,
      closeCart,
      isInCart,
      getCartItem,
      addItem,
      removeItem,
      clearCart,
      checkout,
      buyNow,
      claimFreeItem,
    }),
    [
      items,
      summary,
      isOpen,
      isCheckingOut,
      openCart,
      closeCart,
      isInCart,
      getCartItem,
      addItem,
      removeItem,
      clearCart,
      checkout,
      buyNow,
      claimFreeItem,
    ]
  );

  return (
    <CartContext.Provider value={contextValue}>
      {children}
    </CartContext.Provider>
  );
}

export function useCart() {
  return useContext(CartContext);
}
