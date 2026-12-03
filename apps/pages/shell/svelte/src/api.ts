import type { Account, ArtifactSession, PageAccessChange, PageAccessEntry, PageSummary, PagesApiPort, SharePerson, SiteLoginPort } from '../../../core/src/ports/pages.ts';

export type SiteAccount = Account & { admin?: boolean; artifacts?: true };
export const artifactId = typeof document === 'undefined' ? undefined : document.body.dataset.artifactId;
const pageQuery = artifactId ? '?' + new URLSearchParams({ pageId: artifactId }) : '';
const pinnedRelease = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('releaseId');
const readerQuery = pinnedRelease && pageQuery ? pageQuery + '&' + new URLSearchParams({ releaseId: pinnedRelease }) : pageQuery;

class RequestError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(`Pages request failed (${status}).`);
  }
}

async function check(response: Response) {
  if (response.ok) return;
  const error = await response.json().catch(() => null);
  throw new RequestError(response.status, error?.code ?? error?.error?.code);
}

async function send(path: string, body?: object, signal?: AbortSignal): Promise<Response> {
  return fetch(path, {
    credentials: 'same-origin',
    signal,
    ...(body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
}

async function json<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await send(path, body, signal);
  await check(response);
  return response.json();
}

async function mutate(path: string, body: object): Promise<void> {
  const response = await send(path, body);
  await check(response);
}

async function session<T>(path: string): Promise<T | null> {
  const response = await send(path);
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`Pages sign-in failed (${response.status}).`);
  return response.json();
}

export const siteLogin = {
  siteAccount: () => session<SiteAccount>('/auth/me'),
  artifactSession: () => session<ArtifactSession>('/_session/me'),
} satisfies SiteLoginPort;

export function loginUrl() {
  return '/auth/login?' + new URLSearchParams({ return_to: location.pathname + location.search });
}

export async function logout() {
  const { url } = await json<{ url: string }>('/auth/logout', {});
  location.assign(url);
}

export function pageError(cause: unknown, fallback: string, messages: Record<string, string> = {}) {
  if (!(cause instanceof RequestError)) return fallback;
  if (cause.status === 401) return 'Votre session a expiré. Reconnectez-vous.';
  return (cause.code && messages[cause.code]) || fallback;
}

export const v0Pages = {
  // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
  async publish(title: string, file: File, pageId?: string) {
    const extension = /\.(html|zip)$/i.exec(file.name)?.[1].toLowerCase();
    if (!extension) throw new Error('Choisissez un fichier .html ou .zip.');
    try {
      const query = new URLSearchParams();
      if (title) query.set('title', title);
      if (pageId) query.set('pageId', pageId);
      const response = await fetch('/upload/publish?' + query, {
        method: 'POST', credentials: 'same-origin', body: file,
        headers: { 'Content-Type': extension === 'zip' ? 'application/zip' : 'text/html' },
      });
      await check(response);
      return await response.json() as { artifactId: string; url: string };
    } catch (cause) {
      throw new Error(pageError(cause, pageId ? 'Impossible de publier la nouvelle version.' : 'Impossible de publier la page.', {
        page_limit: 'Votre compte a atteint le nombre maximal de pages. Supprimez une page pour en publier une autre.',
        rate_limited: 'Votre compte a atteint la limite d’envois par heure. Réessayez plus tard.',
        body_too_large: 'Le fichier dépasse la limite de 16 Mio.',
        invalid_bundle: 'Fichier invalide. Le ZIP doit contenir un index.html à la racine. Chaque fichier est limité à 4 Mio.',
      }));
    }
  },
  all: () => json<PageSummary[]>('/admin/pages'),
  delete: (artifactId: string) => mutate('/admin/pages/delete', { artifactId }),
};

export const sharing = {
  lookupPeople: (q: string, signal: AbortSignal) =>
    json<SharePerson[]>('/api/artifacts_lookup_people?' + new URLSearchParams({ pageId: artifactId ?? '', q }), undefined, signal),
  listAccess: () => json<PageAccessEntry[]>('/api/artifacts_list_access' + pageQuery),
  setAccess: (change: PageAccessChange) => mutate('/api/artifacts_set_access', { pageId: artifactId, ...change }),
};

export const pages: PagesApiPort = {
  workspaces_list: () => json('/api/workspaces_list'),
  artifacts_list: (input) => json('/api/artifacts_list', input),
  artifacts_delete: (input) => mutate('/api/artifacts_delete', input),
  artifacts_ensure: (input) => json('/api/artifacts_ensure', input),
  artifacts_create_upload_page: (input) => json('/api/artifacts_create_upload_page', input),
  artifacts_list_assets: (input) => json('/api/artifacts_list_assets', input),
  artifacts_publish_bundle_v2: (input) => json('/api/artifacts_publish_bundle_v2', input),
  readerGate: () => json('/reader-gate' + readerQuery),
  grantReaderConsent: async () => {
    const response = await send('/reader-consents/grant', {});
    if (!response.ok) throw new Error('Reader consent could not be saved.');
  },
  activateReader: (input) => json('/reader-activation', input),
};

export function grantPageConsent(releaseId: string) {
  return artifactId ? mutate('/reader-consents/grant', { pageId: artifactId, releaseId }) : pages.grantReaderConsent();
}

type ArtifactVersion = {
  releaseId: string;
  isCurrent: boolean;
  createdAt: string;
  versionUrl: string | null;
};
type ArtifactReceipt<T> = { output: T };
type StagedAsset = { path: string; mimeType: string; size: number; uploadId: string };
type Versions = { currentReleaseId: string | null; versions: ArtifactVersion[]; nextCursor: string | null };

async function artifactTool<T>(name: string, input?: object) {
  return (await json<ArtifactReceipt<T>>('/api/artifacts_' + name, input)).output;
}

export const artifactPublication = {
  async list() {
    const entries: PageSummary[] = [];
    let offset = 0;
    let total = 0;
    do {
      const result = await artifactTool<{ total: number; artifacts: {
        artifactId: string; title: string; createdAt: string; permissions: { write: boolean };
      }[] }>('list', { limit: 50, offset });
      total = result.total;
      if (!result.artifacts.length) break;
      offset += result.artifacts.length;
      entries.push(...result.artifacts.filter(({ permissions }) => permissions.write)
        .map(({ artifactId, title, createdAt }) => ({ id: artifactId, title, createdAt })));
    } while (offset < total);
    return entries;
  },
  ensure: (title: string, key: string) => artifactTool<{ artifactId: string }>('ensure', {
    bindingName: key, idempotencyKey: key, title,
  }),
  uploadPage: (artifactId: string) => artifactTool<{ pageSessionId: string; uploadPageUrl: string }>('create_upload_page', { artifactId }),
  async staged(artifactId: string, pageSessionId: string) {
    const assets: StagedAsset[] = [];
    let cursor: string | undefined;
    do {
      const result: { assets: StagedAsset[]; nextCursor?: string } = await artifactTool('list_assets', {
        artifactId, pageSessionId, state: 'staged', limit: 100, cursor,
      });
      assets.push(...result.assets);
      cursor = result.nextCursor;
    } while (cursor);
    return assets;
  },
  versions: (artifactId: string, cursor?: string) => artifactTool<Versions>('list_versions', { artifactId, cursor }),
  publish: (input: { artifactId: string; expectedCurrentReleaseId: string | null; idempotencyKey: string; title?: string; assets: StagedAsset[] }) => {
    const { assets, ...args } = input;
    return artifactTool<{ stableUrl: string }>('publish_bundle_v2', {
      ...args, assets: assets.map(({ path, uploadId }) => ({ path, uploadId })),
    });
  },
  revert: (artifactId: string, targetReleaseId: string, expectedCurrentReleaseId: string | null, idempotencyKey: string) =>
    artifactTool('revert', { artifactId, targetReleaseId, expectedCurrentReleaseId, idempotencyKey }),
  async remove(artifactId: string) {
    const { currentReleaseId: expectedCurrentReleaseId } = await artifactPublication.versions(artifactId);
    const input = { artifactId, expectedCurrentReleaseId, idempotencyKey: crypto.randomUUID() };
    const response = await send('/api/artifacts_delete', input);
    if (response.ok) return;
    if (response.status !== 409) return check(response);
    const { error } = await response.json();
    const confirmationRef: unknown = error?.details?.confirmationRef;
    if (error?.code !== 'confirmation_required' || typeof confirmationRef !== 'string' ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(confirmationRef)) {
      throw new RequestError(response.status, error?.code);
    }
    await mutate('/api/v1/artifacts/control/delete-confirmations/' + confirmationRef, {});
    await mutate('/api/artifacts_delete', { ...input, confirmationRef });
  },
};
