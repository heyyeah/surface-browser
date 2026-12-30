// Finds a page's images in its HTML. Pure and synchronous, so it can run in the
// parse process (html-parse-worker.js): a hostile page can cost seconds or a lot of
// memory, and would otherwise freeze the event loop.
import { parse } from "parse5";
import { TINY_DECLARED_EDGE_PX, declaredImageEdge, isPlaceholderImageUrl, isStandInImageSource } from "./image-url-filters.js";

const EXCLUDED_CONTENT_EXTENSIONS = new Set([
  ".asf", ".avi", ".flv", ".m4v", ".mkv", ".mov", ".mp4", ".mpg", ".mpeg", ".swf", ".webm", ".wmv",
  ".atom", ".feed", ".rss", ".xml",
  ".csv", ".doc", ".docx", ".epub", ".odt", ".pdf", ".ppt", ".pptx", ".rtf", ".txt", ".xls", ".xlsx",
  ".7z", ".gz", ".rar", ".tar", ".zip",
  ".css", ".js", ".json", ".sql", ".yaml", ".yml",
  ".dll", ".exe", ".ico", ".iso", ".msi"
]);

export function parseHtmlForImages(html, sourceUrl, limit) {
  const document = parse(html);
  const title = (firstTitle(document).trim() || sourceUrl).slice(0, RENDER_MAX_TEXT_CHARS);
  const items = [];
  const seenImages = new Map();

  for (const img of descendants(document)) {
    if (img.tagName !== "img") {
      continue;
    }
    if (items.length >= limit * 3) {
      break;
    }

    const srcCandidate = pickImageSource(img);
    if (!srcCandidate) {
      continue;
    }

    const imageUrl = resolveUrl(srcCandidate, sourceUrl);
    if (!imageUrl || !isAllowedImageUrl(imageUrl)) {
      continue;
    }

    const anchor = closestAnchor(img);
    const linkHref = attr(anchor, "href");
    const resolvedLink = linkHref
      ? resolveUrl(linkHref, sourceUrl)
      : cardLinkFor(img, sourceUrl);
    const linkUrl = resolvedLink && isAllowedLink(resolvedLink) ? resolvedLink : null;
    const width = parseDimension(attr(img, "width"));
    const height = parseDimension(attr(img, "height"));

    if (isDuplicateImageReference(imageUrl, linkUrl, seenImages)) {
      continue;
    }

    if (!passesDimensionHeuristic(imageUrl, linkUrl, width, height)) {
      continue;
    }

    items.push({
      imageUrl,
      linkUrl,
      width,
      height,
      alt: imageLabel(attr(img, "alt") || attr(anchor, "title") || attr(anchor, "aria-label"))
    });
  }

  return { title, items: items.slice(0, limit) };
}

// The card link: many sites put the image beside the story link and stretch
// that link over the whole card with CSS, so the image has no <a> ancestor even
// though clicking it follows the story. Walk up a few levels to the nearest
// container holding exactly one distinct link and use it; a container with
// several different links is a list of stories, not a card, so the walk stops
// there. Links inside a <template> are not on the page, so they do not count.
// Mirrored in extractViaPlaywright().
export const CARD_LINK_MAX_DEPTH = 4;
// What a page, parsed or rendered, may hand back per string. Longer URLs are dropped, not cut: a
// cut URL would fetch something else.
export const RENDER_MAX_URL_CHARS = 4096;
export const RENDER_MAX_TEXT_CHARS = 1000;

// A page's alt text is its author's to make huge; this is a caption.
export function imageLabel(text) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, 160);
}

function cardLinkFor(img, sourceUrl) {
  let el = parentElement(img);
  for (let depth = 0; depth < CARD_LINK_MAX_DEPTH && el; depth += 1) {
    let link = null;
    for (const node of descendants(el, { templates: false })) {
      const href = node.tagName === "a" ? attr(node, "href") : null;
      const resolved = href && !href.startsWith("#") ? resolveUrl(href, sourceUrl) : null;
      if (resolved && link && resolved !== link) {
        return null;
      }
      link = resolved || link;
    }
    if (link) {
      return link;
    }
    el = parentElement(el);
  }
  return null;
}

// Every node under root, in document order. A stack, not recursion: a page can nest
// deeper than the call stack. parse5 keeps a <template>'s contents in .content.
function* descendants(root, { templates = true } = {}) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (node !== root) {
      yield node;
    }
    const children = ((templates && node.content) || node).childNodes || [];
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push(children[i]);
    }
  }
}

