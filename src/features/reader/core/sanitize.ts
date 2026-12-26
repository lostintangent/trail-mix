import DOMPurify from 'dompurify';
import { hexOf } from '../../../shared/color.ts';
import { mailColors, type Adapted, type DarkPaper, type Paper } from './colors.ts';
import { keepSafeRules, rewriteCssResources } from './css.ts';
import { FOLD, HELD, INK, INSET, NARROW_INSET, WIDTH } from './frame.ts';
import { foldingQuote } from './quotes.ts';
import { parseSrcset, rewriteSrcset } from './srcset.ts';
import { isTrackingAddress, unseenImages } from './trackers.ts';

/**
 * Hostile mail, made safe to show: message HTML in, and out comes the document its frame shows.
 *
 * DOMPurify keeps HTML only, with no SVG or MathML, and drops forms, media and everything that
 * runs. Every other rewrite happens in its hooks, while it walks the message, and nothing touches
 * the result afterwards:
 * - Images load only from the message's own parts (`cid:`), from `data:`, or, once the member
 *   allows the sender, through the Worker's proxy. That covers `src`, `srcset`, `background` and
 *   every `url()` and image function in CSS, which the browser's own CSS parser normalizes first.
 * - Tracking pixels never load, as `trackers.ts` describes, and are counted. They go before the
 *   walk begins, so no other copy of a pixel's address loads either, before it or after, though
 *   one that says how large it is keeps its place.
 * - Links open in a new tab, with no opener and no referrer, and only to http, mail and phone.
 * - A quote that ends the message is marked so the frame can fold it, and so is the member's own
 *   forward of a message its conversation holds.
 * - The colors the message sets are rewritten to read on the dark theme's paper as well, and its
 *   styles for a color scheme follow the theme's, as `colors.ts` describes. Text on a light color
 *   kept as sent is marked, or given a rule, to take the light theme's ink in the dark theme.
 * - A table set at a width in pixels carries it in a property of its own, and a cell set wider than
 *   a phone's inset at either side is marked, so a frame narrower than desktop mail fits the table
 *   within it and narrows the inset, as `frame.ts` writes.
 *
 * The frame is a second, independent wall: a sandbox without scripts or forms, and a content
 * security policy that names exactly the images this sanitizer let through, as `frame.ts` writes.
 */

/** Where a message's images may load from. */
type Images = {
  /** The URL of the message's own part with this Content-ID, if it has one. */
  part: (contentId: string) => string | undefined;
  /** Where a remote image loads once its sender is allowed: the Worker's proxy. Absent until then. */
  remote?: (url: string) => string;
};

export type SafeMail = {
  /** The message's markup, safe inside the body of `frameDocument` and nowhere else. */
  html: string;
  /** Remote images were left out, because the sender is not allowed yet. */
  blockedImages: boolean;
  /** How many tracking pixels were left out, whether or not the sender is allowed. */
  trackers: number;
  /**
   * The paper it sits on: the theme's, or light paper in both themes for mail whose colors can't be
   * darkened. A member may choose light paper for a sender's mail besides.
   */
  paper: Paper;
  /** A quote ends the message and is marked to fold. */
  quote: boolean;
  /** The Content-IDs shown inline, which the list of attachments leaves out. */
  inlineParts: string[];
  /** Every URL an image may load from, apart from `data:`. */
  sources: string[];
};

/**
 * `forward` folds the member's own forward under its note, as `foldsForward` decides from the
 * conversation, which the sanitizer doesn't see.
 */
