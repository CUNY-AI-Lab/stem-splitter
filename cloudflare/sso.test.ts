import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestIdentityIssuer, TEST_SUBJECTS } from '@cuny-ai-lab/cail-identity/testing';
import { authenticatedRequest, handleAuth, LOGIN_COOKIE, SESSION_COOKIE, safeNext, type WorkerIdentity, type SsoEnv } from './sso.ts';

const origin = 'https://stem-splitter.ailab-452.workers.dev';
const preview = 'https://cail-stem-splitter-preview.ailab-452.workers.dev';
const code = 'a0000000-0000-4000-8000-000000000001';
const token = code + '.' + 's'.repeat(43);
const issuer = await createTestIdentityIssuer();
function fixture() {
  let challenge = '', state = '', used = false, revoked = false, calls = 0;
  const client: WorkerIdentity = {
    async begin(c, s) { challenge = c; state = s; return { url: 'https://tools.ailab.gc.cuny.edu/worker-login?request=' + code }; },
    async redeem(c, verifier) {
      const expected = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
      if (c !== code || expected !== challenge || used) throw new Error('Rejected');
      used = true;
      return { ok: true, token, expiresAt: Date.now() + 60000 };
    },
    async identities(t) { calls++; return t === token && used && !revoked ? { ok: true, appJwt: 'server-app-jwt', gatewayJwt: 'never-forward', workspaceJwt: null } : { ok: false, status: 401 }; },
    async revoke() { revoked = true; return {}; },
  };
  const env: SsoEnv = { PUBLIC_BASE_URL: origin, CANONICAL_BASE_URL: origin, IDENTITY: client, REQUEST_LIMIT: { limit: async () => ({ success: true }) }, CAIL_IDENTITY_JWKS: issuer.jwksJson };
  const request = (path: string, init?: RequestInit) => new Request(origin + path, init);
  return { env, client, request, state: () => state, calls: () => calls };
}
const pair = (response: Response, name: string) => response.headers.getSetCookie().find(c => c.startsWith(name + '='))!.split(';')[0];

test('classroom sign-in preserves only scoped local destinations through the handoff', async () => {
  const course = '/classroom.html?course=msh-245-the-american-musical-experience-fall-2026-01';
  const destinations = ['/classroom.html', course, `${course}&folder=${code}`, `${course}&job=${code}`];
  for (const next of destinations) {
    assert.equal(safeNext(next), next);
    const f = fixture();
    const start = await handleAuth(f.request('/auth/login?next=' + encodeURIComponent(next)), f.env);
    const callback = await handleAuth(f.request(`/auth/callback?code=${code}&state=${f.state()}`, {
      headers: { Cookie: pair(start, LOGIN_COOKIE) },
    }), f.env);
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get('location'), next);
  }
  for (const next of [`${course}&next=//attacker.test`, `${course}&folder=../../auth/logout`,
    `${course}&folder=${code}&job=${code}`, `${course}#private`, '/classroom.html?course=search',
    '//attacker.test/classroom.html', '/classroom.html?course=%2f%2fattacker.test', '/classroom.html?course=bad&course=good']) {
    assert.equal(safeNext(next), '/');
  }
});

test('browser sign-in failures offer safe recovery while JSON clients keep the auth contract', async () => {
  const f = fixture();
  const path = '/auth/callback?code=private-code&state=private-state&next=https://attacker.test';
  const browser = await handleAuth(f.request(path, { headers: { Accept: 'text/html' } }), f.env);
  assert.equal(browser.status, 401);
  assert.match(browser.headers.get('content-type')!, /text\/html/);
  assert.match(browser.headers.get('cache-control')!, /no-store/);
  assert.equal(browser.headers.get('referrer-policy'), 'no-referrer');
  const html = await browser.text();
  assert.match(html, /href="\/auth\/login"/);
  assert.doesNotMatch(html, /My account|href="\/account.html"/);
  assert.doesNotMatch(html, /private-code|private-state|attacker\.test|admission_required/);
  assert.equal(browser.headers.getSetCookie().length, 1);
  assert.match(pair(browser, LOGIN_COOKIE), /=\s*$/);
  const json = await handleAuth(f.request(path, { headers: { Accept: 'application/json' } }), f.env);
  assert.equal(json.status, 401);
  assert.equal((await json.json()).error.code, 'authentication_required');
  const background = await handleAuth(f.request(path, { headers: { Accept: 'text/html', 'Sec-Fetch-Dest': 'empty' } }), f.env);
  assert.equal(background.status, 401);
  assert.equal((await background.json()).error.code, 'authentication_required');
  assert.equal(f.calls(), 0);
});

