import type { Locale } from '../types';

/** Legally required seller information, shown on every legal page and in the footer. */
export const BUSINESS = {
  name: '해인링크 (HAEIN LINK)',
  representative: '손동현 (Donghyun Son)',
  regNo: '253-46-00451',
  address: '서울특별시 구로구 가마산로 280, 14층 1404호 (08302)',
  addressEn: '#1404, 14F, 280 Gamasan-ro, Guro-gu, Seoul 08302, Republic of Korea',
  email: 'gaiceson@gmail.com',
} as const;

export type LegalDoc = 'terms' | 'privacy' | 'refund';

/** Date of the last change in substance; adding a translation is not one. */
export const LEGAL_UPDATED: Record<LegalDoc, string> = { terms: '2026-12-26', privacy: '2026-12-29', refund: '2026-12-26' };

export interface LegalContent {
  title: string;
  intro: string;
  sections: { heading: string; body: string[] }[];
}

const E = BUSINESS.email;

const en: Record<LegalDoc, LegalContent> = {
  terms: {
    title: 'Terms of Service',
    intro: `These Terms govern your use of QuoteSign (the "Service"), operated by ${BUSINESS.name} ("we", "us"). By creating an account or using the Service you agree to these Terms.`,
    sections: [
      {
        heading: '1. The Service',
        body: [
          'QuoteSign lets business customers ("Customers") build quotes, send them to their own clients ("Clients") through private links, let Clients choose optional add-ons, and collect an electronic acceptance and signature with an audit trail.',
          'We may improve, change or discontinue features. If a change materially reduces the Service you paid for, you may cancel and request a pro-rated refund for the unused period.',
        ],
      },
      {
        heading: '2. Accounts and workspaces',
        body: [
          'You must provide accurate information and keep your password confidential. You are responsible for all activity in your workspace.',
          'You must be at least 18 years old and able to enter into a binding contract on behalf of your organisation.',
        ],
      },
      {
        heading: '3. Quote links and electronic signatures',
        body: [
          'Each sent quote has a private link. Anyone holding the link can view the quote and sign it, so you are responsible for sending it only to the intended Client and for regenerating it if it is disclosed.',
          'When a Client accepts a quote we record the signer’s name and title, the signature, the time, the IP address and a SHA-256 hash of the accepted document. QuoteSign provides this record as evidence of acceptance; it is not a party to, and does not guarantee the enforceability of, any agreement between you and your Client. You are responsible for the content of your quotes, for the signer’s authority, and for checking whether a particular transaction legally requires a different form of signature.',
          'The parties to a quote agree that an electronic signature made through the Service is intended to have the same effect as a handwritten signature, to the extent permitted by applicable law.',
        ],
      },
      {
        heading: '4. Acceptable use',
        body: [
          'You may not use the Service to send fraudulent, misleading or unlawful quotes, to forge or impersonate a signature, to upload malware or illegal content, to attempt to access another workspace, to probe or disrupt the Service, or to resell it without our written consent.',
          'We may suspend accounts that violate these Terms or put the Service or other users at risk.',
        ],
      },
      {
        heading: '5. Plans, fees and payment',
        body: [
          'The Free plan is provided at no charge within its published limits. Pro (USD 49/month) and Business (USD 99/month) are subscriptions billed monthly in advance until cancelled.',
          'Payments are processed by Creem, which acts as merchant of record and may add applicable taxes. Refunds are governed by our Refund Policy.',
          'We may change prices with at least 30 days’ notice; changes apply from your next billing period.',
        ],
      },
      {
        heading: '6. Your content',
        body: [
          'You retain all rights in your quotes, and Clients in their signatures. You grant us a limited licence to store, process and display them solely to operate the Service.',
          'You can delete your data by contacting us. On account closure we delete workspace data within 30 days unless law requires longer retention.',
        ],
      },
      {
        heading: '7. Availability and disclaimer',
        body: [
          'The Service is provided "as is" and "as available". We do not warrant that it will be uninterrupted or error-free, and it does not constitute legal, tax or accounting advice. Prices, taxes and totals are calculated from the figures you enter; you remain responsible for their accuracy and for your own tax and regulatory obligations.',
        ],
      },
      {
        heading: '8. Limitation of liability',
        body: [
          'To the maximum extent permitted by law, we are not liable for indirect, incidental or consequential damages, or loss of profits, data or goodwill. Our total liability for any claim is limited to the fees you paid for the Service in the 12 months before the claim arose.',
        ],
      },
      {
        heading: '9. Termination',
        body: ['You may stop using the Service and cancel your subscription at any time. We may terminate or suspend access for material breach of these Terms, with notice where reasonably possible.'],
      },
      {
        heading: '10. Governing law',
        body: ['These Terms are governed by the laws of the Republic of Korea. Disputes are subject to the jurisdiction of the Seoul Southern District Court, unless mandatory consumer law provides otherwise.'],
      },
      { heading: '11. Contact', body: [`Questions about these Terms: ${E}.`] },
    ],
  },
  privacy: {
    title: 'Privacy Policy',
    intro: `This Policy explains how ${BUSINESS.name} ("we") handles personal data in QuoteSign. For quotes that Customers send to their Clients, and the signatures Clients provide, the Customer is the data controller and we act as its processor.`,
    sections: [
      {
        heading: '1. Data we collect',
        body: [
          'Account data: name, work email, workspace name, and a salted hash of your password. We never store passwords in plain text.',
          'Client data entered by Customers: contact name, company name and email address, together with the content of each quote.',
          'Signature records created when a Client accepts a quote: signer name and job title, the drawn or typed signature, the time, IP address and browser user agent, the selected options and a SHA-256 hash of the accepted document. Revision requests (the comment and an optional name) are stored the same way.',
          'Quote activity: when a quote link is first opened, how many times it was viewed and from which IP address.',
          'Technical data: IP address, timestamps and actions for security, rate limiting and the audit log. Session cookies are stored only as a hash on our servers.',
          'Billing data: plan, subscription status and customer/subscription identifiers from Creem. We do not receive or store card numbers.',
        ],
      },
      {
        heading: '2. How we use data',
        body: [
          'To provide the Service: authenticate users, deliver quote links, display quotes, record views and signatures, produce the signed certificate and send related notifications.',
          'To secure the Service: prevent abuse, investigate incidents and maintain audit logs.',
          'To bill subscriptions and meet legal and tax obligations.',
          'We do not sell personal data and do not use quotes or signatures for advertising or for training machine-learning models.',
        ],
      },
      {
        heading: '3. Cookies',
        body: ['We use only essential cookies: a session cookie to keep you logged in and a preference cookie that remembers your language (English, Korean, Japanese or Spanish). We do not use advertising or cross-site tracking cookies.'],
      },
      {
        heading: '4. Processors we rely on',
        body: [
          'Hostinger (server hosting and data storage), Cloudflare (network delivery and DDoS protection), Creem (payments, as merchant of record) and, where enabled, an email delivery provider for transactional emails.',
          'These providers process data on our instructions and may do so outside your country, under appropriate safeguards.',
        ],
      },
      {
        heading: '5. Retention',
        body: [
          'Workspace data, quotes, signature records and audit logs are kept while the workspace is active — signed records serve as evidence of an agreement for both parties — and are deleted within 30 days of account closure, unless a longer period is required by law.',
          'Billing records are retained for the period required by tax law (generally five years in Korea).',
        ],
      },
      {
        heading: '6. Security',
        body: ['Traffic is encrypted in transit (TLS). Workspaces are logically isolated, quote links are cryptographically signed and revocable, every signed document is fingerprinted with SHA-256 so later changes are detectable, and access is logged.'],
      },
      {
        heading: '7. Your rights',
        body: [
          `You may request access, correction, deletion or export of your personal data, or object to processing, by emailing ${E}. We respond within 30 days.`,
          'If you are a Client who received or signed a quote, please contact the organisation that sent you the quote first; we will support them in responding to your request.',
        ],
      },
      { heading: '8. Changes', body: ['We will post any changes on this page and update the date above. Material changes are notified by email to workspace owners.'] },
      { heading: '9. Contact', body: [`Privacy officer: ${BUSINESS.representative}, ${E}.`] },
    ],
  },
  refund: {
    title: 'Refund Policy',
    intro: `This Policy applies to paid QuoteSign subscriptions (Pro and Business) sold by ${BUSINESS.name}. Payments are processed by Creem, our merchant of record.`,
    sections: [
      {
        heading: '1. 14-day money-back guarantee',
        body: ['If you are not satisfied, request a refund within 14 days of your first payment for a paid plan and we will refund it in full. This guarantee applies once per workspace.'],
      },
      {
        heading: '2. Renewals',
        body: [
          'Subscriptions renew monthly. Renewal payments are generally non-refundable, but if you were charged for a renewal you did not intend, contact us within 7 days of the charge and we will refund it if the paid features were not used in that period.',
        ],
      },
      {
        heading: '3. Cancellation',
        body: ['You can cancel at any time from the customer portal linked on the Billing page. Your plan stays active until the end of the period already paid for, then the workspace moves to the Free plan. No data is deleted by cancelling.'],
      },
      {
        heading: '4. Service problems and duplicate charges',
        body: ['If the Service was materially unavailable, or you were charged twice or in error, we will refund the affected amount regardless of the time limits above.'],
      },
      {
        heading: '5. How to request a refund',
        body: [`Email ${E} from your account email with your workspace name and the payment date. Approved refunds are returned to the original payment method, usually within 5–10 business days.`],
      },
      { heading: '6. Statutory rights', body: ['Nothing in this Policy limits rights you have under mandatory consumer protection law.'] },
    ],
  },
};

