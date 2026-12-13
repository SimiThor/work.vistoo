/**
 * Client-side parser for the CRM import (web only). Reads JSON, CSV or XML
 * and maps whatever field names the file uses onto the import fields.
 * Validation stays with the shared schema (`createAttractionSchema`).
 */

export type ImportField = "name" | "city" | "country" | "firstName" | "lastName" | "email";
export type ImportRow = Record<ImportField, string>;

/** Column order of the preview and of a CSV without header row. */
export const IMPORT_FIELDS: ImportField[] = ["name", "city", "country", "firstName", "lastName", "email"];

export const IMPORT_FIELD_LABEL: Record<ImportField, string> = {
  name: "Attraktion",
  city: "Stadt",
  country: "Land",
  firstName: "Vorname",
  lastName: "Nachname",
  email: "E-Mail",
};

/** The CRM stores one contact name: "Vorname Nachname". */
export const contactNameOf = (r: Pick<ImportRow, "firstName" | "lastName">) =>
  [r.firstName.trim(), r.lastName.trim()].filter(Boolean).join(" ");

export const IMPORT_ACCEPT = ".json,.csv,.xml,.txt,application/json,text/csv,application/xml,text/xml";
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const IMPORT_MAX_ROWS = 1000;

/** Lower-case, umlauts folded, everything but letters/digits removed: "E-Mail Adresse" → "emailadresse". */
function normalizeKey(key: string): string {
  return key
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]/g, "");
}

type MappedField = Exclude<ImportField, "firstName" | "lastName"> | "contactName";

const ALIASES: Record<MappedField, string[]> = {
  name: ["name", "attraktion", "attraction", "attraktionsname", "attractionname", "titel", "title", "bezeichnung", "firma", "company", "unternehmen", "betrieb"],
  city: ["ort", "stadt", "city", "standort", "location", "place", "gemeinde", "town", "plzort", "wohnort", "address.city", "adresseort", "adressestadt", "addresscity"],
  country: ["land", "country", "staat", "nation", "adresseland", "addresscountry", "countryname"],
  contactName: [
    "ansprechpartner",
    "ansprechperson",
    "ansprechpartnername",
    "kontakt",
    "kontaktperson",
    "kontaktname",
    "contact",
    "contactname",
    "contactperson",
    "person",
  ],
  email: ["email", "mail", "emailadresse", "mailadresse", "emailaddress", "ansprechpartneremail", "kontaktemail", "contactemail"],
};
const ALIAS_LOOKUP = new Map<string, MappedField>(
  (Object.entries(ALIASES) as [MappedField, string[]][]).flatMap(([field, keys]) => keys.map((k) => [normalizeKey(k), field])),
);

/** Exact alias first, then a loose guess (any key with "mail" is the e-mail, …). */
function fieldFor(key: string): MappedField | null {
  const k = normalizeKey(key);
  const exact = ALIAS_LOOKUP.get(k);
  if (exact) return exact;
  if (k.includes("mail")) return "email";
  if (k.startsWith("ansprechpartner") || k.startsWith("kontakt") || k.startsWith("contact")) return "contactName";
  if (k.endsWith("ort") || k.endsWith("city") || k.endsWith("stadt")) return "city";
  if (k.endsWith("land") || k.endsWith("country")) return "country";
  return null;
}

/** Maps one flat record onto the import fields; the first non-empty match per field wins. */
function toRow(record: Record<string, string>): ImportRow {
  const row: ImportRow = { name: "", city: "", country: "", firstName: "", lastName: "", email: "" };
  let contactName = "";
  for (const [key, raw] of Object.entries(record)) {
    const value = raw.replace(/\s+/g, " ").trim();
    if (!value) continue;
    const k = normalizeKey(key);
    if (/(vorname|firstname|givenname)$/.test(k)) {
      row.firstName ||= value;
      continue;
    }
    if (/(nachname|lastname|familyname|surname)$/.test(k)) {
      row.lastName ||= value;
      continue;
    }
    const field = fieldFor(key);
    if (field === "contactName") contactName ||= value;
    else if (field && !row[field]) row[field] = field === "email" ? value.replace(/^mailto:/i, "") : value;
  }
  // Only a full name given ("Anna Maria Huber"): the last word is the last name.
  if (!row.firstName && !row.lastName && contactName) {
    const i = contactName.lastIndexOf(" ");
    row.firstName = i > 0 ? contactName.slice(0, i) : "";
    row.lastName = i > 0 ? contactName.slice(i + 1) : contactName;
  }
  return row;
}

/** Nested objects become "contact.name"-style keys; arrays contribute their first scalar/object. */
function flatten(value: unknown, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  if (value === null || value === undefined) return out;
  if (Array.isArray(value)) {
    if (value.length > 0) flatten(value[0], prefix, out);
    return out;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
    return out;
  }
  if (prefix) out[prefix] = String(value);
  return out;
}

/** Joins "contact.name" → "contactname" so nested keys hit the same aliases as flat ones. */
function collapseKeys(record: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) out[k.split(".").join("")] ??= v;
  return out;
}

// ---------------------------------------------------------------- JSON

