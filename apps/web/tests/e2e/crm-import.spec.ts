import { expect, test, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { config } from "dotenv";
import postgres from "postgres";
import { loginWithCode } from "./support";

/**
 * CRM import (web only): a JSON file is read, the fields are prefilled and
 * editable, duplicates start deselected, invalid rows block the import.
 * A CSV dropped onto the page opens the import with it. Local stack only.
 */
test.describe.configure({ mode: "serial" });

config({ path: ".env.local", quiet: true });
const run = Date.now().toString(36);
const email = `simon-crm-${run}@e2e.vistoo.test`;
let page: Page;

test.beforeAll(async ({ browser }) => {
  if (!/127\.0\.0\.1|localhost/.test(process.env.DATABASE_URL ?? "")) throw new Error("local stack only");
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, {
    auth: { persistSession: false },
  });
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  const [ws] = await sql`insert into workspaces (name, slug) values ('Vistoo', ${"e2e-crm-" + run}) returning id`;
  const { data, error } = await admin.auth.admin.createUser({ email, email_confirm: true });
  if (error) throw error;
  await sql`insert into profiles (id, email, full_name) values (${data.user.id}, ${email}, 'Simon Gründer')`;
  await sql`insert into workspace_members (workspace_id, user_id, role) values (${ws.id}, ${data.user.id}, 'admin')`;
  await sql`insert into attractions (workspace_id, name, created_by) values (${ws.id}, 'Schloss Schönbrunn', ${data.user.id})`;
  await sql.end();

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "de-DE" });
  page = await ctx.newPage();
  await loginWithCode(page, email);
  await page.waitForURL(/\/tasks/, { waitUntil: "commit" });
});

test.afterAll(async () => {
  await page.context().close();
});

const table = () => page.getByRole("table", { name: "Attraktionen", exact: true }).filter({ visible: true });
const dialog = () => page.getByRole("dialog", { name: "Attraktionen importieren" });
const cell = (field: string, row: number) => dialog().getByRole("textbox", { name: `${field}, Zeile ${row}` });

test("JSON import: prefilled, editable, duplicates and invalid rows handled", async () => {
  await page.goto("/crm");
  await page.getByRole("button", { name: "Importieren" }).click();
  await expect(dialog().getByText("Datei hierher ziehen")).toBeVisible();

  const file = [
    { name: "Festung Hohensalzburg", Stadt: "Salzburg", Land: "Österreich", Vorname: "Anna", Nachname: "Huber", "E-Mail": "Anna.Huber@example.at" },
    { title: "Schloss Schönbrunn", city: "Wien", contact: { name: "Markus Berger", email: "m.berger@example.at" } },
    { Attraktion: "Therme Bad Ischl", Standort: "Bad Ischl", country: "Austria", Kontaktperson: "Eva Maria Moser", Mail: "eva-at-example" },
  ];
  await dialog()
    .locator('input[type="file"]')
    .setInputFiles({ name: "attraktionen.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ attraktionen: file })) });

  await expect(dialog()).toContainText("3 Einträge aus „attraktionen.json“");
  await expect(cell("Attraktion", 1)).toHaveValue("Festung Hohensalzburg");
  await expect(cell("Stadt", 1)).toHaveValue("Salzburg");
  await expect(cell("Land", 1)).toHaveValue("Österreich");
  await expect(cell("Vorname", 1)).toHaveValue("Anna");
  await expect(cell("Nachname", 1)).toHaveValue("Huber");
  await expect(cell("E-Mail", 1)).toHaveValue("Anna.Huber@example.at");
  // A single full name is split: last word = last name.
  await expect(cell("Vorname", 2)).toHaveValue("Markus");
  await expect(cell("Nachname", 2)).toHaveValue("Berger");
  await expect(cell("Vorname", 3)).toHaveValue("Eva Maria");
  await expect(cell("Nachname", 3)).toHaveValue("Moser");
  await expect(cell("Land", 3)).toHaveValue("Austria");
  await expect(cell("E-Mail", 2)).toHaveValue("m.berger@example.at");

  // Already in the CRM → deselected.
  await expect(dialog().getByText("Bereits vorhanden")).toBeVisible();
  await expect(dialog().getByRole("checkbox", { name: "Zeile 2 importieren" })).not.toBeChecked();

  // Invalid e-mail blocks the import until it is fixed.
  await expect(dialog().getByText("Zeile 3 (Therme Bad Ischl): Bitte gib eine gültige E-Mail-Adresse ein.")).toBeVisible();
  await expect(dialog().getByRole("button", { name: "2 Attraktionen importieren" })).toBeDisabled();
  await cell("E-Mail", 3).fill("eva@example.at");
  await cell("Stadt", 1).fill("Salzburg Stadt");
  await page.screenshot({ path: "test-results/crm-import-review.png" });
  await dialog().getByRole("button", { name: "2 Attraktionen importieren" }).click();

  await expect(page.getByText("2 Attraktionen importiert")).toBeVisible();
  await expect(dialog()).toBeHidden();
  await expect(table().getByRole("row").filter({ hasText: "Festung Hohensalzburg" })).toContainText("Salzburg Stadt");
  await expect(table().getByRole("row").filter({ hasText: "Therme Bad Ischl" })).toBeVisible();
  await expect(table().getByRole("row").filter({ hasText: "Schloss Schönbrunn" })).toHaveCount(1);

  // Contact data ended up on the attraction.
  await table().getByRole("button", { name: "Therme Bad Ischl" }).click();
  await expect(page.getByRole("dialog").getByRole("textbox", { name: "Ansprechpartner" })).toHaveValue("Eva Maria Moser");
  await expect(page.getByRole("dialog").getByRole("textbox", { name: "Land" })).toHaveValue("Austria");
  await expect(page.getByRole("dialog").getByRole("textbox", { name: "E-Mail" })).toHaveValue("eva@example.at");
  await page.keyboard.press("Escape");
});

test("a CSV dropped onto the page opens the import with it", async () => {
  const csv = "Name;Stadt;Land;Vorname;Nachname;E-Mail\nAlpenzoo;Innsbruck;Österreich;Lena;Gruber;lena@example.at\n";
  const transfer = await page.evaluateHandle((text) => {
    const dt = new DataTransfer();
    dt.items.add(new File([text], "liste.csv", { type: "text/csv" }));
    return dt;
  }, csv);
  await page.getByRole("heading", { name: "Attraktionen", level: 1 }).dispatchEvent("drop", { dataTransfer: transfer });

  await expect(dialog()).toContainText("1 Eintrag aus „liste.csv“");
  await expect(cell("Attraktion", 1)).toHaveValue("Alpenzoo");
  await expect(cell("Land", 1)).toHaveValue("Österreich");
  await expect(cell("Vorname", 1)).toHaveValue("Lena");
  await expect(cell("Nachname", 1)).toHaveValue("Gruber");
  await expect(cell("E-Mail", 1)).toHaveValue("lena@example.at");
  await dialog().getByRole("button", { name: "1 Attraktion importieren" }).click();
  await expect(table().getByRole("row").filter({ hasText: "Alpenzoo" })).toContainText("Innsbruck, Österreich");
});
