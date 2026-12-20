import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { parseAllDocuments } = createRequire(join(homedir(), 'repo-lint/package.json'))('yaml');
const renderDir = process.env.SENTROPIC_LEGACY_RENDERED_MANIFESTS;
const pinnedImage = /^[^\s@]+@sha256:[a-f0-9]{64}$/;

const preprodPostgresFromBase = '        image: postgres:17-alpine';
const preprodPostgresPinned =
  '        image: postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73';

const expectedDigests = {
  preprod: {
    api: 'ghcr.io/rhanka/sentropic-api@sha256:8a0039e8198e98b1433003266ae389c6f0cf2360b05d1ac77c97f01144675c61',
    ui: 'ghcr.io/rhanka/sentropic-ui@sha256:bf1aa5096ad41750a3dec307c37d0929a418f76c168588d3b8dc8287ab34d3e0',
    postgres: 'postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73',
  },
  prod: {
    api: 'ghcr.io/rhanka/sentropic-api@sha256:d608d5a0b101b4fc2891d428e771635dd31d5871fdbeab2b22f625cdd23e50d5',
    artifactContent:
      'ghcr.io/rhanka/sentropic-api@sha256:405a2759af42d54e1bf24d60032bb3ca9ff5d5375def353d9fbb5fd5da0de1ce',
    ui: 'ghcr.io/rhanka/sentropic-ui@sha256:18ad65c8b93c425b82647659dcf6d134c42a8e8112aa68fbbe0f115de87a749d',
    postgres: 'postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b',
  },
} as const;

type OverlaySpec = {
  name: string;
  slug: string;
  namespace: string;
  expectWorkloads?: {
    api: string;
    authIdp: string;
    artifactContent: string;
    ui: string;
    postgres: string;
  };
  allowPostgresPinDiff?: boolean;
};

const overlays: OverlaySpec[] = [
  {
    name: 'preprod',
    slug: 'preprod',
    namespace: 'sentropic-preprod',
    expectWorkloads: {
      api: expectedDigests.preprod.api,
      authIdp: expectedDigests.preprod.api,
      artifactContent: expectedDigests.preprod.api,
      ui: expectedDigests.preprod.ui,
      postgres: expectedDigests.preprod.postgres,
    },
    allowPostgresPinDiff: true,
  },
  {
    name: 'prod',
    slug: 'prod',
    namespace: 'sentropic',
    expectWorkloads: {
      api: expectedDigests.prod.api,
      authIdp: expectedDigests.prod.api,
      artifactContent: expectedDigests.prod.artifactContent,
      ui: expectedDigests.prod.ui,
      postgres: expectedDigests.prod.postgres,
    },
  },
  {
    name: 'preprod-a4',
    slug: 'preprod-a4',
    namespace: 'sentropic-preprod',
    expectWorkloads: {
      api: expectedDigests.preprod.api,
      authIdp: expectedDigests.preprod.api,
      artifactContent: expectedDigests.preprod.api,
      ui: expectedDigests.preprod.ui,
      postgres: expectedDigests.preprod.postgres,
    },
    allowPostgresPinDiff: true,
  },
  {
    name: 'prod-a4',
    slug: 'prod-a4',
    namespace: 'sentropic',
    expectWorkloads: {
      api: expectedDigests.prod.api,
      authIdp: expectedDigests.prod.api,
      artifactContent: expectedDigests.prod.artifactContent,
      ui: expectedDigests.prod.ui,
      postgres: expectedDigests.prod.postgres,
    },
  },
  {
    name: 'restore-a4/runtime',
    slug: 'restore-a4-runtime',
    namespace: 'sentropic-restore-a4',
  },
];

type K8sDocument = {
  kind: string;
  metadata?: { name?: string; namespace?: string };
  spec?: {
    template?: {
      spec?: {
        containers?: { name: string; image: string }[];
        initContainers?: { name: string; image: string }[];
      };
    };
  };
};

function readYaml(content: string): K8sDocument[] {
  return parseAllDocuments(content).map((doc: { errors: unknown[]; toJS(): unknown }) => {
    assert.deepEqual(doc.errors, []);
    return doc.toJS() as K8sDocument;
  });
}

