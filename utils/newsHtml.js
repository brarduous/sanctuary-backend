const { parse } = require('parse5');

// Extract the publisher fields in document order. An explicit stack also
// handles deeply nested markup without recursing through publisher input.
function parseNewsHtml(html) {
  const stack = [{ node: parse(String(html ?? '')) }];
  const text = [], paragraphs = [], articleParagraphs = [], jsonLd = [];
  const meta = new Map();
  while (stack.length) {
    const { node, article, target } = stack.pop();
    if (node.nodeName === '#text') {
      text.push(node.value);
      target?.push(node.value);
      continue;
    }
    const tag = node.tagName;
    const attr = name => node.attrs?.find(a => a.name === name)?.value;
    if (tag === 'meta') {
      for (const key of ['name', 'property']) {
        const name = attr(key);
        if (name && !meta.has(name)) meta.set(name, attr('content'));
      }
    }
    let capture = target;
    if (tag === 'p') {
      capture = [];
      paragraphs.push(capture);
      if (article) articleParagraphs.push(capture);
    } else if (tag === 'script' && attr('type') === 'application/ld+json') {
      capture = [];
      jsonLd.push(capture);
    }
    const children = node.childNodes || [];
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ node: children[i], article: article || tag === 'article' || tag === 'main', target: capture });
    }
  }
  const join = parts => parts.join('');
  return {
    text: join(text), image: meta.get('og:image') || meta.get('twitter:image'),
    descriptions: ['og:description', 'description', 'twitter:description'].map(key => meta.get(key)).filter(Boolean),
    paragraphs: paragraphs.map(join), articleParagraphs: articleParagraphs.map(join), jsonLd: jsonLd.map(join),
  };
}

module.exports = { parseNewsHtml };
