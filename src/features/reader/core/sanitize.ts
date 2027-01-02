import DOMPurify from 'dompurify';
import { hexOf } from '../../../shared/color.ts';
import { mailColors, type Adapted, type DarkPaper, type Paper } from './colors.ts';
import { keepSafeRules, rewriteCssResources } from './css.ts';
import { FOLD, HELD, INK, INSET, NARROW_INSET, RUN, WIDTH } from './frame.ts';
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
 * - Tracking pixels never load, as `trackers.ts` describes, and are counted.
 * - Links open in a new tab, with no opener and no referrer, and only to http, mail and phone.
 * - A quote that ends the message is marked so the frame can fold it, and so is the member's own
 *   forward of a message its conversation holds.
 * - The colors the message sets are rewritten to read on the dark theme's paper as well, and its
 *   styles for a color scheme follow the theme's, as `colors.ts` describes. Text on a light color
 *   kept as sent is marked, or given a rule, to take the light theme's ink in the dark theme.
 * - A table's width in pixels and a cell's wide insets are marked, for a phone's frame to fit, as
 *   `frame.ts` writes, and so is each run of text longer than any word, which may break anywhere.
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
    sources: new Set<string>(),
  };
  // The message's style sheets as it wrote them, read before the walk rewrites any.
  const unseen = unseenImages((document) =>
    [...document.querySelectorAll('style')].map((style) => style.textContent ?? ''),
  );
  // What each tracking pixel asks a server for, found before the walk, so nothing else loads it.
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
      source = images.part(contentIdOf(url));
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
  // Elements holding a run of text longer than any word.
  const runs = new WeakSet<Element>();
  const lightInk = hexOf(dark.lightInk);
  // The frame has a doctype and the message's own document none, which would read a length with no
  // unit as pixels, so an element's own style is read in a document like the frame's.
  const asFramed = window.document.implementation.createHTMLDocument('').createElement('div');
  const framedStyle = (element: Element) => {
    asFramed.setAttribute('style', element.getAttribute('style') ?? '');
    return asFramed.style;
  };
  // A table set in pixels, by its style or else its attribute, carries that width, written after
  // its style as text so the mail's own is never rewritten. A table its style lays out fixed
  // carries none: it never widens for what its cells hold, so narrowed it would cut them off, and
  // it scales as sent instead. One laid out fixed by a class in the mail's own styles still
  // narrows, a gap we accept until real mail shows it.
  const fitTable = (table: Element) => {
    const { width, tableLayout } = framedStyle(table);
    if (tableLayout === 'fixed') return;
    const pixels = pixelsOf(width || table.getAttribute('width'));
    const style = table.getAttribute('style');
    if (pixels) table.setAttribute('style', `${style ? `${style};` : ''}${WIDTH}:${pixels}px`);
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
    for (const holder of longRuns(body)) runs.add(holder);
  });

  purify.addHook('uponSanitizeElement', (node, data) => {
    // A copy of a pixel's address keeps the place it states, and loads nothing.
    if (data.tagName === 'img' && node instanceof HTMLElement) {
      const [address] = remoteAddresses(node);
      if (address && tracks(address)) {
        const { width, height } = node.style;
        const sized = node.hasAttribute('width') || node.hasAttribute('height') || width || height;
        if (sized) copies.add(node);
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
    if (runs.has(element)) element.setAttribute(RUN, '');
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

/**
 * The element holding each run of text with no break in it longer than any word, such as a bare URL
 * or a headline with no spaces, read across the inline elements it crosses. One that also holds a
 * table is left out, since a table inside would break its words anywhere too.
 */
function longRuns(body: HTMLElement): Element[] {
  const holders: Element[] = [];
  const walker = body.ownerDocument.createTreeWalker(
    body,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
  );
  const hold = (first: Text, last: Text) => {
    let holder = first.parentElement;
    while (holder && !holder.contains(last)) holder = holder.parentElement;
    if (holder && !holder.querySelector('table')) holders.push(holder);
  };
  // The run the text read so far ends in, which the next text may carry on.
  let run: { first: Text; last: Text; length: number; block: Element | null } | null = null;
  const end = () => {
    if (run && run.length > LONGEST_WORD) hold(run.first, run.last);
    run = null;
  };
  const carry = (text: Text, length: number) => {
    let block = text.parentElement;
    while (block && INLINE.has(block.localName)) block = block.parentElement;
    if (run?.block === block) {
      run.last = text;
      run.length += length;
    } else {
      end();
      run = { first: text, last: text, length, block };
    }
  };
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Element) {
      // A block, a line break or an image ends a run, and an inline element carries it on.
      if (!INLINE.has(node.localName)) end();
      continue;
    }
    if (!(node instanceof Text) || UNSHOWN.has(node.parentElement?.localName ?? '')) continue;
    const { data } = node;
    const first = data.search(BREAK);
    if (first === -1) {
      carry(node, data.length);
      continue;
    }
    if (first > 0) carry(node, first);
    end();
    // What follows the text's last break may run on into the next.
    let last = data.length;
    while (!BREAKS.has(data.charCodeAt(last - 1))) last--;
    if (LONG.test(data.slice(first, last))) hold(node, node);
    if (last < data.length) carry(node, data.length - last);
  }
  end();
  return holders;
}

/** More characters than a word holds, though a URL, an address or a code may hold more. */
const LONGEST_WORD = 30;
/** Where a line may break: at a space, a soft hyphen or a zero-width space, but not a no-break space. */
const BREAKING =
  ' \t\n\f\r\u00ad\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2008\u2009\u200a\u200b\u205f\u3000';
const BREAKS = new Set([...BREAKING].map((space) => space.charCodeAt(0)));
const BREAK = new RegExp(`[${BREAKING}]`);
/** A run longer than any word within one text, found in time linear in its length. */
const LONG = new RegExp(`[^${BREAKING}]{${LONGEST_WORD + 1}}`);
/** Elements a run of text carries on through. */
const INLINE = new Set(
  'a abbr b bdi bdo big cite code data del dfn em font i ins kbd label mark nobr q s samp small span strike strong sub sup time tt u var'.split(
    ' ',
  ),
);
/** Elements whose own text never shows. */
const UNSHOWN = new Set(['style', 'script', 'title', 'xmp', 'noscript']);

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
