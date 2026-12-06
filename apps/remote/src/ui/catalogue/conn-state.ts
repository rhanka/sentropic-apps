import type { ConnStateHint, ControlLatchSet } from '../../broker/protocol.ts';

// r3b review addendum: `stateGeneration` is a decimal string on the wire. The browser never
// converts it to a JS number (values above 2^53 would silently lose precision).
const DECIMAL_GENERATION = /^[0-9]{1,20}$/;

export function isDecimalStateGeneration(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL_GENERATION.test(value);
}

export function readControlLatches(value: unknown): ControlLatchSet | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.killed !== 'boolean' || typeof record.quarantined !== 'boolean' ||
    typeof record.recoveryRequired !== 'boolean') return null;
  return { killed: record.killed, quarantined: record.quarantined, recoveryRequired: record.recoveryRequired };
}

/**
 * Validates a `conn.state` hint (§2.4 step 0). The hint is a display hint only — zero trust —
 * but its shape is still checked: the browser reads the latch set, never one scalar state.
 */
export function readConnStateHint(frame: {
  readonly t?: unknown;
  readonly mode?: unknown;
  readonly controlGrant?: unknown;
  readonly grantExpiresAtMs?: unknown;
  readonly latches?: unknown;
  readonly persisted?: unknown;
  readonly stateGeneration?: unknown;
}): ConnStateHint | null {
  if (frame.t !== 'conn.state') return null;
  if (frame.mode !== 'full' && frame.mode !== 'restricted') return null;
  if (typeof frame.controlGrant !== 'boolean') return null;
  if (typeof frame.persisted !== 'boolean') return null;
  const latches = readControlLatches(frame.latches);
  if (!latches) return null;
  const grantExpiresAtMs = frame.grantExpiresAtMs;
  if (grantExpiresAtMs !== undefined &&
    (typeof grantExpiresAtMs !== 'number' || !Number.isSafeInteger(grantExpiresAtMs))) return null;
  if (frame.stateGeneration !== undefined && !isDecimalStateGeneration(frame.stateGeneration)) return null;
  return {
    t: 'conn.state',
    ch: 0,
    mode: frame.mode,
    controlGrant: frame.controlGrant,
    latches,
    persisted: frame.persisted,
    ...(grantExpiresAtMs === undefined ? {} : { grantExpiresAtMs }),
    ...(frame.stateGeneration === undefined ? {} : { stateGeneration: frame.stateGeneration }),
  };
}

/** A restrictive transition (kill, quarantine, revocation / recovery-required) is any set latch. */
export function hasRestrictiveLatch(latches: ControlLatchSet): boolean {
  return latches.killed || latches.quarantined || latches.recoveryRequired;
}

export type RecoveryOp = 'reactivate' | 'resume-after-unclean' | 'unquarantine';

export const recoveryOps: ReadonlySet<string> = new Set<RecoveryOp>([
  'reactivate', 'resume-after-unclean', 'unquarantine',
]);

export function isRecoveryOp(value: unknown): value is RecoveryOp {
  return typeof value === 'string' && recoveryOps.has(value);
}

// The frozen recovery contract (§2.4): /reactivate and /quarantine/recover stay where they are.
export function recoveryExecutePath(op: RecoveryOp): string {
  return op === 'unquarantine' ? '/api/v1/quarantine/recover' : '/api/v1/reactivate';
}

export const latchBannerCopy = {
  killed: 'Accès distant arrêté.',
  quarantined:
    'Deux connexions avec la clé du poste se sont chevauchées. La clé est retirée par précaution : ' +
    'génère une nouvelle paire de clés sur le poste et mets à jour le Secret, puis sors de quarantaine.',
  recoveryRequired:
    'Un arrêt, une révocation de clé ou une quarantaine émis peu avant le redémarrage du service ' +
    'peut ne pas avoir été enregistré.',
  persistedPending:
    'L’arrêt est actif sur ce broker mais pas encore enregistré. Si le service redémarre maintenant, ' +
    'il reviendra verrouillé, jamais actif.',
  restrictedMode: 'Mode restreint : seules les confirmations 2FA sont servies sur cette connexion.',
} as const;

export const recoveryButtonLabels: Record<RecoveryOp, string> = {
  reactivate: 'Réactiver l’accès distant (2FA)',
  'resume-after-unclean': 'Reprendre après un arrêt brutal (2FA)',
  unquarantine: 'Sortir de quarantaine (2FA)',
};

export const recoveryDialogCopy = {
  keepStopped: 'Rester arrêté',
  revokeKey: 'Révoquer la clé du poste',
} as const;

export const recoveryErrorCopy = {
  'refused-state-changed': 'L’état a changé pendant la vérification ; rien n’a été réactivé.',
  'key-rotation-required': 'La clé du poste est révoquée : renouvelle la paire de clés avant de réessayer.',
  'recovery-unavailable': 'Récupération indisponible pour le moment (base de données ou audit injoignable). Réessaie.',
  generic: 'La récupération a échoué. Réessaie.',
} as const;
