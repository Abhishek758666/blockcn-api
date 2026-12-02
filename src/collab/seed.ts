import * as Y from "yjs";

/** ProseMirror/Tiptap document JSON, as `editor.getJSON()` returns it. */
export interface SeedJSON {
  type: string;
  attrs?: Record<string, unknown>;
  content?: SeedJSON[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

/**
 * Content for a brand-new room (one with nothing in storage), or null to
 * leave it empty. Called once per room, on the server, so concurrent first
 * visitors can't each insert it.
 */
export type CollabSeed = (documentName: string) => SeedJSON | null | Promise<SeedJSON | null>;

/** The Collaboration extension's default `field`. */
export const DEFAULT_FIELD = "default";

function textType(nodes: SeedJSON[]): Y.XmlText {
  const type = new Y.XmlText();
  type.applyDelta(
    nodes.map((node) => ({
      insert: node.text ?? "",
      attributes: Object.fromEntries((node.marks ?? []).map((mark) => [mark.type, mark.attrs ?? {}])),
    })),
  );
  return type;
}

function elementType(node: SeedJSON): Y.XmlElement {
  const type = new Y.XmlElement(node.type);
  for (const [key, value] of Object.entries(node.attrs ?? {})) {
    // Attr values may be numbers, booleans or objects; Yjs stores any JSON value.
    if (value !== null && value !== undefined) type.setAttribute(key, value as never);
  }
  type.insert(0, childTypes(node.content ?? []));
  return type;
}

/** Adjacent text nodes share one Y.XmlText, as in y-prosemirror. */
function childTypes(nodes: SeedJSON[]): (Y.XmlElement | Y.XmlText)[] {
  const out: (Y.XmlElement | Y.XmlText)[] = [];
  let run: SeedJSON[] = [];
  const flush = () => {
    if (run.length) out.push(textType(run));
    run = [];
  };
  for (const node of nodes) {
    if (node.type === "text") {
      run.push(node);
    } else {
      flush();
      out.push(elementType(node));
    }
  }
  flush();
  return out;
}

/**
 * Writes `doc` JSON into `fragment` the way y-prosemirror (`@tiptap/y-tiptap`)
 * encodes a ProseMirror document, without needing the editor's schema:
 * elements carry their non-null attrs, runs of text become one Y.XmlText whose
 * formatting is `{ [markName]: markAttrs }`. Attrs left out of the JSON get
 * their schema defaults when an editor reads the fragment.
 *
 * Marks that may overlap themselves (`excludes: ""`) are encoded by
 * y-prosemirror under a hashed key; seed content shouldn't use those.
 */
export function jsonToYXmlFragment(doc: SeedJSON, fragment: Y.XmlFragment): void {
  if (doc.type !== "doc") throw new Error(`Seed content must be a "doc" node, not "${doc.type}".`);
  fragment.insert(fragment.length, childTypes(doc.content ?? []));
}

/** Fills an empty document from `seed`; leaves it alone if it has content. Returns whether it seeded. */
export function seedDocument(document: Y.Doc, content: SeedJSON, field = DEFAULT_FIELD): boolean {
  const fragment = document.getXmlFragment(field);
  if (fragment.length > 0) return false;
  document.transact(() => jsonToYXmlFragment(content, fragment), "blockcn-seed");
  return true;
}