test('browser recovery distinguishes denied admission, unavailable sign-in and rate limits', async () => {
  for (const status of [403, 503]) {
    const f = fixture();
    const start = await handleAuth(f.request('/auth/login'), f.env);
    const pending = pair(start, LOGIN_COOKIE);
    const response = await handleAuth(f.request(`/auth/callback?code=${code}&state=${f.state()}`, {
      headers: { Accept: 'text/html', Cookie: pending },
    }), { ...f.env, IDENTITY: { ...f.client, redeem: async () => ({ ok: false as const, status }) } });
    assert.equal(response.status, status);
    const html = await response.text();
    assert.match(html, status === 403 ? /href="https:\/\/ailab.gc.cuny.edu\/request-access\/"/ : /Sign-in is temporarily unavailable/);
    assert.doesNotMatch(html, /CUNY Login|My account/);
    if (status === 503) assert.match(html, />Retry<\/a>/);
    assert.ok(response.headers.getSetCookie().every(value => !value.startsWith(SESSION_COOKIE + '=')));
  }
  const f = fixture();
  const request = f.request('/auth/login', { headers: { Accept: 'text/html' } });
  const missing = await handleAuth(request, { ...f.env, IDENTITY: undefined });
  assert.equal(missing.status, 503);
  assert.match(await missing.text(), /Sign-in is temporarily unavailable/);
  const limited = await handleAuth(request, { ...f.env, REQUEST_LIMIT: { limit: async () => ({ success: false }) } });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  assert.match(await limited.text(), /Wait a minute/);
  const exception = await handleAuth(request, { ...f.env, IDENTITY: { ...f.client, begin: async () => { throw new Error('private provider detail'); } } });
  assert.equal(exception.status, 503);
  assert.doesNotMatch(await exception.text(), /private provider detail/);
});

test('verified sessions navigate home after an expired callback, without replay, renewal or untrusted redirects', async () => {
  const f = fixture();
  const appJwt = await issuer.mintIdentityJwt({ audience: 'cail:stem-splitter', subject: TEST_SUBJECTS.alice });
  let checks = 0;
  const env = { ...f.env, IDENTITY: { ...f.client,
    identities: async () => { checks++; return { ok: true as const, appJwt, gatewayJwt: 'unused', workspaceJwt: null }; },
    begin: async () => { throw new Error('must not start another login'); },
    redeem: async () => { throw new Error('must not replay the callback'); },
    revoke: async () => { throw new Error('must not revoke the existing session'); },
  } };
  const headers = { Accept: 'text/html', Cookie: `${SESSION_COOKIE}=${token}` };
  for (const path of ['/auth/callback?code=expired&state=old&next=//attacker.test', '/auth/callback?code=expired&state=old&next=/teacher.html']) {
    const response = await handleAuth(f.request(path, { headers }), env);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/');
    assert.equal(await response.text(), '');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.match(response.headers.get('cache-control')!, /no-store/);
    assert.ok(response.headers.getSetCookie().every(value => value.startsWith(LOGIN_COOKIE + '=') && value.includes('Max-Age=0')));
  }
  for (const [next, target] of [['/teacher.html', '/teacher.html'], ['//attacker.test', '/'], ['/?job=49b9865f-523c-4f8d-bcc2-d2ea5e2be7b2', '/?job=49b9865f-523c-4f8d-bcc2-d2ea5e2be7b2']]) {
    const response = await handleAuth(f.request('/auth/login?next=' + next, { headers }), env);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), target);
    assert.equal(response.headers.has('set-cookie'), false);
  }
  const expiredPending = encodeURIComponent(JSON.stringify({ state: 'a'.repeat(43), verifier: 'b'.repeat(43), next: '/teacher.html', expiresAt: Date.now() - 1000 }));
  const expired = await handleAuth(f.request('/auth/callback?code=' + code + '&state=' + 'a'.repeat(43), {
    headers: { ...headers, Cookie: `${SESSION_COOKIE}=${token}; ${LOGIN_COOKIE}=${expiredPending}` },
  }), env);
  assert.equal(expired.status, 303);
  assert.equal(expired.headers.get('location'), '/');
  assert.ok(expired.headers.getSetCookie().every(value => value.startsWith(LOGIN_COOKIE + '=') && value.includes('Max-Age=0')));
  assert.equal(checks, 6);
  const json = await handleAuth(f.request('/auth/callback?code=expired', {
    headers: { ...headers, Accept: 'application/json' },
  }), env);
  assert.equal(json.status, 401);
  assert.equal(checks, 6);
});

