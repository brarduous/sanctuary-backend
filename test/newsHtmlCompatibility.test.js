const test = require('node:test');
const assert = require('node:assert/strict');
const { parseNewsHtml } = require('../utils/newsHtml');

test('publisher previews keep document order, article scope and metadata precedence', () => {
  const page = parseNewsHtml(`<meta name="twitter:image" content="fallback.jpg">
    <meta property="og:image" content="/photo.jpg">
    <meta property="og:description" content="News &amp; views">
    <meta name="description" content="Preview">
    <script type="application/ld+json">{"description":"Story"}</script>
    <p>Outside</p><main><article><p>News &amp; <em>views</em><p>Second paragraph</article></main>`);
  assert.equal(page.image, '/photo.jpg');
  assert.deepEqual(page.descriptions, ['News & views', 'Preview']);
  assert.deepEqual(page.jsonLd.map(JSON.parse), [{ description: 'Story' }]);
  assert.deepEqual(page.paragraphs, ['Outside', 'News & views', 'Second paragraph']);
  assert.deepEqual(page.articleParagraphs, ['News & views', 'Second paragraph']);
  assert.equal(parseNewsHtml('<div>Today <strong>at noon</strong></div>').text, 'Today at noon');
  assert.equal(parseNewsHtml('<meta property="twitter:image" content="image">').image, 'image');
});
