import { CliError, defineSubcommands, ok, type CommandModule } from "@belzabar/core";
import { adApi } from "../../lib/api/index";
import { AD_YES_FLAG } from "../../lib/args/common";
import { logIntent, requireConfirmation } from "../../lib/args/confirm";

interface CategoryArgs {
  action: "create";
  name: string;
  description?: string;
  isPrivate: boolean;
  yes: boolean;
}

interface CategoryData {
  action: "create";
  name: string;
  response: unknown;
}

export const args = defineSubcommands(
  {
    create: {
      positionals: [{ name: "name", required: true, missingCode: "MISSING_NAME", missingMessage: "Missing category <name>." }],
      flags: {
        ...AD_YES_FLAG,
        description: { type: "string" },
        private: { type: "boolean" },
      },
    },
  },
  {
    command: "wi-impl ad category",
    codes: { UNKNOWN_SUBCOMMAND: "INVALID_ACTION", MISSING_SUBCOMMAND: "INVALID_ACTION" },
    missingMessage: "Usage: wi-impl ad category create <name> [--description <d>] [--private] [--yes]",
  },
);

/** `ad category <name|id>` is a guess at reading a category: say which commands do that. */
function parseCategoryArgs(argv: string[]) {
  try {
    return args.parse(argv);
  } catch (e) {
    const sub = argv[0];
    if (!(e instanceof CliError) || e.code !== "INVALID_ACTION" || !sub || sub.startsWith("-")) throw e;
    throw new CliError(
      `${e.message} 'ad category' only creates a category. To list the methods in '${sub}': wi-impl ad find --category ${sub}; every category: wi-impl ad categories.`,
      { code: e.code, details: e.details },
    );
  }
}

const command: CommandModule<CategoryArgs, CategoryData> = {
  writes: true,
  parseArgs(argv) {
    const { positionals, flags } = parseCategoryArgs(argv);
    return {
      action: "create",
      name: positionals.name,
      description: flags.description,
      isPrivate: flags.private,
      yes: flags.yes,
    };
  },
  async execute({ name, description, isPrivate, yes }, context) {
    await requireConfirmation({
      yes,
      outputMode: context.outputMode,
      action: `create category "${name}"`,
      details: [
        ["Name", name],
        ["Description", description ?? "(none)"],
        ["Access", isPrivate ? "PRIVATE" : "PUBLIC"],
        ["Permissions", "ALLOW_ALL_INTERNAL_USERS"],
      ],
    });

    logIntent("POST", "/rest/api/automation/chain/category", { name });

    const response = await adApi.createCategory({
      name,
      aliasName: [""],
      description: description ?? "",
      accessMode: isPrivate ? "PRIVATE" : "PUBLIC",
      permissions: [{ permissionType: "ALLOW_ALL_INTERNAL_USERS" }],
      authorizationFields: [],
      securityTags: [],
      templateId: null,
      authenticationStructureInheritedFrom: null,
      isAuthenticationStructureInherited: false,
      authType: null,
    });

    return ok<CategoryData>({ action: "create", name, response });
  },
  presentHuman(envelope, ui) {
    if (!envelope.ok) return;
    const data = envelope.data as CategoryData;
    ui.success(`Created category: ${data.name}`);
    ui.section("Response");
    ui.object(data.response);
  },
};

export default command;