test('missing, malformed or ambiguous cookies never count as an existing session', async () => {
  const f = fixture();
  for (const Cookie of ['', `${SESSION_COOKIE}=forged`, `${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}=${token}`]) {
    const response = await handleAuth(f.request('/auth/callback?code=expired', { headers: { Accept: 'text/html', Cookie } }), f.env);
    assert.equal(response.status, 401);
    assert.equal(response.headers.has('location'), false);
    assert.match(await response.text(), />CUNY Login<\/a>/);
  }
  assert.equal(f.calls(), 0);
});

test('expired sessions offer login, revoked access offers help, and unverified sessions offer only Retry', async () => {
  const f = fixture();
  const headers = { Accept: 'text/html', Cookie: `${SESSION_COOKIE}=${token}` };
  for (const status of [401, 403, 503, 500]) {
    const response = await handleAuth(f.request('/auth/callback?code=expired', { headers }), {
      ...f.env, IDENTITY: { ...f.client, identities: async () => ({ ok: false as const, status }) },
    });
    assert.equal(response.status, status === 500 ? 503 : status);
    assert.equal(response.headers.has('location'), false);
    const html = await response.text();
    assert.doesNotMatch(html, /My account/);
    assert.match(html, status === 401 ? />CUNY Login<\/a>/ : status === 403 ? />Request Lab access<\/a>/ : />Retry<\/a>/);
    assert.equal(html.includes('href="https://ailab.gc.cuny.edu/faq/#class-review"'), status === 403);
    if (status !== 401) assert.doesNotMatch(html, /CUNY Login/);
  }
  const wrongAudience = await issuer.mintIdentityJwt({ audience: 'cail:gateway', subject: TEST_SUBJECTS.alice });
  for (const appJwt of ['forged', wrongAudience]) {
    const response = await handleAuth(f.request('/auth/callback?code=expired', { headers }), {
      ...f.env, IDENTITY: { ...f.client, identities: async () => ({ ok: true as const, appJwt, gatewayJwt: 'unused', workspaceJwt: null }) },
    });
    assert.equal(response.status, 503);
    assert.match(await response.text(), />Retry<\/a>/);
    assert.equal(response.headers.has('location'), false);
  }
  const unavailable = await handleAuth(f.request('/auth/login', { headers }), {
    ...f.env, IDENTITY: { ...f.client, identities: async () => { throw new Error('private error'); } },
  });
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(await unavailable.text(), /CUNY Login|My account|private error/);
  assert.equal(f.state(), '');
});

