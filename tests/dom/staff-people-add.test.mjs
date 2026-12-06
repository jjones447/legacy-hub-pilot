import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { JSDOM } from "jsdom";
import {
  fixture,
  input,
  ADMIN,
  STAFF,
} from "../helpers/people-add-fixture.mjs";
const html = readFileSync(new URL("../../staff.html", import.meta.url), "utf8"),
  source = readFileSync(new URL("../../staff.js", import.meta.url), "utf8");
const until = async (fn) => {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail("fixture did not settle");
};
async function page({ actor = STAFF, panels = false } = {}) {
  const f = fixture(),
    dom = new JSDOM(html, {
      url: "https://fixture.example.invalid/staff",
      runScripts: "outside-only",
    }),
    w = dom.window;
  await new Promise((r) =>
    w.document.readyState === "loading"
      ? w.document.addEventListener("DOMContentLoaded", r, { once: true })
      : r(),
  );
  w.scrollTo = () => {};
  w.console.error = () => {};
  if (panels) {
    Object.defineProperty(w.crypto, "subtle", { value: webcrypto.subtle });
    w.TextEncoder = TextEncoder;
  }
  const calls = [];
  let loseNext = false;
  w.fetch = async (url, opts = {}) => {
    calls.push({
      url,
      method: opts.method || "GET",
      body: opts.body ? JSON.parse(opts.body) : null,
    });
    const response = await f.call(url, {
      method: opts.method || "GET",
      body: opts.body ? JSON.parse(opts.body) : undefined,
      actor,
    });
    if (loseNext && opts.method === "POST") {
      loseNext = false;
      throw Error("FICTIONAL lost acknowledgement");
    }
    return response;
  };
  w.eval(source);
  // Warm full-control join fixture only;311's separate cold-start suite is unchanged.
  if (panels) w.initStaffPanels();
  const click = (sel) => {
    const el = w.document.querySelector(sel);
    assert.ok(el, sel);
    el.click();
  };
  click('[data-action="open-people-add"]');
  await until(
    () =>
      w.document
        .querySelector('[data-action="open-people-add"]')
        .getAttribute("aria-expanded") === "true" &&
      w.document.querySelector("#staffTeamList table"),
  );
  const form = w.document.getElementById("addCaregiverForm");
  const fill = (values = input) => {
    click('[data-action="open-caregiver-create"]');
    for (const [key, value] of Object.entries(values))
      form.elements.namedItem(key).value = value;
  };
  return {
    f,
    w,
    dom,
    calls,
    click,
    fill,
    form,
    loseNextAck: () => {
      loseNext = true;
    },
    close() {
      w.close();
      f.close();
    },
  };
}

