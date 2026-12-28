// Loaded into the E2E server only: answers for the social login providers, which cannot be reached in tests.
// The "code" a test passes to the callback is the base64url JSON of the person who logs in.
const real = globalThis.fetch;
const HOSTS = ['oauth2.googleapis.com', 'openidconnect.googleapis.com', 'login.microsoftonline.com', 'graph.microsoft.com', 'github.com', 'api.github.com', 'kauth.kakao.com', 'kapi.kakao.com'];

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!HOSTS.includes(url.host)) return real(input, init);
  if (init?.method === 'POST') return Response.json({ access_token: new URLSearchParams(String(init.body)).get('code') });
  const { id, email, name } = JSON.parse(Buffer.from(new Headers(init?.headers).get('authorization').slice('Bearer '.length), 'base64url').toString());
  if (url.pathname === '/user/emails') return Response.json([{ email, primary: true, verified: true }]);
  if (url.host === 'kapi.kakao.com') return Response.json({ id, kakao_account: { email, is_email_valid: true, is_email_verified: true, profile: { nickname: name } } });
  return Response.json({ id, sub: id, email, email_verified: true, name });
};
