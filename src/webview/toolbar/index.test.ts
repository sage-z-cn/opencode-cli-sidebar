// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import zhCN from "../../../l10n/bundle.l10n.zh-cn.json";
import { ICONS, icon } from "../shared/icons";
import { setStrings } from "../shared/i18n/core";
import { setupSettingsButton, updateEditorAttachmentIcon } from "./index";
import { Toolbar } from "./Toolbar";

function createRoot(isEditorTab: boolean): HTMLElement {
  const root = document.createElement("div");
  root.id = "root";
  root.dataset.isEditorTab = String(isEditorTab);
  document.body.replaceChildren(root);
  return root;
}

function openSettingsMenu(root: HTMLElement): void {
  root.innerHTML = renderToStaticMarkup(
    createElement(Toolbar, { getHandle: () => null }),
  );
  setupSettingsButton();
  document.getElementById("btn-settings")?.click();
  expect(
    document.getElementById("dropdown-settings")?.classList.contains("hidden"),
  ).toBe(false);
}

function switchLabel(): string | null | undefined {
  return document.getElementById("settings-toggle-editor-label")?.textContent;
}

afterEach(() => {
  setStrings({});
  document.body.replaceChildren();
});

it.each([
  [false, "切换到编辑器", ICONS.arrowUpLeft],
  [true, "切换到辅助侧栏", ICONS.arrowUpRight],
])(
  "shows the correct label and arrow on first menu opening for editor location %s",
  (isEditorTab, label, arrow) => {
    setStrings(zhCN);

    openSettingsMenu(createRoot(isEditorTab));

    expect(switchLabel()).toBe(label);
    const expectedIcon = document.createElement("span");
    expectedIcon.innerHTML = icon(arrow);
    expect(
      document.getElementById("settings-toggle-editor-icon")?.innerHTML,
    ).toBe(expectedIcon.innerHTML);
  },
);

it("keeps an editor location update received before the toolbar mounts", () => {
  setStrings(zhCN);
  const root = createRoot(false);
  updateEditorAttachmentIcon(true);

  openSettingsMenu(root);
  expect(switchLabel()).toBe("切换到辅助侧栏");

  updateEditorAttachmentIcon(false);
  expect(switchLabel()).toBe("切换到编辑器");
});
