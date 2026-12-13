"use client";

import { AlertCircle, Download, FileUp, Trash2 } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { createAttractionAction } from "@/app/actions/crm";
import { FormAlert } from "@/components/form-feedback";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  IMPORT_ACCEPT,
  IMPORT_EXAMPLE_JSON,
  IMPORT_FIELD_LABEL,
  IMPORT_FIELDS as FIELDS,
  contactNameOf,
  IMPORT_MAX_BYTES,
  ImportError,
  parseImport,
  type ImportField,
  type ImportRow,
} from "@/lib/crm-import";
import { cn } from "@/lib/utils";
import { createAttractionSchema, type AttractionDTO } from "@vistoo/domain/crm";
import { fieldErrorsFrom } from "@vistoo/domain/validation";

const CONCURRENCY = 4;

type Draft = ImportRow & {
  /** Client id: makes a retried create idempotent. */
  key: string;
  selected: boolean;
  duplicate: boolean;
  /** Server error from the last attempt. */
  error: string | null;
};

const normName = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/** What the CRM stores for one row: first + last name become the contact name. */
const toInput = (r: ImportRow) => ({
  name: r.name,
  city: r.city,
  country: r.country,
  contactName: contactNameOf(r),
  email: r.email,
});

/** Same rule the server applies (shared schema), run per row for inline feedback. */
function validate(row: ImportRow): Partial<Record<ImportField, string>> {
  const res = createAttractionSchema.safeParse(toInput(row));
  if (res.success) return {};
  const errs = fieldErrorsFrom(res.error);
  const out: Partial<Record<ImportField, string>> = {};
  for (const f of FIELDS) if (errs[f]) out[f] = errs[f];
  if (errs.contactName) out.lastName = errs.contactName;
  return out;
}

export type LoadedImport = { fileName: string; rows: Draft[] } | { error: string };

/** Reads and parses a file; names already in the CRM (or twice in the file) start deselected. */
export async function loadImportFile(file: File, existing: AttractionDTO[]): Promise<LoadedImport> {
  if (file.size > IMPORT_MAX_BYTES) return { error: "Die Datei ist zu groß (höchstens 5 MB)." };
  try {
    const { rows } = parseImport(file.name, await file.text());
    const seen = new Set(existing.map((a) => normName(a.name)));
    return {
      fileName: file.name,
      rows: rows.map((r) => {
        const n = normName(r.name);
        const duplicate = Boolean(n) && seen.has(n);
        seen.add(n);
        return { ...r, key: crypto.randomUUID(), selected: !duplicate, duplicate, error: null };
      }),
    };
  } catch (err) {
    return { error: err instanceof ImportError ? err.message : "Die Datei konnte nicht gelesen werden." };
  }
}

/**
 * CRM import (web only): drop a JSON, CSV or XML file, review and edit the
 * prefilled fields (Attraktion, Ort, Ansprechpartner, E-Mail), then create
 * the selected entries through the regular create action.
 */