const ko: Record<LegalDoc, LegalContent> = {
  terms: {
    title: '이용약관',
    intro: `본 약관은 ${BUSINESS.name}(이하 "회사")가 운영하는 QuoteSign(이하 "서비스")의 이용 조건을 규정합니다. 계정을 생성하거나 서비스를 이용하면 본 약관에 동의한 것으로 봅니다.`,
    sections: [
      {
        heading: '제1조 (서비스의 내용)',
        body: [
          'QuoteSign은 사업자 고객(이하 "고객")이 견적서를 작성하여 전용 링크로 자신의 거래 상대방(이하 "거래처")에게 보내고, 거래처가 선택 옵션을 고른 뒤 전자적으로 승인·서명할 수 있도록 하며, 그 과정을 감사 로그로 기록하는 서비스입니다.',
          '회사는 기능을 개선·변경·중단할 수 있습니다. 변경으로 인해 유료 서비스가 중대하게 축소되는 경우 고객은 해지하고 미사용 기간에 대한 일할 환불을 요청할 수 있습니다.',
        ],
      },
      {
        heading: '제2조 (계정 및 워크스페이스)',
        body: ['고객은 정확한 정보를 제공하고 비밀번호를 안전하게 관리해야 하며, 워크스페이스에서 발생하는 모든 활동에 대한 책임을 집니다.', '이용자는 만 18세 이상이어야 하며 소속 조직을 대표하여 계약을 체결할 권한이 있어야 합니다.'],
      },
      {
        heading: '제3조 (견적 링크 및 전자서명)',
        body: [
          '발송된 견적서마다 전용 링크가 발급됩니다. 링크를 가진 사람은 누구나 해당 견적서를 열람하고 서명할 수 있으므로, 고객은 링크를 의도한 거래처에게만 전달하고 유출 시 재발급할 책임이 있습니다.',
          '거래처가 견적을 승인하면 서명자의 이름과 직함, 서명, 서명 시각, 접속 IP 주소 및 승인된 문서의 SHA-256 해시가 기록됩니다. 회사는 이 기록을 승인의 증빙 자료로 제공할 뿐이며, 고객과 거래처 사이의 계약 당사자가 아니고 그 계약의 효력을 보증하지 않습니다. 견적 내용, 서명자의 권한, 그리고 해당 거래에 법령상 다른 방식의 서명이 요구되는지 여부를 확인할 책임은 고객에게 있습니다.',
          '견적의 당사자들은 서비스를 통한 전자서명이 관련 법령이 허용하는 범위에서 자필 서명과 동일한 효력을 갖는 것으로 의도함에 동의합니다.',
        ],
      },
      {
        heading: '제4조 (금지 행위)',
        body: [
          '허위·기만적이거나 불법적인 견적서 발송, 서명의 위조 또는 타인 사칭, 악성코드 또는 불법 콘텐츠 업로드, 다른 워크스페이스에 대한 접근 시도, 서비스에 대한 탐색·방해 행위, 회사의 서면 동의 없는 재판매를 금지합니다.',
          '회사는 본 약관을 위반하거나 서비스 및 다른 이용자에게 위험을 초래하는 계정의 이용을 정지할 수 있습니다.',
        ],
      },
      {
        heading: '제5조 (요금제 및 결제)',
        body: [
          'Free 요금제는 공개된 한도 내에서 무료로 제공됩니다. Pro(월 USD 49) 및 Business(월 USD 99)는 해지 시까지 매월 선불로 결제되는 구독 상품입니다.',
          '결제는 판매 대행사(Merchant of Record)인 Creem을 통해 처리되며 관련 세금이 추가될 수 있습니다. 환불은 환불정책에 따릅니다.',
          '회사는 최소 30일 전에 고지한 후 요금을 변경할 수 있으며, 변경된 요금은 다음 결제 주기부터 적용됩니다.',
        ],
      },
      {
        heading: '제6조 (콘텐츠)',
        body: [
          '견적서에 대한 권리는 고객에게, 서명에 대한 권리는 거래처에게 있습니다. 고객은 회사가 서비스 운영 목적에 한하여 이를 저장·처리·표시할 수 있는 제한적 권한을 부여합니다.',
          '고객은 회사에 요청하여 데이터를 삭제할 수 있습니다. 계정 해지 시 회사는 법령상 보관 의무가 없는 한 30일 이내에 워크스페이스 데이터를 삭제합니다.',
        ],
      },
      {
        heading: '제7조 (서비스 제공 및 면책)',
        body: [
          '서비스는 "있는 그대로" 제공됩니다. 회사는 서비스가 중단 없이 또는 오류 없이 제공됨을 보증하지 않으며, 서비스는 법률·세무·회계 자문이 아닙니다. 금액, 세금 및 합계는 고객이 입력한 값으로 계산되며, 그 정확성과 세무·규제상 의무에 대한 책임은 고객에게 있습니다.',
        ],
      },
      {
        heading: '제8조 (책임의 제한)',
        body: ['관련 법령이 허용하는 최대 범위 내에서 회사는 간접·부수·결과적 손해 및 이익·데이터·영업권의 손실에 대하여 책임을 지지 않습니다. 회사의 총 배상 책임은 청구 원인 발생 전 12개월 동안 고객이 지급한 이용 요금을 한도로 합니다.'],
      },
      { heading: '제9조 (해지)', body: ['고객은 언제든지 서비스 이용을 중단하고 구독을 해지할 수 있습니다. 회사는 본 약관의 중대한 위반이 있는 경우 가능한 범위에서 사전 통지 후 이용을 정지 또는 해지할 수 있습니다.'] },
      { heading: '제10조 (준거법 및 관할)', body: ['본 약관은 대한민국 법률에 따릅니다. 분쟁은 강행 소비자 법규가 달리 정하지 않는 한 서울남부지방법원을 관할 법원으로 합니다.'] },
      { heading: '제11조 (문의)', body: [`약관 관련 문의: ${E}`] },
    ],
  },
  privacy: {
    title: '개인정보처리방침',
    intro: `본 방침은 ${BUSINESS.name}(이하 "회사")가 QuoteSign에서 개인정보를 어떻게 처리하는지 설명합니다. 고객이 거래처에 보내는 견적서와 거래처가 제공하는 서명에 대해서는 고객이 개인정보처리자(컨트롤러)이며, 회사는 수탁자로서 이를 처리합니다.`,
    sections: [
      {
        heading: '1. 수집하는 정보',
        body: [
          '계정 정보: 이름, 업무용 이메일, 워크스페이스 이름, 솔트 처리된 비밀번호 해시. 비밀번호 원문은 저장하지 않습니다.',
          '고객이 입력한 거래처 정보: 담당자명, 회사명, 이메일 주소 및 각 견적서의 내용.',
          '거래처가 견적을 승인할 때 생성되는 서명 기록: 서명자 이름과 직함, 자필 또는 타이핑 서명, 서명 시각, IP 주소, 브라우저 정보(User-Agent), 선택한 옵션, 승인된 문서의 SHA-256 해시. 수정 요청(코멘트 및 선택적으로 입력한 이름)도 같은 방식으로 저장됩니다.',
          '견적 열람 기록: 견적 링크의 최초 열람 시각, 열람 횟수, 열람한 IP 주소.',
          '기술 정보: 보안, 요청 제한(레이트 리밋), 감사 로그를 위한 IP 주소·일시·수행 작업. 세션 쿠키는 서버에 해시로만 저장됩니다.',
          '결제 정보: 요금제, 구독 상태, Creem의 고객/구독 식별자. 카드 번호는 회사가 수신하거나 저장하지 않습니다.',
        ],
      },
      {
        heading: '2. 이용 목적',
        body: [
          '서비스 제공: 이용자 인증, 견적 링크 전달, 견적서 표시, 열람 및 서명 기록, 서명 완료 확인서 생성 및 관련 알림 발송.',
          '서비스 보호: 부정 이용 방지, 사고 조사, 감사 로그 유지.',
          '구독 결제 처리 및 법령·세무상 의무 이행.',
          '회사는 개인정보를 판매하지 않으며, 견적서와 서명을 광고 또는 머신러닝 모델 학습에 사용하지 않습니다.',
        ],
      },
      { heading: '3. 쿠키', body: ['로그인 유지를 위한 세션 쿠키와 언어 설정(영어/한국어/일본어/스페인어)을 기억하는 쿠키 등 필수 쿠키만 사용합니다. 광고 또는 사이트 간 추적 쿠키는 사용하지 않습니다.'] },
      {
        heading: '4. 처리 위탁',
        body: [
          'Hostinger(서버 호스팅 및 데이터 저장), Cloudflare(네트워크 전송 및 DDoS 방어), Creem(결제, 판매 대행사), 그리고 설정된 경우 거래성 이메일 발송 업체.',
          '위 업체들은 회사의 지시에 따라 정보를 처리하며, 적절한 보호 조치 하에 국외에서 처리될 수 있습니다.',
        ],
      },
      {
        heading: '5. 보유 기간',
        body: ['워크스페이스 데이터, 견적서, 서명 기록, 감사 로그는 워크스페이스가 유지되는 동안 보관하며(서명 기록은 양 당사자에게 합의의 증빙이 됩니다), 계정 해지 후 30일 이내에 삭제합니다(법령상 더 긴 보관 의무가 있는 경우 제외).', '결제 기록은 세법이 정한 기간(국내 기준 통상 5년) 동안 보관합니다.'],
      },
      { heading: '6. 안전성 확보 조치', body: ['전송 구간은 TLS로 암호화됩니다. 워크스페이스는 논리적으로 격리되며, 견적 링크는 암호학적으로 서명되어 폐기할 수 있고, 서명된 문서는 SHA-256 해시로 기록되어 사후 변경 여부를 확인할 수 있으며, 접근 이력이 기록됩니다.'] },
      {
        heading: '7. 정보주체의 권리',
        body: [`개인정보의 열람, 정정, 삭제, 이동 또는 처리 정지를 ${E}로 요청할 수 있으며, 회사는 30일 이내에 답변합니다.`, '견적서를 받았거나 서명한 거래처인 경우 먼저 견적서를 보낸 기관에 문의해 주세요. 회사는 해당 기관이 요청에 응할 수 있도록 지원합니다.'],
      },
      { heading: '8. 방침의 변경', body: ['변경 사항은 본 페이지에 게시하고 상단의 날짜를 갱신합니다. 중요한 변경은 워크스페이스 소유자에게 이메일로 안내합니다.'] },
      { heading: '9. 개인정보 보호책임자', body: [`${BUSINESS.representative}, ${E}`] },
    ],
  },
  refund: {
    title: '환불정책',
    intro: `본 정책은 ${BUSINESS.name}가 판매하는 QuoteSign 유료 구독(Pro 및 Business)에 적용됩니다. 결제는 판매 대행사(Merchant of Record)인 Creem을 통해 처리됩니다.`,
    sections: [
      { heading: '1. 14일 환불 보장', body: ['서비스에 만족하지 못하신 경우, 유료 요금제의 최초 결제일로부터 14일 이내에 요청하시면 전액 환불해 드립니다. 이 보장은 워크스페이스당 1회 적용됩니다.'] },
      {
        heading: '2. 정기 결제(갱신)',
        body: ['구독은 매월 자동 갱신됩니다. 갱신 결제는 원칙적으로 환불되지 않으나, 의도하지 않은 갱신 결제가 이루어진 경우 결제일로부터 7일 이내에 문의하시면 해당 기간에 유료 기능을 사용하지 않은 경우에 한해 환불해 드립니다.'],
      },
      { heading: '3. 구독 해지', body: ['결제 페이지에 연결된 고객 포털에서 언제든지 해지할 수 있습니다. 이미 결제한 기간이 끝날 때까지 요금제가 유지되며, 이후 Free 요금제로 전환됩니다. 해지로 인해 데이터가 삭제되지는 않습니다.'] },
      { heading: '4. 서비스 장애 및 중복 결제', body: ['서비스를 중대하게 이용할 수 없었거나 중복 또는 오류 결제가 발생한 경우, 위 기간 제한과 관계없이 해당 금액을 환불해 드립니다.'] },
      { heading: '5. 환불 요청 방법', body: [`계정 이메일로 ${E}에 워크스페이스 이름과 결제일을 보내 주세요. 승인된 환불은 원 결제 수단으로 통상 영업일 기준 5~10일 이내에 처리됩니다.`] },
      { heading: '6. 법정 권리', body: ['본 정책은 전자상거래 등에서의 소비자보호에 관한 법률 등 강행 법규에 따른 이용자의 권리를 제한하지 않습니다.'] },
    ],
  },
};

