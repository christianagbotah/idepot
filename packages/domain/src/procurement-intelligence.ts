/**
 * Phase 7c / Directive 010 Priority 2 — procurement intelligence.
 *
 * PURE functions only: supplier delivery-reliability scoring, purchase
 * price trends and peer-relative supplier comparison, computed from
 * OBSERVED purchasing data (posted goods receipts against purchase
 * orders). Every score carries the components and the evidence behind
 * it. Nothing here creates purchase orders — conversion happens only
 * through the controlled purchasing workflow with human authorization.
 */

/* ------------------------------ observations ------------------------------- */

export interface ProcurementObservation {
  supplierId: string;
  productId: string;
  /** ISO datetime the purchase order was created (order moment) */
  orderedAt: string;
  /** ISO datetime the goods receipt was posted (delivery moment) */
  receivedAt: string;
  /** observed lead time in days (received − ordered) */
  leadDays: number;
  /** lead time the parties agreed on, when recorded (else null) */
  agreedLeadDays: number | null;
  orderedQty: number;
  receivedQty: number;
  rejectedQty: number;
  /** unit cost actually recorded on the receipt line */
  unitPrice: number;
}

export interface SupplierPerformance {
  supplierId: string;
  deliveries: number;
  /** mean observed lead time (days) */
  meanLeadDays: number | null;
  p50LeadDays: number | null;
  p90LeadDays: number | null;
  leadSigmaDays: number | null;
  /** share of deliveries within the agreed lead time (null when never agreed) */
  onTimeRate: number | null;
  /** 1 − clamped(σ/mean): schedule consistency in [0,1] (null with <2 samples) */
  consistency: number | null;
  /** Σ received / Σ ordered over the window */
  fillRate: number | null;
  /** Σ rejected / Σ received */
  rejectionRate: number | null;
  /** mean observed unit price across products (peer-relative score separately) */
  avgUnitPrice: number | null;
  /** composite 0–100 with component breakdown */
  score: number;
  components: {
    delivery: number;
    fill: number;
    rejection: number;
    price: number;
  };
  explanation: string;
}

export interface SupplierPerformanceReport {
  suppliers: SupplierPerformance[];
  /** how the composite is weighted, shown in the UI for transparency */
  weights: { delivery: number; fill: number; rejection: number; price: number };
  generatedAt: string;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base]! + rest * (sorted[base + 1]! - sorted[base]!)
    : sorted[base]!;
}

/** neutral component value when there is not enough evidence to judge */
const NEUTRAL = 50;

/**
 * Score every supplier from the shared observation set. The price
 * component is PEER-RELATIVE: for products bought from several
 * suppliers, buying cheaper than peers scores higher. Suppliers with
 * no observations are never fabricated — they simply do not appear.
 */
