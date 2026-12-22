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

/** The longest tag: a triangle with a finely painted side carries a long value, nothing else comes near. */
const MAX_TAG_CHARS = 4 * 1024 * 1024;
const MAX_DEPTH = 32;

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (text: string) =>
  text.includes('&') ? text.replace(/&(lt|gt|amp|quot|apos);/g, (_, name: string) => ENTITIES[name]!) : text;

const ATTRIBUTE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** The attributes of a tag; a name twice makes the file invalid (two readers could take different ones). */
export function attributes(raw: string): Map<string, string> {
  const found = new Map<string, string>();
  ATTRIBUTE.lastIndex = 0;
  for (let match = ATTRIBUTE.exec(raw); match; match = ATTRIBUTE.exec(raw)) {
    const name = match[1]!;
    if (found.has(name)) throw invalid('an attribute stands twice in one element');
    found.set(name, decode(match[2] ?? match[3] ?? ''));
  }
  return found;
}

/** The end of the tag that begins at `from`: the first `>` outside quotes; -1 when it has not arrived yet. */
function tagEnd(text: string, from: number): number {
  let quote = 0;
  for (let at = from; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 0x3e) return at;
    else if (code === 0x22 || code === 0x27) quote = code;
  }
  return -1;
}

const NAME = /^[A-Za-z_][\w:.-]*/;

/** Reads one XML document. Rejects with a `ProjectError` for anything that is none. */
export async function readXml(chunks: AsyncIterable<Uint8Array>, handler: XmlHandler): Promise<void> {
  const decoder = new TextDecoder('utf-8');
  const stack: string[] = [];
  let rootSeen = false;
  let rest = '';

  const take = async (last: boolean): Promise<void> => {
    let at = 0;
    for (;;) {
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
        const mark = special === '?' ? '?>' : '-->';
        const end = rest.indexOf(mark, start + (special === '?' ? 2 : 4));
        if (end === -1) break;
        at = end + mark.length;
        continue;
      }
      const end = tagEnd(rest, start + 1);
      if (end === -1) break;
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
  if (!rootSeen || stack.length > 0 || rest.includes('<')) throw invalid('an XML file is cut off');
}
