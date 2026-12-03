import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import axios from 'axios';
import api from '../services/api';
import { closeLayersAbove, useHistoryLayer } from '../hooks/useHistoryLayer';
import { formatProductPrice, formatSoldCount, type StoreProduct } from '../types/reward';

interface StoreSearchPageProps {
  open: boolean;
  /** Called when the page has closed (back button, the "back" link, or after choosing). */
  onClosed: () => void;
  onSelect: (product: StoreProduct) => void;
}

const SEARCH_DEBOUNCE_MS = 600;
const MIN_QUERY_LENGTH = 2;

/**
 * Parent-only, full-screen product store: live search with large product
 * cards, and a detail view (photo gallery, rating, sales) to choose from.
 * Titles, photos and prices are shown exactly as the store returns them; the
 * store itself is never named in the UI.
 *
 * Stays mounted while closed, so reopening it ("change product") shows the
 * last search. The phone's back button closes the detail view first, then
 * the page — always back to the reward form.
 */
export default function StoreSearchPage({ open, onClosed, onSelect }: StoreSearchPageProps): React.ReactNode {
  const [query, setQuery] = useState('');
  const [products, setProducts] = useState<StoreProduct[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [searchedQuery, setSearchedQuery] = useState('');
  const [viewing, setViewing] = useState<StoreProduct | null>(null);
  /** Ignores responses to searches the parent has already typed past. */
  const requestSeq = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useHistoryLayer(open, 1, onClosed);
  useHistoryLayer(viewing !== null, 2, () => setViewing(null));

  // The page covers the dashboard: stop the dashboard behind it from scrolling.
  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    if (!query) inputRef.current?.focus();
    return () => {
      document.body.style.overflow = previous;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- focus only when the page opens
  }, [open]);

  const runSearch = async (q: string, pageNo: number) => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError('');
    try {
      const { data } = await api.get<{ products: StoreProduct[]; hasMore: boolean }>('/api/store/search', {
        params: { q, page: pageNo },
      });
      if (seq !== requestSeq.current) return;
      setProducts((prev) => (pageNo === 1 ? data.products : [...prev, ...data.products]));
      setHasMore(data.hasMore);
      setPage(pageNo);
      setSearchedQuery(q);
    } catch (err: unknown) {
      if (seq !== requestSeq.current) return;
      setError(axios.isAxiosError(err) ? err.response?.data?.error || 'החיפוש נכשל' : 'החיפוש נכשל');
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  };

  const handleQueryChange = (value: string) => {
    setQuery(value);
    if (value.trim().length < MIN_QUERY_LENGTH) {
      // Too short to search: drop any results and ignore searches still in flight.
      requestSeq.current++;
      setProducts([]);
      setHasMore(false);
      setSearchedQuery('');
      setLoading(false);
      setError('');
    }
  };

  // Search once the parent pauses typing.
  useEffect(() => {
    const q = query.trim();
    if (q.length < MIN_QUERY_LENGTH) return;
    const timer = setTimeout(() => runSearch(q, 1), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const choose = (product: StoreProduct) => {
    onSelect(product);
    closeLayersAbove(0);
  };

  const trimmed = query.trim();
  const showSkeleton = loading && products.length === 0;

  return createPortal(
    <div
      className={`fixed inset-0 z-50 bg-slate-950 overflow-y-auto overscroll-contain ${open ? '' : 'hidden'}`}
      role="dialog"
      aria-modal="true"
      aria-label="בחירת מוצר מהחנות"
    >
      {/* כותרת + חיפוש — נשארים למעלה בזמן הגלילה */}
      <div className="sticky top-0 z-10 bg-slate-950/95 backdrop-blur border-b border-slate-800">
        <div className="max-w-5xl mx-auto px-4 pt-3 pb-3 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => closeLayersAbove(0)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition-all"
            >
              → חזרה לתגמול
            </button>
            <h2 className="text-white text-base font-black">🛒 בחירת מוצר</h2>
          </div>

          <div className="flex gap-2 items-start p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-200 text-xs leading-relaxed">
            <span className="text-base leading-none">💡</span>
            <p>
              <strong>טיפ קטן:</strong> כדאי לחפש באנגלית — כך תמצאו הרבה יותר מוצרים, והתוצאות יהיו מדויקות יותר. לדוגמה:{' '}
              <span dir="ltr" className="font-bold">lego</span>, <span dir="ltr" className="font-bold">soccer ball</span>,{' '}
              <span dir="ltr" className="font-bold">headphones</span>
            </p>
          </div>

          <input
            ref={inputRef}
            type="search"
            dir="auto"
            enterKeyHint="search"
            value={query}
            onChange={(e) => handleQueryChange(e.target.value)}
            placeholder="🔍 חפשו באנגלית לתוצאות הטובות ביותר, למשל: lego"
            className="w-full px-4 py-3 rounded-xl bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-base"
          />
        </div>
      </div>

      <div className="max-w-5xl mx-auto px-3 py-4 flex flex-col gap-4">
        {error && <div className="text-center py-3 bg-rose-500/10 rounded-xl text-rose-300 text-sm">{error}</div>}

        {!trimmed && !error && (
          <div className="text-center py-12 text-slate-500 text-sm leading-relaxed">
            <div className="text-5xl mb-3">🎁</div>
            מה הילדים חולמים לקבל?
            <br />
            הקלידו שם של מוצר כדי להתחיל
          </div>
        )}

        {!loading && !error && searchedQuery && searchedQuery === trimmed && products.length === 0 && (
          <div className="text-center py-10 bg-slate-800/40 rounded-2xl text-slate-400 text-sm leading-relaxed">
            לא נמצאו מוצרים 🔍
            <br />
            נסו מילים אחרות — חיפוש באנגלית מוצא בדרך כלל הרבה יותר תוצאות.
          </div>
        )}

        {(showSkeleton || products.length > 0) && (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
            {showSkeleton
              ? Array.from({ length: 6 }, (_, i) => (
                  <div key={i} className="rounded-2xl bg-slate-800/60 animate-pulse">
                    <div className="aspect-square rounded-t-2xl bg-slate-700/40" />
                    <div className="p-3 flex flex-col gap-2">
                      <div className="h-3 rounded bg-slate-700/50" />
                      <div className="h-3 w-2/3 rounded bg-slate-700/50" />
                      <div className="h-4 w-1/3 rounded bg-slate-700/60" />
                    </div>
                  </div>
                ))
              : products.map((product) => (
                  <ProductCard key={product.productId} product={product} onOpen={() => setViewing(product)} />
                ))}
          </div>
        )}

        {hasMore && products.length > 0 && (
          <button
            type="button"
            onClick={() => runSearch(searchedQuery, page + 1)}
            disabled={loading}
            className="w-full py-3 rounded-2xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm font-bold transition-all disabled:opacity-50"
          >
            {loading ? 'טוען...' : 'הצג עוד מוצרים'}
          </button>
        )}
      </div>

      {viewing && <ProductDetails key={viewing.productId} product={viewing} onChoose={() => choose(viewing)} />}
    </div>,
    document.body,
  );
}

function ProductStats({ product, large }: { product: StoreProduct; large?: boolean }): React.ReactNode {
  if (!product.positiveRatingPercent && !product.soldCount) return null;
  return (
    <div className={`flex flex-wrap items-center gap-x-2.5 gap-y-1 text-slate-400 ${large ? 'text-sm' : 'text-[11px]'}`}>
      {product.positiveRatingPercent ? (
        <span>
          ⭐ <span className="text-amber-300 font-bold">{product.positiveRatingPercent}%</span>
          {large && ' דירוגים חיוביים'}
        </span>
      ) : null}
      {product.soldCount ? (
        <span>🔥 {formatSoldCount(product.soldCount)} נמכרו</span>
      ) : null}
    </div>
  );
}

function ProductCard({ product, onOpen }: { product: StoreProduct; onOpen: () => void }): React.ReactNode {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex flex-col text-right rounded-2xl bg-slate-800/80 hover:bg-slate-800 ring-1 ring-slate-700/70 hover:ring-indigo-400 overflow-hidden transition-all active:scale-[0.98]"
    >
      <div className="relative w-full aspect-square bg-white">
        <img src={product.imageUrl} alt="" loading="lazy" className="w-full h-full object-cover" />
        {product.discountPercent ? (
          <span className="absolute top-2 right-2 px-2 py-0.5 rounded-full bg-rose-500 text-white text-[11px] font-black shadow" dir="ltr">
            -{product.discountPercent}%
          </span>
        ) : null}
      </div>
      <div className="p-3 flex flex-col gap-1.5 flex-1">
        <span className="text-white text-[13px] leading-snug line-clamp-2">{product.title}</span>
        <span className="flex items-baseline gap-2 mt-auto">
          <span className="text-emerald-400 text-lg font-black">{formatProductPrice(product.price, product.currency)}</span>
          {product.originalPrice && (
            <span className="text-slate-500 text-xs line-through">
              {formatProductPrice(product.originalPrice, product.currency)}
            </span>
          )}
        </span>
        <ProductStats product={product} />
      </div>
    </button>
  );
}

function ProductDetails({ product, onChoose }: { product: StoreProduct; onChoose: () => void }): React.ReactNode {
  const images = product.images.length > 0 ? product.images : [product.imageUrl];
  const [imageIndex, setImageIndex] = useState(0);

  const handleGalleryScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    // RTL scroll positions are negative in most browsers; the magnitude is what counts.
    setImageIndex(Math.round(Math.abs(el.scrollLeft) / el.clientWidth));
  };

  return (
    <div className="fixed inset-0 z-20 bg-slate-950 overflow-y-auto overscroll-contain animate-fade-in">
      <div className="sticky top-0 z-10 bg-slate-950/95 backdrop-blur border-b border-slate-800">
        <div className="max-w-2xl mx-auto px-4 py-3">
          <button
            type="button"
            onClick={() => closeLayersAbove(1)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition-all"
          >
            → חזרה לתוצאות
          </button>
        </div>
      </div>

      <div className="max-w-2xl mx-auto pb-28">
        {/* גלריית תמונות — החלקה הצידה */}
        <div className="relative bg-white">
          <div
            className="flex overflow-x-auto snap-x snap-mandatory [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            onScroll={handleGalleryScroll}
          >
            {images.map((url) => (
              <img key={url} src={url} alt="" className="w-full shrink-0 aspect-square object-contain snap-center" />
            ))}
          </div>
          {product.discountPercent ? (
            <span className="absolute top-3 right-3 px-2.5 py-1 rounded-full bg-rose-500 text-white text-sm font-black shadow" dir="ltr">
              -{product.discountPercent}%
            </span>
          ) : null}
          {images.length > 1 && (
            <div className="absolute bottom-3 inset-x-0 flex justify-center gap-1.5">
              {images.map((url, i) => (
                <span
                  key={url}
                  className={`h-1.5 rounded-full transition-all ${i === imageIndex ? 'w-4 bg-indigo-500' : 'w-1.5 bg-slate-400/70'}`}
                />
              ))}
            </div>
          )}
        </div>

        <div className="px-4 pt-4 flex flex-col gap-4">
          <div className="flex items-baseline gap-3">
            <span className="text-emerald-400 text-3xl font-black">{formatProductPrice(product.price, product.currency)}</span>
            {product.originalPrice && (
              <span className="text-slate-500 text-base line-through">
                {formatProductPrice(product.originalPrice, product.currency)}
              </span>
            )}
          </div>

          <h3 className="text-white text-base leading-relaxed">{product.title}</h3>

          <ProductStats product={product} large />

          <p className="text-slate-500 text-xs leading-relaxed">
            המחיר עשוי להשתנות עד הרכישה. אחרי שהילדים יחסכו מספיק מטבעות, תקבלו כפתור רכישה ישירות מכרטיס התגמול.
          </p>
        </div>
      </div>

      {/* כפתור בחירה — תמיד בתחתית המסך */}
      <div className="fixed bottom-0 inset-x-0 bg-slate-950/95 backdrop-blur border-t border-slate-800 px-4 py-3">
        <div className="max-w-2xl mx-auto">
          <button
            type="button"
            onClick={onChoose}
            className="w-full py-3.5 rounded-full bg-gradient-to-r from-violet-500 to-indigo-500 text-white text-base font-black shadow-lg hover:from-violet-600 hover:to-indigo-600 transition-all"
          >
            ✅ בחירת המוצר כתגמול
          </button>
        </div>
      </div>
    </div>
  );
}
