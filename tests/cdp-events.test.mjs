import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDownloadNetworkEvent } from '../lib/cdp.mjs';

const DL = '/dl/AbCd1234';
const CDN = 'https://cdl.ncdn.ec/books-files/example/redirection?token=hidden';

test('recognizes an allowed CDN request as the temporary download URL', () => {
  assert.deepEqual(
    classifyDownloadNetworkEvent({ method: 'Network.requestWillBeSent', params: { request: { url: CDN } } }, DL),
    { kind: 'cdn', url: CDN },
  );
});

test('also recovers the CDN URL from a response when the request event was missed', () => {
  assert.deepEqual(
    classifyDownloadNetworkEvent({ method: 'Network.responseReceived', params: { type: 'Document', response: { url: CDN, status: 200 } } }, DL),
    { kind: 'cdn', url: CDN },
  );
});

test('treats an official 204 download response as unavailable immediately', () => {
  const event = {
    method: 'Network.responseReceived',
    params: { type: 'Document', response: { url: `https://en.z-lib.fo${DL}`, status: 204, mimeType: 'text/html' } },
  };
  assert.deepEqual(classifyDownloadNetworkEvent(event, DL), { kind: 'unavailable', status: 204, reason: 'empty' });
});

test('surfaces official HTTP errors and ignores ordinary HTML challenge responses', () => {
  const response = (status, type = 'Document', path = DL) => ({
    method: 'Network.responseReceived',
    params: { type, response: { url: `https://en.z-lib.fo${path}`, status } },
  });
  assert.deepEqual(classifyDownloadNetworkEvent(response(403), DL), { kind: 'unavailable', status: 403, reason: 'http' });
  assert.deepEqual(classifyDownloadNetworkEvent(response(410), DL), { kind: 'unavailable', status: 410, reason: 'http' });
  assert.equal(classifyDownloadNetworkEvent(response(200), DL), null);
  assert.equal(classifyDownloadNetworkEvent(response(204, 'Fetch'), DL), null);
  assert.equal(classifyDownloadNetworkEvent(response(204, 'Document', '/dl/another'), DL), null);
});

test('classifies top-level navigation failures but ignores failed subresources', () => {
  assert.deepEqual(
    classifyDownloadNetworkEvent({ method: 'Network.loadingFailed', params: { type: 'Document', errorText: 'net::ERR_ABORTED' } }, DL),
    { kind: 'load_failed', errorText: 'net::ERR_ABORTED' },
  );
  assert.equal(classifyDownloadNetworkEvent({ method: 'Network.loadingFailed', params: { type: 'Image', errorText: 'net::ERR_FAILED' } }, DL), null);
  assert.equal(classifyDownloadNetworkEvent({ method: 'Network.dataReceived', params: {} }, DL), null);
});

test('does not trust lookalike hosts or insecure CDN URLs', () => {
  const request = (url) => ({ method: 'Network.requestWillBeSent', params: { request: { url } } });
  assert.equal(classifyDownloadNetworkEvent(request('https://ncdn.ec.evil.example/file'), DL), null);
  assert.equal(classifyDownloadNetworkEvent(request('http://cdl.ncdn.ec/file'), DL), null);
  assert.equal(classifyDownloadNetworkEvent(request('https://sub.cloudfront.net/file'), DL)?.kind, 'cdn');
  assert.equal(classifyDownloadNetworkEvent(request('https://bucket.s3.amazonaws.com/file'), DL)?.kind, 'cdn');
});