export function sanitizeMail(
  html: string,
  images: Images,
  dark: DarkPaper,
  forward = false,
): SafeMail {
  const purify = DOMPurify(window);
  const mail = {
    blockedImages: false,
    // Their addresses, so a pixel the message repeats counts once.
    trackers: new Set<string>(),
    quote: false,
    inlineParts: new Set<string>(),
    sources: new Set<string>(),
  };
  // The message's style sheets as it wrote them, read before the walk rewrites any.
  const unseen = unseenImages((document) =>
    [...document.querySelectorAll('style')].map((style) => style.textContent ?? ''),
  );
  // What every tracking pixel in the message would ask a server for, found before the walk, so no
  // other copy of one loads either, wherever it comes and whatever names it.
  const pixels = new Set<string>();
  // Whether an address tracks, counting it once if so.
  const tracks = (url: URL): boolean => {
    const address = requested(url);
    if (!pixels.has(address) && !isTrackingAddress(url)) return false;
    mail.trackers.add(address);
    return true;
  };
  // Elements that follow an Outlook-style marker, to be marked when the walk reaches them.
  const folding = new WeakSet<Node>();

  const imageSource = (raw: string): string | null => {
    const url = parseUrl(raw);
    if (!url) return null;
    let source: string | undefined;
    if (url.protocol === 'cid:') {
      const contentId = contentIdOf(url);
      source = images.part(contentId);
      if (source) mail.inlineParts.add(contentId);
    } else if (url.protocol === 'data:') {
      // The frame's policy allows every `data:` image, so these need no source of their own.
      return /^data:image\//i.test(url.href) ? url.href : null;
    } else if (isRemote(url)) {
      if (tracks(url)) return null;
      source = images.remote?.(url.href);
      if (!source) mail.blockedImages = true;
    }
    if (!source) return null;
    mail.sources.add(source);
    return source;
  };

  const safeCss = (css: string) => rewriteCssResources(css, imageSource);
  // A background image shows unless each of its layers is left out or held back. Its images are
  // met again as its CSS is kept, and each counts once.
  const colors = mailColors(dark, (image) => !/^none(\s*,\s*none)*$/i.test(safeCss(image)));
  // Inline styles as written, and as they are kept.
  const styles = new Map<string, { rewritten: string; needsInk: boolean }>();
  // Elements whose text takes the light theme's ink in the dark theme, marked once they're walked.
  const inked = new WeakSet<Element>();
  // Images whose source is held back until the member allows the sender's images.
  const held = new WeakSet<Element>();
  // Images from a pixel's address that keep the place they state, though nothing ever loads there.
  const copies = new WeakSet<Element>();
  const lightInk = hexOf(dark.lightInk);
  // The frame has a doctype and the message's own document none, which would read a length with no
  // unit as pixels, so an element's own style is read in a document like the frame's.
  const asFramed = window.document.implementation.createHTMLDocument('').createElement('div');
  const framedStyle = (element: Element) => {
    asFramed.setAttribute('style', element.getAttribute('style') ?? '');
    return asFramed.style;
  };
  // What a narrow frame fits to its width. A table carries the width in pixels it is set at, its
  // style's or else its attribute's, since a width its style sets in any other unit is the one it
  // keeps. It goes at the end of the table's style as text, so the mail's own is never rewritten.
  const fitTable = (table: Element) => {
    const width = pixelsOf(framedStyle(table).width || table.getAttribute('width'));
    const style = table.getAttribute('style');
    if (width) table.setAttribute('style', `${style ? `${style};` : ''}${WIDTH}:${width}px`);
  };
  // A cell marks each side its style sets an inset at wider than a narrow frame keeps.
  const fitCell = (cell: Element) => {
    if (!cell.getAttribute('style')?.includes('padding')) return;
    const { paddingLeft, paddingRight } = framedStyle(cell);
    const wide = (inset: string) => (pixelsOf(inset) ?? 0) > NARROW_INSET;
    const sides = [wide(paddingLeft) && 'left', wide(paddingRight) && 'right'].filter(Boolean);
    if (sides.length) cell.setAttribute(INSET, sides.join(' '));
  };

  const adaptAttribute = (element: Element, name: 'color' | 'background-color', value: string) => {
    if (!(element instanceof HTMLElement) || element.style.getPropertyValue(name)) return;
    const ownsInk = element.style.getPropertyValue('color') !== '';
    const added = colors.attribute(name, value, ownsInk);
    for (const [property, css] of added?.declarations ?? []) {
      if (!element.style.getPropertyValue(property)) element.style.setProperty(property, css);
    }
    if (added?.needsInk) inked.add(element);
  };

  purify.addHook('beforeSanitizeElements', (node) => {
    if (node.nodeName !== 'BODY') return;
    const body = node as HTMLElement;
    wrapBody(body);
    // The walk starts at the body, so every pixel goes, with its addresses known, before anything
    // else could name one. It goes whole, so nothing holds its place.
    for (const image of body.querySelectorAll('img')) {
      // A picture's sources may load in its image's place, so the picture goes with it.
      const picture = image.parentElement?.localName === 'picture' ? image.parentElement : image;
      const addresses = [...picture.querySelectorAll('source'), image].flatMap(remoteAddresses);
      const [first] = addresses;
      if (!first || !(isTrackingAddress(first) || unseen(image))) continue;
      for (const address of addresses) pixels.add(requested(address));
      mail.trackers.add(requested(first));
      picture.remove();
    }
  });

  purify.addHook('uponSanitizeElement', (node, data) => {
    // A copy of a pixel's address keeps the place it states, and loads nothing.
    if (data.tagName === 'img' && node instanceof HTMLElement) {
      const [address] = remoteAddresses(node);
      if (address && tracks(address)) {
        if (statesSize(node)) copies.add(node);
        else node.remove();
      }
      return;
    }
    // A meta never stays, but the scheme it declares does.
    if (data.tagName === 'meta' && node instanceof Element) {
      const name = node.getAttribute('name')?.toLowerCase();
      if (name === 'color-scheme' || name === 'supported-color-schemes') {
        colors.declare(node.getAttribute('content') ?? '');
      }
    }
    if (data.tagName !== 'style') return;
    const sheet = new window.CSSStyleSheet();
    sheet.replaceSync(node.textContent ?? '');
    colors.scan(sheet.cssRules);
    keepSafeRules(sheet.cssRules, colors.adapt, lightInk);
    node.textContent = safeCss([...sheet.cssRules].map((rule) => rule.cssText).join('\n'));
  });

  purify.addHook('uponSanitizeAttribute', (element, data) => {
    const tag = element.localName;
    const value = data.attrValue;
    const keep = (rewritten: string | null) => {
      if (rewritten === null) data.keepAttr = false;
      else data.attrValue = rewritten;
    };
    switch (data.attrName) {
      case 'style': {
        // Mail repeats the same style on line after line, and it comes out the same each time.
        let kept = styles.get(value);
        if (kept === undefined) {
          // A declaration without a `(` holds no function, so it can load nothing, and one that
          // names no color sets none. Most mail's inline styles are one or the other, and they are
          // kept as written.
          const loads = value.includes('(');
          const colored = /color|background/i.test(value) && colors.listening(value);
          if (!loads && !colored) return;
          const scratch = element.ownerDocument.createElement('div');
          scratch.setAttribute('style', value);
          const adapted: Adapted = colored
            ? colors.adapt(scratch.style)
            : { changed: false, needsInk: false };
          const rewritten = loads
            ? safeCss(scratch.style.cssText)
            : adapted.changed
              ? scratch.style.cssText
              : value;
          kept = { rewritten, needsInk: adapted.needsInk };
          styles.set(value, kept);
        }
        if (kept.needsInk) inked.add(element);
        return keep(kept.rewritten);
      }
      case 'src': {
        if (tag !== 'img') return keep(null);
        const source = imageSource(value);
        if (source === null && isRemote(parseUrl(value)) && !copies.has(element)) {
          held.add(element);
        }
        return keep(source);
      }
      case 'srcset':
        return keep(tag === 'img' || tag === 'source' ? rewriteSrcset(value, imageSource) : null);
      case 'background': {
        const source = imageSource(value);
        if (source) colors.image();
        return keep(source);
      }
      case 'href':
        return keep(tag === 'a' || tag === 'area' ? linkTarget(value) : null);
      default:
        // Only the sanitizer marks what folds.
        if (data.attrName.startsWith('data-tm-')) data.keepAttr = false;
    }
  });

  purify.addHook('afterSanitizeAttributes', (element) => {
    // Legacy color attributes take no `light-dark()`, so the element's style carries it instead.
    const bgcolor = element.getAttribute('bgcolor');
    if (bgcolor !== null) adaptAttribute(element, 'background-color', bgcolor);
    const color = element.localName === 'font' ? element.getAttribute('color') : null;
    if (color !== null) adaptAttribute(element, 'color', color);
    if (inked.has(element)) element.setAttribute(INK, '');
    if (element.localName === 'table') fitTable(element);
    if (element.localName === 'td' || element.localName === 'th') fitCell(element);
    // An image held back keeps its place, drawn quietly, unless a source of its own still loads.
    // So does a copy of a pixel's address, untinted, since allowing the sender never shows it.
    const standsIn = held.has(element) || copies.has(element);
    if (standsIn && !element.hasAttribute('src') && !element.hasAttribute('srcset')) {
      element.setAttribute('src', emptyPicture(element));
      if (held.has(element)) element.setAttribute(HELD, '');
    }
    if (element.hasAttribute('href')) {
      element.setAttribute('target', '_blank');
      element.setAttribute('rel', 'noopener noreferrer');
    }
    if (folding.has(element)) {
      element.setAttribute(FOLD, '');
      return;
    }
    const quote = foldingQuote(element, forward);
    if (!quote) return;
    element.setAttribute(FOLD, '');
    mail.quote = true;
    if (quote.marker === 'rest') {
      for (let next = element.nextElementSibling; next; next = next.nextElementSibling) {
        folding.add(next);
      }
    }
    quote.attribution?.setAttribute(FOLD, '');
  });

  const markup = purify.sanitize(html, {
    USE_PROFILES: { html: true },
    // A whole message's <head> styles land in the body, which is what gets sanitized and kept.
    FORCE_BODY: true,
    FORBID_TAGS: [...FORMS, 'video', 'audio', 'track'],
    FORBID_ATTR: ['action', 'formaction', 'ping', 'loading', 'poster', 'download', ...POPOVERS],
  });

  return {
    html: markup,
    blockedImages: mail.blockedImages,
    trackers: mail.trackers.size,
    paper: colors.paper(),
    quote: mail.quote,
    inlineParts: [...mail.inlineParts],
    sources: [...mail.sources],
  };
}

