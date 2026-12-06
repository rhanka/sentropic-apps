export const STEP_UP_PURPOSE = 'operate-acquire' as const;
export const STEP_UP_ENDPOINT = '/auth/step-up' as const;
export const STEP_UP_RETURN_PATH = '/step-up-return.html' as const;
export const STEP_UP_CHANNEL_NAME = 'sentropic-remote-step-up' as const;
export const STEP_UP_CHANNEL_NAME_R3 = 'remote-step-up' as const;
export const STEP_UP_DONE_MESSAGE = 'remote-step-up-done' as const;
export const STEP_UP_READY_MESSAGE = 'remote-step-up-ready' as const;
export const STEP_UP_START_MESSAGE = 'remote-step-up-start' as const;
export const STEP_UP_BLANK_PATH = '/auth/step-up/blank' as const;
export const STEP_UP_START_PATH = '/auth/step-up/start' as const;
export const STEP_UP_POPUP_NAME = 'remote-step-up' as const;
export const STEP_UP_POPUP_FEATURES = 'popup=yes,width=480,height=640' as const;
export const STEP_UP_TIMEOUT_MS = 60_000;
export const STEP_UP_POLL_MS = 250;
export const STEP_UP_CLOSED_GRACE_MS = 250;
export const STEP_UP_RETRY_MS = 2_000;
export const STEP_UP_TICKET_TTL_MS = 60_000;
// Null window.open is not always a popup blocker: render the second-gesture retry and let it open.
export const STEP_UP_BLOCKED_AFTER_OPENS = 2;

export type StepUpPurpose = typeof STEP_UP_PURPOSE;

export type StepUpErrorCode =
  | 'step-up-required'
  | 'step-up-expired'
  | 'step-up-target-mismatch'
  | 'step-up-already-consumed'
  | 'acquire-challenge-expired';

// Minted server-side per browser connection on the first acquire of that connection.
// The startTicket is r3: single-use, 60 s, and the only thing the popup ever receives.
export interface StepUpChallenge {
  readonly acquireChallengeId: string;
  readonly stepUpTargetId?: string;
  readonly startTicket?: string;
  readonly ticketExpiresAtMs?: number;
  readonly expiresAtMs?: number;
}

