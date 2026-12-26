export type Plan = 'free' | 'pro' | 'business';

export interface PlanLimits {
  /** Max quotes that are neither archived nor accepted (drafts and expired quotes count). */
  activeQuotes: number;
  /** Custom logo and brand colour on the client portal and the signed certificate. */
  branding: boolean;
  csvExport: boolean;
  /** Optional add-ons the client can tick or untick before signing. */
  addons: boolean;
  auditExport: boolean;
}

export const PLAN_LIMITS: Record<Plan, PlanLimits> = {
  free: { activeQuotes: 3, branding: false, csvExport: false, addons: false, auditExport: false },
  pro: { activeQuotes: 50, branding: true, csvExport: true, addons: false, auditExport: false },
  business: { activeQuotes: Infinity, branding: true, csvExport: true, addons: true, auditExport: true },
};

export const PLAN_PRICES_USD: Record<Plan, number> = { free: 0, pro: 49, business: 99 };

export function isPlan(v: unknown): v is Plan {
  return v === 'free' || v === 'pro' || v === 'business';
}

export function isPaidPlan(v: unknown): v is 'pro' | 'business' {
  return v === 'pro' || v === 'business';
}

/**
 * The plan a workspace is entitled to right now. A paid plan with a
 * `plan_expires_at` in the past (cancelled subscription whose paid period
 * ended) silently falls back to Free without needing another webhook.
 */
export function effectivePlan(ws: { plan: Plan; plan_expires_at: number | null }, now: number = Date.now()): Plan {
  if (ws.plan !== 'free' && ws.plan_expires_at !== null && now >= ws.plan_expires_at) return 'free';
  return ws.plan;
}

export function limitsFor(ws: { plan: Plan; plan_expires_at: number | null }, now: number = Date.now()): PlanLimits {
  return PLAN_LIMITS[effectivePlan(ws, now)];
}
