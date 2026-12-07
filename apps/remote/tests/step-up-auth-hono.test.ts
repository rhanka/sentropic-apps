import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PASSKEY_FRESH_ACR,
  type BeginStepUpInput,
  type SiteLoginHandle,
  type StepUpBinding,
  type StepUpInitiation,
  type StepUpPurpose,
} from '@sentropic/auth-hono/site-login';

// The 0.19.0 pin: the only `acr` accepted at login and at step-up, compared by
// strict string equality (`payload['acr'] !== policy.requiredAcr` in the
// published router). The bare word `passkey-fresh` is a prose nickname and is
// refused, as is any case variation. `isPasskeyFreshAcr` has no published
// equivalent in 0.19.0: callers compare with `===` directly.
function isAcceptedAcr(value: unknown): boolean {
  return value === PASSKEY_FRESH_ACR;
}

test('should pin the exact published PASSKEY_FRESH_ACR wire value and compare it by strict equality', () => {
  assert.equal(PASSKEY_FRESH_ACR, 'urn:sentropic:loa:passkey-fresh');
  assert.equal(isAcceptedAcr('urn:sentropic:loa:passkey-fresh'), true);
  // SAT-03: the bare word is a prose nickname — never sent, stored or compared.
  assert.equal(isAcceptedAcr('passkey-fresh'), false);
  assert.equal(isAcceptedAcr('URN:SENTROPIC:LOA:PASSKEY-FRESH'), false);
  assert.equal(isAcceptedAcr(undefined), false);
  assert.equal(isAcceptedAcr(null), false);
});

test('should carry server-derived step-up input through the published types', () => {
  // `purpose` is the published StepUpPurpose union: server-derived, never
  // accepted from a client. `site-login` is deliberately absent from it.
  const purpose: StepUpPurpose = 'operate-acquire';
  const initiation: StepUpInitiation = 'programmatic';
  const binding: StepUpBinding = {
    kind: 'connection',
    value: 'conn_AAAAAAAAAAAAAAAAAAAAAA',
  };
  const input: BeginStepUpInput = {
    purpose,
    targetId: 'remote-preprod:conn_AAAAAAAAAAAAAAAAAAAAAA:ch_AAAAAAAAAAAAAAAAAAA',
    returnTo: '/auth/step-up/done',
  };
  assert.deepEqual(input, {
    purpose: 'operate-acquire',
    targetId: 'remote-preprod:conn_AAAAAAAAAAAAAAAAAAAAAA:ch_AAAAAAAAAAAAAAAAAAA',
    returnTo: '/auth/step-up/done',
  });
  assert.equal(initiation, 'programmatic');
  assert.deepEqual(binding, { kind: 'connection', value: 'conn_AAAAAAAAAAAAAAAAAAAAAA' });

  // Both server calls live on SiteLoginHandle (built by `createSiteLogin` in
  // the owning server lane), never in the browser bundle: `beginStepUp` keeps
  // the route's checks and answers 303 + `__Host-<site>_stepup`, while under
  // `stepUpInitiation: 'programmatic'` the `POST <mount>/step-up` route itself
  // answers `404 { code: 'step_up_route_disabled' }` for every caller and every
  // content type. `revokeStepUpAuthorizations` is synchronous in 0.19.0.
  const beginStepUp: SiteLoginHandle['beginStepUp'] = async (
    _request: Request,
    _input: BeginStepUpInput,
  ): Promise<Response> => new Response(null, { status: 303 });
  const revoke: SiteLoginHandle['revokeStepUpAuthorizations'] = (
    _siteSessionId: string,
    _binding?: StepUpBinding,
  ): void => {};
  assert.equal(typeof beginStepUp, 'function');
  assert.equal(typeof revoke, 'function');
});
