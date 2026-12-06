import { mountRemote } from '../catalogue/index.ts';
import type { ConnectionState } from '../catalogue/index.ts';
import type { ConnectBrowser } from '../catalogue/transport.ts';
import { action, confirmation } from '../session-controls/view.ts';
import type { StopIfIncarnation } from '../session-controls/view.ts';
import { createBrowserStepUpClient } from '../step-up/client.ts';
import type { StepUpClientPort } from '../step-up/port.ts';
import type { MountTerminal } from '../terminal/xterm.ts';

export interface RemoteShellSessionInfo {
  readonly userId: string;
  readonly email: string;
  readonly tenantId: string;
  readonly expiresAt: number;
  readonly siteSessionId?: string;
}

export interface BootstrapRemoteShellOptions {
  readonly fetchImpl?: typeof fetch;
  readonly connect?: ConnectBrowser;
  readonly terminal?: MountTerminal;
  readonly stopIfIncarnation?: StopIfIncarnation;
  readonly stepUp?: StepUpClientPort;
  readonly schedule?: (delayMs: number, callback: () => void) => () => void;
}

const stateLabels: Record<ConnectionState, string> = {
  connecting: 'Connecting…', live: '● live', reconnecting: 'Reconnecting…', closed: 'Disconnected',
};

function isSessionInfo(value: unknown): value is RemoteShellSessionInfo {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return typeof item.userId === 'string' && typeof item.email === 'string' &&
    typeof item.tenantId === 'string' && typeof item.expiresAt === 'number' &&
    (item.siteSessionId === undefined || typeof item.siteSessionId === 'string');
}

function renderSignIn(root: HTMLElement) {
  const doc = root.ownerDocument;
  const card = Object.assign(doc.createElement('section'), { className: 'remote-signin' });
  card.append(
    Object.assign(doc.createElement('h1'), { textContent: 'Sentropic Remote' }),
    Object.assign(doc.createElement('p'), { textContent: 'Sign in with Passkey (auth.sent-tech.ca) to view and operate your live workstation sessions.' }),
    Object.assign(doc.createElement('a'), { className: 'remote-cta', href: '/auth/login', textContent: 'Sign in with Passkey' }),
  );
  root.replaceChildren(card);
}

async function probeSession(fetchFn: typeof fetch): Promise<RemoteShellSessionInfo | null> {
  try {
    const response = await fetchFn('/auth/session', { credentials: 'same-origin' });
    if (response.status === 200) {
      const payload: unknown = await response.json();
      if (isSessionInfo(payload)) return payload;
    }
  } catch { /* fail closed */ }
  return null;
}

export async function bootstrapRemoteShell(
  root: HTMLElement,
  options: BootstrapRemoteShellOptions = {},
): Promise<{ dispose(): void }> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const session = await probeSession(fetchFn);
  if (!session) {
    renderSignIn(root);
    return { dispose() { root.replaceChildren(); } };
  }

  const doc = root.ownerDocument;
  const container = Object.assign(doc.createElement('div'), { className: 'remote-shell' });
  const header = Object.assign(doc.createElement('header'), { className: 'remote-shell-header' });
  const meta = Object.assign(doc.createElement('div'), { className: 'remote-actions' });
  const pulse = Object.assign(doc.createElement('span'), { className: 'remote-badge remote-badge-live', textContent: stateLabels.connecting });
  meta.append(
    Object.assign(doc.createElement('strong'), { textContent: 'Sentropic Remote' }),
    Object.assign(doc.createElement('span'), { className: 'remote-badge', textContent: session.tenantId }),
    pulse,
  );
  const actions = Object.assign(doc.createElement('div'), { className: 'remote-actions' });
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  const workspace = doc.createElement('div');
  header.append(meta, actions);
  container.append(header);
  root.replaceChildren(container);

  let disposed = false;
  let signedOut = false;
  let killInFlight = false;
  let killed = false;
  let probeSeq = 0;
  let remote: ReturnType<typeof mountRemote> | undefined;
  function failClosedToSignIn() {
    if (disposed || signedOut) return;
    signedOut = true;
    killConfirm.hide();
    remote?.dispose();
    remote = undefined;
    renderSignIn(root);
  }
  const stopAll = action(actions, 'Stop all remote control', () => {
    killConfirm.show('Stop all remote control across all workstations and close active links?');
  });
  const signOut = action(actions, 'Sign out', () => {
    signOut.disabled = true;
    status.textContent = '';
    void fetchFn('/auth/logout', { method: 'POST', credentials: 'same-origin' }).then((res) => {
      if (disposed || signedOut) return;
      if (!res.ok) {
        signOut.disabled = false;
        status.textContent = 'Échec de la déconnexion. Réessaie.';
        return;
      }
      failClosedToSignIn();
    }, () => {
      if (disposed || signedOut) return;
      signOut.disabled = false;
      status.textContent = 'Échec de la déconnexion. Réessaie.';
    });
  });
  const killConfirm = confirmation(container, 'Confirm stop all', 'Cancel', () => {
    killInFlight = true;
    stopAll.disabled = true;
    void fetchFn('/api/v1/kill', { method: 'POST', credentials: 'same-origin' }).then((res) => {
      killInFlight = false;
      if (disposed || signedOut) return;
      if (!res.ok) { stopAll.disabled = false; status.textContent = 'Stop all request failed'; return; }
      killed = true;
      remote?.dispose();
      remote = undefined;
      pulse.textContent = 'Stopped';
      workspace.replaceChildren();
      status.textContent = 'Remote control stopped across all workstations.';
    }, () => {
      killInFlight = false;
      if (!disposed && !signedOut) { stopAll.disabled = false; status.textContent = 'Stop all request failed'; }
    });
  });
  container.append(status, workspace);

  const stepUp = options.stepUp ?? createBrowserStepUpClient({
    fetchImpl: fetchFn,
    targetId: session.siteSessionId,
    schedule: options.schedule,
    window: doc.defaultView ?? undefined,
  });
  remote = mountRemote(workspace, {
    connect: options.connect, terminal: options.terminal, stopIfIncarnation: options.stopIfIncarnation,
    stepUp, autoReconnect: true, schedule: options.schedule,
    onConnectionState(next, detail) {
      pulse.textContent = stateLabels[next];
      if (next === 'reconnecting' || next === 'closed') {
        killConfirm.hide();
        if (!killInFlight && !killed) stopAll.disabled = false;
      }
      if (next === 'reconnecting' || detail?.authClose) {
        const seq = ++probeSeq;
        void probeSession(fetchFn).then((nextSession) => {
          if (disposed || signedOut) return;
          if (!nextSession) {
            failClosedToSignIn();
            return;
          }
          if (detail?.authClose && seq === probeSeq) {
            remote?.resumeReconnect();
          }
        });
      }
    },
  });
  return {
    dispose() {
      disposed = true;
      killConfirm.hide();
      remote?.dispose();
      remote = undefined;
      if (signedOut) root.replaceChildren();
      else container.remove();
    },
  };
}

if (typeof document !== 'undefined') {
  const mountPoint = document.getElementById('remote-root');
  if (mountPoint) void bootstrapRemoteShell(mountPoint);
}
