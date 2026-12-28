import type { StoredLocale } from '../types';

export interface EmailVars {
  /** To the client: a quote is ready to review and sign. */
  quote_sent: { workspaceName: string; clientName: string; number: string; title: string; total: string; validUntil: string | null; link: string };
  /** To the workspace: the client opened the quote for the first time. */
  quote_viewed: { clientName: string; number: string; title: string; link: string };
  /** To the workspace: the client accepted and signed. */
  quote_accepted: { clientName: string; signerName: string; number: string; title: string; total: string; link: string };
  /** To the client: confirmation with a link to the signed certificate. */
  quote_signed_copy: { workspaceName: string; signerName: string; number: string; title: string; total: string; docHash: string; link: string };
  /** To the workspace: the client asked for changes. */
  revision_requested: { clientName: string; number: string; title: string; comment: string; link: string };
}

export type EmailTemplate = keyof EmailVars;

export interface RenderedEmail {
  subject: string;
  body: string;
}

type Renderers = { [K in EmailTemplate]: (v: EmailVars[K]) => RenderedEmail };

/** Subjects are single-line: strip CR/LF so user-supplied names cannot inject headers. */
const line = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

const en: Renderers = {
  quote_sent: (v) => ({
    subject: line(`Quote ${v.number} from ${v.workspaceName}: ${v.title}`),
    body: [
      `Hello ${v.clientName},`,
      '',
      `${v.workspaceName} has sent you quote ${v.number} — "${v.title}".`,
      `Total: ${v.total}${v.validUntil ? ` (valid until ${v.validUntil})` : ''}`,
      '',
      'Review it, choose any optional items and sign online. No account is needed:',
      '',
      v.link,
      '',
      'Keep this link private — anyone who has it can view and sign the quote on your behalf.',
      '',
      '— Sent via QuoteSign',
    ].join('\n'),
  }),
  quote_viewed: (v) => ({
    subject: line(`${v.clientName} opened quote ${v.number}`),
    body: [`${v.clientName} just opened quote ${v.number} — "${v.title}" for the first time.`, '', 'Track it here:', v.link, '', '— QuoteSign'].join('\n'),
  }),
  quote_accepted: (v) => ({
    subject: line(`Signed: quote ${v.number} accepted by ${v.clientName}`),
    body: [
      `Good news — ${v.signerName} (${v.clientName}) accepted and signed quote ${v.number} — "${v.title}".`,
      `Accepted total: ${v.total}`,
      '',
      'See the signature, selected options and audit trail:',
      v.link,
      '',
      '— QuoteSign',
    ].join('\n'),
  }),
  quote_signed_copy: (v) => ({
    subject: line(`Your signed copy: quote ${v.number} from ${v.workspaceName}`),
    body: [
      `Hello ${v.signerName},`,
      '',
      `Thank you. You accepted and signed quote ${v.number} — "${v.title}" from ${v.workspaceName}.`,
      `Accepted total: ${v.total}`,
      `Document SHA-256: ${v.docHash}`,
      '',
      'Your signed certificate (print or save as PDF):',
      v.link,
      '',
      '— Sent via QuoteSign',
    ].join('\n'),
  }),
  revision_requested: (v) => ({
    subject: line(`Revision requested on quote ${v.number} by ${v.clientName}`),
    body: [`${v.clientName} asked for changes to quote ${v.number} — "${v.title}":`, '', v.comment, '', 'Update the quote and send it again:', v.link, '', '— QuoteSign'].join('\n'),
  }),
};

const ko: Renderers = {
  quote_sent: (v) => ({
    subject: line(`[${v.workspaceName}] 견적서 ${v.number}: ${v.title}`),
    body: [
      `${v.clientName}님, 안녕하세요.`,
      '',
      `${v.workspaceName}에서 견적서 ${v.number} "${v.title}"을(를) 보내드립니다.`,
      `합계: ${v.total}${v.validUntil ? ` (유효기간 ${v.validUntil}까지)` : ''}`,
      '',
      '별도 회원가입 없이 아래 링크에서 견적 내용을 확인하고, 선택 옵션을 고른 뒤 온라인으로 서명하실 수 있습니다.',
      '',
      v.link,
      '',
      '이 링크를 가진 사람은 누구나 견적을 열람하고 대신 서명할 수 있으니 외부에 공유하지 마세요.',
      '',
      '— QuoteSign에서 발송',
    ].join('\n'),
  }),
  quote_viewed: (v) => ({
    subject: line(`${v.clientName}님이 견적서 ${v.number}을(를) 열람했습니다`),
    body: [`${v.clientName}님이 견적서 ${v.number} "${v.title}"을(를) 처음 열람했습니다.`, '', '진행 상황 보기:', v.link, '', '— QuoteSign'].join('\n'),
  }),
  quote_accepted: (v) => ({
    subject: line(`[서명 완료] ${v.clientName}님이 견적서 ${v.number}을(를) 승인했습니다`),
    body: [
      `${v.signerName}(${v.clientName})님이 견적서 ${v.number} "${v.title}"을(를) 승인하고 서명했습니다.`,
      `승인 금액: ${v.total}`,
      '',
      '서명, 선택 옵션, 감사 로그 확인:',
      v.link,
      '',
      '— QuoteSign',
    ].join('\n'),
  }),
  quote_signed_copy: (v) => ({
    subject: line(`[${v.workspaceName}] 견적서 ${v.number} 서명 완료 확인서`),
    body: [
      `${v.signerName}님, 안녕하세요.`,
      '',
      `${v.workspaceName}의 견적서 ${v.number} "${v.title}"을(를) 승인하고 서명해 주셔서 감사합니다.`,
      `승인 금액: ${v.total}`,
      `문서 SHA-256: ${v.docHash}`,
      '',
      '서명 완료 확인서(인쇄 또는 PDF 저장):',
      v.link,
      '',
      '— QuoteSign에서 발송',
    ].join('\n'),
  }),
  revision_requested: (v) => ({
    subject: line(`[수정 요청] ${v.clientName}님이 견적서 ${v.number} 수정을 요청했습니다`),
    body: [`${v.clientName}님이 견적서 ${v.number} "${v.title}"의 수정을 요청했습니다.`, '', v.comment, '', '견적서를 수정한 뒤 다시 발송해 주세요.', v.link, '', '— QuoteSign'].join('\n'),
  }),
};

const RENDERERS: Record<StoredLocale, Renderers> = { en, ko };

export function renderEmail<K extends EmailTemplate>(template: K, locale: StoredLocale, vars: EmailVars[K]): RenderedEmail {
  return RENDERERS[locale][template](vars);
}
