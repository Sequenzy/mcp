import { afterAll, beforeAll, expect, it } from "bun:test";

import { type HTMLTextAreaElement, Window } from "happy-dom";

const browser = new Window({ url: "https://preview.test/" });
const doc = browser.document;
const draft = {
  brand: "Bean",
  subject: "New roast",
  preview: "Try it",
  headline: "June",
  sections: [{ body: "Hello" }],
  layout: "letter",
};
const editUrl = "https://www.sequenzy.com/tools/ai-html-email-builder#draft";
const source =
  "https://www.sequenzy.com/email-examples/brands/demo/emails/sample";
const design = {
  structuredContent: { ...draft, draft, editUrl },
  _meta: { html: "<p>Hello</p>" },
};
const revised = { ...draft, headline: "July" };
const sent: { method: string; id?: number; params?: unknown }[] = [];
const host = {
  postMessage(message: (typeof sent)[number]) {
    sent.push(message);
    if (!message.id) return;
    if (message.method === "ui/update-model-context") {
      deliver({
        id: message.id,
        error: { code: -32601, message: "unsupported" },
      });
      return;
    }
    const result =
      message.method === "tools/call"
        ? {
            ...design,
            structuredContent: { ...design.structuredContent, draft: revised },
          }
        : {};
    deliver({ id: message.id, result });
  },
};
function deliver(message: object) {
  browser.dispatchEvent(
    new browser.MessageEvent("message", {
      source: host as never,
      data: { jsonrpc: "2.0", ...message },
    })
  );
}
function show(params: object) {
  sent.length = 0;
  deliver({ method: "ui/notifications/tool-result", params });
}
function button(label: string) {
  const node = [...doc.querySelectorAll("button")].find(
    (el) => el.textContent === label
  );
  if (!node) throw new Error(`Missing ${label}`);
  return node;
}
const globals = {
  window: browser,
  document: doc,
  DOMParser: browser.DOMParser,
  requestAnimationFrame: (callback: () => void) => callback(),
  ResizeObserver: class {
    observe() {}
  },
  navigator: {
    clipboard: {
      writeText: async () => {
        throw new Error("denied");
      },
    },
  },
};
const original = Object.getOwnPropertyDescriptors(globalThis);
beforeAll(async () => {
  doc.body.innerHTML = "<main></main>";
  Object.defineProperty(browser, "parent", { value: host });
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { value, configurable: true });
  await import("./public-tools");
});
afterAll(async () => {
  for (const name of Object.keys(globals)) {
    const descriptor = Reflect.get(original, name);
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  await browser.happyDOM.close();
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
it("preserves the source when typing a remix without host messaging", async () => {
  show({
    structuredContent: {
      items: [{ brand: "Bean", url: `${source}?utm_source=ai`, title: "June" }],
    },
  });
  button("Remix in chat").click();
  const message = doc.querySelector("textarea");
  if (!message) throw new Error("Missing remix request");
  expect(message.selectionStart).toBe(message.value.length);
  expect(message.value).toContain(source);
  expect(message.value).not.toContain("utm_");
  button("Copy request").click();
  await settle();
  expect(message.selectionStart).toBe(0);
  expect(message.selectionEnd).toBe(message.value.length);
  expect(sent.some((m) => m.method === "ui/message")).toBe(false);
});
it("hides stale exports while editing and restores them on cancel", async () => {
  show(design);
  button("Copy HTML").click();
  await settle();
  button("Edit copy").click();
  expect(button("Hide HTML").hidden).toBe(true);
  expect(doc.querySelector("header a")?.hasAttribute("hidden")).toBe(true);
  expect(
    doc.querySelector<HTMLTextAreaElement>("main > textarea")?.hidden
  ).toBe(true);
  button("Cancel").click();
  expect(button("Hide HTML").hidden).toBe(false);
  expect(
    doc.querySelector<HTMLTextAreaElement>("main > textarea")?.hidden
  ).toBe(false);
});
for (const remix of [false, true]) {
  it(`normalizes pasted paragraphs when ${remix ? "remixing" : "revising"}`, () => {
    show({
      ...design,
      structuredContent: {
        ...design.structuredContent,
        ...(remix ? { inspiration: { brand: "Demo", url: source } } : {}),
      },
    });
    button("Edit copy").click();
    const section = doc.querySelector<HTMLTextAreaElement>(".editor textarea");
    if (!section) throw new Error("Missing editor section");
    section.value = "Line one\r\nLine two\tend";
    button("Update preview").click();
    const sections = [{ body: "Line one Line two end" }];
    expect(sent.find((m) => m.method === "tools/call")?.params).toMatchObject(
      remix
        ? {
            name: "remix_email_example",
            arguments: { sourceUrl: source, draft: { sections } },
          }
        : {
            name: "edit_email_design",
            arguments: { draft, changes: { sections } },
          }
    );
  });
}
it("keeps the edited draft available if the host rejects chat context", async () => {
  show(design);
  button("Edit copy").click();
  button("Update preview").click();
  await settle();
  expect(
    doc.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Updated draft"]'
    )?.value
  ).toContain("July");
  expect(sent.some((m) => m.method === "ui/message")).toBe(false);
});
it("keeps copy, edits and the privacy warning without HTML metadata", () => {
  show({ structuredContent: design.structuredContent });
  expect(doc.body.textContent).toContain("Hello");
  expect(doc.body.textContent).toContain("Anyone with the editor link");
  expect(button("Edit copy").hidden).toBe(false);
  expect(doc.body.textContent).not.toContain("Copy HTML");
});