function collectImages(value: unknown, trail = '$'): { path: string; image: string }[] {
  if (!value || typeof value !== 'object') return [];
  const results: { path: string; image: string }[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      results.push(...collectImages(item, `${trail}[${index}]`));
    });
    return results;
  }
  for (const [key, field] of Object.entries(value)) {
    if (key === 'image' && typeof field === 'string') {
      results.push({ path: `${trail}.${key}`, image: field });
    } else {
      results.push(...collectImages(field, `${trail}.${key}`));
    }
  }
  return results;
}

function containerImage(docs: K8sDocument[], kind: string, name: string, container: string): string {
  const doc = docs.find((entry) => entry.kind === kind && entry.metadata?.name === name);
  assert.ok(doc, `missing ${kind}/${name}`);
  const found = doc.spec?.template?.spec?.containers?.find((entry) => entry.name === container);
  assert.ok(found, `missing container ${container} in ${kind}/${name}`);
  return found.image;
}

function lineDiff(origText: string, newText: string): { line: number; origLine: string; newLine: string }[] {
  const origLines = origText.split('\n');
  const newLines = newText.split('\n');
  const max = Math.max(origLines.length, newLines.length);
  const diffs: { line: number; origLine: string; newLine: string }[] = [];
  for (let i = 0; i < max; i += 1) {
    if (origLines[i] !== newLines[i]) {
      diffs.push({ line: i + 1, origLine: origLines[i] ?? '<EOF>', newLine: newLines[i] ?? '<EOF>' });
    }
  }
  return diffs;
}

for (const overlay of overlays) {
  test(`${overlay.name} renders with digest-pinned images and expected namespace`, {
    skip: !renderDir && 'Run make test-sentropic-legacy-manifests to supply Kustomize output',
  }, () => {
    assert.ok(renderDir);
    const rendered = readFileSync(join(renderDir, 'new', `${overlay.slug}.yaml`), 'utf8');
    assert.ok(rendered.trim().length > 0, `${overlay.name} rendered empty output`);
    const docs = readYaml(rendered);
    assert.ok(docs.length > 0, `${overlay.name} yielded no YAML documents`);

    for (const doc of docs) {
      assert.equal(
        doc.metadata?.namespace,
        overlay.namespace,
        `${overlay.name}: ${doc.kind}/${doc.metadata?.name ?? '<unnamed>'} namespace`,
      );
      for (const { path, image } of collectImages(doc)) {
        assert.match(
          image,
          pinnedImage,
          `${overlay.name}: ${doc.kind}/${doc.metadata?.name ?? '<unnamed>'} ${path} must be digest-pinned`,
        );
      }
    }

    if (overlay.expectWorkloads) {
      assert.equal(containerImage(docs, 'Deployment', 'api', 'api'), overlay.expectWorkloads.api);
      assert.equal(containerImage(docs, 'Deployment', 'auth-idp', 'auth-idp'), overlay.expectWorkloads.authIdp);
      assert.equal(
        containerImage(docs, 'Deployment', 'artifact-content', 'artifact-content'),
        overlay.expectWorkloads.artifactContent,
      );
      assert.equal(containerImage(docs, 'Deployment', 'ui', 'ui'), overlay.expectWorkloads.ui);
      assert.equal(containerImage(docs, 'StatefulSet', 'postgres', 'postgres'), overlay.expectWorkloads.postgres);
    }
  });

  test(`${overlay.name} matches pinned sentropic ref render modulo documented diffs`, {
    skip: !renderDir && 'Run make test-sentropic-legacy-manifests to supply Kustomize output',
  }, () => {
    assert.ok(renderDir);
    const origPath = join(renderDir, 'orig', `${overlay.slug}.yaml`);
    assert.ok(
      existsSync(origPath),
      `missing ${origPath}; set SENTROPIC_REPO to compare against rhanka/sentropic at SENTROPIC_REF`,
    );
    const origText = readFileSync(origPath, 'utf8');
    const newText = readFileSync(join(renderDir, 'new', `${overlay.slug}.yaml`), 'utf8');
    const diffs = lineDiff(origText, newText);
    if (overlay.allowPostgresPinDiff) {
      assert.equal(diffs.length, 1, `${overlay.name} unexpected diff count: ${JSON.stringify(diffs)}`);
      assert.equal(diffs[0].origLine, preprodPostgresFromBase);
      assert.equal(diffs[0].newLine, preprodPostgresPinned);
    } else {
      assert.deepEqual(diffs, [], `${overlay.name} must match pinned sentropic ref verbatim`);
    }
  });
}