test("production join retains panel choices while Add creates one record through the normal controls", async () => {
  const p = await page({ panels: true });
  try {
    await p.w.rememberStaffPanelsFor({ email: STAFF, role: "staff", status: "active" });
    for (const id of ["needsAttentionPanel", "eventsPanel"]) {
      const panel = p.w.document.getElementById(id);
      assert.equal(panel.open, true);
      p.click(`#${id} summary h4`);
      await until(() => panel.open === false && Object.values(p.w.localStorage)
        .some(value => JSON.parse(value)[id] === false));
    }
    const before = p.calls.filter(call => call.method === "POST").length;
    p.fill();
    p.form.requestSubmit();
    await until(() => p.form.classList.contains("d-none"));
    assert.equal(p.f.raw.prepare("SELECT COUNT(*) n FROM caregiver").get().n, 1);
    assert.equal(p.f.raw.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='caregiver.created'").get().n, 1);
    assert.equal(p.f.raw.prepare("SELECT COUNT(*) n FROM followup").get().n, 0);
    for (const id of ["needsAttentionPanel", "eventsPanel"]) {
      assert.equal(p.w.document.getElementById(id).open, false);
      assert.ok(Object.values(p.w.localStorage).some(value => JSON.parse(value)[id] === false));
    }
    assert.deepEqual(p.calls.filter(call => call.method === "POST").slice(before)
      .map(call => call.url), ["/api/staff/caregivers"]);
    assert.match(p.w.document.getElementById("caregiverRecordPanel").textContent, /Fictional Caregiver/);
  } finally { p.close(); }
});

test("visible Add alongside Search creates a caregiver through real controls and API without enrollment or staff access", async () => {
  const p = await page();
  try {
    const search = p.w.document.querySelector(
      '[data-action="search-caregivers"]',
    );
    assert.equal(
      search.nextElementSibling.getAttribute("data-action"),
      "open-people-add",
    );
    assert.ok(
      p.w.document
        .getElementById("addStaffFromPeopleBtn")
        .classList.contains("d-none"),
    );
    p.fill();
    p.form.requestSubmit();
    await until(() => p.form.classList.contains("d-none"));
    const row = p.f.raw.prepare("SELECT * FROM caregiver").get();
    assert.equal(row.email, input.email);
    assert.equal(row.sanctuary_member, 0);
    assert.equal(p.f.raw.prepare("SELECT COUNT(*) n FROM followup").get().n, 0);
    assert.equal(
      p.f.raw
        .prepare("SELECT email FROM staff_member WHERE email=?")
        .get(input.email),
      undefined,
    );
    assert.match(
      p.w.document.getElementById("caregiverRecordPanel").textContent,
      /Fictional Caregiver/,
    );
    assert.match(
      p.w.document.getElementById("caregiverSearchResultsBody").textContent,
      /Fictional Caregiver/,
    );
    assert.match(
      p.w.document.getElementById("peopleAddMessage").textContent,
      /No enrollment, invitation or follow-up/,
    );
    assert.equal(p.calls.filter((c) => c.method === "POST").length, 1);
  } finally {
    p.close();
  }
});
test("matching archived caregiver remains unchanged, retains private history, and opens from the duplicate result", async () => {
  const p = await page();
  try {
    p.f.raw
      .prepare(
        "INSERT INTO caregiver(id,first_name,email,status)VALUES('cg_existing','Original',?,'archived')",
      )
      .run(input.email);
    p.f.raw
      .prepare(
        "INSERT INTO note(caregiver_id,author,body)VALUES('cg_existing',?,'FICTIONAL original history')",
      )
      .run(STAFF);
    const before = JSON.stringify(
      p.f.raw.prepare("SELECT * FROM caregiver").get(),
    );
    p.fill();
    p.form.requestSubmit();
    await until(() => p.form.querySelector('[data-action="view-caregiver"]'));
    assert.equal(p.form.elements.namedItem("first_name").value, "Fictional");
    assert.equal(p.form.classList.contains("d-none"), false);
    assert.equal(
      JSON.stringify(p.f.raw.prepare("SELECT * FROM caregiver").get()),
      before,
    );
    p.click('#addCaregiverForm [data-action="view-caregiver"]');
    await until(() =>
      p.w.document
        .getElementById("caregiverRecordPanel")
        .textContent.includes("FICTIONAL original history"),
    );
    assert.equal(
      p.f.raw.prepare("SELECT COUNT(*) n FROM caregiver").get().n,
      1,
    );
    assert.equal(
      p.f.raw.prepare("SELECT COUNT(*) n FROM audit_log").get().n,
      0,
    );
  } finally {
    p.close();
  }
});
test("uncertain acknowledgement preserves entries; retry surfaces original record without another creation", async () => {
  const p = await page();
  try {
    p.fill();
    p.loseNextAck();
    p.form.requestSubmit();
    await until(() => p.form.textContent.includes("Could not add caregiver"));
    assert.equal(p.form.elements.namedItem("email").value, input.email);
    assert.equal(p.form.querySelector('button[type="submit"]').disabled, false);
    p.form.requestSubmit();
    await until(() => p.form.querySelector('[data-action="view-caregiver"]'));
    assert.equal(
      p.f.raw.prepare("SELECT COUNT(*) n FROM caregiver").get().n,
      1,
    );
    assert.equal(
      p.f.raw
        .prepare(
          "SELECT COUNT(*) n FROM audit_log WHERE action='caregiver.created'",
        )
        .get().n,
      1,
    );
  } finally {
    p.close();
  }
});
test("admin Add staff action exposes the existing form and writer; successful record appears in normal team list", async () => {
  const p = await page({ actor: ADMIN });
  try {
    assert.equal(
      p.w.document
        .getElementById("addStaffFromPeopleBtn")
        .classList.contains("d-none"),
      false,
    );
    p.click('[data-action="open-staff-create"]');
    const form = p.w.document.querySelector(
      'form[data-action="submit-add-staff"]',
    );
    assert.equal(form.closest("details").open, true);
    form.elements.namedItem("display_name").value = "Fictional New Staff";
    form.elements.namedItem("email").value = "new.staff@example.invalid";
    form.elements.namedItem("role").value = "staff";
    form.requestSubmit();
    await until(() =>
      p.w.document
        .getElementById("staffTeamMessage")
        .textContent.includes("Staff member added"),
    );
    assert.match(
      p.w.document.getElementById("staffTeamList").textContent,
      /Fictional New Staff/,
    );
    assert.equal(
      p.f.raw
        .prepare("SELECT role FROM staff_member WHERE email=?")
        .get("new.staff@example.invalid").role,
      "staff",
    );
    assert.equal(
      p.f.raw.prepare("SELECT COUNT(*) n FROM caregiver").get().n,
      0,
    );
    assert.equal(
      p.calls.filter((c) => c.method === "POST" && c.url === "/api/staff/team")
        .length,
      1,
    );
  } finally {
    p.close();
  }
});
test("staff role cannot expose staff creation or escalate; duplicate admin submission retains fields and original staff", async () => {
  const p = await page();
  try {
    p.click('[data-action="open-staff-create"]');
    assert.match(
      p.w.document.getElementById("peopleAddMessage").textContent,
      /Only an active admin/,
    );
    assert.equal(
      p.w.document.querySelector('form[data-action="submit-add-staff"]'),
      null,
    );
    const res = await p.f.call("/api/staff/team", {
      method: "POST",
      actor: STAFF,
      body: {
        display_name: "Escalation",
        email: "bad@example.invalid",
        role: "admin",
      },
    });
    assert.equal(res.status, 403);
  } finally {
    p.close();
  }
  const a = await page({ actor: ADMIN });
  try {
    a.click('[data-action="open-staff-create"]');
    const form = a.w.document.querySelector(
      'form[data-action="submit-add-staff"]',
    );
    form.elements.namedItem("display_name").value = "Replacement";
    form.elements.namedItem("email").value = STAFF;
    form.elements.namedItem("role").value = "admin";
    form.requestSubmit();
    await until(() =>
      form
        .querySelector("[data-add-staff-message]")
        .textContent.includes("already has a staff record"),
    );
    assert.equal(form.elements.namedItem("display_name").value, "Replacement");
    assert.equal(
      a.f.raw.prepare("SELECT role FROM staff_member WHERE email=?").get(STAFF)
        .role,
      "staff",
    );
    assert.equal(
      a.f.raw.prepare("SELECT COUNT(*) n FROM audit_log").get().n,
      0,
    );
  } finally {
    a.close();
  }
});

test("People shows type controls only when the database supports them", async () => {
  const p = await page();
  try {
    p.f.raw.exec("INSERT INTO caregiver(id,first_name) VALUES ('p1','Pat')");
    const doc = p.w.document;
    const filter = doc.getElementById("caregiverSearchType");
    for (const hasMarker of [false, true]) {
      if (hasMarker) {
        const migration = new URL("../../schema/candidates/0021_caregiver_identity.sql", import.meta.url);
        p.f.raw.exec(readFileSync(migration, "utf8"));
      }
      await p.w.searchCaregivers();
      await p.w.viewCaregiver("p1");
      assert.equal(filter.hidden, !hasMarker);
      assert.equal(filter.disabled, !hasMarker);
      assert.equal(doc.getElementById("caregiverTypeHeading").hidden, !hasMarker);
      assert.equal(Boolean(doc.querySelector('td[data-label="Caregiver?"]')), hasMarker);
      assert.equal(Boolean(doc.getElementById("editIsCaregiver")), hasMarker);
    }
  } finally { p.close(); }
});