test('CUNY handoff: S256 proof, host-only cookies, clean return, private JWT forwarding and logout', async () => {
  const f = fixture();
  let guestRevocations=0;f.env.guestSignout=async()=>{guestRevocations++;};
  const start = await handleAuth(f.request('/auth/login?next=/teacher.html'), f.env);
  assert.equal(start.status, 303);
  assert.match(start.headers.get('location')!, /^https:\/\/tools\.ailab\.gc\.cuny\.edu\/worker-login/);
  const pending = pair(start, LOGIN_COOKIE);
  assert.match(start.headers.get('set-cookie')!, /Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600/);
  const callback = await handleAuth(f.request(`/auth/callback?code=${code}&state=${f.state()}`, { headers: { Cookie: pending } }), f.env);
  assert.equal(callback.status, 303);
  assert.equal(guestRevocations,0,'sign-in preserves guest proof until account persistence');
  assert.doesNotMatch(callback.headers.get('set-cookie')??'',/__Host-stem-guest=/);
  assert.equal(callback.headers.get('location'), '/teacher.html');
  assert.match(callback.headers.get('cache-control')!, /no-store/);
  assert.equal(callback.headers.get('referrer-policy'), 'no-referrer');
  const session = pair(callback, SESSION_COOKIE);
  const internal = await authenticatedRequest(f.request('/api/account', { headers: { Cookie: session + '; unrelated=secret', Authorization: 'Bearer untrusted', 'x-cail-identity-jwt': 'forged', 'x-cail-gateway-identity-jwt': 'forged' } }), f.env);
  assert.ok(internal instanceof Request);
  assert.equal(internal.headers.get('x-cail-identity-jwt'), 'server-app-jwt');
  for (const header of ['cookie', 'authorization', 'x-cail-gateway-identity-jwt']) assert.equal(internal.headers.get(header), null);
  assert.equal((await handleAuth(f.request('/auth/logout', { method: 'POST', headers: { Cookie: session, Origin: origin } }), f.env)).status, 303);
  assert.equal((await authenticatedRequest(f.request('/api/account', { headers: { Cookie: session } }), f.env) as Response).status, 401);
});

test('logout clears browser cookies during identity outages and without an active session', async () => {
  const f = fixture();
  const request = f.request('/auth/logout', { method: 'POST', headers: { Origin: origin, Cookie: `${SESSION_COOKIE}=${token}` } });
  for (const client of [undefined, { ...f.client, revoke: async () => { throw new Error('private'); } }]) {
    const response = await handleAuth(request, { ...f.env, IDENTITY: client });
    assert.equal(response.status, 503);
    assert.equal(response.headers.getSetCookie().length, 3);
    assert.ok(response.headers.getSetCookie().every(value => value.includes('Max-Age=0')));
    assert.match(await response.text(), /Signed out of this browser/);
  }
  const anonymous = await handleAuth(f.request('/auth/logout', { method: 'POST', headers: { Origin: origin } }), { ...f.env, IDENTITY: undefined });
  assert.equal(anonymous.status, 303);
  assert.equal(anonymous.headers.get('location'), '/');
  assert.equal(anonymous.headers.getSetCookie().length, 3);
  const unsafe = await handleAuth(f.request('/auth/logout', { method: 'POST', headers: { Origin: 'null' } }), f.env);
  assert.equal(unsafe.status, 403);
  assert.equal(unsafe.headers.has('set-cookie'), false);
});

