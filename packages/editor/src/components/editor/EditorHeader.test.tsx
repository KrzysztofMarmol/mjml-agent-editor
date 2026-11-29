// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_LABELS } from "../../labels.js";
import { EditorStoreProvider, type EditorStores } from "../../stores.js";
import EditorHeader from "./EditorHeader.js";
import type { EditorApi } from "./EmailEditor.js";
import { TooltipProvider } from "../ui/tooltip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const container = document.createElement("div");
document.body.append(container);
const root = createRoot(container);
afterEach(() => act(() => root.render(null)));

const stores = {
  documents: { get: async () => ({ name: "Launch" }) },
} as unknown as EditorStores;

const api = {
  onEditorState: () => () => {},
  getDevices: () => [],
  getCompiledHtml: () => '<img src="x" onerror="fetch(\'/api/documents\')">',
} as unknown as EditorApi;

describe("EditorHeader preview", () => {
  it("renders the email in a frame that runs no script and has no origin", async () => {
    await act(async () =>
      root.render(
        <EditorStoreProvider stores={stores}>
          <TooltipProvider>
            <EditorHeader docId="doc" api={api} openCount={0} />
          </TooltipProvider>
        </EditorStoreProvider>,
      ),
    );
    const open = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes(DEFAULT_LABELS.preview),
    );
    await act(async () => open!.click());

    const frame = document.querySelector<HTMLIFrameElement>("iframe[srcdoc]");
    expect(frame?.getAttribute("srcdoc")).toContain("onerror");
    // Links in the email still open, in a tab of their own.
    expect(frame?.getAttribute("sandbox")?.split(" ").sort()).toEqual([
      "allow-popups",
      "allow-popups-to-escape-sandbox",
    ]);
  });
});

const translated = {
  openCode: "Kod",
  copyCode: "Kopiuj",
  downloadCode: (extension: string) => `Pobierz .${extension}`,
  exportMenu: "Eksportuj",
  closeDialog: "Zamknij",
  untitled: "Bez nazwy",
  deviceNames: { mobile: "Telefon" },
};

const devicesApi = {
  ...api,
  getDevices: () => [
    { id: "desktop", name: "Desktop" },
    { id: "mobile", name: "Mobile portrait" },
    { id: "tablet", name: "Tablet" },
  ],
  getMjml: () => "<mjml></mjml>",
} as unknown as EditorApi;

async function renderHeader(
  labels?: Parameters<typeof EditorStoreProvider>[0]["labels"],
  headerStores = stores,
) {
  await act(async () =>
    root.render(
      <EditorStoreProvider stores={headerStores} labels={labels}>
        <TooltipProvider>
          <EditorHeader docId="doc" api={devicesApi} openCount={0} />
        </TooltipProvider>
      </EditorStoreProvider>,
    ),
  );
}

const buttonText = (scope: ParentNode) =>
  [...scope.querySelectorAll("button")].map((button) => button.textContent?.trim());

describe("EditorHeader labels", () => {
  it("keeps the English it had when the host passes none", async () => {
    await renderHeader();
    const text = buttonText(container);
    expect(text).toContain("Code");
    expect(text).toContain("Export");
    expect(text).toContain("Desktop");
    expect(text).toContain("Mobile");
  });

  it("names the buttons, the device switch and the code dialog from labels", async () => {
    await renderHeader(translated);
    const text = buttonText(container);
    expect(text).toContain("Kod");
    expect(text).toContain("Eksportuj");
    // Merged key by key: the untranslated device keeps its English name.
    expect(text).toContain("Telefon");
    expect(text).toContain("Desktop");
    // A device with no label at all shows the name GrapesJS gives it.
    expect(text).toContain("Tablet");

    const code = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Kod",
    );
    await act(async () => code!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    const dialogText = buttonText(dialog);
    expect(dialogText).toContain("Kopiuj");
    expect(dialogText).toContain("Pobierz .mjml");
    expect(dialogText).toContain("Zamknij");
  });

  it("saves a cleared name as the translated untitled", async () => {
    const save = vi.fn(async () => {});
    await renderHeader(translated, {
      documents: { get: async () => ({ name: "Launch" }), save },
    } as unknown as EditorStores);
    const input = container.querySelector<HTMLInputElement>(
      `input[aria-label="${DEFAULT_LABELS.emailNameAria}"]`,
    )!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(input, "  ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.focus();
      input.blur();
    });
    expect(save).toHaveBeenCalledWith("doc", { name: "Bez nazwy" });
  });
});
