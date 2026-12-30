import assert from "node:assert/strict";
import test from "node:test";
// The pool reads its deadline at import; 3 s in production, shorter here.
process.env.HTML_PARSE_DEADLINE_MS = "1000";
// Low enough that the memory test reaches it well before the deadline.
process.env.HTML_PARSE_MAX_HEAP_MB = "64";
const { parseHtmlForImagesOffThread } = await import("../server/html-parse-pool.js");

test("a page is parsed off the main thread", async () => {
  const html = '<title>T</title><a href="/a"><img src="/i.jpg" width="300" height="200"></a>';
  const parsed = await parseHtmlForImagesOffThread(html, "https://example.com/", 10);
  assert.equal(parsed.title, "T");
  assert.equal(parsed.items[0].imageUrl, "https://example.com/i.jpg");
  assert.equal(parsed.items[0].linkUrl, "https://example.com/a");
});

test("a slow parse is cut off at the deadline without blocking the event loop", async () => {
  // Every image searches the whole container for its card link.
  const html = "<div>" + "<img src=a>".repeat(50_000);
  let worstGapMs = 0;
  let last = performance.now();
  const ticker = setInterval(() => {
    const now = performance.now();
    worstGapMs = Math.max(worstGapMs, now - last);
    last = now;
  }, 10);
  try {
    await assert.rejects(parseHtmlForImagesOffThread(html, "https://example.com/", 10), /took too long/);
  } finally {
    clearInterval(ticker);
  }
  assert.ok(worstGapMs < 250, `event loop blocked for ${Math.round(worstGapMs)} ms`);
  // The pool replaced the killed worker.
  const parsed = await parseHtmlForImagesOffThread("<title>after</title>", "https://example.com/", 10);
  assert.equal(parsed.title, "after");
});

test("a page that needs too much memory fails alone, and the next one parses", async () => {
  // Unclosed formatting tags are rebuilt inside every following block.
  const html = "<p>" + "<b><i><u><s>".repeat(400) + "<p>x".repeat(48_000);
  await assert.rejects(parseHtmlForImagesOffThread(html, "https://example.com/", 10), /HTML parse failed/);
  const parsed = await parseHtmlForImagesOffThread("<title>after</title>", "https://example.com/", 10);
  assert.equal(parsed.title, "after");
});

test("overlong links and titles are not repeated into the result", async () => {
  const link = `/${"x".repeat(5000)}`;
  const img = (name) => `<img src="/${name}.jpg" width="300" height="200">`;
  const html = `<title>${"t".repeat(5000)}</title><div><a href="${link}">story</a>${img("a")}${img("b")}</div><a href="${link}">${img("c")}</a><img src="${link}.jpg" width="300" height="200">`;
  const parsed = await parseHtmlForImagesOffThread(html, "https://example.com/", 10);
  assert.equal(parsed.title.length, 1000);
  assert.deepEqual(parsed.items.map((item) => [item.imageUrl, item.linkUrl]), ["a", "b", "c"].map((n) => [`https://example.com/${n}.jpg`, null]));
});

test("links and images in templates, noscript and SVG", async () => {
  const img = (name) => `<img src="/${name}.jpg" width="300" height="200">`;
  const linksFor = async (html) => (await parseHtmlForImagesOffThread(html, "https://example.com/", 10))
    .items.map((item) => [new URL(item.imageUrl).pathname, item.linkUrl && new URL(item.linkUrl).pathname]);
  // A lazy-loading template's image counts; a link in one is not on the page.
  assert.deepEqual(await linksFor(`<template><a href="/t">${img("a")}</a></template>`), [["/a.jpg", "/t"]]);
  assert.deepEqual(await linksFor(`<div>${img("a")}<template><a href="/t">x</a></template></div>`), [["/a.jpg", null]]);
  assert.deepEqual(await linksFor(`<noscript>${img("a")}</noscript>`), []);
  assert.deepEqual(await linksFor(`<div>${img("a")}<svg><a xlink:href="/s"></a></svg></div>`), [["/a.jpg", "/s"]]);
});
