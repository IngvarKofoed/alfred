import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupBySite, siteKey, siteLabel } from './sources';

const redirect = (n: number) => `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${n}`;

test('www. is stripped, and one host groups to its first source', () => {
  assert.equal(siteKey({ url: 'https://www.reddit.com/r/a' }), siteKey({ url: 'https://reddit.com/r/b' }));
  const grouped = groupBySite([
    { url: 'https://www.reddit.com/r/a', title: 'First thread' },
    { url: 'https://youtube.com/watch?v=1' },
    { url: 'https://reddit.com/r/b', title: 'Second thread' },
    { url: 'https://www.youtube.com/watch?v=2', title: 'Video' },
  ]);
  assert.deepEqual(grouped, [{ url: 'https://www.reddit.com/r/a', title: 'First thread' }, { url: 'https://youtube.com/watch?v=1' }]);
});

test('Google redirects group by title; untitled ones stay apart', () => {
  const grouped = groupBySite([
    { url: redirect(1), title: 'dr.dk' },
    { url: redirect(2), title: 'tv2.dk' },
    { url: redirect(3), title: 'dr.dk' },
    { url: redirect(4) },
    { url: redirect(5) },
  ]);
  assert.deepEqual(grouped, [{ url: redirect(1), title: 'dr.dk' }, { url: redirect(2), title: 'tv2.dk' }, { url: redirect(4) }, { url: redirect(5) }]);
  assert.equal(siteKey({ url: redirect(4) }), redirect(4));
  assert.equal(siteLabel({ url: redirect(4) }), 'a Google search result');
  assert.equal(siteLabel({ url: redirect(1), title: 'dr.dk' }), 'dr.dk');
});

test('the label prefers the title, else the bare hostname; a bad URL is kept as is', () => {
  assert.equal(siteLabel({ url: 'https://www.dr.dk/nyheder', title: 'DR Nyheder' }), 'DR Nyheder');
  assert.equal(siteLabel({ url: 'https://www.dr.dk/nyheder' }), 'dr.dk');
  assert.equal(siteLabel({ url: 'not a url' }), 'not a url');
  assert.equal(siteKey({ url: 'not a url' }), 'not a url');
});