function parentElement(node) {
  return node.parentNode?.tagName ? node.parentNode : null;
}

function closestAnchor(node) {
  let el = parentElement(node);
  while (el && el.tagName !== "a") {
    el = parentElement(el);
  }
  return el;
}

// Also finds SVG's xlink:href, which parse5 names "href" with a prefix.
function attr(node, name) {
  return node?.attrs.findLast((a) => a.name === name)?.value;
}

function firstTitle(document) {
  for (const node of descendants(document)) {
    if (node.tagName === "title") {
      let text = "";
      for (const child of descendants(node)) {
        text += child.nodeName === "#text" ? child.value : "";
      }
      return text;
    }
  }
  return "";
}

// Lazy-loading pages put a stand-in (a grey PNG, a 1px GIF, a data: URI) in
// `src` and the real image in data-src or srcset, so a stand-in loses to them.
function pickImageSource(img) {
  const srcSet = attr(img, "srcset");
  const candidates = [attr(img, "src"), attr(img, "data-src"), srcSet?.split(",")[0]?.trim().split(" ")[0]]
    .map((value) => value?.trim())
    .filter(Boolean);
  return candidates.find((value) => !isStandInImageSource(value)) || candidates[0] || null;
}

export function parseDimension(value) {
  if (!value) {
    return null;
  }
  const parsed = Number(String(value).replace(/[^\d.]/g, ""));
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return Math.round(parsed);
}

function resolveUrl(candidate, baseUrl) {
  if (!candidate || candidate.length > RENDER_MAX_URL_CHARS) {
    return null;
  }
  try {
    const url = new URL(candidate, baseUrl).toString();
    return url.length > RENDER_MAX_URL_CHARS ? null : url;
  } catch {
    return null;
  }
}

export function isAllowedImageUrl(imageUrl) {
  try {
    const parsed = new URL(imageUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const ext = fileExtension(parsed.pathname);
    if (ext && EXCLUDED_CONTENT_EXTENSIONS.has(ext)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isAllowedLink(linkUrl) {
  try {
    const parsed = new URL(linkUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const ext = fileExtension(parsed.pathname);
    return !(ext && EXCLUDED_CONTENT_EXTENSIONS.has(ext));
  } catch {
    return false;
  }
}

function fileExtension(pathname) {
  const idx = pathname.lastIndexOf(".");
  if (idx < 0) {
    return null;
  }
  return pathname.slice(idx).toLowerCase();
}

export function passesDimensionHeuristic(imageUrl, linkUrl, width, height) {
  const linked = Boolean(linkUrl) && linkUrl !== imageUrl;
  if (isLikelyFaviconUrl(imageUrl) || isPlaceholderImageUrl(imageUrl)) {
    return false;
  }
  const declared = declaredImageEdge(imageUrl);
  if (declared !== null && declared <= TINY_DECLARED_EDGE_PX) {
    return false;
  }
  if (width === null || height === null) {
    // An unlinked SVG with no size is almost always a CSS-sized library icon. A
    // linked one may be navigation; the proxy refuses it if its own size is
    // icon-small (SVG_MIN_EDGE_PX in images.js).
    return linked || !isSvgUrl(imageUrl);
  }
  const minDim = linked ? 24 : 128;
  return width > minDim && height > minDim;
}

function isSvgUrl(imageUrl) {
  try {
    return /\.svgz?$/i.test(new URL(imageUrl).pathname) || /^data:image\/svg/i.test(imageUrl);
  } catch {
    return false;
  }
}

function isLikelyFaviconUrl(imageUrl) {
  try {
    const parsed = new URL(imageUrl);
    return /(^|\/)favicon(?:[-_.][^/]*)?\.(?:ico|png|gif|jpe?g|webp)$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

// As the Java original: an image repeated under different links (a nav icon,
// a "more" arrow) is kept for its first MAX_LINKS_PER_IMAGE links only.
export const MAX_LINKS_PER_IMAGE = 2;

export function isDuplicateImageReference(imageUrl, linkUrl, seenImages) {
  const linked = Boolean(linkUrl) && linkUrl !== imageUrl;
  let seen = seenImages.get(imageUrl);
  if (!seen) {
    seen = { unlinked: false, links: new Set() };
    seenImages.set(imageUrl, seen);
  }
  if (!linked) {
    if (seen.unlinked) {
      return true;
    }
    seen.unlinked = true;
    return false;
  }
  if (seen.links.has(linkUrl) || seen.links.size >= MAX_LINKS_PER_IMAGE) {
    return true;
  }
  seen.links.add(linkUrl);
  return false;
}
