const parentOrigin = document.querySelector('meta[name="pages-parent-origin"]').content;
let activating = false;
const refusalCode = (status) => status >= 400 && status < 500 && status !== 408 && status !== 429 ? 'activation_failed' : 'transient';

window.addEventListener('message', async ({ source, origin, data }) => {
  if (source !== window.parent || origin !== parentOrigin || activating || data?.type !== 'reader-ticket' ||
      Object.keys(data).length !== 3 || typeof data.flowId !== 'string' || typeof data.ticketId !== 'string') return;
  activating = true;
  try {
    const response = await fetch('/_reader/activate', {
      method: 'POST',
      headers: { 'X-Artifact-Activation': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowId: data.flowId, ticketId: data.ticketId }),
    });
    window.parent.postMessage(response.ok ? { type: 'reader-active' } : { type: 'reader-failed', code: refusalCode(response.status) }, parentOrigin);
  } catch {
    window.parent.postMessage({ type: 'reader-failed', code: 'transient' }, parentOrigin);
  } finally {
    activating = false;
  }
});

const response = await fetch('/_reader/nonce').catch(() => null);
if (response && response.ok) {
  const result = await response.json().catch(() => null);
  if (typeof result?.nonce === 'string' && result.nonce) window.parent.postMessage({ type: 'reader-nonce', nonce: result.nonce }, parentOrigin);
  else window.parent.postMessage({ type: 'reader-failed', code: 'transient' }, parentOrigin);
} else window.parent.postMessage({ type: 'reader-failed', code: response ? refusalCode(response.status) : 'transient' }, parentOrigin);
