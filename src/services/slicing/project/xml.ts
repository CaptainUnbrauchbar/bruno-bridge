// A small streaming reader for the XML of a 3MF project: it hands on the elements with their attributes and holds
// nothing but the tag it is at, so that a model of hundreds of megabytes costs time and no memory. What it reads is a
// stranger's file: no DOCTYPE (so no entities of its own), no CDATA, a tag has a longest length, elements have a
// deepest level and must close as they opened. Text between elements is not handed on: nothing the bridge takes from
// a project is said there.

import { invalid } from './error.ts';

export type XmlHandler = {
  /** `raw`: the attributes as they stand in the tag; read them with `attributes`. */
  open(name: string, raw: string): void | Promise<void>;
  close(name: string): void | Promise<void>;
};

/** The longest tag: a triangle with a finely painted side (`paint.ts`), nothing else comes near. */
const MAX_TAG_CHARS = 256 * 1024;
/** More than any element of a 3MF has. */
const MAX_ATTRIBUTES = 64;
const MAX_DEPTH = 32;

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (text: string) =>
  text.includes('&') ? text.replace(/&(lt|gt|amp|quot|apos);/g, (_, name: string) => ENTITIES[name]!) : text;

const ATTRIBUTE_NAME = /^[\w:.-]+$/;

/**
 * The attributes of a tag, read in one pass whatever stands there (a pattern over a stranger's megabytes could go back
 * and forth without an end). Anything but `name="value"` makes the file invalid, and so does a name twice: two readers
 * could take different ones.
 */
export function attributes(raw: string): Map<string, string> {
  const found = new Map<string, string>();
  let at = 0;
  const space = () => {
    while (at < raw.length && raw.charCodeAt(at) <= 0x20) at += 1;
  };
  for (space(); at < raw.length; space()) {
    const equals = raw.indexOf('=', at);
    const name = equals === -1 ? '' : raw.slice(at, equals).trimEnd();
    if (name.length > 200 || !ATTRIBUTE_NAME.test(name)) throw invalid('an attribute is none');
    if (found.has(name)) throw invalid('an attribute stands twice in one element');
    if (found.size >= MAX_ATTRIBUTES) throw invalid('an XML element has too many attributes');
    at = equals + 1;
    space();
    const quote = raw[at];
    const end = quote === '"' || quote === "'" ? raw.indexOf(quote, at + 1) : -1;
    if (end === -1) throw invalid('an attribute has no value');
    found.set(name, decode(raw.slice(at + 1, end)));
    at = end + 1;
  }
  return found;
}

/** How far the search for the end of a tag has come: a long one arrives in many pieces. */
type Search = { at: number; quote: number };

/** The end of a tag: the first `>` outside quotes; -1 when it has not arrived yet, `search` then says where to go on. */
function tagEnd(text: string, search: Search): number {
  let { at, quote } = search;
  for (; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 0x3e) return at;
    else if (code === 0x22 || code === 0x27) quote = code;
  }
  search.at = at;
  search.quote = quote;
  return -1;
}

const NAME = /^[A-Za-z_][\w:.-]*/;

/** Reads one XML document. Rejects with a `ProjectError` for anything that is none. */
export async function readXml(chunks: AsyncIterable<Uint8Array>, handler: XmlHandler): Promise<void> {
  const decoder = new TextDecoder('utf-8');
  const stack: string[] = [];
  let rootSeen = false;
  let rest = '';
  /** Of the tag `rest` begins with, once its end was looked for in vain. */
  let search: Search | null = null;
  /** The end of the comment or instruction the reader is in: what comes before it is dropped as it arrives. */
  let skipTo: string | null = null;

  const take = async (last: boolean): Promise<void> => {
    let at = 0;
    for (;;) {
      if (skipTo !== null) {
        const end = rest.indexOf(skipTo, at);
        if (end === -1) {
          // Its last characters may be the first of the mark.
          at = Math.max(at, rest.length - skipTo.length + 1);
          break;
        }
        at = end + skipTo.length;
        skipTo = null;
      }
      const start = rest.indexOf('<', at);
      if (start === -1) {
        at = rest.length;
        break;
      }
      at = start;
      const special = rest[start + 1];
      if (special === undefined) break;
      if (special === '?' || special === '!') {
        if (special === '!' && !rest.startsWith('<!--', start)) {
          if (!last && rest.length - start < 4) break;
          throw invalid('an XML file with a DOCTYPE or CDATA');
        }
        skipTo = special === '?' ? '?>' : '-->';
        at = start + (special === '?' ? 2 : 4);
        continue;
      }
      const looking: Search = search ?? { at: start + 1, quote: 0 };
      search = null;
      const end = tagEnd(rest, looking);
      if (end === -1) {
        // The rest is cut so that it begins with this tag.
        search = { at: looking.at - start, quote: looking.quote };
        break;
      }
      if (end - start > MAX_TAG_CHARS) throw invalid('an XML element is too long');
      at = end + 1;
      if (special === '/') {
        const name = rest.slice(start + 2, end).trim();
        if (stack.pop() !== name) throw invalid('an XML element is not closed');
        const done = handler.close(name);
        if (done) await done;
        continue;
      }
      const empty = rest[end - 1] === '/';
      const tag = rest.slice(start + 1, empty ? end - 1 : end);
      const name = NAME.exec(tag)?.[0];
      if (name === undefined) throw invalid('an XML element has no name');
      if (stack.length === 0 && rootSeen) throw invalid('an XML file with two roots');
      rootSeen = true;
      const opened = handler.open(name, tag.slice(name.length));
      if (opened) await opened;
      if (empty) {
        const done = handler.close(name);
        if (done) await done;
      } else {
        stack.push(name);
        if (stack.length > MAX_DEPTH) throw invalid('XML elements are nested too deeply');
      }
    }
    rest = rest.slice(at);
    if (rest.length > MAX_TAG_CHARS) throw invalid('an XML element is too long');
  };

  for await (const chunk of chunks) {
    rest += decoder.decode(chunk, { stream: true });
    await take(false);
  }
  rest += decoder.decode();
  await take(true);
  if (!rootSeen || stack.length > 0 || skipTo !== null || rest.includes('<'))
    throw invalid('an XML file is cut off');
}
