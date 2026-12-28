import { Flash, type SearchParams } from '@/components/Flash';
import { PricingCards } from '@/components/PricingCards';
import { LegalLinks } from '@/components/SiteChrome';
import { requireAuth } from '@/lib/auth/current';
import { billingConfigured, billingPortalUrl } from '@/lib/billing/creem';
import { duplicateSubscriptions } from '@/lib/billing/entitlement';
import { confirmPendingUpgrade, hasLiveSubscription } from '@/lib/billing/webhook';
import { getDb } from '@/lib/db';
import { BUSINESS } from '@/lib/i18n/legal';
import { getI18n } from '@/lib/i18n/server';
import { effectivePlan, paidPlan } from '@/lib/plans';

export default async function BillingPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requireAuth();
  const params = await searchParams;
  // An upgrade that Creem has not shown yet is looked up again when its owner opens this page.
  const { workspace, pendingPlan } = await confirmPendingUpgrade(getDb(), ctx.workspace);
  const { d } = await getI18n();
  const t = d.billing;
  const plan = effectivePlan(workspace);
  const configured = billingConfigured();
  const portal = billingPortalUrl();
  // A cancelled plan whose paid period has run out is, in effect, expired.
  const status = plan === 'free' && workspace.plan !== 'free' ? 'expired' : workspace.plan_status;
  const duplicates = duplicateSubscriptions(getDb(), workspace);

  return (
    <div className="stack">
      <header className="page-head">
        <h1>{t.title}</h1>
        <p className="muted">{t.subtitle}</p>
      </header>
      <Flash d={d} params={params} />

      <section className="card">
        <p style={{ margin: 0 }}>
          {t.currentPlan}: <strong data-testid="current-plan">{d.pricing[plan].name}</strong> · {t.status}: {t.statuses[status] ?? status}
          {plan !== 'free' && workspace.plan_expires_at && (status === 'canceling' || status === 'canceled') ? ` · ${t.accessUntil} ${new Date(workspace.plan_expires_at).toISOString().slice(0, 10)}` : ''}
        </p>
      </section>

      {pendingPlan && (
        <section className="card notice" data-testid="pending-upgrade">
          <h2>{t.pendingTitle}</h2>
          <p>
            {t.pendingHint.replace('{plan}', d.pricing[pendingPlan].name)} <a href={`mailto:${BUSINESS.email}`}>{BUSINESS.email}</a>
          </p>
        </section>
      )}

      {duplicates.length > 0 && (
        <section className="card notice" data-testid="duplicate-subscriptions">
          <h2>{t.duplicateTitle}</h2>
          <p>
            {t.duplicateHint} <a href={`mailto:${BUSINESS.email}`}>{BUSINESS.email}</a>
          </p>
          <ul>
            {duplicates.map((s) => (
              <li key={s.id}>
                {d.pricing[s.plan!].name} · <code>{s.id}</code>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!configured && <p className="notice">{t.notConfigured}</p>}
      <PricingCards d={d} current={plan} canCheckout={configured && !pendingPlan} inPlaceUpgrade={hasLiveSubscription(workspace)} chosen={paidPlan(params.plan)} />

      {portal && (
        <section className="card">
          <h2>{t.manage}</h2>
          <p className="muted">{t.manageHint}</p>
          <a href={portal} className="btn btn-ghost" target="_blank" rel="noopener noreferrer" data-testid="billing-portal">
            {t.manage}
          </a>
        </section>
      )}

      <p className="small muted" data-testid="billing-help">
        {t.help} <a href={`mailto:${BUSINESS.email}`}>{BUSINESS.email}</a>
      </p>

      <p className="small muted row" data-testid="billing-legal">
        {t.legal} <LegalLinks d={d} />
      </p>
    </div>
  );
}
