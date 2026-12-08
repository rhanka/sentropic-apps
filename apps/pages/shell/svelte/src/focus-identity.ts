// FOCUS-CSP-PAGES I3: shell-side identity state (§4.4.1) — post-load challenge,
// one establishment opportunity per shell-assigned generation, pending-response
// binding, restoration de-establishment and point-of-use reproof. Pure: the
// caller (review-frame/Reader) performs every origin/source check, challenge
// send, banner note and API call. Dormant until the single gate (pin 0.3.0 +
// secret) arms it; production stays byte-identical to #53 until then.
// Densified to the focus-csp.ts one-line style for the ≤150 ceiling (M6).

export type FocusReadyInput = { challenge?: unknown; docToken?: unknown };
export type FocusAction =
  | { kind: 'verify'; token: string } | { kind: 'banner-only' } | { kind: 'resend'; challenge: string }
  | { kind: 'drop' } | { kind: 'dropped' } | { kind: 'reproof-ok' } | { kind: 'reproof-failed' };

const TOKEN = /^v1\.[A-Za-z0-9_-]{43}$/;
const FORBIDDEN = ['documentPath', 'pathname', 'path', 'url', 'origin', 'release', 'releaseId',
  'renderVersion', 'session', 'method', 'header', 'headers', 'document', 'artifact'];

/** ≥128 random bits, unique per challenge value within the shell session. */
export function newChallenge(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += alphabet[(n >>> 18) & 63] + alphabet[(n >>> 12) & 63] + alphabet[(n >>> 6) & 63] + alphabet[n & 63];
  }
  return out.slice(0, 43);
}

export type FocusIdentity = {
  assign(): void; onLoad(assigned: boolean): { challenge: string }; handleReady(input: Record<string, unknown>): FocusAction;
  verificationTicket(): number; verificationAccepted(ticket: number): boolean; verificationResolved(ok: boolean): void;
  beginReproof(): { challenge: string } | null; reproofTimedOut(): void; onShellRestore(): void; onServerReject(): void;
  isEstablished(): boolean; canAnchored(): boolean; canDispatch(): boolean; hasOpportunity(): boolean; currentChallenge(): string | null;
};

export function createFocusIdentity(): FocusIdentity {
  let generation = 0;
  let awaiting = true;
  let challenge: string | null = null;
  let transmissions = 0;
  let opportunity = false;
  let established = false;
  let suspended = false;
  let retained: string | null = null;
  let ticket = 0;
  let ticketGeneration = -1;
  // De-establishment keeps the in-force challenge (re-sends re-use it) but drops
  // every usable claim: opportunity, establishment, suspension, token.
  const deestablish = () => {
    opportunity = false; established = false; suspended = false; retained = null;
  };
  // A generation increment drops the in-force challenge with everything else.
  const invalidate = () => {
    deestablish(); challenge = null; transmissions = 0;
  };
  const issue = (): { challenge: string } => {
    challenge = newChallenge(); transmissions = 1;
    return { challenge };
  };
  return {
    assign() {
      generation += 1; awaiting = true; invalidate();
    },
    onLoad(assigned: boolean) {
      generation += 1;
      if (!assigned) invalidate();
      awaiting = false;
      // The first load after a shell assignment carries the candidate once;
      // any other load (in-frame navigation, self-reload) arms nothing.
      opportunity = assigned;
      return issue();
    },
    handleReady(input: Record<string, unknown>): FocusAction {
      // Identity-bearing fields drop the message whole, without side effects:
      // the message consumes no opportunity and satisfies nothing.
      if (FORBIDDEN.some((key) => key in input)) return { kind: 'dropped' };
      if (awaiting || challenge === null || input.challenge !== challenge) {
        // Origin/source-valid unbound READY: a de-establishing transition in
        // every state (§4.4.1), including verification-pending, where the
        // retained token and ticket must die with it — clearing `retained`
        // invalidates the pending verification through verificationAccepted.
        deestablish();
        if (challenge === null) return { kind: 'drop' };
        // Re-send the in-force value (initial + 2 re-sends per value), never beyond it.
        if (transmissions < 3) {
          transmissions += 1;
          return { kind: 'resend', challenge };
        }
        return { kind: 'drop' };
      }
      if (suspended) {
        if (typeof input.docToken === 'string' && input.docToken === retained) {
          suspended = false;
          return { kind: 'reproof-ok' };
        }
        deestablish();
        return { kind: 'reproof-failed' };
      }
      if (opportunity) {
        opportunity = false;
        if (typeof input.docToken === 'string' && TOKEN.test(input.docToken)) {
          retained = input.docToken;
          ticket += 1;
          ticketGeneration = generation;
          return { kind: 'verify', token: input.docToken };
        }
      }
      return { kind: 'banner-only' };
    },
    // Pending-response binding: applied only if the generation and the submitted
    // token are still current at arrival.
    verificationTicket: () => ticket,
    verificationAccepted: (t: number) =>
      t !== 0 && t === ticket && ticketGeneration === generation && retained !== null && !suspended,
    verificationResolved(ok: boolean) {
      if (ok && retained !== null) established = true;
    },
    beginReproof() {
      if (!established || suspended) return null;
      suspended = true;
      return issue();
    },
    reproofTimedOut() {
      // No qualifying READY in time: de-establish, the effect never occurs.
      if (suspended) deestablish();
    },
    onShellRestore() {
      // Shell popstate / persisted pageshow / resume after freeze decides
      // before any further frame message is processed.
      deestablish();
    },
    onServerReject() {
      if (established || suspended) deestablish();
    },
    isEstablished: () => established,
    canAnchored: () => established && !suspended,
    canDispatch: () => established && !suspended,
    hasOpportunity: () => opportunity,
    currentChallenge: () => challenge,
  };
}
