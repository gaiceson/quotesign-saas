import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { loginAction } from '@/app/actions';
import { Flash, type SearchParams } from '@/components/Flash';
import { SocialLogin } from '@/components/SocialLogin';
import { getAuth } from '@/lib/auth/current';
import { OAUTH_NAMES } from '@/lib/auth/oauth';
import { hostCookie } from '@/lib/cookies';
import { getDb } from '@/lib/db';
import { getI18n } from '@/lib/i18n/server';
import { authPath, homePath, paidPlan } from '@/lib/plans';
import { OAUTH_LINK_COOKIE, readLink } from '@/lib/services/oauth';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getI18n()).d.meta.login };
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const plan = paidPlan(params.plan);
  if (await getAuth()) redirect(homePath(plan));
  const { d, locale } = await getI18n();
  const link = readLink(getDb(), (await cookies()).get(hostCookie(OAUTH_LINK_COOKIE))?.value);
  return (
    <div className="auth">
      <div className="card">
        <h1>{d.auth.loginTitle}</h1>
        <Flash d={d} params={params} />
        {link && (
          <p className="notice" data-testid="link-notice">
            {d.auth.linkNotice.replaceAll('{provider}', OAUTH_NAMES[link.provider]).replace('{email}', link.email)}
          </p>
        )}
        <SocialLogin d={d} locale={locale} plan={plan} terms />
        <form action={loginAction}>
          {plan && <input type="hidden" name="plan" value={plan} />}
          <div className="field">
            <label htmlFor="email">{d.auth.email}</label>
            <input id="email" name="email" type="email" autoComplete="email" required maxLength={254} placeholder={d.auth.emailPlaceholder} defaultValue={link?.email} />
          </div>
          <div className="field">
            <label htmlFor="password">{d.auth.password}</label>
            <input id="password" name="password" type="password" autoComplete="current-password" required maxLength={200} placeholder={d.auth.passwordPlaceholder} />
          </div>
          <button className="btn" style={{ width: '100%' }}>
            {d.auth.loginCta}
          </button>
        </form>
        <p className="small muted" style={{ margin: '16px 0 0' }}>
          {d.auth.noAccount} <Link href={authPath('/signup', plan)}>{d.nav.signup}</Link>
        </p>
      </div>
    </div>
  );
}
