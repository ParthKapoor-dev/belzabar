import { defineArgs, ok, type CommandModule } from "@belzabar/core";
import { resolveMethodRef, resolveMethodUuid } from "@belzabar/core/platform";
import { AD_YES_FLAG } from "../../lib/args/common";
import { requireConfirmation } from "../../lib/args/confirm";
import { resetDraftToPublished, type ResetData, type ResetDryRunData } from "../../lib/save/reset";

interface ResetArgs {
  uuid: string;
  dryRun: boolean;
  yes: boolean;
  keepCaseChanges: boolean;
}

export const args = defineArgs({
  command: "wi-impl ad reset-draft",
  positionals: [{ name: "uuid", required: true, missingCode: "MISSING_UUID", missingMessage: "Missing <uuid> argument." }],
  flags: {
    ...AD_YES_FLAG,
    "dry-run": { type: "boolean", description: "Show what differs from the published copy; nothing is written" },
    "keep-case-changes": { type: "boolean", description: "Leave the test cases as the server rewrote them on the save (default: restore them)" },
  },
});

const command: CommandModule<ResetArgs, ResetData | ResetDryRunData> = {
  writes: (a) => !a.dryRun,
  requiresEnv: true, // --dry-run reads the target draft: never the default env silently
  parseArgs(argv) {
    const { positionals, flags } = args.parse(argv);
    return { uuid: resolveMethodRef(positionals.uuid), dryRun: flags.dryRun, yes: flags.yes, keepCaseChanges: flags.keepCaseChanges };
  },
  async execute(a, context) {
    const data = await resetDraftToPublished({
      uuid: await resolveMethodUuid(a.uuid),
      env: context.env.name,
      dryRun: a.dryRun,
      keepCaseChanges: a.keepCaseChanges,
      warn: (msg) => context.warn(msg),
      confirm: (action, details) => requireConfirmation({ yes: a.yes, outputMode: context.outputMode, action, details }),
    });
    return ok<ResetData | ResetDryRunData>(data);
  },
  presentHuman(envelope, ui) {
    if (!envelope.ok) return;
    const d = envelope.data as ResetData | ResetDryRunData;
    if (d.action === "UNCHANGED") {
      ui.success(`Draft ${d.draftUuid} already carries its published copy ${d.publishedUuid}; nothing to reset.`);
      return;
    }
    if (d.action === "DRY_RUN") {
      ui.info(`Dry run: draft ${d.draftUuid} v${d.draftVersion ?? "?"} would be reset to published ${d.publishedUuid} v${d.publishedVersion ?? "?"} (nothing written)`);
    } else if (d.action === "RESET") {
      ui.success(`Reset draft ${d.draftUuid} to published ${d.publishedUuid} (v${d.previousVersion ?? "?"} → v${d.version ?? "?"}), verified in sync`);
    }
    ui.table(
      ["Property", "Value"],
      [
        ["Logic differences", d.changes.length ? d.changes.slice(0, 10).join(", ") + (d.changes.length > 10 ? `, … (${d.changes.length})` : "") : "none (stored body only)"],
        ["Validation (published body)", `${d.validation.errors.length} error(s), ${d.validation.warnings.length} warning(s)`],
        ...(d.action === "RESET"
          ? ([
              ["Stored body differs", d.bodyDiffers ? "yes (normalised)" : "no"],
              ["Compiled cache", d.compiledCache.ok ? "evicted" : "NOT evicted"],
              ["Test cases", d.testCases.changedByServer.length ? `${d.testCases.changedByServer.length} changed by the server, ${d.testCases.restored.length} restored` : "unchanged"],
            ] as Array<[string, string]>)
          : []),
      ],
    );
  },
};

export default command;