const FORMS = ['form', 'input', 'button', 'select', 'option', 'optgroup', 'textarea', 'datalist'];
const POPOVERS = ['popover', 'popovertarget', 'popovertargetaction', 'command', 'commandfor'];

/**
 * Moves the message's body into a div that carries its attributes. Only the body's contents are
 * kept, so this is how a `bgcolor` or `style` set on `<body>` survives, sanitized like any other.
 */
function wrapBody(body: HTMLElement) {
  const wrapper = body.ownerDocument.createElement('div');
  for (const { name, value } of [...body.attributes]) wrapper.setAttribute(name, value);
  const bgcolor = body.getAttribute('bgcolor');
  if (bgcolor && !wrapper.style.backgroundColor) wrapper.style.backgroundColor = bgcolor;
  const text = body.getAttribute('text');
  if (text && !wrapper.style.color) wrapper.style.color = text;
  const background = body.getAttribute('background');
  if (background && !wrapper.style.backgroundImage) {
    wrapper.style.backgroundImage = `url(${JSON.stringify(background)})`;
  }
  for (const { name } of [...body.attributes]) body.removeAttribute(name);
  while (body.firstChild) wrapper.appendChild(body.firstChild);
  body.appendChild(wrapper);
}

function linkTarget(raw: string): string | null {
  const url = parseUrl(raw);
  return url && LINK_PROTOCOLS.has(url.protocol) ? url.href : null;
}

const LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

/**
 * Every address an image, or a picture's source, would load from a server: its `src`, then its
 * `srcset`'s candidates.
 */
function remoteAddresses(image: Element): URL[] {
  const srcset = parseSrcset(image.getAttribute('srcset') ?? '').map(({ url }) => url);
  return [image.getAttribute('src') ?? '', ...srcset].map(parseUrl).filter(isRemote);
}

const isRemote = (url: URL | null): url is URL =>
  url?.protocol === 'http:' || url?.protocol === 'https:';

/** What a server is asked for when an image loads from an address: all of it but its fragment. */
function requested(url: URL): string {
  return url.href.replace(/#.*/, '');
}

/** A URL as a browser reads it. Mail has no base, so a relative URL is no URL. */
function parseUrl(raw: string): URL | null {
  const value = raw.replace(/[\t\n\r]/g, '').trim();
  const url = value.startsWith('//') ? `https:${value}` : value;
  return URL.canParse(url) ? new URL(url) : null;
}

/** `cid:` URLs percent-encode the Content-ID, which a part's header writes in angle brackets. */
function contentIdOf(url: URL): string {
  let id = url.href.slice('cid:'.length);
  try {
    id = decodeURIComponent(id);
  } catch {
    // Keep it as written.
  }
  return id.replace(/^<|>$/g, '');
}

/** Whether an image says how large it is drawn, by its attributes or its own style. */
function statesSize(image: HTMLElement): boolean {
  const { width, height } = image.style;
  return image.hasAttribute('width') || image.hasAttribute('height') || !!width || !!height;
}

/**
 * What an image that doesn't load shows instead of its source: an empty picture as large as its
 * attributes say the source is, so it keeps its place and its proportions, and the browser draws no
 * broken image over it. One whose attributes give one side takes three times as wide as tall, and
 * one with none a small square, as an icon in a line of text would be.
 */
function emptyPicture(image: Element): string {
  const height = pixelsOf(image.getAttribute('height'));
  const width = pixelsOf(image.getAttribute('width')) ?? (height && height * 3);
  const [w, h] = width
    ? [width, height ?? Math.ceil(width / 3)]
    : image.hasAttribute('width') || image.hasAttribute('height')
      ? [300, 100]
      : [20, 20];
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}'/>`)}`;
}

/** A length in whole pixels, as an attribute or a style writes one, if it is a sensible size. */
function pixelsOf(value: string | null): number | undefined {
  const pixels = Number(/^\s*(\d+)\s*(px)?\s*$/i.exec(value ?? '')?.[1]);
  return pixels > 0 && pixels <= 10_000 ? pixels : undefined;
}
