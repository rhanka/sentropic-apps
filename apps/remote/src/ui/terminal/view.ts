import type { BrowserFrame, ControlState, Opened } from '../../broker/protocol.ts';
import { inputBytes, inputRecords, recordBytes } from '../../broker/flow.ts';
import { receiveWindow } from '../catalogue/transport.ts';
import type { BrowserTransport } from '../catalogue/transport.ts';
import { action, confirmation, controlMessages } from '../session-controls/view.ts';
import type { StopIfIncarnation } from '../session-controls/view.ts';
import { beginStepUp } from '../step-up/client.ts';
import { classifyStepUpRefusal, readStepUpChallenge, stepUpMessages } from '../step-up/port.ts';
import type { StepUpChallenge, StepUpClientPort, StepUpErrorCode, StepUpFlowOutcome } from '../step-up/port.ts';
import { createStepUpPrompt } from '../step-up/prompt.ts';
import { mountPromptBar } from './prompt-bar.ts';
import type { MountTerminal } from './xterm.ts';

// The broker-side challenge of an r3 ceremony stays on the server; the browser only holds the ticket.
interface TicketCandidate {
  readonly startTicket: string;
  readonly ticketExpiresAtMs?: number;
}

interface Options {
  ch: number;
  nodeId: string;
  sid: string;
  title: string;
  send: BrowserTransport['send'];
  terminal: MountTerminal;
  stopIfIncarnation?: StopIfIncarnation;
  stepUp?: StepUpClientPort;
  /** r3: the opener tab needs the ticket of this connection; it is handed over, never stored. */
  onStepUpTicket?: (ticket: { readonly startTicket?: string; readonly expiresAtMs?: number }) => void;
  close(): void;
}

const encoder = new TextEncoder();
const maxInput = 4096;

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