// Terms used below: 利用者 = Customer, 取引先 = Client.
const ja: Record<LegalDoc, LegalContent> = {
  terms: {
    title: '利用規約',
    intro: `本規約は、${BUSINESS.name}（以下「当社」）が運営するQuoteSign（以下「本サービス」）の利用条件を定めるものです。アカウントを作成するか本サービスを利用することにより、本規約に同意したものとみなされます。`,
    sections: [
      {
        heading: '第1条（本サービスの内容）',
        body: [
          'QuoteSignは、事業者であるお客様（以下「利用者」）が見積書を作成し、専用リンクで自らの顧客（以下「取引先」）に送付し、取引先がオプションを選択したうえで電子的に承認・署名できるようにし、その過程を監査証跡として記録するサービスです。',
          '当社は、機能を改善、変更または終了することがあります。変更により、利用者が料金を支払った本サービスの内容が大幅に縮小される場合、利用者は解約し、未使用期間について日割りでの返金を請求できます。',
        ],
      },
      {
        heading: '第2条（アカウントおよびワークスペース）',
        body: [
          '利用者は、正確な情報を提供し、パスワードを秘密に管理しなければなりません。ワークスペース内で行われるすべての活動について、利用者が責任を負います。',
          '利用者は18歳以上であり、所属組織を代表して拘束力のある契約を締結する権限を有していなければなりません。',
        ],
      },
      {
        heading: '第3条（見積リンクおよび電子署名）',
        body: [
          '送信された見積書ごとに専用リンクが発行されます。リンクを保有する人は誰でも見積書を閲覧し署名できるため、利用者は、意図した取引先にのみリンクを送付し、リンクが漏えいした場合には再発行する責任を負います。',
          '取引先が見積書を承認すると、当社は、署名者の氏名と役職、署名、日時、IPアドレス、および承認された文書のSHA-256ハッシュを記録します。QuoteSignは、この記録を承認の証拠として提供するものであり、利用者と取引先との間の契約の当事者ではなく、その執行可能性を保証するものでもありません。見積書の内容、署名者の権限、および特定の取引について法令上別の方式の署名が必要かどうかの確認は、利用者の責任とします。',
          '見積書の当事者は、適用法令が認める範囲において、本サービスを通じて行われた電子署名が手書きの署名と同一の効力を有することを意図していることに同意します。',
        ],
      },
      {
        heading: '第4条（禁止事項）',
        body: [
          '利用者は、詐欺的、誤解を招く、または違法な見積書の送付、署名の偽造またはなりすまし、マルウェアまたは違法なコンテンツのアップロード、他のワークスペースへのアクセスの試み、本サービスの探索または妨害、当社の書面による同意のない再販売を目的として、本サービスを利用してはなりません。',
          '当社は、本規約に違反するアカウント、または本サービスもしくは他の利用者を危険にさらすアカウントを停止することがあります。',
        ],
      },
      {
        heading: '第5条（プラン、料金および支払い）',
        body: [
          'Freeプランは、公表された上限の範囲内で無料で提供されます。Pro（月額USD 49）およびBusiness（月額USD 99）は、解約されるまで毎月前払いで請求されるサブスクリプションです。',
          '決済は、販売代行者（Merchant of Record）であるCreemが処理し、適用される税金が加算されることがあります。返金については、返金ポリシーに従います。',
          '当社は、少なくとも30日前に通知したうえで料金を変更することがあります。変更後の料金は、次の請求期間から適用されます。',
        ],
      },
      {
        heading: '第6条（利用者のコンテンツ）',
        body: [
          '見積書に関するすべての権利は利用者に、署名に関するすべての権利は取引先に帰属します。利用者は当社に対し、本サービスの運営のみを目的としてこれらを保存、処理および表示する限定的な権利を許諾します。',
          '利用者は、当社に連絡することによりデータを削除できます。アカウントの閉鎖時、当社は、法令によりより長い保存が求められる場合を除き、30日以内にワークスペースのデータを削除します。',
        ],
      },
      {
        heading: '第7条（提供状況および免責）',
        body: [
          '本サービスは「現状有姿」かつ「提供可能な限度」で提供されます。当社は、本サービスが中断しないこと、または誤りがないことを保証しません。また、本サービスは、法律、税務または会計に関する助言ではありません。価格、税金および合計は、利用者が入力した数値に基づいて計算されます。その正確性、ならびに利用者自身の税務上および規制上の義務については、利用者が引き続き責任を負います。',
        ],
      },
      {
        heading: '第8条（責任の制限）',
        body: [
          '法令が認める最大限の範囲において、当社は、間接損害、付随的損害もしくは結果的損害、または利益、データもしくは信用の喪失について責任を負いません。請求に関する当社の責任の総額は、その請求の原因が生じる前の12か月間に利用者が本サービスについて支払った料金を上限とします。',
        ],
      },
      {
        heading: '第9条（終了）',
        body: ['利用者は、いつでも本サービスの利用を中止し、サブスクリプションを解約できます。当社は、本規約に対する重大な違反がある場合、合理的に可能なときは通知したうえで、アクセスを終了または停止することがあります。'],
      },
      {
        heading: '第10条（準拠法および管轄）',
        body: ['本規約は、大韓民国の法律に準拠します。紛争については、消費者保護に関する強行法規に別段の定めがある場合を除き、ソウル南部地方法院を管轄裁判所とします。'],
      },
      { heading: '第11条（お問い合わせ）', body: [`本規約に関するお問い合わせ：${E}`] },
    ],
  },
  privacy: {
    title: 'プライバシーポリシー',
    intro: `本ポリシーは、${BUSINESS.name}（以下「当社」）がQuoteSignにおいて個人データをどのように取り扱うかを説明するものです。利用者が取引先に送付する見積書、および取引先が提供する署名については、利用者がデータ管理者であり、当社はその処理者として取り扱います。`,
    sections: [
      {
        heading: '1. 収集するデータ',
        body: [
          'アカウントデータ：氏名、仕事用メールアドレス、ワークスペース名、およびソルト付きでハッシュ化したパスワード。パスワードを平文で保存することはありません。',
          '利用者が入力した取引先のデータ：担当者名、会社名、メールアドレス、および各見積書の内容。',
          '取引先が見積書を承認したときに作成される署名記録：署名者の氏名と役職、手書きまたは入力された署名、日時、IPアドレス、ブラウザのユーザーエージェント、選択されたオプション、および承認された文書のSHA-256ハッシュ。修正依頼（コメントおよび任意で入力された名前）も同じ方法で保存されます。',
          '見積書の閲覧状況：見積リンクが最初に開かれた日時、閲覧回数、および閲覧元のIPアドレス。',
          '技術データ：セキュリティ、レート制限および監査ログのためのIPアドレス、日時および操作内容。セッションCookieは、当社のサーバーにはハッシュとしてのみ保存されます。',
          '請求データ：プラン、サブスクリプションの状態、およびCreemの顧客・サブスクリプション識別子。当社がカード番号を受け取ることや保存することはありません。',
        ],
      },
      {
        heading: '2. データの利用目的',
        body: [
          '本サービスの提供：ユーザーの認証、見積リンクの送付、見積書の表示、閲覧と署名の記録、署名完了証明書の作成、および関連する通知の送信。',
          '本サービスの保護：不正利用の防止、インシデントの調査、および監査ログの維持。',
          'サブスクリプションの請求、ならびに法律上および税務上の義務の履行。',
          '当社は、個人データを販売せず、見積書や署名を広告または機械学習モデルの学習に使用しません。',
        ],
      },
      {
        heading: '3. Cookie',
        body: ['当社は、ログイン状態を維持するためのセッションCookieと、言語設定（英語、韓国語、日本語、スペイン語）を記憶するための設定Cookieという、必須のCookieのみを使用します。広告用またはサイト横断的なトラッキング用のCookieは使用しません。'],
      },
      {
        heading: '4. 委託先',
        body: [
          'Hostinger（サーバーホスティングおよびデータ保存）、Cloudflare（ネットワーク配信およびDDoS対策）、Creem（決済、販売代行者）、および有効にされている場合は、取引関連メールを配信するメール配信事業者。',
          'これらの事業者は、当社の指示に従ってデータを処理し、適切な保護措置のもとで、お住まいの国以外でデータを処理することがあります。',
        ],
      },
      {
        heading: '5. 保存期間',
        body: [
          'ワークスペースのデータ、見積書、署名記録および監査ログは、ワークスペースが有効な間は保存されます（署名済みの記録は、双方の当事者にとって合意の証拠となります）。法令によりより長い期間の保存が求められる場合を除き、アカウントの閉鎖から30日以内に削除されます。',
          '請求記録は、税法が求める期間（韓国では通常5年間）保存されます。',
        ],
      },
      {
        heading: '6. セキュリティ',
        body: ['通信は転送中に暗号化されます（TLS）。ワークスペースは論理的に分離され、見積リンクは暗号学的に署名されていて失効させることができます。署名済みの文書にはすべてSHA-256によるフィンガープリントが付与され、後からの変更を検知できます。また、アクセスは記録されます。'],
      },
      {
        heading: '7. お客様の権利',
        body: [
          `ご自身の個人データの開示、訂正、削除もしくはエクスポートを請求し、または処理に異議を申し立てるには、${E}までメールでご連絡ください。30日以内に回答します。`,
          '見積書を受け取った、または見積書に署名した取引先の方は、まず見積書を送付した組織にお問い合わせください。当社は、その組織がご請求に対応できるよう支援します。',
        ],
      },
      { heading: '8. 変更', body: ['変更がある場合は本ページに掲載し、上記の日付を更新します。重要な変更は、ワークスペースの所有者にメールで通知します。'] },
      { heading: '9. お問い合わせ', body: [`個人情報保護責任者：${BUSINESS.representative}、${E}`] },
    ],
  },
  refund: {
    title: '返金ポリシー',
    intro: `本ポリシーは、${BUSINESS.name}が販売するQuoteSignの有料サブスクリプション（ProおよびBusiness）に適用されます。決済は、当社の販売代行者（Merchant of Record）であるCreemが処理します。`,
    sections: [
      {
        heading: '1. 14日間の返金保証',
        body: ['ご満足いただけない場合は、有料プランの最初のお支払いから14日以内に返金をご請求ください。全額を返金します。この保証は、ワークスペースごとに1回限り適用されます。'],
      },
      {
        heading: '2. 更新',
        body: ['サブスクリプションは毎月更新されます。更新時のお支払いは原則として返金の対象外ですが、意図しない更新で請求された場合は、請求から7日以内にご連絡ください。その期間に有料機能が使用されていなければ返金します。'],
      },
      {
        heading: '3. 解約',
        body: ['お支払いページからリンクされているカスタマーポータルで、いつでも解約できます。プランは支払い済みの期間が終了するまで有効で、その後ワークスペースはFreeプランに移行します。解約によってデータが削除されることはありません。'],
      },
      {
        heading: '4. サービスの障害および重複請求',
        body: ['本サービスを実質的に利用できなかった場合、または二重にもしくは誤って請求された場合は、上記の期限にかかわらず、該当する金額を返金します。'],
      },
      {
        heading: '5. 返金の請求方法',
        body: [`アカウントのメールアドレスから、ワークスペース名とお支払い日を記載して${E}までメールをお送りください。承認された返金は、通常5～10営業日以内に元のお支払い方法に返金されます。`],
      },
      { heading: '6. 法律上の権利', body: ['本ポリシーは、消費者保護に関する強行法規に基づくお客様の権利を制限するものではありません。'] },
    ],
  },
};

