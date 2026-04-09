import { ProductEngineType, removeDecimals } from '@nadohq/client';

import type { NadoContext } from '../context.js';
import {
  renderOrderbook,
  type OrderbookIncrements,
  type OrderbookLevel,
} from '../output/orderbook.js';
import { ToolExecutionError, formatError } from '../utils/errors.js';
import { fmtProductIds } from '../utils/formatting.js';
import { resolveMarketData } from '../utils/orderBuilder.js';
import { getMarkets } from '../utils/resolveMarket.js';
import { subscribeBookDepth } from '../ws/subscribe.js';
import type { CommandResult } from './types.js';

// ---------------------------------------------------------------------------
// get_all_markets
// ---------------------------------------------------------------------------

type MarketListKind = 'perp' | 'spot';

function resolveMarketListLabels(
  productId: number,
  kind: MarketListKind,
  meta: { marketName: string; symbol: string } | undefined,
  engineSymbol: string | undefined,
): { name: string; symbol: string } {
  const metaSym = meta?.symbol?.trim();
  const metaName = meta?.marketName?.trim();
  const engSym = engineSymbol?.trim();

  const symbol = metaSym || engSym || '-';
  const name = metaName || metaSym || engSym || `${kind} ${productId}`;
  return { name, symbol };
}

/**
 * Normalizes engine `getSymbols` payloads: some responses use a Record map,
 * others may expose an array — avoids `symbols.map is not a function`.
 */
function engineSymbolMapFromResponse(symbolsRaw: unknown): Map<number, string> {
  const map = new Map<number, string>();
  try {
    const entries: unknown[] = Array.isArray(symbolsRaw)
      ? symbolsRaw
      : symbolsRaw && typeof symbolsRaw === 'object'
        ? Object.values(symbolsRaw as Record<string, unknown>)
        : [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as { productId?: unknown; symbol?: unknown };
      const productId = e.productId;
      const sym = typeof e.symbol === 'string' ? e.symbol.trim() : '';
      if (typeof productId === 'number' && sym) {
        map.set(productId, sym);
      }
    }
  } catch {
    // ignore malformed payloads
  }
  return map;
}