export function openTerminal(parent: HTMLElement, options: Options) {
  const { ch, nodeId, sid, send, stopIfIncarnation, stepUp } = options;
  const doc = parent.ownerDocument;
  const view = doc.createElement('section');
  view.className = 'remote-terminal';
  const heading = doc.createElement('h2');
  heading.textContent = options.title;
  const header = doc.createElement('header');
  header.append(heading);
  action(header, 'Close terminal', options.close);
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = 'Opening terminal…';
  const delivery = doc.createElement('p');
  delivery.setAttribute('role', 'status');
  const outputStatus = doc.createElement('p');
  outputStatus.setAttribute('role', 'status');
  const host = doc.createElement('div');
  host.className = 'remote-screen';
  host.setAttribute('role', 'region');
  host.setAttribute('aria-label', 'Terminal output');
  const controls = doc.createElement('div');
  controls.className = 'remote-actions';
  view.append(header, status, delivery, outputStatus, host, controls);
  parent.append(view);

  let opened: Opened | undefined;
  let mapped = false;
  let resuming = false;
  let epoch: number | undefined;
  let syncing = false;
  let waiting = false;
  let ended = false;
  let disposed = false;
  let uncertain = false;
  let paste: Uint8Array | undefined;
  let stopRequest: AbortController | undefined;
  let stepUpRequest: AbortController | undefined;
  // Single-use challenge answered by the first acquire on THIS browser connection; cleared on every drop.
  let challenge: StepUpChallenge | undefined;
  // r3: the startTicket of the last acquire on this connection. Only the popup ever sees it.
  let candidate: TicketCandidate | undefined;
  // The flow this click replaced: its abort is not a user cancel.
  let superseded: AbortController | undefined;
  let afterSeq: number | null = null;
  let receivedSegBytes = 0;
  let inSeq = 0;
  let ackThrough = 0;
  const pending = new Map<number, number>();
  let pendingBytes = 0;
  let credit = receiveWindow(ch, send);

  function address() {
    return opened && { ch, sid, generation: opened.generation, incarnation: opened.incarnation };
  }

  function canType() {
    return mapped && epoch !== undefined && !waiting && !syncing && !uncertain && !ended && !disposed;
  }

  function refresh() {
    // A click that starts a flow keeps the button disabled until the flow releases the popup.
    take.disabled = !mapped || epoch !== undefined || waiting || syncing || ended || !!stepUpRequest;
    release.disabled = epoch === undefined || waiting || ended;
    stop.disabled = !stopIfIncarnation || !canType() || !!stopRequest;
    const enabled = canType();
    surface.setInputEnabled(enabled);
    promptBar.setEnabled(enabled);
    if (!enabled) clearConfirmations();
  }

  function clearStepUpError() {
    delete status.dataset.stepUpError;
  }

  function cancelStepUp() {
    const activeStepUp = stepUpRequest;
    stepUpRequest = undefined;
    activeStepUp?.abort();
    stepUpPrompt.hide();
  }

  function clearConfirmations() {
    paste = undefined;
    pastePrompt.hide();
    stopPrompt.hide();
  }

  function sendInput(bytes: Uint8Array, origin: 'user' | 'terminal-reply'): boolean {
    const target = address();
    if (!target || !canType() || epoch === undefined || !bytes.length || bytes.length > maxInput) return false;
    // Never keep the bytes of submitted input for a retry. These counters only bound in-flight input.
    if (pending.size >= inputRecords || pendingBytes + bytes.length > inputBytes) {
      if (origin === 'user') delivery.textContent = 'Input buffer full. Wait for the terminal to catch up.';
      return false;
    }
    if (origin === 'terminal-reply' && pending.size) return false;
    const next = inSeq + 1;
    if (send({ ...target, t: 'term.in', epoch, inSeq: next, ackThrough, origin, dataB64: encode(bytes) }) && !disposed) {
      inSeq = next;
      pending.set(next, bytes.length);
      pendingBytes += bytes.length;
      return true;
    }
    return false;
  }

  function key(data: string) { return sendInput(encoder.encode(data), 'user'); }
  function stagePaste(data: string) {
    if (!canType() || !data) return;
    paste = undefined;
    stopPrompt.hide();
    pastePrompt.hide();
    const bytes = encoder.encode(data);
    if (bytes.length > maxInput || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(data)) {
      delivery.textContent = 'Paste blocked. Use up to 4 KiB of text without terminal control characters.';
      return;
    }
    paste = bytes;
    pastePrompt.show('Send ' + bytes.length + ' bytes from the clipboard to this terminal? Line breaks may run commands.');
  }

  const take = action(controls, 'Take control', () => {
    const target = address();
    if (!target || take.disabled) return;
    cancelStepUp();
    clearStepUpError();
    waiting = true;
    status.textContent = 'Requesting control…';
    refresh();
    send({ ...target, t: 'term.ctl', action: 'acquire' });
  });
  const release = action(controls, 'Release control', releaseControl);
  function releaseControl() {
    const target = address();
    if (!target || epoch === undefined || waiting) return;
    waiting = true;
    status.textContent = 'Releasing control…';
    refresh();
    send({ ...target, t: 'term.ctl', action: 'release', epoch });
  }

  const stop = action(controls, 'Stop session', () => {
    if (stop.disabled) return;
    paste = undefined;
    pastePrompt.hide();
    stopPrompt.show('Stop this running session? Any work still running in it will end.');
  });
  function isTerminalPaneVisible(): boolean {
    if (!host.isConnected || host.hidden || host.closest('[hidden]')) return false;
    const win = doc.defaultView;
    if (!win) return true;
    if (typeof win.matchMedia === 'function' && !win.matchMedia('(min-width: 48rem)').matches) {
      return false;
    }
    return win.getComputedStyle(host).display !== 'none';
  }

  const promptBar = mountPromptBar(view, {
    sendLine: key, sendKey: key, focusTerminal: () => { if (isTerminalPaneVisible()) surface.focus(); },
  });

  const pastePrompt = confirmation(view, 'Send paste', 'Cancel paste', () => {
    const bytes = paste;
    paste = undefined;
    if (bytes) sendInput(bytes, 'user');
    surface.focus();
  }, () => { paste = undefined; surface.focus(); });
  const stopPrompt = confirmation(view, 'Confirm stop', 'Keep running', () => { void confirmStop(); });
  const stepUpPrompt = createStepUpPrompt(
    view,
    () => { void confirmStepUp(); },
    () => {
      cancelStepUp();
      clearStepUpError();
      challenge = undefined;
      candidate = undefined;
      if (!ended && epoch === undefined) status.textContent = controlMessages.released;
      refresh();
      take.focus();
    },
  );

  function stepUpOutcomeMessage(
    outcome: Exclude<StepUpFlowOutcome, { readonly status: 'completed' | 'cancelled' }>,
  ): string {
    switch (outcome.status) {
      case 'popup-closed': return stepUpMessages.popupClosed;
      case 'timeout': return stepUpMessages.timeout;
      case 'failed':
        switch (outcome.reason) {
          case 'popup-blocked': return stepUpMessages.popupBlocked;
          case 'handoff-failed': return stepUpMessages.handoffFailed;
          case 'ticket-expired': return stepUpMessages.ticketExpired;
          case 'channel-error': return stepUpMessages.channelError;
          case 'unavailable': return stepUpMessages.unavailable;
          case 'missing-challenge':
          case 'request-failed':
          case 'invalid-redirect':
            return stepUpMessages.requestFailed;
        }
    }
  }

  function handleStepUpRefusal(code: StepUpErrorCode) {
    status.dataset.stepUpError = code;
    status.textContent = stepUpMessages[code];
    if (code === 'step-up-required' || code === 'step-up-expired') {
      // A flow still holding the old challenge is stale: the server has already answered it.
      stepUpRequest?.abort();
      stepUpRequest = undefined;
      stepUpPrompt.show(stepUpMessages[code]);
      // Without a live challenge there is nothing to confirm; only a fresh acquire can mint one.
      // r3: a ticket is single-use, so a held r2 challenge cannot stand in for a fresh one either.
      stepUpPrompt.setBusy(!candidate && !(challenge && !challenge.startTicket));
    } else {
      stepUpPrompt.hide();
    }
    refresh();
  }

  async function confirmStepUp() {
    if (disposed || ended || !mapped || epoch !== undefined || waiting) return;
    // The latest acquire on this connection wins: a ticket, or the r2 challenge as a fallback.
    const current = candidate ?? challenge;
    if (!stepUp) {
      status.dataset.stepUpError = 'unavailable';
      status.textContent = stepUpMessages.unavailable;
      stepUpPrompt.setError(stepUpMessages.unavailable);
      return;
    }
    if (!current) {
      status.dataset.stepUpError = 'no-challenge';
      status.textContent = stepUpMessages.noChallenge;
      stepUpPrompt.setError(stepUpMessages.noChallenge);
      return;
    }
    const existing = stepUpRequest;
    // A flow superseded by this click must not clear the state the new one is about to use.
    superseded = existing;
    const request = new AbortController();
    // Retire the old flow before adopting this one: its continuation must not clear the new request.
    existing?.abort();
    clearStepUpError();
    stepUpRequest = request;
    status.textContent = stepUpMessages.inProgress;
    stepUpPrompt.setBusy(true);
    refresh();
    let outcome: StepUpFlowOutcome;
    try {
      // Runs inside the click: the client opens the blank popup before it yields, then hands over the ticket.
      outcome = await beginStepUp(
        stepUp,
        { acquireChallengeId: 'acquireChallengeId' in current ? current.acquireChallengeId : '', ...current },
        request.signal,
      );
    } catch {
      outcome = { status: 'failed', reason: 'request-failed' };
    }
    if (stepUpRequest === request) stepUpRequest = undefined;
    // An aborted flow leaves everything to whoever superseded it.
    if (disposed || ended || request.signal.aborted) return;

    if (outcome.status === 'completed') {
      // A flow superseded by a newer one must not touch the prompt the newer flow is using.
      if (request !== superseded) stepUpPrompt.hide();
      const target = address();
      if (!target || !mapped || epoch !== undefined) {
        refresh();
        return;
      }
      // r3: the ticket started the ceremony and the server holds the challenge it belongs to.
      if ('startTicket' in current && current.startTicket) {
        if (candidate !== current) {
          refresh();
          return;
        }
        waiting = true;
        status.textContent = stepUpMessages.retrying;
        refresh();
        send({ ...target, t: 'term.ctl', action: 'acquire' });
        return;
      }
      // r2 fallback: the challenge is single-use, so retry exactly once with this exact id.
      const legacyId = 'acquireChallengeId' in current ? current.acquireChallengeId : undefined;
      if (!legacyId || challenge?.acquireChallengeId !== legacyId) {
        refresh();
        return;
      }
      waiting = true;
      status.textContent = stepUpMessages.retrying;
      refresh();
      send({ ...target, t: 'term.ctl', action: 'acquire', acquireChallengeId: legacyId });
      return;
    }

    if (outcome.status === 'cancelled') {
      if (request === superseded) return;
      stepUpPrompt.hide();
      challenge = undefined;
      candidate = undefined;
      status.textContent = controlMessages.released;
      refresh();
      return;
    }

    const message = stepUpOutcomeMessage(outcome);
    status.dataset.stepUpError = outcome.status === 'failed' ? outcome.reason : outcome.status;
    status.textContent = message;
    stepUpPrompt.setError(message);
    refresh();
  }

  async function confirmStop() {
    const target = address();
    if (!target || !stopIfIncarnation || stop.disabled) return;
    const request = new AbortController();
    stopRequest = request;
    refresh();
    try {
      const result = await stopIfIncarnation({ ...target, nodeId }, request.signal);
      if (request.signal.aborted) return;
      delivery.textContent = {
        stopped: 'Session stopped',
        stale: 'Session changed before it could be stopped',
        refused: 'Stop request refused',
      }[result];
    } catch {
      if (!request.signal.aborted) delivery.textContent = 'Stop request failed';
    } finally {
      if (stopRequest === request) stopRequest = undefined;
      if (!disposed) refresh();
    }
  }

  const surface = options.terminal(host, { key, paste: stagePaste });
  refresh();

  function clearPending() {
    if (pending.size) markUncertain();
    pending.clear();
    pendingBytes = 0;
  }

  function markUncertain() {
    uncertain = true;
    delivery.textContent = 'Input may have been delivered.';
  }

  function control(frame: ControlState) {
    if (!opened || frame.sid !== sid || frame.incarnation !== opened.incarnation || frame.generation !== opened.generation) return;
    if (frame.state === 'granted') {
      if (!waiting || epoch !== undefined) return;
      clearPending();
      uncertain = false;
      delivery.textContent = '';
      inSeq = ackThrough = 0;
      epoch = frame.epoch;
      challenge = undefined;
      candidate = undefined;
      cancelStepUp();
      clearStepUpError();
    } else if (frame.epoch !== undefined) {
      if (epoch !== frame.epoch) return;
      clearPending();
      epoch = undefined;
      syncing = false;
      stopRequest?.abort();
    } else if (!waiting || epoch !== undefined) {
      return;
    } else {
      const stepUpCode = classifyStepUpRefusal(frame);
      if (stepUpCode) {
        waiting = false;
        // The refusal answers an acquire, so no flow of ours is still in flight: release the click.
        stepUpRequest = undefined;
        const issued = frame.state === 'refused-step-up-required' ? readStepUpChallenge(frame) : null;
        // A ticket is single-use: whatever a previous ceremony held is spent, whatever this frame says.
        candidate = undefined;
        // A refusal that does not mint a challenge (for example a protocol hiccup) leaves the held one intact.
        if (issued) {
          challenge = issued;
          // The ticket is single-use: it replaces any earlier one on this connection.
          candidate = issued.startTicket
            ? { startTicket: issued.startTicket, ticketExpiresAtMs: issued.ticketExpiresAtMs }
            : undefined;
          // r3: the ticket goes up to the opener, which is the only place a popup may be opened.
          if (issued.startTicket) {
            options.onStepUpTicket?.({ startTicket: issued.startTicket, expiresAtMs: issued.ticketExpiresAtMs });
          }
        }
        handleStepUpRefusal(stepUpCode);
        return;
      }
      clearStepUpError();
      stepUpPrompt.hide();
    }
    waiting = false;
    status.textContent = controlMessages[frame.state];
    refresh();
    if (frame.state === 'granted') surface.focus();
  }

  function finish(message: string) {
    ended = true;
    clearPending();
    challenge = undefined;
    candidate = undefined;
    cancelStepUp();
    status.textContent = message;
    stopRequest?.abort();
    refresh();
  }

  return {
    start() {
      send({ t: 'term.open', ch, nodeId, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0,
        cols: surface.cols, rows: surface.rows });
    },
    receive(frame: BrowserFrame) {
      if (frame.ch !== ch || disposed || ended) return;
      switch (frame.t) {
        case 'term.opened': {
          if (frame.sid !== sid || (opened && (frame.incarnation !== opened.incarnation ||
            frame.generation !== opened.generation))) return;
          const firstOpen = !opened;
          const wasResuming = resuming;
          resuming = false;
          if (!firstOpen && (mapped || wasResuming)) {
            syncing = epoch !== undefined;
            if (syncing) status.textContent = 'Checking input delivery…';
            if (epoch === undefined) waiting = false;
          }
          opened = frame;
          mapped = true;
          if (frame.gap) outputStatus.textContent = 'Some earlier output is unavailable.';
          if (epoch === undefined && !waiting && !stepUpRequest && !stepUpPrompt.isVisible()) {
            status.textContent = 'Viewing only';
          }
          refresh();
          if (firstOpen || wasResuming) credit.grant();
          return;
        }
        case 'term.out': {
          if (!opened || !mapped || frame.sid !== sid || frame.incarnation !== opened.incarnation ||
              typeof frame.dataB64 !== 'string' || frame.dataB64.length > 4 * Math.ceil(recordBytes / 3)) return;
          let data: string;
          try { data = atob(frame.dataB64); } catch { return; }
          const bytes = Uint8Array.from(data, (char) => char.charCodeAt(0));
          if (frame.segLast) {
            afterSeq = frame.lastSeq;
            receivedSegBytes = 0;
          } else {
            if (afterSeq === null || afterSeq < frame.firstSeq - 1) afterSeq = frame.firstSeq - 1;
            receivedSegBytes += bytes.length;
          }
          const lease = epoch;
          const reply = canType() && frame.firstSeq > opened.latestSeq ? (value: string) => {
            if (lease === epoch) sendInput(encoder.encode(value), 'terminal-reply');
          } : undefined;
          surface.write(bytes, reply, () => {
            if (!disposed && !ended) credit.consumed(bytes.length);
          });
          return;
        }
        case 'term.ctl.state':
          control(frame);
          return;
        case 'term.in.ack': {
          const size = pending.get(frame.inSeq);
          if (size === undefined) return;
          pending.delete(frame.inSeq);
          pendingBytes -= size;
          if (frame.inSeq === ackThrough + 1) ackThrough = frame.inSeq;
          if (frame.result === 'uncertain') markUncertain();
          if (frame.result === 'refused') {
            if (!uncertain) delivery.textContent = 'Input refused. Take control again to continue.';
            releaseControl();
          }
          refresh();
          return;
        }
        case 'term.in.synced':
          if (frame.sid !== sid || frame.epoch !== epoch || !syncing) return;
          clearPending();
          if (frame.evicted) markUncertain();
          inSeq = ackThrough = frame.syncedThroughInSeq;
          syncing = false;
          status.textContent = controlMessages.granted;
          refresh();
          return;
        case 'term.gap':
          mapped = false;
          afterSeq = frame.toSeq;
          receivedSegBytes = 0;
          cancelStepUp();
          outputStatus.textContent = 'Some terminal output was lost.';
          surface.reset();
          refresh();
          return;
        case 'term.exit':
          if (frame.sid === sid) finish('Session ended');
          return;
        case 'err':
          finish('Terminal unavailable');
      }
    },
    suspend() {
      if (disposed || ended) return;
      mapped = false;
      waiting = false;
      syncing = false;
      // A dropped socket is a new connection: its challenge died with the old one.
      challenge = undefined;
      candidate = undefined;
      cancelStepUp();
      clearStepUpError();
      stopRequest?.abort();
      if (!stepUpRequest && !stepUpPrompt.isVisible()) {
        status.textContent = 'Reconnexion en cours…';
      }
      refresh();
    },
    resume() {
      if (disposed || ended) return;
      credit = receiveWindow(ch, send);
      mapped = false;
      waiting = false;
      syncing = false;
      challenge = undefined;
      candidate = undefined;
      cancelStepUp();
      clearStepUpError();
      if (opened) {
        resuming = true;
        if (!stepUpRequest && !stepUpPrompt.isVisible()) {
          status.textContent = 'Reprise du terminal…';
        }
        refresh();
        send({
          t: 'resume',
          ch,
          nodeId,
          sid,
          generation: opened.generation,
          incarnation: opened.incarnation,
          afterSeq,
          receivedSegBytes,
          epoch: epoch ?? null,
          lastAckedInSeq: epoch === undefined ? 0 : ackThrough,
        });
      } else {
        resuming = false;
        refresh();
        send({
          t: 'term.open', ch, nodeId, sid, mode: 'observe',
          afterSeq, receivedSegBytes, cols: surface.cols, rows: surface.rows,
        });
      }
    },
    disconnected() { finish('Connection closed'); },
    dispose() {
      disposed = true;
      challenge = undefined;
      clearConfirmations();
      cancelStepUp();
      stopRequest?.abort();
      promptBar.dispose();
      surface.dispose();
      view.remove();
    },
  };
}