// Terms used below: Usuario = Customer, Cliente = Client.
const es: Record<LegalDoc, LegalContent> = {
  terms: {
    title: 'Términos del servicio',
    intro: `Estos Términos regulan el uso de QuoteSign (el «Servicio»), operado por ${BUSINESS.name} («nosotros»). Al crear una cuenta o utilizar el Servicio, aceptas estos Términos.`,
    sections: [
      {
        heading: '1. El Servicio',
        body: [
          'QuoteSign permite a las empresas usuarias («Usuarios») crear presupuestos, enviarlos a sus propios clientes («Clientes») mediante enlaces privados, permitir que los Clientes elijan extras opcionales y obtener una aceptación y una firma electrónicas con un registro de auditoría.',
          'Podemos mejorar, modificar o retirar funciones. Si un cambio reduce de forma sustancial el Servicio por el que has pagado, puedes cancelar y solicitar un reembolso prorrateado del periodo no utilizado.',
        ],
      },
      {
        heading: '2. Cuentas y espacios de trabajo',
        body: [
          'Debes facilitar información veraz y mantener tu contraseña en secreto. Eres responsable de toda la actividad de tu espacio de trabajo.',
          'Debes tener al menos 18 años y capacidad para celebrar un contrato vinculante en nombre de tu organización.',
        ],
      },
      {
        heading: '3. Enlaces de presupuestos y firmas electrónicas',
        body: [
          'Cada presupuesto enviado tiene un enlace privado. Cualquier persona que tenga el enlace puede ver el presupuesto y firmarlo, por lo que eres responsable de enviarlo únicamente al Cliente previsto y de regenerarlo si se divulga.',
          'Cuando un Cliente acepta un presupuesto, registramos el nombre y el cargo del firmante, la firma, la fecha y hora, la dirección IP y un hash SHA-256 del documento aceptado. QuoteSign proporciona este registro como prueba de la aceptación; no es parte en ningún acuerdo entre tú y tu Cliente ni garantiza su exigibilidad. Eres responsable del contenido de tus presupuestos, de la capacidad del firmante para obligarse y de comprobar si una operación concreta exige legalmente otra forma de firma.',
          'Las partes de un presupuesto acuerdan que la firma electrónica realizada a través del Servicio pretende tener el mismo efecto que una firma manuscrita, en la medida en que lo permita la ley aplicable.',
        ],
      },
      {
        heading: '4. Uso aceptable',
        body: [
          'No puedes utilizar el Servicio para enviar presupuestos fraudulentos, engañosos o ilícitos, falsificar una firma o suplantar al firmante, subir software malicioso o contenido ilegal, intentar acceder a otro espacio de trabajo, sondear o interrumpir el Servicio, ni revenderlo sin nuestro consentimiento por escrito.',
          'Podemos suspender las cuentas que incumplan estos Términos o que pongan en riesgo el Servicio o a otros usuarios.',
        ],
      },
      {
        heading: '5. Planes, tarifas y pago',
        body: [
          'El plan Free se ofrece sin coste dentro de sus límites publicados. Pro (USD 49/mes) y Business (USD 99/mes) son suscripciones que se facturan mensualmente por adelantado hasta su cancelación.',
          'Los pagos los procesa Creem, que actúa como comerciante registrado (merchant of record) y puede añadir los impuestos aplicables. Los reembolsos se rigen por nuestra Política de reembolso.',
          'Podemos modificar los precios con un preaviso mínimo de 30 días; los cambios se aplican a partir de tu siguiente periodo de facturación.',
        ],
      },
      {
        heading: '6. Tu contenido',
        body: [
          'Conservas todos los derechos sobre tus presupuestos, y los Clientes, sobre sus firmas. Nos concedes una licencia limitada para almacenarlos, tratarlos y mostrarlos con el único fin de operar el Servicio.',
          'Puedes eliminar tus datos poniéndote en contacto con nosotros. Al cerrar la cuenta, eliminamos los datos del espacio de trabajo en un plazo de 30 días, salvo que la ley exija conservarlos durante más tiempo.',
        ],
      },
      {
        heading: '7. Disponibilidad y exención de garantías',
        body: [
          'El Servicio se presta «tal cual» y «según disponibilidad». No garantizamos que funcione sin interrupciones ni errores, y no constituye asesoramiento jurídico, fiscal ni contable. Los precios, impuestos y totales se calculan a partir de las cifras que introduces; sigues siendo responsable de su exactitud y de tus propias obligaciones fiscales y normativas.',
        ],
      },
      {
        heading: '8. Limitación de responsabilidad',
        body: [
          'En la máxima medida permitida por la ley, no respondemos de daños indirectos, incidentales o consecuentes, ni de la pérdida de beneficios, datos o fondo de comercio. Nuestra responsabilidad total por cualquier reclamación se limita a las tarifas que hayas pagado por el Servicio en los 12 meses anteriores al hecho que la origine.',
        ],
      },
      {
        heading: '9. Terminación',
        body: ['Puedes dejar de utilizar el Servicio y cancelar tu suscripción en cualquier momento. Podemos cancelar o suspender el acceso por incumplimiento grave de estos Términos, con aviso previo cuando sea razonablemente posible.'],
      },
      {
        heading: '10. Ley aplicable',
        body: ['Estos Términos se rigen por las leyes de la República de Corea. Las controversias se someten a la jurisdicción del Tribunal del Distrito Sur de Seúl, salvo que la normativa imperativa de protección de los consumidores disponga otra cosa.'],
      },
      { heading: '11. Contacto', body: [`Preguntas sobre estos Términos: ${E}.`] },
    ],
  },
  privacy: {
    title: 'Política de privacidad',
    intro: `Esta Política explica cómo ${BUSINESS.name} («nosotros») trata los datos personales en QuoteSign. Respecto a los presupuestos que los Usuarios envían a sus Clientes y a las firmas que estos proporcionan, el Usuario es el responsable del tratamiento y nosotros actuamos como encargados.`,
    sections: [
      {
        heading: '1. Datos que recogemos',
        body: [
          'Datos de la cuenta: nombre, correo de trabajo, nombre del espacio de trabajo y un hash con sal de tu contraseña. Nunca almacenamos contraseñas en texto sin cifrar.',
          'Datos de Clientes introducidos por los Usuarios: nombre de contacto, nombre de la empresa y dirección de correo, junto con el contenido de cada presupuesto.',
          'Registros de firma creados cuando un Cliente acepta un presupuesto: nombre y cargo del firmante, la firma dibujada o escrita, la fecha y hora, la dirección IP y el agente de usuario del navegador, las opciones elegidas y un hash SHA-256 del documento aceptado. Las solicitudes de cambios (el comentario y un nombre opcional) se almacenan del mismo modo.',
          'Actividad de los presupuestos: cuándo se abre por primera vez el enlace, cuántas veces se ha visto y desde qué dirección IP.',
          'Datos técnicos: dirección IP, fecha y hora y acciones, con fines de seguridad, limitación de solicitudes y registro de auditoría. Las cookies de sesión se almacenan en nuestros servidores únicamente como hash.',
          'Datos de facturación: plan, estado de la suscripción e identificadores de cliente y suscripción de Creem. No recibimos ni almacenamos números de tarjeta.',
        ],
      },
      {
        heading: '2. Cómo utilizamos los datos',
        body: [
          'Para prestar el Servicio: autenticar a los usuarios, entregar los enlaces, mostrar los presupuestos, registrar visitas y firmas, generar el certificado firmado y enviar las notificaciones relacionadas.',
          'Para proteger el Servicio: prevenir abusos, investigar incidentes y mantener registros de auditoría.',
          'Para facturar las suscripciones y cumplir obligaciones legales y fiscales.',
          'No vendemos datos personales ni utilizamos los presupuestos o las firmas con fines publicitarios o para entrenar modelos de aprendizaje automático.',
        ],
      },
      {
        heading: '3. Cookies',
        body: ['Solo utilizamos cookies esenciales: una cookie de sesión para mantener tu sesión iniciada y una cookie de preferencias que recuerda tu idioma (inglés, coreano, japonés o español). No utilizamos cookies publicitarias ni de seguimiento entre sitios.'],
      },
      {
        heading: '4. Encargados del tratamiento',
        body: [
          'Hostinger (alojamiento de servidores y almacenamiento de datos), Cloudflare (distribución de red y protección contra DDoS), Creem (pagos, como comerciante registrado) y, cuando esté activado, un proveedor de envío de correos transaccionales.',
          'Estos proveedores tratan los datos siguiendo nuestras instrucciones y pueden hacerlo fuera de tu país, con las garantías adecuadas.',
        ],
      },
      {
        heading: '5. Conservación',
        body: [
          'Los datos del espacio de trabajo, los presupuestos, los registros de firma y los registros de auditoría se conservan mientras el espacio de trabajo esté activo (los registros firmados sirven a ambas partes como prueba de un acuerdo) y se eliminan en un plazo de 30 días desde el cierre de la cuenta, salvo que la ley exija un periodo más largo.',
          'Los registros de facturación se conservan durante el periodo que exija la normativa fiscal (por lo general, cinco años en Corea).',
        ],
      },
      {
        heading: '6. Seguridad',
        body: ['El tráfico se cifra en tránsito (TLS). Los espacios de trabajo están aislados de forma lógica, los enlaces de los presupuestos están firmados criptográficamente y se pueden revocar, cada documento firmado tiene una huella SHA-256 que permite detectar cambios posteriores y los accesos quedan registrados.'],
      },
      {
        heading: '7. Tus derechos',
        body: [
          `Puedes solicitar el acceso, la rectificación, la supresión o la exportación de tus datos personales, u oponerte a su tratamiento, escribiendo a ${E}. Respondemos en un plazo de 30 días.`,
          'Si eres un Cliente que ha recibido o firmado un presupuesto, ponte primero en contacto con la organización que te lo envió; le ayudaremos a responder a tu solicitud.',
        ],
      },
      { heading: '8. Cambios', body: ['Publicaremos cualquier cambio en esta página y actualizaremos la fecha indicada arriba. Los cambios importantes se notifican por correo a los propietarios de los espacios de trabajo.'] },
      { heading: '9. Contacto', body: [`Responsable de privacidad: ${BUSINESS.representative}, ${E}.`] },
    ],
  },
  refund: {
    title: 'Política de reembolso',
    intro: `Esta Política se aplica a las suscripciones de pago de QuoteSign (Pro y Business) vendidas por ${BUSINESS.name}. Los pagos los procesa Creem, nuestro comerciante registrado (merchant of record).`,
    sections: [
      {
        heading: '1. Garantía de devolución de 14 días',
        body: ['Si no te convence, solicita el reembolso en un plazo de 14 días desde tu primer pago de un plan de pago y te devolveremos el importe íntegro. Esta garantía se aplica una sola vez por espacio de trabajo.'],
      },
      {
        heading: '2. Renovaciones',
        body: ['Las suscripciones se renuevan mensualmente. Por lo general, los pagos de renovación no son reembolsables, pero si se te ha cobrado una renovación que no querías, escríbenos en un plazo de 7 días desde el cargo y te la reembolsaremos si no se han utilizado las funciones de pago en ese periodo.'],
      },
      {
        heading: '3. Cancelación',
        body: ['Puedes cancelar en cualquier momento desde el portal de clientes enlazado en la página de facturación. Tu plan sigue activo hasta el final del periodo ya pagado y, después, el espacio de trabajo pasa al plan Free. Al cancelar no se elimina ningún dato.'],
      },
      {
        heading: '4. Problemas del servicio y cobros duplicados',
        body: ['Si el Servicio no ha estado disponible de forma sustancial, o si se te ha cobrado dos veces o por error, te reembolsaremos el importe afectado con independencia de los plazos anteriores.'],
      },
      {
        heading: '5. Cómo solicitar un reembolso',
        body: [`Escribe a ${E} desde el correo de tu cuenta e indica el nombre del espacio de trabajo y la fecha del pago. Los reembolsos aprobados se devuelven al método de pago original, normalmente en un plazo de 5 a 10 días hábiles.`],
      },
      { heading: '6. Derechos legales', body: ['Nada de lo dispuesto en esta Política limita los derechos que te reconoce la normativa imperativa de protección de los consumidores.'] },
    ],
  },
};

const CONTENT: Record<Locale, Record<LegalDoc, LegalContent>> = { en, ko, ja, es };

export function getLegal(doc: LegalDoc, locale: Locale): LegalContent {
  return CONTENT[locale][doc];
}
