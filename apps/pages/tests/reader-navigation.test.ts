import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_HASH_BYTES,
  NAVIGATE_TYPE,
  destinationPath,
  readNavigationRequest,
} from '../shell/svelte/src/reader-navigation.ts';

const FRAME = { contentWindow: 'frame' };
const ORIGIN = 'https://r-7.o.example';
const ARTIFACT = '3f0a1b2c-4d5e-4f60-8a9b-0c1d2e3f4a5b';
const message = (hash: unknown) => ({ type: NAVIGATE_TYPE, artifactId: ARTIFACT, hash });

type Overrides = { source?: unknown; origin?: string; frame?: unknown; targetOrigin?: string | null; reading?: boolean };

function read(data: unknown, over: Overrides = {}) {
  return readNavigationRequest(
    { source: 'source' in over ? over.source : FRAME, origin: over.origin ?? ORIGIN, data },
    {
      frame: 'frame' in over ? over.frame : FRAME,
      targetOrigin: 'targetOrigin' in over ? over.targetOrigin : ORIGIN,
      reading: over.reading ?? true,
    },
  );
}

test('valid-navigation-request', () => {
  const empty = message('');
  const request = read(empty);
  assert.deepEqual(request, { artifactId: ARTIFACT, hash: '' });
  assert.notEqual(request, empty);
  assert.deepEqual(Object.keys(request!), ['artifactId', 'hash']);
  assert.deepEqual(read(message('#section')), { artifactId: ARTIFACT, hash: '#section' });
  assert.deepEqual(read(message('#')), { artifactId: ARTIFACT, hash: '#' });
  const boundary = `#${'é'.repeat(1023)}a`;
  assert.equal(new TextEncoder().encode(boundary).length, MAX_HASH_BYTES);
  assert.deepEqual(read(message(boundary)), { artifactId: ARTIFACT, hash: boundary });
  assert.deepEqual(read(Object.assign(Object.create(null), message('#x'))), { artifactId: ARTIFACT, hash: '#x' });
  assert.equal(destinationPath({ artifactId: ARTIFACT, hash: '' }), `/p/${ARTIFACT}`);
  assert.equal(destinationPath({ artifactId: ARTIFACT, hash: '#section' }), `/p/${ARTIFACT}#section`);
  assert.equal(destinationPath({ artifactId: ARTIFACT, hash: '#' }), `/p/${ARTIFACT}#`);
});

test('wrong-source-origin-rejected', () => {
  assert.equal(read(message('#x'), { source: {} }), null);
  assert.equal(read(message('#x'), { source: null }), null);
  assert.equal(read(message('#x'), { frame: null }), null);
  assert.equal(read(message('#x'), { frame: undefined }), null);
  assert.equal(read(message('#x'), { frame: { ...FRAME } }), null);
  for (const origin of [
    'http://r-7.o.example', 'https://r-7.o.example:8443', 'https://r-7.o.example/',
    'https://R-7.O.EXAMPLE', 'https://r-7.o.example.evil', 'https://r-7.o.exampl', '',
  ]) {
    assert.equal(read(message('#x'), { origin }), null);
  }
  assert.equal(read(message('#x'), { reading: false }), null);
  assert.equal(read(message('#x'), { targetOrigin: '' }), null);
  assert.equal(read(message('#x'), { targetOrigin: null }), null);
});

test('extra-fields-and-invalid-target-rejected', () => {
  assert.equal(read({ ...message('#x'), extra: 'x' }), null);
  assert.equal(read({ type: NAVIGATE_TYPE, artifactId: ARTIFACT }), null);
  assert.equal(read({ ...message('#x'), type: 'pages.navigate.v2' }), null);
  assert.equal(read({ ...message('#x'), type: undefined }), null);
  assert.equal(read([message('#x')]), null);
  assert.equal(read(null), null);
  class Instance { type = NAVIGATE_TYPE; artifactId = ARTIFACT; hash = '#x'; }
  assert.equal(read(new Instance()), null);
  for (const artifactId of [ARTIFACT.toUpperCase(), `{${ARTIFACT}}`, ARTIFACT.slice(0, 8), `${ARTIFACT}0`]) {
    assert.equal(read({ ...message('#x'), artifactId }), null);
  }
  assert.equal(read({ ...message('#x'), artifactId: 42 }), null);
  assert.equal(read({ ...message('#x'), hash: 42 }), null);
  for (const hash of ['x', '/#x', ' #x']) {
    assert.equal(read(message(hash)), null);
  }
  const tooLong = `#${'é'.repeat(1024)}`;
  assert.equal(tooLong.length, 1025);
  assert.equal(new TextEncoder().encode(tooLong).length, MAX_HASH_BYTES + 1);
  assert.equal(read(message(tooLong)), null);
  for (const hash of ['#a\u0000b', '#a\u001f', '#a\u007f', '#a\u009f', '#a\nb']) {
    assert.equal(read(message(hash)), null);
  }
});