test('state/cookie/proof expiry, duplicate parameters, replay and redirect injection fail closed', async () => {
  const f = fixture();
  const start = await handleAuth(f.request('/auth/login?next=//attacker.test'), f.env);
  const pending = pair(start, LOGIN_COOKIE);
  const callback = `/auth/callback?code=${code}&state=${f.state()}`;
  for (const [path, cookie] of [[callback, ''], [callback + '&state=duplicate', pending], [callback.replace(f.state(), 'b'.repeat(43)), pending], [callback, pending + '; ' + pending]]) {
    assert.equal((await handleAuth(f.request(path, { headers: { Cookie: cookie } }), f.env)).status, 401);
  }
  const expired = JSON.parse(decodeURIComponent(pending.slice(pending.indexOf('=') + 1)));
  expired.expiresAt = Date.now() - 1;
  assert.equal((await handleAuth(f.request(callback, { headers: { Cookie: LOGIN_COOKIE + '=' + encodeURIComponent(JSON.stringify(expired)) } }), f.env)).status, 401);
  const result = await handleAuth(f.request(callback, { headers: { Cookie: pending } }), f.env);
  assert.equal(result.headers.get('location'), '/');
  assert.equal((await handleAuth(f.request(callback, { headers: { Cookie: pending } }), f.env)).status, 503);
  for (const value of ['//attacker.test', '/auth/logout', '/%2f%2fattacker.test', '/\\attacker.test', '/api/account', '/?next=//attacker.test']) assert.equal(safeNext(value), '/');
});

test('browser JWTs cannot authenticate; writes and logout reject missing/cross origins before RPC', async () => {
  const f = fixture();
  assert.equal((await authenticatedRequest(f.request('/api/account', { headers: { 'x-cail-identity-jwt': 'even-a-valid-jwt' } }), f.env) as Response).status, 401);
  for (const headers of [{}, { Origin: 'https://attacker.test' }, { Origin: origin, 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'https://tools.ailab.gc.cuny.edu' }]) {
    const init = { method: 'POST', headers: { Cookie: `${SESSION_COOKIE}=${token}`, ...headers } };
    assert.equal((await authenticatedRequest(f.request('/api/jobs', init), f.env) as Response).status, 403);
    assert.equal((await handleAuth(f.request('/auth/logout', init), f.env)).status, 403);
  }
  assert.equal(f.calls(), 0);
  assert.equal((await handleAuth(f.request('/auth/logout'), f.env)).status, 405);
  const webhook = await authenticatedRequest(f.request('/api/webhooks/separation?token=capability', { method: 'POST', headers: { Cookie: 'secret', 'x-cail-identity-jwt': 'untrusted' } }), f.env);
  assert.ok(webhook instanceof Request);
  assert.equal(webhook.headers.get('cookie'), null);
  assert.equal(webhook.headers.get('x-cail-identity-jwt'), null);
});

test('preview and canonical origins use separate deployment-pinned capabilities; unknown origins cannot start login', async () => {
  const canonical = fixture(), candidate = fixture();
  const env = { ...canonical.env, PUBLIC_BASE_URL: preview, PREVIEW_IDENTITY: candidate.client };
  await handleAuth(new Request(preview + '/auth/login'), env);
  assert.notEqual(candidate.state(), '');
  assert.equal(canonical.state(), '');
  await handleAuth(new Request(origin + '/auth/login'), env);
  assert.notEqual(canonical.state(), '');
  assert.equal((await handleAuth(new Request('https://attacker.test/auth/login'), env)).status, 403);
  assert.equal((await handleAuth(new Request(preview + '/auth/login'), { ...env, PREVIEW_IDENTITY: undefined })).status, 503);
});

test('revoked membership, receiver errors, missing bindings and malformed grants fail closed', async () => {
  const f = fixture();
  const request = f.request('/api/account', { headers: { Cookie: `${SESSION_COOKIE}=${token}` } });
  for (const status of [401, 403, 503, 500]) {
    const client = { ...f.client, identities: async () => ({ ok: false as const, status }) };
    assert.equal((await authenticatedRequest(request, { ...f.env, IDENTITY: client }) as Response).status, status === 500 ? 503 : status);
  }
  assert.equal((await authenticatedRequest(request, { ...f.env, IDENTITY: undefined }) as Response).status, 503);
  assert.equal((await authenticatedRequest(request, { ...f.env, IDENTITY: { ...f.client, identities: async () => { throw new Error('private'); } } }) as Response).status, 503);
  const badStart = await handleAuth(f.request('/auth/login'), { ...f.env, IDENTITY: { ...f.client, begin: async () => ({ url: 'https://attacker.test/worker-login' }) } });
  assert.equal(badStart.status, 503);
  assert.equal(badStart.headers.has('set-cookie'), false);
});

