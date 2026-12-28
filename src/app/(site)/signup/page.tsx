import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { signupAction } from '@/app/actions';
import { Flash, type SearchParams } from '@/components/Flash';
import { SocialLogin } from '@/components/SocialLogin';
import { getAuth } from '@/lib/auth/current';
import { allowSignup } from '@/lib/env';
import { getI18n } from '@/lib/i18n/server';
import { authPath, homePath, paidPlan } from '@/lib/plans';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getI18n()).d.meta.signup };
}

export default async function SignupPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const plan = paidPlan(params.plan);
  if (await getAuth()) redirect(homePath(plan));
  const { d, locale } = await getI18n();
  const a = d.auth;
  return (
    <div className="auth">
      <div className="card">
        <h1>{a.signupTitle}</h1>
        <Flash d={d} params={params} />
        {allowSignup() && <SocialLogin d={d} locale={locale} plan={plan} />}
        {allowSignup() ? (
          <form action={signupAction}>
            {plan && <input type="hidden" name="plan" value={plan} />}
            <div className="field">
              <label htmlFor="name">{a.name}</label>
              <input id="name" name="name" type="text" autoComplete="name" required maxLength={100} placeholder={a.namePlaceholder} />
            </div>
            <div className="field">
              <label htmlFor="workspaceName">{a.workspaceName}</label>
              <input id="workspaceName" name="workspaceName" type="text" autoComplete="organization" required maxLength={100} placeholder={a.workspacePlaceholder} />
            </div>
            <div className="field">
              <label htmlFor="email">{a.email}</label>
              <input id="email" name="email" type="email" autoComplete="email" required maxLength={254} placeholder={a.emailPlaceholder} />
            </div>
            <div className="field">
              <label htmlFor="password">{a.password}</label>
              <input id="password" name="password" type="password" autoComplete="new-password" required minLength={8} maxLength={200} placeholder={a.newPasswordPlaceholder} aria-describedby="pw-hint" />
              <p className="hint" id="pw-hint">
                {a.passwordHint}
              </p>
            </div>
            <button className="btn" style={{ width: '100%' }}>
              {a.signupCta}
            </button>
            <p className="hint" style={{ marginTop: 12 }}>
              {a.agree} <Link href="/terms">{d.footer.terms}</Link> {a.and} <Link href="/privacy">{d.footer.privacy}</Link>.
            </p>
          </form>
        ) : (
          <p className="notice" data-testid="signup-closed">
            {a.signupClosed}
          </p>
        )}
        <p className="small muted" style={{ margin: '16px 0 0' }}>
          {a.haveAccount} <Link href={authPath('/login', plan)}>{d.nav.login}</Link>
        </p>
      </div>
    </div>
  );
}