const ACQUIRE_CHALLENGE_ID = /^[A-Za-z0-9_-]{22}$/;
const START_TICKET = /^[A-Za-z0-9_-]{22}$/;
// `${meshId}:${connectionId}:${acquireChallengeId}`: one targetId per connection and challenge.
const STEP_UP_TARGET_ID = /^[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{22}$/;

/**
 * Reads the broker's acquire refusal. r3 carries a startTicket; the r2 `stepUpTargetId` is still
 * read, and kept on the record, so that a server still on the r2 wire degrades to the launcher
 * fallback instead of leaving the owner with a dead prompt.
 */
export function readStepUpChallenge(
  frame: {
    readonly acquireChallengeId?: unknown;
    readonly stepUpTargetId?: unknown;
    readonly startTicket?: unknown;
    readonly ticketExpiresAtMs?: unknown;
    readonly expiresAtMs?: unknown;
  },
): StepUpChallenge | null {
  const acquireChallengeId = frame.acquireChallengeId;
  if (typeof acquireChallengeId !== 'string' || !ACQUIRE_CHALLENGE_ID.test(acquireChallengeId)) return null;
  const expiresAtMs = readMs(frame.expiresAtMs);
  if (expiresAtMs === null) return null;
  const ticketExpiresAtMs = readMs(frame.ticketExpiresAtMs);
  if (ticketExpiresAtMs === null) return null;
  const startTicket = typeof frame.startTicket === 'string' && START_TICKET.test(frame.startTicket)
    ? frame.startTicket
    : undefined;
  const stepUpTargetId = typeof frame.stepUpTargetId === 'string' && STEP_UP_TARGET_ID.test(frame.stepUpTargetId) &&
    frame.stepUpTargetId.endsWith(':' + acquireChallengeId)
    ? frame.stepUpTargetId
    : undefined;
  if (!startTicket && !stepUpTargetId) return null;
  return {
    acquireChallengeId,
    ...(startTicket === undefined ? {} : { startTicket }),
    ...(stepUpTargetId === undefined ? {} : { stepUpTargetId }),
    ...(ticketExpiresAtMs === undefined ? {} : { ticketExpiresAtMs }),
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
  };
}

function readMs(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
  return value;
}

export type RecoveryOp = 'reactivate' | 'resume-after-unclean' | 'unquarantine';

export const recoveryOps: ReadonlySet<string> = new Set<RecoveryOp>(['reactivate', 'resume-after-unclean', 'unquarantine']);

export interface RecoveryChallenge {
  readonly op: RecoveryOp;
  readonly recoveryChallengeId: string;
  readonly startTicket?: string;
  readonly stateGeneration?: string;
  readonly ticketExpiresAtMs?: number;
  readonly expiresAtMs?: number;
}

// `ctl.recover.state`: the recovery challenge of §2.4, carrying the same single-use startTicket.
export function readRecoveryChallenge(frame: {
  readonly op?: unknown;
  readonly recoveryChallengeId?: unknown;
  readonly startTicket?: unknown;
  readonly stateGeneration?: unknown;
  readonly ticketExpiresAtMs?: unknown;
  readonly expiresAtMs?: unknown;
}): RecoveryChallenge | null {
  const op = frame.op;
  if (typeof op !== 'string' || !recoveryOps.has(op)) return null;
  const recoveryChallengeId = frame.recoveryChallengeId;
  if (typeof recoveryChallengeId !== 'string' || !ACQUIRE_CHALLENGE_ID.test(recoveryChallengeId)) return null;
  const startTicket = typeof frame.startTicket === 'string' && START_TICKET.test(frame.startTicket)
    ? frame.startTicket
    : undefined;
  if (!startTicket) return null;
  const expiresAtMs = readMs(frame.expiresAtMs);
  if (expiresAtMs === null) return null;
  const ticketExpiresAtMs = readMs(frame.ticketExpiresAtMs);
  if (ticketExpiresAtMs === null) return null;
  const stateGeneration = typeof frame.stateGeneration === 'string' && /^[0-9]{1,20}$/.test(frame.stateGeneration)
    ? frame.stateGeneration
    : undefined;
  return {
    op: op as RecoveryOp,
    recoveryChallengeId,
    startTicket,
    ...(stateGeneration === undefined ? {} : { stateGeneration }),
    ...(ticketExpiresAtMs === undefined ? {} : { ticketExpiresAtMs }),
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
  };
}

export interface StepUpStartRequest {
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly returnTo: string;
}

export type StepUpEndpointResult =
  | { readonly ok: true; readonly authorizeUrl: string }
  | { readonly ok: false; readonly reason: 'request-failed' | 'invalid-redirect' };

export interface StepUpEndpointPort {
  requestAuthorizeUrl(request: StepUpStartRequest, signal: AbortSignal): Promise<StepUpEndpointResult>;
}

export interface StepUpPopupHandle {
  readonly closed: boolean;
  close(): void;
}

export interface StepUpPopupWindow extends StepUpPopupHandle {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface StepUpBroadcastMessage {
  readonly type: 'step-up-complete';
  readonly ok: boolean;
  readonly error?: string;
}

export interface StepUpDoneMessage {
  readonly type: typeof STEP_UP_DONE_MESSAGE;
}

export interface StepUpBroadcastChannel {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  close(): void;
}

export type StepUpFailureReason =
  | 'missing-challenge'
  | 'popup-blocked'
  | 'request-failed'
  | 'invalid-redirect'
  | 'handoff-failed'
  | 'ticket-expired'
  | 'channel-error'
  | 'unavailable';

export type StepUpFlowOutcome =
  | { readonly status: 'completed' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'popup-closed' }
  | { readonly status: 'timeout' }
  | { readonly status: 'failed'; readonly reason: StepUpFailureReason };

/**
 * The opener side of the ceremony. `begin` opens the blank popup synchronously, inside the caller's
 * click handler, before it yields: everything else (ticket, handoff, retries) happens afterwards.
 */
export interface StepUpClientPort {
  begin(challenge: StepUpChallenge, signal: AbortSignal): Promise<StepUpFlowOutcome>;
}

export interface RecoveryStepUpClientPort {
  beginRecovery(challenge: RecoveryChallenge, signal: AbortSignal): Promise<StepUpFlowOutcome>;
}

export const STEP_UP_PROMPT_COPY = 'Confirme avec ta passkey pour prendre le contrôle';
export const STEP_UP_EXPIRED_PROMPT_COPY = 'Ta confirmation passkey a expiré. Confirme avec ta passkey pour prendre le contrôle';
export const STEP_UP_CONFIRM_LABEL = 'Confirmer avec ma passkey';
export const STEP_UP_CANCEL_LABEL = 'Annuler';
export const STEP_UP_CONTINUE_LABEL = 'Continuer la vérification';

export const STEP_UP_BLANK_PENDING_COPY = 'Préparation de la confirmation passkey…';
export const STEP_UP_RECOVERY_COPY = {
  reactivate: 'Réactiver l’accès distant (2FA)',
  'resume-after-unclean': 'Reprendre après un arrêt brutal (2FA)',
  unquarantine: 'Sortir de quarantaine (2FA)',
} as const;
export const STEP_UP_RECOVERY_PROMPT_COPY =
  'Confirme avec ta passkey pour lever ce verrou. Un seul verrou est levé par confirmation.';

export const stepUpMessages = {
  'step-up-required': STEP_UP_PROMPT_COPY,
  'step-up-expired': STEP_UP_EXPIRED_PROMPT_COPY,
  'step-up-target-mismatch': 'Cette confirmation passkey ne correspond pas à cette connexion. Recharge la page et réessaie.',
  'step-up-already-consumed': 'Cette confirmation passkey a déjà servi. Confirme à nouveau avec ta passkey.',
  'acquire-challenge-expired': 'Le délai de confirmation est dépassé pour cette prise de contrôle. Clique de nouveau sur « Take control ».',
  inProgress: 'Confirmation passkey en cours…',
  retrying: 'Confirmation reçue, prise de contrôle en cours…',
  popupPending: STEP_UP_BLANK_PENDING_COPY,
  popupClosed: 'La fenêtre de confirmation a été fermée avant la fin. Réessaie.',
  popupBlocked: 'La fenêtre de confirmation a été bloquée par le navigateur. Autorise les popups puis clique sur « Continuer la vérification ».',
  timeout: 'La confirmation passkey a expiré après 60 secondes. Réessaie.',
  requestFailed: 'Impossible de démarrer la confirmation passkey. Réessaie.',
  handoffFailed: 'La fenêtre de confirmation n’a pas répondu. Ferme-la et clique sur « Continuer la vérification ».',
  ticketExpired: 'Le laissez-passer de confirmation a expiré. Clique de nouveau sur « Take control ».',
  channelError: 'La confirmation passkey a échoué ou a été annulée. Réessaie.',
  unavailable: 'Confirmation passkey indisponible dans ce navigateur.',
  noChallenge: 'Aucun défi de confirmation pour cette connexion. Relance la prise de contrôle.',
} as const;

const stepUpErrorCodes = new Set<string>([
  'step-up-required',
  'step-up-expired',
  'step-up-target-mismatch',
  'step-up-already-consumed',
  'acquire-challenge-expired',
]);

function normalizeStepUpCode(value: unknown): StepUpErrorCode | null {
  if (typeof value !== 'string') return null;
  const stripped = value.startsWith('refused-') ? value.slice('refused-'.length) : value;
  return stepUpErrorCodes.has(stripped) ? (stripped as StepUpErrorCode) : null;
}

export function classifyStepUpRefusal(frame: unknown): StepUpErrorCode | null {
  if (!frame || typeof frame !== 'object') return null;
  const record = frame as { state?: unknown; reason?: unknown; code?: unknown; error?: unknown };
  const fromDetail =
    normalizeStepUpCode(record.reason) ??
    normalizeStepUpCode(record.code) ??
    normalizeStepUpCode(record.error);
  const fromState = normalizeStepUpCode(record.state);
  if (fromDetail && (fromState !== null || record.state === 'refused-step-up-required')) {
    return fromDetail;
  }
  return fromState;
}

export function isStepUpChannelMessage(value: unknown): value is StepUpBroadcastMessage {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.type === 'step-up-complete' &&
    typeof record.ok === 'boolean' &&
    (record.error === undefined || typeof record.error === 'string');
}

// r3 wake-up: no identifier, no trust, only proof that a ceremony may be finished.
export function isStepUpDoneMessage(value: unknown): value is StepUpDoneMessage {
  return Boolean(value) && typeof value === 'object' &&
    (value as Record<string, unknown>).type === STEP_UP_DONE_MESSAGE &&
    Object.keys(value as Record<string, unknown>).length === 1;
}

export function isSafeAuthorizeUrl(rawUrl: string, baseHref: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const resolved = new URL(trimmed, baseHref);
    if (resolved.protocol !== 'https:') return null;
    return resolved.href;
  } catch {
    return null;
  }
}

// Nothing the UI navigates to may carry a ticket, a challenge or a target: only these pages.
export function isStepUpPagePath(pathname: string): boolean {
  return pathname === STEP_UP_BLANK_PATH || pathname === STEP_UP_START_PATH ||
    pathname === STEP_UP_RETURN_PATH || pathname === '/auth/step-up/done';
}
