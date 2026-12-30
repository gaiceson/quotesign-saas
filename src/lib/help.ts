import type { Dict } from './i18n';

/** Where questions about using the product go. The legally required contact is `BUSINESS.email`. */
export const SUPPORT_EMAIL = 'support@aiautodeck.com';

export type HelpTopic = keyof Dict['help']['tips'];

/** Which quick tips belong to a dashboard page. */
export function helpTopic(path: string): HelpTopic {
  const [, , section, id, page] = path.split('/');
  if (section === 'quotes') return !id ? 'quotes' : id === 'new' ? 'quoteNew' : page === 'edit' ? 'quoteEdit' : 'quoteDetail';
  if (section === 'audit' || section === 'billing' || section === 'settings' || section === 'guide') return section;
  return 'overview';
}
