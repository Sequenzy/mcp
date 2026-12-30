import { AppBridge, type ToolResult } from "./bridge";
import { previewDocument } from "./email-preview";

const bridge = new AppBridge({
  name: "sequenzy-public-preview",
  version: "1.0.0",
});
const root = document.querySelector("main") ?? document.body;
function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}
function action(text: string, href: string) {
  const a = element("a", text);
  const url = new URL(href);
  if (
    url.origin !== "https://www.sequenzy.com" ||
    !(
      url.pathname.startsWith("/email-examples/") ||
      url.pathname === "/tools/ai-html-email-builder"
    )
  )
    return a;
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.onclick = async (event) => {
    event.preventDefault();
    try {
      if (!(await bridge.openLink(href))?.isError) return;
    } catch {
      /* Older hosts can still use a regular link. */
    }
    a.onclick = null;
    a.textContent = "Open in browser ↗";
  };
  return a;
}
interface Example {
  brand: string;
  title: string;
  thumbnail: string | null;
  url: string;
  summary: string | null;
  emailCount?: number;
  steps?: { day: number; subject?: string; url?: string }[];
  anchor?: string;
  preheader?: string | null;
  buttonLabels?: string[];
  analysis?: { takeaways: string[] } | null;
  remixUrl: string;
}
function showTimeline(details: HTMLElement, item: Example) {
  const steps = item.steps;
  if (!steps) return;
  const count = item.emailCount ?? steps.length;
  const truncated = steps.length < count;
  if (!item.anchor) {
    const days = steps.map((step) => step.day).join(", ");
    details.append(
      element("p", `${count} emails · Days ${days}${truncated ? "…" : ""}`)
    );
    return;
  }
  if (truncated)
    details.append(element("p", `First ${steps.length} of ${count} emails`));
  details.append(
    element(
      "small",
      item.anchor === "signup" ? "Days from signup" : "Days from first email"
    )
  );
  for (const step of steps) {
    if (!step.url) continue;
    const row = element("section");
    row.append(
      action(`Day ${step.day} · ${step.subject || "View email"} ↗`, step.url)
    );
    details.append(row);
  }
}

function showAnalysis(details: HTMLElement, item: Example) {
  if (item.buttonLabels) {
    if (item.preheader) details.append(element("p", item.preheader));
    if (item.buttonLabels.length)
      details.append(element("p", `Buttons · ${item.buttonLabels.join(", ")}`));
    for (const point of item.analysis?.takeaways ?? [])
      details.append(element("p", point));
  }
}

function remixRequest(item: Example) {
  const box = element("div");
  box.className = "remix";
  const toggle = element("button", "Remix in chat");
  const panel = element("div");
  panel.hidden = true;
  const message = element("textarea");
  message.setAttribute("aria-label", "Remix request");
  const source = new URL(item.url);
  source.search = "";
  message.value = item.emailCount
    ? `Remix this sequence in chat with original copy. Start with the first email. ${source.href}\nBrand and goal: `
    : `Remix this example in chat with original copy. ${source.href}\nBrand and goal: `;
  const status = element("small", "Use public brand details only.");
  const send = element("button", "Send to chat");
  const copy = element("button", "Copy request");
  copy.hidden = true;
  const fallback = () => {
    status.textContent =
      "Use public brand details only. Copy the request and paste it into chat.";
    send.hidden = true;
    copy.hidden = false;
  };
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(message.value);
      status.textContent = "Request copied. Paste it into chat.";
    } catch {
      status.textContent = "Copy the selected text and paste it into chat.";
      message.select();
    }
  };
  toggle.onclick = () => {
    panel.hidden = !panel.hidden;
    toggle.textContent = panel.hidden ? "Remix in chat" : "Close request";
    if (!panel.hidden) {
      message.focus();
      message.setSelectionRange(message.value.length, message.value.length);
      if (!bridge.getHostCapabilities()?.message) fallback();
    }
  };
  send.onclick = async () => {
    if (!message.value.trim()) return;
    send.disabled = true;
    message.readOnly = true;
    try {
      const response = await bridge.sendMessage(message.value);
      if (response.isError) fallback();
      else status.textContent = "Request sent to chat.";
    } catch {
      fallback();
    } finally {
      message.readOnly = false;
      send.disabled = false;
    }
  };
  panel.append(message, status, send, copy);
  box.append(toggle);
  if (item.remixUrl && item.remixUrl !== item.url)
    box.append(action("Try in Sequenzy ↗", item.remixUrl));
  box.append(panel);
  return box;
}