export async function getAllMarkets(ctx: NadoContext): Promise<CommandResult> {
  try {
    const [marketsRes, metaRes, symsRes] = await Promise.allSettled([
      ctx.client.market.getAllMarkets(),
      getMarkets(ctx.dataEnv, ctx.chainEnv),
      ctx.client.context.engineClient.getSymbols({}),
    ]);

    if (marketsRes.status === 'rejected') {
      throw marketsRes.reason;
    }
    const data = [...marketsRes.value].sort(
      (a, b) => a.productId - b.productId,
    );

    const metadata = metaRes.status === 'fulfilled' ? metaRes.value : [];
    if (metaRes.status === 'rejected') {
      console.warn(
        `[nado] Product metadata unavailable: ${formatError(metaRes.reason)}. Name/Symbol may be incomplete.`,
      );
    }

    const engineById =
      symsRes.status === 'fulfilled'
        ? engineSymbolMapFromResponse(symsRes.value.symbols)
        : new Map<number, string>();
    if (symsRes.status === 'rejected') {
      console.warn(
        `[nado] Engine symbols unavailable: ${formatError(symsRes.reason)}. Symbol column may rely on metadata only.`,
      );
    }

    const metaById = new Map(metadata.map((m) => [m.productId, m]));

    return {
      data,
      headers: [
        'ID',
        'Name',
        'Symbol',
        'Type',
        'Price Increment',
        'Size Increment',
      ],
      rows: data.map((m) => {
        const kind: MarketListKind =
          m.type === ProductEngineType.PERP ? 'perp' : 'spot';
        const { name, symbol } = resolveMarketListLabels(
          m.productId,
          kind,
          metaById.get(m.productId),
          engineById.get(m.productId),
        );
        return [
          String(m.productId),
          name,
          symbol,
          kind,
          m.priceIncrement.toFixed(),
          m.sizeIncrement.toFixed(),
        ];
      }),
    };
  } catch (err) {
    throw new ToolExecutionError(
      'get_all_markets',
      'Failed to fetch markets. The engine may be temporarily unavailable.',
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// get_market_price
// ---------------------------------------------------------------------------

export interface GetMarketPriceArgs {
  productId: number;
}

export async function getMarketPrice(
  ctx: NadoContext,
  args: GetMarketPriceArgs,
): Promise<CommandResult> {
  try {
    const data = await ctx.client.market.getLatestMarketPrice({
      productId: args.productId,
    });
    return {
      data,
      headers: ['Product', 'Bid', 'Ask'],
      rows: [
        [
          String(args.productId),
          data.bid?.toFixed() ?? '-',
          data.ask?.toFixed() ?? '-',
        ],
      ],
    };
  } catch (err) {
    throw new ToolExecutionError(
      'get_market_price',
      `Failed to fetch price for product ${args.productId}. Use get_all_markets to list valid product IDs.`,
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// get_market_prices
// ---------------------------------------------------------------------------

export interface GetMarketPricesArgs {
  productIds: number[];
}

export async function getMarketPrices(
  ctx: NadoContext,
  args: GetMarketPricesArgs,
): Promise<CommandResult> {
  try {
    const data = await ctx.client.market.getLatestMarketPrices({
      productIds: args.productIds,
    });
    return { data };
  } catch (err) {
    throw new ToolExecutionError(
      'get_market_prices',
      `Failed to fetch prices for products ${fmtProductIds(args.productIds)}. Use get_all_markets to list valid product IDs.`,
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// get_market_liquidity (orderbook)
// ---------------------------------------------------------------------------

export interface GetMarketLiquidityArgs {
  productId: number;
  depth: number;
}

export async function getMarketLiquidity(
  ctx: NadoContext,
  args: GetMarketLiquidityArgs,
): Promise<CommandResult> {
  try {
    const data = await ctx.client.market.getMarketLiquidity({
      productId: args.productId,
      depth: args.depth,
    });
    return { data };
  } catch (err) {
    throw new ToolExecutionError(
      'get_market_liquidity',
      `Failed to fetch liquidity for product ${args.productId}.`,
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// get_candlesticks
// ---------------------------------------------------------------------------

export interface GetCandlesticksArgs {
  productId: number;
  period: number;
  limit: number;
  maxTimeInclusive?: number;
}

export async function getCandlesticks(
  ctx: NadoContext,
  args: GetCandlesticksArgs,
): Promise<CommandResult> {
  try {
    const data = await ctx.client.market.getCandlesticks({
      productId: args.productId,
      period: args.period,
      limit: args.limit,
      maxTimeInclusive: args.maxTimeInclusive,
    });
    return { data };
  } catch (err) {
    throw new ToolExecutionError(
      'get_candlesticks',
      `Failed to fetch candlesticks for product ${args.productId}.`,
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// get_funding_rate
// ---------------------------------------------------------------------------

export interface GetFundingRateArgs {
  productId: number;
}

export async function getFundingRate(
  ctx: NadoContext,
  args: GetFundingRateArgs,
): Promise<CommandResult> {
  try {
    const data = await ctx.client.market.getFundingRate({
      productId: args.productId,
    });
    return { data };
  } catch (err) {
    throw new ToolExecutionError(
      'get_funding_rate',
      `Failed to fetch funding rate for product ${args.productId}. Ensure this is a perp product ID.`,
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// get_open_orders
// ---------------------------------------------------------------------------

export interface GetOpenOrdersArgs {
  subaccountOwner: string;
  subaccountName: string;
  productIds: number[];
}

export async function getOpenOrders(
  ctx: NadoContext,
  args: GetOpenOrdersArgs,
): Promise<CommandResult> {
  try {
    const data = await ctx.client.market.getOpenSubaccountMultiProductOrders({
      subaccountOwner: args.subaccountOwner,
      subaccountName: args.subaccountName,
      productIds: args.productIds,
    });
    return { data };
  } catch (err) {
    throw new ToolExecutionError(
      'get_open_orders',
      `Failed to fetch open orders for ${args.subaccountOwner}/${args.subaccountName}. Use get_all_markets to list valid product IDs.`,
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// get_tickers
// ---------------------------------------------------------------------------

export interface GetTickersArgs {
  market?: 'spot' | 'perp';
}

export async function getTickers(
  ctx: NadoContext,
  args: GetTickersArgs,
): Promise<CommandResult> {
  try {
    const data = await ctx.client.context.indexerClient.getV2Tickers({
      market: args.market,
    });
    return { data };
  } catch (err) {
    throw new ToolExecutionError(
      'get_tickers',
      'Failed to fetch tickers.',
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// watch_orderbook (real-time via WebSocket)
// ---------------------------------------------------------------------------

export interface WatchOrderbookArgs {
  productId: number;
  depth: number;
  marketName: string;
}

function parseWsLevel(priceX18: string, liquidity: string): OrderbookLevel {
  return {
    price: removeDecimals(priceX18).toNumber(),
    size: removeDecimals(liquidity).toNumber(),
  };
}

/**
 * Merge WebSocket delta updates into the existing level array.
 * Levels with zero size are removals. New price levels are inserted.
 */
function mergeBookLevels(
  existing: OrderbookLevel[],
  updates: OrderbookLevel[],
  descending: boolean,
  maxLevels?: number,
): OrderbookLevel[] {
  const byPrice = new Map(existing.map((l) => [l.price, l]));

  for (const update of updates) {
    if (update.size <= 0) {
      byPrice.delete(update.price);
    } else {
      byPrice.set(update.price, update);
    }
  }

  const result = Array.from(byPrice.values());
  result.sort((a, b) => (descending ? b.price - a.price : a.price - b.price));
  if (maxLevels != null && result.length > maxLevels) {
    result.length = maxLevels;
  }
  return result;
}

/**
 * Opens a WebSocket subscription to the book_depth stream and renders the
 * orderbook in the terminal on every update. Returns a Promise that resolves
 * when the user presses Ctrl+C.
 */
export async function watchOrderbook(
  ctx: NadoContext,
  args: WatchOrderbookArgs,
): Promise<void> {
  const [initialData, marketData] = await Promise.all([
    ctx.client.market.getMarketLiquidity({
      productId: args.productId,
      depth: args.depth,
    }),
    resolveMarketData(ctx.client, args.productId),
  ]);

  const increments: OrderbookIncrements = {
    priceIncrement: marketData.priceIncrement.toNumber(),
    sizeIncrement: marketData.sizeIncrement.toNumber(),
  };

  let latestBids: OrderbookLevel[] = initialData.bids.map((b) => ({
    price: b.price.toNumber(),
    size: removeDecimals(b.liquidity).toNumber(),
  }));
  let latestAsks: OrderbookLevel[] = initialData.asks.map((a) => ({
    price: a.price.toNumber(),
    size: removeDecimals(a.liquidity).toNumber(),
  }));
  function draw() {
    const output = renderOrderbook(
      args.marketName,
      {
        bids: latestBids,
        asks: latestAsks,
      },
      increments,
    );
    process.stdout.write('\x1B[2J\x1B[H');
    process.stdout.write(output + '\n');
  }

  draw();

  const handle = subscribeBookDepth(
    ctx.client,
    ctx.chainEnv,
    args.productId,
    (event) => {
      const bidUpdates = (event.bids as [string, string][]).map(([p, l]) =>
        parseWsLevel(p, l),
      );
      const askUpdates = (event.asks as [string, string][]).map(([p, l]) =>
        parseWsLevel(p, l),
      );
      latestBids = mergeBookLevels(latestBids, bidUpdates, true, args.depth);
      latestAsks = mergeBookLevels(latestAsks, askUpdates, false, args.depth);
      draw();
    },
  );

  return new Promise<void>((resolve) => {
    const onExit = () => {
      process.removeListener('SIGINT', onExit);
      process.removeListener('SIGTERM', onExit);
      handle.close();
      resolve();
    };
    process.on('SIGINT', onExit);
    process.on('SIGTERM', onExit);
  });
}