test('model actions require exact same-subject app and Gateway legs before forwarding', async () => {
  const f = fixture();
  const appJwt = await issuer.mintIdentityJwt({ audience: 'cail:stem-splitter', subject: TEST_SUBJECTS.alice });
  let gatewayJwt = await issuer.mintIdentityJwt({ audience: 'cail:gateway', subject: TEST_SUBJECTS.alice });
  const env = { ...f.env, IDENTITY: { ...f.client, identities: async () => ({ ok: true as const, appJwt, gatewayJwt, workspaceJwt: null }) } };
  const requestId = '01900000-0000-7000-8000-000000000001';
  const request = f.request('/api/jobs/owned/guide', { method: 'POST', headers: { Origin: origin, Cookie: `${SESSION_COOKIE}=${token}`, 'x-cail-request-id': requestId, 'x-cail-metadata': '{"private":"untrusted"}' } });
  const accepted = await authenticatedRequest(request, env);
  assert.ok(accepted instanceof Request);
  assert.equal(accepted.headers.get('x-cail-gateway-identity-jwt'), gatewayJwt);
  assert.equal(accepted.headers.get('x-cail-request-id'), requestId);
  assert.equal(accepted.headers.get('x-cail-metadata'), null);
  for (const next of [await issuer.mintIdentityJwt({ audience: 'cail:gateway', subject: TEST_SUBJECTS.bob }), await issuer.mintIdentityJwt({ audience: ['cail:gateway'], subject: TEST_SUBJECTS.alice }), 'forged']) {
    gatewayJwt = next;
    assert.equal((await authenticatedRequest(request, env) as Response).status, 401);
  }
  const misconfigured = await authenticatedRequest(f.request('/api/account'), { ...env, CAIL_IDENTITY_JWKS: '{}' }) as Response;
  assert.equal(misconfigured.status, 503);
  assert.equal((await misconfigured.json()).error.code, 'identity_unavailable');
});

test('sign-in help is public during outages, preserves safe destinations and never starts or changes a session', async () => {
  const f=fixture();let calls=0;
  const unavailable={...f.env, IDENTITY:{...f.client,begin:async()=>{calls++;throw new Error('offline');}}};
  for(const next of ['/account.html','/teacher.html',`/?job=${code}`,'https://attacker.test/"<script>','/auth/logout']){
    const response=await handleAuth(f.request('/auth/help?next='+encodeURIComponent(next)+'&state=private-state&code=private-code'),unavailable);
    assert.equal(response.status,200);assert.equal(response.headers.getSetCookie().length,0);
    assert.match(response.headers.get('cache-control')!,/no-store/);
    const html=await response.text();assert.ok(html.includes('/auth/login?next='+encodeURIComponent(safeNext(next))));
    assert.match(html,/private or incognito/);assert.match(html,/Guest work stays in the browser/);
    assert.doesNotMatch(html,/attacker|<script>|private-state|private-code/);
  }
  assert.equal(calls,0);assert.equal(f.calls(),0);
  assert.equal((await handleAuth(f.request('/auth/help'),{...f.env,IDENTITY:undefined})).status,200);
  assert.equal((await handleAuth(f.request('/auth/help',{method:'POST'}),f.env)).status,405);
});

