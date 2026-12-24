import * as assert from "assert";
import * as vscode from "vscode";

async function activateExtension(): Promise<vscode.Extension<unknown>> {
  const extension = vscode.extensions.getExtension(
    "sagez.opencode-cli-sidebar",
  );

  assert.ok(extension, "Extension should be available in the test host");
  await extension.activate();
  return extension;
}

const commandCategories = {
  core: [
    "opencode-cli-sidebar.start",
    "opencode-cli-sidebar.focus",
    "opencode-cli-sidebar.focusEditor",
    "opencode-cli-sidebar.toggleFocus",
    "opencode-cli-sidebar.paste",
    "opencode-cli-sidebar.openOpenCodeCliSettings",
  ],
  "file-reference": [
    "opencode-cli-sidebar.sendToTerminal",
    "opencode-cli-sidebar.sendAtMention",
    "opencode-cli-sidebar.sendAllOpenFiles",
    "opencode-cli-sidebar.sendToOpencode",
    "opencode-cli-sidebar.sendAbsoluteToOpencode",
  ],
  update: ["opencode-cli-sidebar.checkOpenCodeUpdates"],
  sync: [
    "opencode-cli-sidebar.webdavSyncNow",
    "opencode-cli-sidebar.webdavForcePull",
    "opencode-cli-sidebar.webdavForcePush",
  ],
} as const satisfies Record<string, readonly string[]>;

function allExpectedCommands(): string[] {
  return Object.values(commandCategories).flatMap((commands) => [...commands]);
}

suite("Comprehensive command registration", () => {
  for (const [category, expectedCommands] of Object.entries(commandCategories)) {
    test(`registers ${category} commands`, async () => {
      await activateExtension();
      const registeredCommands = await vscode.commands.getCommands(true);

      for (const command of expectedCommands) {
        assert.ok(
          registeredCommands.includes(command),
          `${command} should be registered in ${category}`,
        );
      }
    });
  }

  test("registers every package command exactly once in the comprehensive list", async () => {
    const extension = await activateExtension();
    const packageJSON = extension.packageJSON as {
      contributes?: { commands?: Array<{ command?: string }> };
    };
    const contributedCommands =
      packageJSON.contributes?.commands?.map(({ command }) => command) ?? [];
    const expectedCommands = allExpectedCommands();

    assert.strictEqual(expectedCommands.length, 15);
    assert.deepStrictEqual(
      [...new Set(expectedCommands)].sort(),
      [...expectedCommands].sort(),
    );
    assert.deepStrictEqual(contributedCommands.sort(), expectedCommands.sort());
  });
});