function parseJson(text: string): Record<string, string>[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ImportError("Die JSON-Datei konnte nicht gelesen werden. Ist sie gültig?");
  }
  const list = findRecordArray(data);
  if (!list) throw new ImportError("In der JSON-Datei wurde keine Liste von Einträgen gefunden.");
  return list.filter((x) => x && typeof x === "object" && !Array.isArray(x)).map((x) => collapseKeys(flatten(x)));
}

/** The array itself, or the first (largest) array of objects inside a wrapper like { "attraktionen": [...] }. */
function findRecordArray(data: unknown, depth = 0): unknown[] | null {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object" || depth > 3) return null;
  const candidates = Object.values(data as Record<string, unknown>)
    .map((v) => findRecordArray(v, depth + 1))
    .filter((v): v is unknown[] => Array.isArray(v) && v.some((x) => x && typeof x === "object"));
  if (candidates.length > 0) return candidates.sort((a, b) => b.length - a.length)[0];
  // A single object is one entry.
  return depth === 0 ? [data] : null;
}

// ---------------------------------------------------------------- CSV

/** RFC 4180-ish: quoted fields, doubled quotes, line breaks inside quotes. Delimiter is detected. */
export function parseCsvText(text: string): string[][] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const delimiter = [";", ",", "\t", "|"].reduce((best, d) =>
    firstLine.split(d).length > firstLine.split(best).length ? d : best,
  );
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ""));
}

function parseCsv(text: string): Record<string, string>[] {
  const rows = parseCsvText(text);
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => h.trim());
  const hasHeader = header.some((h) => fieldFor(h));
  if (!hasHeader) {
    // No recognisable header: assume the documented column order.
    return rows.map((r) => Object.fromEntries(IMPORT_FIELDS.map((f, i) => [f, r[i] ?? ""])));
  }
  return rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h || `col${i}`, r[i] ?? ""])));
}

// ---------------------------------------------------------------- XML

function parseXml(text: string): Record<string, string>[] {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) {
    throw new ImportError("Die XML-Datei konnte nicht gelesen werden. Ist sie gültig?");
  }
  let container: Element | null = doc.documentElement;
  // Descend through single wrappers (<export><attraktionen><attraktion/>…) until there are several entries.
  while (container && container.children.length === 1 && container.children[0].children.length > 0) {
    const only: Element = container.children[0];
    if (Array.from(only.children).every((c) => c.children.length === 0)) break; // the only child is itself a record
    container = only;
  }
  if (!container) return [];
  const records = Array.from(container.children).every((c) => c.children.length === 0 && c.attributes.length === 0)
    ? [container] // the root itself is one entry with plain fields
    : Array.from(container.children);
  return records.map((el) => collapseKeys(flattenXml(el)));
}

function flattenXml(el: Element, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  for (const attr of Array.from(el.attributes)) out[prefix ? `${prefix}.${attr.name}` : attr.name] ??= attr.value;
  for (const child of Array.from(el.children)) {
    const key = prefix ? `${prefix}.${child.localName}` : child.localName;
    if (child.children.length === 0 && child.attributes.length === 0) out[key] ??= child.textContent ?? "";
    else {
      if (child.children.length === 0) out[key] ??= child.textContent ?? "";
      flattenXml(child, key, out);
    }
  }
  return out;
}

// ---------------------------------------------------------------- entry

export class ImportError extends Error {}

export type ImportFormat = "json" | "csv" | "xml";

export function detectFormat(fileName: string, text: string): ImportFormat {
  const ext = fileName.toLowerCase().split(".").pop();
  if (ext === "json" || ext === "csv" || ext === "xml") return ext;
  const start = text.trimStart()[0];
  if (start === "[" || start === "{") return "json";
  if (start === "<") return "xml";
  return "csv";
}

/** Parses the file content into import rows; rows without any value are dropped. */
export function parseImport(fileName: string, rawText: string): { format: ImportFormat; rows: ImportRow[] } {
  const text = rawText.replace(/^﻿/, "");
  if (!text.trim()) throw new ImportError("Die Datei ist leer.");
  const format = detectFormat(fileName, text);
  const records = format === "json" ? parseJson(text) : format === "xml" ? parseXml(text) : parseCsv(text);
  const rows = records.map(toRow).filter((r) => IMPORT_FIELDS.some((f) => r[f]));
  if (rows.length === 0) {
    throw new ImportError("Keine passenden Einträge gefunden. Erwartet werden Felder wie Name, Stadt, Land, Vorname, Nachname und E-Mail.");
  }
  if (rows.length > IMPORT_MAX_ROWS) {
    throw new ImportError(`Die Datei enthält ${rows.length} Einträge – höchstens ${IMPORT_MAX_ROWS} pro Import.`);
  }
  return { format, rows };
}

/** Example file offered for download in the dialog. */
export const IMPORT_EXAMPLE_JSON = JSON.stringify(
  [
    { name: "Festung Hohensalzburg", stadt: "Salzburg", land: "Österreich", vorname: "Anna", nachname: "Huber", email: "anna.huber@example.at" },
    { name: "Schloss Schönbrunn", stadt: "Wien", land: "Österreich", vorname: "Markus", nachname: "Berger", email: "m.berger@example.at" },
  ],
  null,
  2,
);