export function ImportAttractionsDialog({
  open,
  onOpenChange,
  existing,
  initial,
  onImported,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  existing: AttractionDTO[];
  /** A file dropped onto the CRM page, already read. Remount (key) to apply a new one. */
  initial: LoadedImport | null;
  onImported: (a: AttractionDTO) => void;
}) {
  const [rows, setRows] = useState<Draft[] | null>(initial && "rows" in initial ? initial.rows : null);
  const [fileName, setFileName] = useState(initial && "rows" in initial ? initial.fileName : "");
  const [fileError, setFileError] = useState<string | null>(initial && "error" in initial ? initial.error : null);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const id = useId();
  const busy = progress !== null;

  const reset = () => {
    setRows(null);
    setFileName("");
    setFileError(null);
    setDragging(false);
    setProgress(null);
  };

  const readFile = async (file: File) => {
    const loaded = await loadImportFile(file, existing);
    if ("error" in loaded) return setFileError(loaded.error);
    setFileError(null);
    setRows(loaded.rows);
    setFileName(loaded.fileName);
  };

  const update = (key: string, patch: Partial<Draft>) =>
    setRows((prev) => prev?.map((r) => (r.key === key ? { ...r, ...patch, error: null } : r)) ?? null);

  const errors = useMemo(() => new Map((rows ?? []).map((r) => [r.key, validate(r)])), [rows]);
  const selected = (rows ?? []).filter((r) => r.selected);
  const invalidSelected = selected.filter((r) => Object.keys(errors.get(r.key) ?? {}).length > 0).length;

  const runImport = async () => {
    if (!rows || selected.length === 0 || invalidSelected > 0) return;
    const queue = [...selected];
    const failed = new Map<string, string>();
    const succeeded = new Set<string>();
    setProgress({ done: 0, total: queue.length });
    const worker = async () => {
      for (let r = queue.shift(); r; r = queue.shift()) {
        const res = await createAttractionAction({ id: r.key, ...toInput(r) });
        if (res.ok) {
          succeeded.add(r.key);
          onImported(res.data);
        } else failed.set(r.key, res.error.message);
        setProgress((p) => (p ? { ...p, done: p.done + 1 } : p));
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
    setProgress(null);

    if (failed.size === 0) {
      toast.success(succeeded.size === 1 ? "1 Attraktion importiert" : `${succeeded.size} Attraktionen importiert`);
      reset();
      onOpenChange(false);
      return;
    }
    if (succeeded.size > 0) toast.success(`${succeeded.size} importiert, ${failed.size} fehlgeschlagen`);
    setRows((prev) =>
      (prev ?? []).filter((r) => !succeeded.has(r.key)).map((r) => ({ ...r, error: failed.get(r.key) ?? null })),
    );
  };

  const downloadExample = () => {
    const url = URL.createObjectURL(new Blob([IMPORT_EXAMPLE_JSON], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "attraktionen-beispiel.json";
    a.click();
    URL.revokeObjectURL(url);
  };

  const allSelected = rows !== null && rows.length > 0 && rows.every((r) => r.selected);

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (busy) return;
        if (!o) reset();
        onOpenChange(o);
      }}
    >
      <DialogContent className={cn("max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto]", rows ? "sm:max-w-6xl" : "sm:max-w-lg")}>
        <DialogHeader>
          <DialogTitle>Attraktionen importieren</DialogTitle>
          <DialogDescription>
            {rows
              ? `${rows.length} ${rows.length === 1 ? "Eintrag" : "Einträge"} aus „${fileName}“. Prüfe die Felder und passe sie bei Bedarf an.`
              : "Zieh eine JSON-, CSV- oder XML-Datei hierher. Name, Stadt, Land, Vor- und Nachname des Ansprechpartners und E-Mail werden automatisch erkannt."}
          </DialogDescription>
        </DialogHeader>

        {!rows ? (
          <div className="space-y-3">
            <label
              htmlFor={`${id}-file`}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = "copy";
                setDragging(true);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const file = e.dataTransfer.files[0];
                if (file) void readFile(file);
              }}
              className={cn(
                "flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-4 py-10 text-center transition-colors has-focus-visible:ring-3 has-focus-visible:ring-ring/35",
                dragging ? "border-primary bg-primary/5" : "border-input hover:bg-surface-subtle/60",
              )}
            >
              <FileUp className={cn("size-7", dragging ? "text-primary" : "text-muted-foreground")} aria-hidden />
              <span className="text-sm font-medium">{dragging ? "Loslassen zum Einlesen" : "Datei hierher ziehen"}</span>
              <span className="text-xs text-muted-foreground">oder klicken, um eine Datei auszuwählen · JSON, CSV, XML</span>
              <input
                id={`${id}-file`}
                type="file"
                accept={IMPORT_ACCEPT}
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void readFile(file);
                }}
              />
            </label>
            <FormAlert message={fileError} />
            <button
              type="button"
              onClick={downloadExample}
              className="flex items-center gap-1.5 rounded text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/35"
            >
              <Download className="size-3.5" aria-hidden />
              Beispieldatei herunterladen
            </button>
          </div>
        ) : (
          <div className="min-h-0 overflow-auto rounded-xl border">
            <table className="w-full min-w-[1040px] text-sm">
              <caption className="sr-only">Einträge zum Import</caption>
              <thead className="sticky top-0 z-10 border-b bg-popover text-left text-xs whitespace-nowrap text-muted-foreground">
                <tr>
                  <th scope="col" className="w-10 px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label="Alle auswählen"
                      checked={allSelected}
                      disabled={busy}
                      onChange={(e) => setRows((prev) => prev?.map((r) => ({ ...r, selected: e.target.checked })) ?? null)}
                      className="size-4 accent-primary"
                    />
                  </th>
                  {FIELDS.map((f) => (
                    <th key={f} scope="col" className={cn("px-1.5 py-2 font-medium", (f === "name" || f === "email") && "w-[22%]")}>
                      {IMPORT_FIELD_LABEL[f]}
                      {f === "name" && <span className="text-destructive"> *</span>}
                    </th>
                  ))}
                  <th scope="col" className="w-10 px-2 py-2">
                    <span className="sr-only">Entfernen</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((r, i) => {
                  const errs = errors.get(r.key) ?? {};
                  return (
                    <tr key={r.key} className={cn("align-top", !r.selected && "opacity-55")}>
                      <td className="px-3 py-2.5">
                        <input
                          type="checkbox"
                          aria-label={`Zeile ${i + 1} importieren`}
                          checked={r.selected}
                          disabled={busy}
                          onChange={(e) => update(r.key, { selected: e.target.checked })}
                          className="size-4 accent-primary"
                        />
                      </td>
                      {FIELDS.map((f) => (
                        <td key={f} className="px-1.5 py-1.5">
                          <Input
                            value={r[f]}
                            disabled={busy}
                            onChange={(e) => update(r.key, { [f]: e.target.value })}
                            aria-label={`${IMPORT_FIELD_LABEL[f]}, Zeile ${i + 1}`}
                            aria-invalid={(r.selected && Boolean(errs[f])) || undefined}
                            type={f === "email" ? "email" : "text"}
                            className="h-7"
                          />
                          {f === "name" && r.duplicate && (
                            <span className="mt-1 block text-xs text-muted-foreground">Bereits vorhanden</span>
                          )}
                        </td>
                      ))}
                      <td className="px-2 py-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={busy}
                          aria-label={`Zeile ${i + 1} entfernen`}
                          onClick={() => setRows((prev) => prev?.filter((x) => x.key !== r.key) ?? null)}
                        >
                          <Trash2 aria-hidden />
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {rows.some((r) => r.error || (r.selected && Object.keys(errors.get(r.key) ?? {}).length > 0)) && (
              <ul aria-live="polite" className="space-y-1 border-t px-3 py-2 text-xs text-destructive">
                {rows.map((r, i) => {
                  const msg = r.error ?? (r.selected ? Object.values(errors.get(r.key) ?? {})[0] : null);
                  return msg ? (
                    <li key={r.key} className="flex items-start gap-1.5">
                      <AlertCircle className="mt-px size-3.5 shrink-0" aria-hidden />
                      <span>
                        Zeile {i + 1}
                        {r.name ? ` (${r.name})` : ""}: {msg}
                      </span>
                    </li>
                  ) : null;
                })}
              </ul>
            )}
          </div>
        )}

        <DialogFooter className="items-center">
          {rows && (
            <Button type="button" variant="ghost" className="sm:mr-auto" disabled={busy} onClick={reset}>
              Andere Datei
            </Button>
          )}
          <Button type="button" variant="outline" disabled={busy} onClick={() => (reset(), onOpenChange(false))}>
            Abbrechen
          </Button>
          {rows && (
            <Button type="button" disabled={busy || selected.length === 0 || invalidSelected > 0} onClick={() => void runImport()}>
              {progress
                ? `Importiere ${progress.done}/${progress.total} …`
                : selected.length === 1
                  ? "1 Attraktion importieren"
                  : `${selected.length} Attraktionen importieren`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