function exampleCard(item: Example) {
  const card = element("article");
  if (item.thumbnail) {
    const image = element("img");
    image.alt = "";
    image.referrerPolicy = "no-referrer";
    image.onerror = () => image.remove();
    image.src = item.thumbnail;
    card.append(image);
  }
  const details = element("div");
  details.append(element("small", item.brand), element("h2", item.title));
  showTimeline(details, item);
  showAnalysis(details, item);
  if (item.summary && item.summary !== item.preheader)
    details.append(element("p", item.summary));
  details.append(
    action(item.emailCount ? "View sequence ↗" : "View email ↗", item.url)
  );
  details.append(remixRequest(item));
  card.append(details);
  return card;
}

type Issue = { message: string; severity: string };
function displayChecks(parent: HTMLElement, issues: Issue[]) {
  if (!issues.length)
    parent.append(element("small", "No issues found in these checks."));
  for (const issue of issues) {
    const row = element("section");
    row.append(element("strong", `${issue.severity} · `), issue.message);
    parent.append(row);
  }
}

interface Draft {
  brand: string;
  subject: string;
  preview: string;
  headline: string;
  sections: { heading?: string; body: string }[];
  button?: { label: string; url: string };
}
interface Preview {
  subject: string;
  editUrl: string;
  preview: string;
  draft?: Draft;
  inspiration?: { brand: string; url: string };
}

// Keep the previous preview available until a replacement is ready. A late
// reply from a closed editor must never replace a newer result.
function editCopy(data: Preview, draft: Draft, toolbar: HTMLElement) {
  const toggle = element("button", "Edit copy");
  const panel = element("div");
  panel.className = "editor";
  const field = (title: string, value: string, max: number) => {
    const label = element("label", title);
    const input = max > 160 ? element("textarea") : element("input");
    input.defaultValue = value;
    input.maxLength = max;
    label.append(input);
    panel.append(label);
    return () => input.value.replace(/[\r\n\t]+/g, " ").trim();
  };
  const subject = field("Subject", draft.subject, 120);
  const preview = field("Preview text", draft.preview, 160);
  const headline = field("Headline", draft.headline, 110);
  const sections = draft.sections.map((section, i) => {
    const heading = field(
      `Heading ${i + 1} (optional)`,
      section.heading ?? "",
      80
    );
    const body = field(`Section ${i + 1}`, section.body, 500);
    return () => ({
      ...(heading() ? { heading: heading() } : {}),
      body: body(),
    });
  });
  const button = draft.button && field("Button text", draft.button.label, 45);
  const apply = element("button", "Update preview");
  const status = element(
    "small",
    "Use public copy only. You can also ask for changes in chat."
  );
  panel.append(apply, status);
  const fields = panel.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "input,textarea"
  );
  const setBusy = (busy: boolean) => {
    apply.disabled = busy;
    toggle.disabled = busy;
    for (const input of fields) input.disabled = busy;
  };
  let restoreCode = false;
  toggle.onclick = () => {
    if (panel.isConnected) {
      panel.remove();
      for (const field of fields) field.value = field.defaultValue;
      status.textContent =
        "Use public copy only. You can also ask for changes in chat.";
      toggle.textContent = "Edit copy";
    } else {
      toolbar.after(panel);
      toggle.textContent = "Cancel";
    }
    for (const control of toolbar.querySelectorAll<HTMLElement>("a,.copy"))
      control.hidden = panel.isConnected;
    const code = root.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Email HTML"]'
    );
    if (code) {
      if (panel.isConnected) restoreCode = !code.hidden;
      code.hidden = panel.isConnected || !restoreCode;
    }
  };
  apply.onclick = async () => {
    const changes = {
      subject: subject(),
      preview: preview(),
      headline: headline(),
      sections: sections.map((read) => read()),
      ...(button ? { button: { ...draft.button, label: button() } } : {}),
    };
    const request = data.inspiration
      ? {
          name: "remix_email_example",
          arguments: {
            sourceUrl: data.inspiration.url,
            draft: { ...draft, ...changes },
          },
        }
      : { name: "edit_email_design", arguments: { draft, changes } };
    status.textContent = "Updating preview…";
    setBusy(true);
    try {
      const updated = await bridge.callServerTool(request);
      if (panel.isConnected) showRevision(updated, status);
    } catch {
      status.textContent =
        "This preview couldn’t update. Ask for the same changes in chat.";
    } finally {
      setBusy(false);
    }
  };
  return toggle;
}

