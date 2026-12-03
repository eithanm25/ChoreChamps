import React, { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import api from '../services/api';
import { formatProductPrice, type StoreProduct } from '../types/reward';

interface StoreProductPickerProps {
  selected: StoreProduct | null;
  onSelect: (product: StoreProduct) => void;
  onClear: () => void;
  disabled?: boolean;
}

const SEARCH_DEBOUNCE_MS = 600;
const MIN_QUERY_LENGTH = 2;

/**
 * Parent-only live search of the real product store. Titles, photos and
 * prices are shown exactly as the store returns them; the store itself is
 * never named in the UI.
 */
export default function StoreProductPicker({ selected, onSelect, onClear, disabled }: StoreProductPickerProps): React.ReactNode {
  const [query, setQuery] = useState('');
  const [products, setProducts] = useState<StoreProduct[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [searchedQuery, setSearchedQuery] = useState('');
  /** Ignores responses to searches the parent has already typed past. */
  const requestSeq = useRef(0);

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

  if (selected) {
    return (
      <div className="flex items-center gap-3 p-3 rounded-xl bg-slate-800 ring-1 ring-indigo-500/40">
        <img src={selected.imageUrl} alt="" className="w-14 h-14 rounded-lg object-cover ring-1 ring-slate-700 shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-white text-xs font-bold line-clamp-2 leading-snug">{selected.title}</p>
          <p className="text-emerald-400 text-xs font-black mt-0.5">{formatProductPrice(selected.price, selected.currency)}</p>
        </div>
        <button
          type="button"
          onClick={onClear}
          disabled={disabled}
          className="shrink-0 px-3 py-1.5 rounded-full bg-slate-700 hover:bg-slate-600 text-slate-200 text-[11px] font-bold transition-all"
        >
          🔄 שנה מוצר
        </button>
      </div>
    );
  }

  const trimmed = query.trim();

  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2 items-start p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-200 text-[11px] leading-relaxed">
        <span className="text-base leading-none">💡</span>
        <p>
          <strong>טיפ קטן:</strong> כדאי לחפש באנגלית — כך תמצאו הרבה יותר מוצרים, והתוצאות יהיו מדויקות יותר. לדוגמה:{' '}
          <span dir="ltr" className="font-bold">lego</span>, <span dir="ltr" className="font-bold">soccer ball</span>,{' '}
          <span dir="ltr" className="font-bold">headphones</span>
        </p>
      </div>

      <input
        type="text"
        dir="auto"
        value={query}
        onChange={(e) => handleQueryChange(e.target.value)}
        placeholder="🔍 חפשו באנגלית לתוצאות הטובות ביותר, למשל: lego"
        className="w-full px-4 py-2.5 rounded-lg bg-slate-800 text-white placeholder-slate-500 ring-1 ring-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 text-sm"
        disabled={disabled}
      />

      {error && <div className="text-center py-3 bg-rose-500/10 rounded-xl text-rose-300 text-xs">{error}</div>}

      {loading && products.length === 0 && (
        <div className="text-center py-4 text-slate-400 text-xs animate-pulse">מחפשים מוצרים...</div>
      )}

      {!loading && !error && searchedQuery && searchedQuery === trimmed && products.length === 0 && (
        <div className="text-center py-4 bg-slate-800/40 rounded-xl text-slate-400 text-xs leading-relaxed">
          לא נמצאו מוצרים 🔍
          <br />
          נסו מילים אחרות — חיפוש באנגלית מוצא בדרך כלל הרבה יותר תוצאות.
        </div>
      )}

      {products.length > 0 && (
        <div className="grid grid-cols-2 gap-2 max-h-80 overflow-y-auto pr-1">
          {products.map((product) => (
            <button
              key={product.productId}
              type="button"
              onClick={() => onSelect(product)}
              disabled={disabled}
              className="flex flex-col items-start gap-1.5 p-2 rounded-xl bg-slate-800 hover:bg-slate-700 ring-1 ring-slate-700 hover:ring-indigo-400 transition-all text-right"
            >
              <img
                src={product.imageUrl}
                alt=""
                loading="lazy"
                className="w-full aspect-square rounded-lg object-cover ring-1 ring-slate-700/60"
              />
              <span className="text-white text-[11px] leading-tight line-clamp-2">{product.title}</span>
              <span className="flex items-baseline gap-1.5">
                <span className="text-emerald-400 text-xs font-black">{formatProductPrice(product.price, product.currency)}</span>
                {product.originalPrice && (
                  <span className="text-slate-500 text-[10px] line-through">
                    {formatProductPrice(product.originalPrice, product.currency)}
                  </span>
                )}
              </span>
            </button>
          ))}
          {hasMore && (
            <button
              type="button"
              onClick={() => runSearch(searchedQuery, page + 1)}
              disabled={loading || disabled}
              className="col-span-2 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition-all disabled:opacity-50"
            >
              {loading ? 'טוען...' : 'הצג עוד מוצרים'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
