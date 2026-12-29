import { join } from "path";
import { CliError, defineArgs, ok, type CommandModule } from "@belzabar/core";
import { InputCollector } from "../../lib/input-collector";
import { fetchLiveMethod } from "../../lib/view-fetch";
import { resolveMethodUuid } from "@belzabar/core/platform";

interface SaveSuiteArgs {
  uuid: string;
  suiteName: string;
  inputsFile?: string;
}

interface SaveSuiteData {
  suitePath: string;
  suiteName: string;
  uuid: string;
  methodName: string;
  inputCount: number;
}

export const args = defineArgs({
  command: "wi-impl ad save-suite",
  positionals: [{ name: "uuid", required: true, missingCode: "MISSING_UUID", missingMessage: "Missing UUID argument." }],
  flags: {
    name: { type: "string", required: true, missingCode: "MISSING_SUITE_NAME", missingMessage: "--name argument is required." },
    inputs: { type: "string" },
  },
});

const command: CommandModule<SaveSuiteArgs, SaveSuiteData> = {
  parseArgs(argv) {
    const { positionals, flags } = args.parse(argv);
    return { uuid: positionals.uuid, suiteName: flags.name, inputsFile: flags.inputs };
  },
  async execute({ uuid: uuidArg, suiteName, inputsFile }, context) {
    const uuid = await resolveMethodUuid(uuidArg);
    if (!/^[\w.-]+$/.test(suiteName) || suiteName.startsWith(".")) {
      throw new CliError(`Invalid suite name '${suiteName}': use letters, digits, '.', '_' or '-' (it becomes suites/<name>.spec.json).`, {
        code: "INVALID_SUITE_NAME",
      });
    }
    const method = await fetchLiveMethod(uuid);
    const values = await InputCollector.collect(method.inputs, inputsFile);

    const suite = {
      name: suiteName,
      uuid,
      // the uuid is env-specific; run-suites refuses to replay it elsewhere.
      env: context.env.name,
      description: `Test suite for ${method.name}`,
      inputs: values,
    };

    const suitePath = join(process.cwd(), "suites", `${suiteName}.spec.json`);
    await Bun.write(suitePath, JSON.stringify(suite, null, 2));

    return ok({
      suitePath,
      suiteName,
      uuid,
      methodName: method.name,
      inputCount: Object.keys(values ?? {}).length,
    });
  },
  presentHuman(envelope, ui) {
    if (!envelope.ok) return;
    const data = envelope.data as SaveSuiteData;
    ui.success(`Suite saved: ${data.suiteName}`);
    ui.table(
      ["Property", "Value"],
      [
        ["Method", data.methodName],
        ["UUID", data.uuid],
        ["Inputs Captured", data.inputCount],
        ["Path", data.suitePath],
      ]
    );
  },
};

export default command;
