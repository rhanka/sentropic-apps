import { STEP_UP_CHANNEL_NAME } from './port.ts';
import type { StepUpBroadcastChannel, StepUpBroadcastMessage } from './port.ts';

export interface StepUpReturnOptions {
  readonly search?: string;
  readonly channelName?: string;
  readonly createChannel?: (name: string) => Pick<StepUpBroadcastChannel, 'postMessage' | 'close'> | null;
  readonly closeWindow?: () => void;
  readonly statusElement?: HTMLElement | null;
}

const SAFE_ERROR_CODE = /^[A-Za-z0-9._-]{1,64}$/;

function defaultCreateChannel(name: string): Pick<StepUpBroadcastChannel, 'postMessage' | 'close'> | null {
  if (typeof BroadcastChannel !== 'function') return null;
  try {
    return new BroadcastChannel(name);
  } catch {
    return null;
  }
}

function defaultCloseWindow(): void {
  if (typeof window !== 'undefined' && typeof window.close === 'function') {
    try { window.close(); } catch { /* ignore */ }
  }
}

function buildMessage(search: string): StepUpBroadcastMessage {
  const params = new URLSearchParams(search);
  const rawError = params.get('error')?.trim();
  if (rawError) {
    const error = SAFE_ERROR_CODE.test(rawError) ? rawError : 'step-up-failed';
    return { type: 'step-up-complete', ok: false, error };
  }
  return { type: 'step-up-complete', ok: true };
}

export function completeStepUpReturn(options: StepUpReturnOptions = {}): StepUpBroadcastMessage {
  const search = options.search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const channelName = options.channelName ?? STEP_UP_CHANNEL_NAME;
  const createChannel = options.createChannel ?? defaultCreateChannel;
  const closeWindow = options.closeWindow ?? defaultCloseWindow;
  const message = buildMessage(search);

  const channel = createChannel(channelName);
  if (channel) {
    try {
      channel.postMessage(message);
    } finally {
      try { channel.close(); } catch { /* ignore */ }
    }
  }

  if (options.statusElement) {
    options.statusElement.textContent = message.ok
      ? 'Confirmation enregistrée. Cette fenêtre va se fermer.'
      : 'La confirmation passkey a échoué. Tu peux fermer cette fenêtre.';
  }

  closeWindow();
  return message;
}

if (typeof document !== 'undefined') {
  const mountPoint = document.getElementById('step-up-return');
  if (mountPoint) {
    completeStepUpReturn({
      statusElement: document.getElementById('step-up-return-status'),
    });
  }
}