test('background sign-in logging counts attempts, new sessions and failures without storing credentials', async () => {
  const { SqliteD1 } = await import('../server/d1.ts');
  const { readFileSync } = await import('node:fs');
  const { recordSignInUse, usageSummary } = await import('../src/reliability/observability.ts');
  const db = new SqliteD1(':memory:');
  db.applySchema(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const env = { AUTH_MODE: 'cail', PUBLIC_BASE_URL: origin, DB: db } as any;
  const f = fixture();
  const run = async (request: Request, sso = f.env) => {
    const response = await handleAuth(request, sso);
    await recordSignInUse(env, request, response, Date.now());
    return response;
  };
  const start = await run(f.request('/auth/login?next=private-value'));
  const callbackPath = `/auth/callback?code=${code}&state=${f.state()}`;
  const done = await run(f.request(callbackPath, { headers: { Cookie: pair(start, LOGIN_COOKIE) } }));
  assert.equal(done.status, 303);
  await run(f.request('/auth/callback?code=private-code&state=private-state'));
  await run(f.request('/auth/login'), { ...f.env, REQUEST_LIMIT: { limit: async () => ({ success: false }) } });
  await run(f.request('/auth/login'), { ...f.env, IDENTITY: undefined });
  const deniedFixture = fixture();
  const pending = await run(deniedFixture.request('/auth/login'), deniedFixture.env);
  await run(deniedFixture.request(`/auth/callback?code=${code}&state=${deniedFixture.state()}`, { headers: { Cookie: pair(pending, LOGIN_COOKIE) } }),
    { ...deniedFixture.env, IDENTITY: { ...deniedFixture.client, redeem: async () => ({ ok: false, status: 403 }) } });
  const jwt = await issuer.mintIdentityJwt({ audience: 'cail:stem-splitter', subject: TEST_SUBJECTS.alice });
  const reuse = { ...f.env, IDENTITY: { ...f.client, identities: async () => ({ ok: true as const, appJwt: jwt, gatewayJwt: 'unused', workspaceJwt: null }) } };
  for (const path of ['/auth/login', '/auth/callback?code=expired']) {
    const response = await run(f.request(path, { headers: { Accept: 'text/html', Cookie: `${SESSION_COOKIE}=${token}` } }), reuse);
    assert.equal(response.status, 303);
  }
  await run(f.request('/auth/help'));
  await run(f.request('/auth/login', { method: 'POST' }));
  const rows = (await db.prepare('SELECT * FROM usage_events').all()).results as any[];
  const count = (type: string) => rows.filter(row => row.event_type === type).length;
  assert.equal(count('signin_attempt'), 5);
  assert.equal(count('signin_success'), 1);
  assert.equal(count('signin_failure'), 4);
  assert.equal(count('signin_session_reused'), 2);
  for (const secret of [code, token, f.state(), jwt, 'private-code', 'private-state', 'private-value', 'verifier', 'Cookie']) assert.equal(JSON.stringify(rows).includes(secret), false);
  assert.ok(rows.every(row => row.source === 'server' && row.at > 0));
  const summary = await usageSummary(db, 1);
  assert.ok(summary.uses.some((row: any) => row.event_type === 'signin_success' && row.count === 1));
  await recordSignInUse({ ...env, DB: { batch: async () => { throw new Error('private DB error'); }, prepare: db.prepare.bind(db) } },
    f.request('/auth/login'), start, Date.now());
  assert.equal(start.status, 303);
});

test('report profile stays in the private report handler', async () => {
  const {env,client,request} = fixture();
  const profile = {name:'Fixture Student',email:'fixture@college.edu'};
  const purposes: unknown[] = [];
  client.identities = async (_token,purpose) => {
    purposes.push(purpose);
    return {ok:true,appJwt:'fixture-app-jwt',gatewayJwt:'fixture-gateway-jwt',workspaceJwt:null,reporter:profile};
  };
  const init = {headers:{cookie:SESSION_COOKIE+'='+token}};
  let selected;
  const internal = await authenticatedRequest(request('/api/bug-reports/session',init),env,value=>{selected=value});
  assert.ok(internal instanceof Request);
  assert.deepEqual(selected,profile);
  assert.doesNotMatch(JSON.stringify([...internal.headers]),/fixture@college.edu/);
  await authenticatedRequest(request('/api/account',init),env);
  assert.deepEqual(purposes,['private_report',undefined]);
});
