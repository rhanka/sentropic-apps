export const STEP_UP_PURPOSE = 'operate-acquire' as const;
export const STEP_UP_ENDPOINT = '/auth/step-up' as const;
export const STEP_UP_RETURN_PATH = '/step-up-return.html' as const;
export const STEP_UP_CHANNEL_NAME = 'sentropic-remote-step-up' as const;
export const STEP_UP_TIMEOUT_MS = 60_000;
export const STEP_UP_POLL_MS = 250;
export const STEP_UP_CLOSED_GRACE_MS = 250;

export type StepUpPurpose = typeof STEP_UP_PURPOSE;

export type StepUpErrorCode =
  | 'step-up-required'
  | 'step-up-expired'
  | 'step-up-target-mismatch'
  | 'step-up-already-consumed'
  | 'acquire-challenge-expired';

// Minted server-side per browser connection on the first acquire of that connection.
export interface StepUpChallenge {
  readonly acquireChallengeId: string;
  readonly stepUpTargetId: string;
  readonly expiresAtMs?: number;
}

const ACQUIRE_CHALLENGE_ID = /^[A-Za-z0-9_-]{22}$/;
// `${meshId}:${connectionId}:${acquireChallengeId}`: one targetId per connection and challenge.
const STEP_UP_TARGET_ID = /^[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{22}$/;

export function readStepUpChallenge(
  frame: { readonly acquireChallengeId?: unknown; readonly stepUpTargetId?: unknown; readonly expiresAtMs?: unknown },
): StepUpChallenge | null {
  const acquireChallengeId = frame.acquireChallengeId;
  const stepUpTargetId = frame.stepUpTargetId;
  if (typeof acquireChallengeId !== 'string' || !ACQUIRE_CHALLENGE_ID.test(acquireChallengeId)) return null;
  if (typeof stepUpTargetId !== 'string' || !STEP_UP_TARGET_ID.test(stepUpTargetId)) return null;
  // The target is bound to this exact challenge and connection; a foreign pairing is unusable.
  if (!stepUpTargetId.endsWith(':' + acquireChallengeId)) return null;
  const expiresAtMs = frame.expiresAtMs;
  if (expiresAtMs !== undefined && (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs))) return null;
  return { acquireChallengeId, stepUpTargetId, ...(expiresAtMs === undefined ? {} : { expiresAtMs }) };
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

export interface StepUpBroadcastMessage {
  readonly type: 'step-up-complete';
  readonly ok: boolean;
  readonly error?: string;
}

export interface StepUpBroadcastChannel {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  close(): void;
}

export type StepUpFailureReason =
  | 'missing-target'
  | 'request-failed'
  | 'invalid-redirect'
  | 'channel-error'
  | 'unavailable';

export type StepUpFlowOutcome =
  | { readonly status: 'completed' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'popup-blocked' }
  | { readonly status: 'popup-closed' }
  | { readonly status: 'timeout' }
  | { readonly status: 'failed'; readonly reason: StepUpFailureReason };

export interface StepUpClientPort {
  begin(targetId: string, signal: AbortSignal): Promise<StepUpFlowOutcome>;
}

export const STEP_UP_PROMPT_COPY = 'Confirme avec ta passkey pour prendre le contrôle';
export const STEP_UP_EXPIRED_PROMPT_COPY = 'Ta confirmation passkey a expiré. Confirme avec ta passkey pour prendre le contrôle';
export const STEP_UP_CONFIRM_LABEL = 'Confirmer avec ma passkey';
export const STEP_UP_CANCEL_LABEL = 'Annuler';

export const stepUpMessages = {
  'step-up-required': STEP_UP_PROMPT_COPY,
  'step-up-expired': STEP_UP_EXPIRED_PROMPT_COPY,
  'step-up-target-mismatch': 'Cette confirmation passkey ne correspond pas à cette connexion. Recharge la page et réessaie.',
  'step-up-already-consumed': 'Cette confirmation passkey a déjà servi. Confirme à nouveau avec ta passkey.',
  'acquire-challenge-expired': 'Le délai de confirmation est dépassé pour cette prise de contrôle. Clique de nouveau sur « Take control ».',
  inProgress: 'Confirmation passkey en cours…',
  retrying: 'Confirmation reçue, prise de contrôle en cours…',
  popupClosed: 'La fenêtre de confirmation a été fermée avant la fin. Réessaie.',
  popupBlocked: 'La fenêtre de confirmation a été bloquée par le navigateur. Autorise les popups puis réessaie.',
  timeout: 'La confirmation passkey a expiré après 60 secondes. Réessaie.',
  requestFailed: 'Impossible de démarrer la confirmation passkey. Réessaie.',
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