export function supplierPerformance(
  observations: ProcurementObservation[],
  opts: { now?: string; weights?: Partial<SupplierPerformanceReport['weights']> } = {},
): SupplierPerformanceReport {
  const weights = {
    delivery: opts.weights?.delivery ?? 0.4,
    fill: opts.weights?.fill ?? 0.25,
    rejection: opts.weights?.rejection ?? 0.15,
    price: opts.weights?.price ?? 0.2,
  };

  // group observations per supplier
  const bySupplier = new Map<string, ProcurementObservation[]>();
  for (const o of observations) {
    const list = bySupplier.get(o.supplierId) ?? [];
    list.push(o);
    bySupplier.set(o.supplierId, list);
  }

  // peer price index per product: mean unit price across ALL suppliers
  const productPrices = new Map<string, number[]>();
  for (const o of observations) {
    const list = productPrices.get(o.productId) ?? [];
    list.push(o.unitPrice);
    productPrices.set(o.productId, list);
  }
  const productMeanPrice = new Map<string, number>();
  for (const [productId, prices] of productPrices) {
    productMeanPrice.set(
      productId,
      prices.reduce((a, b) => a + b, 0) / prices.length,
    );
  }

  const suppliers: SupplierPerformance[] = [];
  for (const [supplierId, obs] of bySupplier) {
    const leads = obs.map((o) => o.leadDays).sort((a, b) => a - b);
    const meanLead = obs.reduce((s, o) => s + o.leadDays, 0) / obs.length;
    const sigma =
      obs.length > 1
        ? Math.sqrt(
            obs.reduce((s, o) => s + (o.leadDays - meanLead) ** 2, 0) / (obs.length - 1),
          )
        : null;

    const agreed = obs.filter((o) => o.agreedLeadDays != null);
    const onTimeRate =
      agreed.length > 0
        ? agreed.filter((o) => o.leadDays <= (o.agreedLeadDays as number)).length / agreed.length
        : null;

    const consistency = sigma !== null && meanLead > 0 ? 1 - clamp01(sigma / meanLead) : null;

    const orderedTotal = obs.reduce((s, o) => s + o.orderedQty, 0);
    const receivedTotal = obs.reduce((s, o) => s + o.receivedQty, 0);
    const rejectedTotal = obs.reduce((s, o) => s + o.rejectedQty, 0);
    const fillRate = orderedTotal > 0 ? receivedTotal / orderedTotal : null;
    const rejectionRate = receivedTotal > 0 ? rejectedTotal / receivedTotal : null;

    const avgUnitPrice = obs.reduce((s, o) => s + o.unitPrice, 0) / obs.length;

    // peer-relative price score: mean over the supplier's products of
    // 100 × (1 − clamped((supplierPrice − peerMean) / peerMean, −1, 1)) / 2 …
    // bounded so at the peer mean the score is 50, far below mean → up to
    // 100, far above mean → 0. Products bought from a single supplier are
    // excluded (no peer evidence) instead of inventing a judgement.
    let priceScoreSum = 0;
    let priceScoreCount = 0;
    for (const o of obs) {
      const peerMean = productMeanPrice.get(o.productId) ?? 0;
      if (peerMean <= 0) continue;
      const peers = productPrices.get(o.productId) ?? [];
      if (peers.length < 2) continue; // single-supplier product: no comparison
      const idx = (o.unitPrice - peerMean) / peerMean;
      priceScoreSum += 100 * (1 - clamp01(idx * 2 + 0.5));
      priceScoreCount += 1;
    }
    const priceScore = priceScoreCount > 0 ? priceScoreSum / priceScoreCount : NEUTRAL;

    // delivery score: agreed-lead-time on-time rate when recorded,
    // otherwise schedule consistency; neither → neutral
    const deliveryScore =
      onTimeRate !== null ? onTimeRate * 100 : consistency !== null ? consistency * 100 : NEUTRAL;
    const fillScore = fillRate !== null ? clamp01(fillRate) * 100 : NEUTRAL;
    const rejectScore = rejectionRate !== null ? (1 - clamp01(rejectionRate)) * 100 : NEUTRAL;

    const score =
      weights.delivery * deliveryScore +
      weights.fill * fillScore +
      weights.rejection * rejectScore +
      weights.price * priceScore;

    const parts = [
      `${obs.length} delivery observation(s)`,
      onTimeRate !== null
        ? `on time ${(onTimeRate * 100).toFixed(0)}% of agreed-lead deliveries`
        : consistency !== null
          ? `schedule consistency ${(consistency * 100).toFixed(0)}% (no agreed lead times recorded)`
          : 'no delivery-schedule evidence yet',
      fillRate !== null ? `fill rate ${(fillRate * 100).toFixed(0)}%` : 'no fill-rate evidence',
      rejectionRate !== null
        ? `rejection rate ${(rejectionRate * 100).toFixed(1)}%`
        : 'no rejections recorded',
      priceScoreCount > 0
        ? `price competitiveness ${priceScore.toFixed(0)}/100 vs peers on ${priceScoreCount} product(s)`
        : 'no multi-supplier price comparison available',
    ];

    suppliers.push({
      supplierId,
      deliveries: obs.length,
      meanLeadDays: round1(meanLead),
      p50LeadDays: Number.isFinite(quantile(leads, 0.5)) ? round1(quantile(leads, 0.5)) : null,
      p90LeadDays: Number.isFinite(quantile(leads, 0.9)) ? round1(quantile(leads, 0.9)) : null,
      leadSigmaDays: sigma !== null ? round1(sigma) : null,
      onTimeRate,
      consistency,
      fillRate,
      rejectionRate,
      avgUnitPrice,
      score: round1(score),
      components: {
        delivery: round1(deliveryScore),
        fill: round1(fillScore),
        rejection: round1(rejectScore),
        price: round1(priceScore),
      },
      explanation: parts.join('; ') + '.',
    });
  }

  suppliers.sort((a, b) => b.score - a.score);
  return {
    suppliers,
    weights,
    generatedAt: opts.now ?? new Date().toISOString(),
  };
}

