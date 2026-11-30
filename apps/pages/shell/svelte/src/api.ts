import type { PagesApiPort, SiteLoginPort } from '../../../core/src/ports/pages.ts';

async function send(path: string, body?: object): Promise<Response> {
  return fetch(path, {
    credentials: 'same-origin',
    ...(body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
}

async function json<T>(path: string, body?: object): Promise<T> {
  const response = await send(path, body);
  if (!response.ok) throw new Error(`Pages request failed (${response.status}).`);
  return response.json();
}

async function mutate(path: string, body: object): Promise<void> {
  const response = await send(path, body);
  if (!response.ok) throw new Error(`Pages request failed (${response.status}).`);
}

async function session<T>(path: string): Promise<T | null> {
  const response = await send(path);
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`Pages sign-in failed (${response.status}).`);
  return response.json();
}

export const siteLogin: SiteLoginPort = {
  siteAccount: () => session('/auth/me'),
  artifactSession: () => session('/_session/me'),
};

export const pages: PagesApiPort = {
  workspaces_list: () => json('/api/workspaces_list'),
  artifacts_list: (input) => json('/api/artifacts_list', input),
  artifacts_delete: (input) => mutate('/api/artifacts_delete', input),
  artifacts_ensure: (input) => json('/api/artifacts_ensure', input),
  artifacts_create_upload_page: (input) => json('/api/artifacts_create_upload_page', input),
  artifacts_list_assets: (input) => json('/api/artifacts_list_assets', input),
  artifacts_publish_bundle_v2: (input) => json('/api/artifacts_publish_bundle_v2', input),
  readerGate: () => json('/reader-gate'),
  grantReaderConsent: async () => {
    const response = await send('/reader-consents/grant', {});
    if (!response.ok) throw new Error('Reader consent could not be saved.');
  },
  activateReader: (input) => json('/reader-activation', input),
  listComments: () => json('/comments/thread'),
  postComment: (input) => json('/comments/thread', input),
  deleteComment: (input) => mutate('/comments/delete', input),
};