function showRevision(updated: ToolResult, status: HTMLElement) {
  const data = updated.structuredContent as Preview | undefined;
  if (updated.isError || !data?.draft) {
    status.textContent =
      updated.content?.[0]?.text ?? "Ask for these changes in chat.";
    return;
  }
  bridge.ontoolresult?.(updated);
  const sync = element("small", "Updating chat with this draft…");
  root.prepend(sync);
  void bridge
    .updateModelContext({ structuredContent: { ...data } })
    .then(() => sync.remove())
    .catch(() => {
      if (!sync.isConnected) return;
      sync.textContent =
        "This preview changed, but chat may still have the earlier version. Paste this draft into chat before asking for more changes.";
      const text = element("textarea");
      text.setAttribute("aria-label", "Updated draft");
      text.readOnly = true;
      text.value = JSON.stringify(
        { draft: data.draft, sourceUrl: data.inspiration?.url },
        null,
        2
      );
      sync.after(text);
    });
}

bridge.ontoolresult = (result) => {
  root.replaceChildren();
  if (result.isError || !result.structuredContent) {
    root.append(
      element("p", result.content?.[0]?.text ?? "Preview unavailable.")
    );
    return;
  }
  const data = result.structuredContent as Preview & {
    items?: Example[];
    brand: string;
    variants?: { subject: string; preview: string; issues: Issue[] }[];
    htmlBytes?: number;
    issues?: Issue[];
    note: string;
  };
  if (data.variants) {
    for (const variant of data.variants) {
      const row = element("section");
      const inbox = element("div");
      inbox.className = "inbox";
      inbox.append(
        element("strong", data.brand),
        element("h2", variant.subject),
        element("span", variant.preview)
      );
      row.append(inbox);
      displayChecks(row, variant.issues);
      root.append(row);
    }
    root.append(element("small", data.note));
    return;
  }
  if (data.issues) {
    root.append(element("h2", `Design check · ${data.htmlBytes} HTML bytes`));
    displayChecks(root, data.issues);
    root.append(element("small", data.note));
    return;
  }
  if (data.items) {
    if (!data.items.length)
      root.append(element("p", "No matches. Try a broader search."));
    root.append(...data.items.map(exampleCard));
    return;
  }
  showDesign(data, result._meta?.["html"]);
};

function previewContent(toolbar: HTMLElement, html: unknown, draft?: Draft) {
  if (typeof html !== "string") {
    const copy = element("section");
    if (!draft) return copy;
    copy.append(element("strong", draft.headline));
    for (const section of draft.sections) {
      if (section.heading) copy.append(element("h2", section.heading));
      copy.append(element("div", section.body));
    }
    if (draft.button)
      copy.append(
        element("div", `${draft.button.label} · ${draft.button.url}`)
      );
    return copy;
  }
  const frame = element("iframe");
  frame.setAttribute("sandbox", "");
  frame.title = "Email preview";
  frame.referrerPolicy = "no-referrer";
  frame.srcdoc = previewDocument(html);

  const resize = element("button", "Mobile");
  resize.className = "resize";
  resize.onclick = () => {
    resize.textContent = frame.classList.toggle("mobile")
      ? "Desktop"
      : "Mobile";
  };
  const copy = element("button", "Copy HTML");
  copy.className = "copy";
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(html);
      copy.textContent = "Copied";
    } catch {
      if (
        !toolbar.isConnected ||
        copy.hidden ||
        toolbar.parentElement?.querySelector(
          'textarea[aria-label="Email HTML"]'
        )
      )
        return;
      const code = element("textarea");
      code.setAttribute("aria-label", "Email HTML");
      code.readOnly = true;
      code.value = html;
      copy.textContent = "Hide HTML";
      toolbar.after(code);
      code.select();
      copy.onclick = () => {
        code.hidden = !code.hidden;
        copy.textContent = code.hidden ? "Show HTML" : "Hide HTML";
        if (!code.hidden) code.select();
      };
    }
  };
  toolbar.append(resize, copy);
  return frame;
}

function showDesign(data: Preview, html: unknown) {
  const toolbar = element("header");
  const content = previewContent(toolbar, html, data.draft);
  if (data.draft)
    toolbar.insertBefore(
      editCopy(data, data.draft, toolbar),
      toolbar.querySelector(".copy")
    );
  toolbar.append(action("Open in Sequenzy ↗", data.editUrl));
  if (data.inspiration)
    root.append(
      action(`Inspired by ${data.inspiration.brand} ↗`, data.inspiration.url)
    );
  root.append(
    element("h2", data.subject),
    element("p", data.preview),
    toolbar,
    content,
    element(
      "small",
      "Anyone with the editor link can read this draft. Sending elsewhere? Replace the unsubscribe tag first."
    )
  );
}
void bridge.connect().catch(() => {
  root.textContent = "Open the link in the conversation to continue.";
});