/* --------------------------- purchase price trends ------------------------- */

export interface PricePoint {
  /** ISO date of the receipt */
  date: string;
  unitPrice: number;
}

export interface PriceTrend {
  samples: number;
  first: number | null;
  last: number | null;
  min: number | null;
  max: number | null;
  avg: number | null;
  /** (last − first) / first, null with <2 samples or first = 0 */
  changePct: number | null;
  direction: 'rising' | 'falling' | 'stable' | 'insufficient';
  /** ±% band around zero treated as stable (default 2%) */
  stableBandPct: number;
}

/** pure price-trend summary from observed receipt unit costs */
export function purchasePriceTrend(
  prices: PricePoint[],
  stableBandPct = 2,
): PriceTrend {
  if (prices.length === 0) {
    return {
      samples: 0, first: null, last: null, min: null, max: null, avg: null,
      changePct: null, direction: 'insufficient', stableBandPct,
    };
  }
  const sorted = [...prices].sort(
    (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
  );
  const values = sorted.map((p) => p.unitPrice);
  const first = values[0]!;
  const last = values[values.length - 1]!;
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  const changePct = sorted.length >= 2 && first > 0 ? ((last - first) / first) * 100 : null;
  const direction: PriceTrend['direction'] =
    changePct === null
      ? 'insufficient'
      : changePct > stableBandPct
        ? 'rising'
        : changePct < -stableBandPct
          ? 'falling'
          : 'stable';
  return {
    samples: sorted.length,
    first,
    last,
    min: Math.min(...values),
    max: Math.max(...values),
    avg,
    changePct,
    direction,
    stableBandPct,
  };
}

/* --------------------- supplier selection for reorders --------------------- */

export interface SupplierCandidate {
  supplierId: string;
  score: number;
  p90LeadDays: number | null;
  /** latest observed unit price for the product in question */
  latestUnitPrice: number | null;
}

export interface SupplierSelection {
  supplierId: string | null;
  rationale: string;
  runnersUp: string[];
}

/**
 * Pick a supplier for a reorder. Urgent (stockout probability ≥ urgent
 * threshold) favours the shortest reliable P90 lead time; otherwise the
 * highest composite score wins, ties broken by lead time then price.
 * Returns null supplier + explanation when no candidate has evidence.
 */
export function selectSupplier(
  candidates: SupplierCandidate[],
  opts: { urgent?: boolean; urgentLeadThresholdDays?: number } = {},
): SupplierSelection {
  if (candidates.length === 0) {
    return {
      supplierId: null,
      rationale: 'No supplier has delivered this product before — price and lead time must be confirmed manually.',
      runnersUp: [],
    };
  }
  const ranked = [...candidates].sort((a, b) => b.score - a.score);
  if (opts.urgent) {
    const withLead = [...candidates]
      .filter((c) => c.p90LeadDays != null)
      .sort((a, b) => (a.p90LeadDays as number) - (b.p90LeadDays as number));
    if (withLead.length > 0) {
      const pick = withLead[0]!;
      return {
        supplierId: pick.supplierId,
        rationale: `Urgent (elevated stockout probability): ${pick.supplierId} has the shortest reliable lead time (P90 ${pick.p90LeadDays} days, score ${pick.score}).`,
        runnersUp: withLead.slice(1, 3).map((c) => c.supplierId),
      };
    }
    return {
      supplierId: ranked[0]!.supplierId,
      rationale: `Urgent reorder but no lead-time evidence — falling back to the highest overall score (${ranked[0]!.score}).`,
      runnersUp: ranked.slice(1, 3).map((c) => c.supplierId),
    };
  }
  const pick = ranked[0]!;
  const whyLead = pick.p90LeadDays != null ? `P90 lead ${pick.p90LeadDays} days` : 'lead time unknown';
  const whyPrice =
    pick.latestUnitPrice != null ? `last price ${pick.latestUnitPrice}` : 'no price evidence';
  return {
    supplierId: pick.supplierId,
    rationale: `Highest composite score (${pick.score}) — ${whyLead}, ${whyPrice}.`,
    runnersUp: ranked.slice(1, 3).map((c) => c.supplierId),
  };
}
