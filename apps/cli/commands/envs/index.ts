import { CONFIG_FILE_PATH, Config, noEnvsHint } from "@belzabar/core";
import { defineArgs, ok, type CommandModule } from "@belzabar/core";

interface EnvRow {
  name: string;
  project: string;
  baseUrl: string;
  active: boolean;
}

interface EnvsData {
  /** Active env name; null when no env is selected (no --env / WI_IMPL_ENV / defaultEnv, several envs). */
  active: string | null;
  envs: EnvRow[];
  /** The config.json that was read (WI_IMPL_HOME, else ~/.wi-impl). */
  configPath: string;
}

export const args = defineArgs({ command: "wi-impl envs" });

const command: CommandModule<undefined, EnvsData> = {
  parseArgs: (argv) => {
    args.parse(argv);
    return undefined;
  },
  async execute(_args, context) {
    const envs = Config.getAllEnvs();
    // An empty list usually means the wrong home was read (a sandboxed HOME), not "no envs".
    if (Object.keys(envs).length === 0) context.warn(`No environments configured. ${noEnvsHint()}`);
    const selected = Config.envSource !== "none";
    const active = Config.activeEnv;
    const rows = Object.values(envs).map((env) => ({
      name: env.name,
      project: env.project,
      baseUrl: env.baseUrl,
      active: selected && env.name === active.name,
    }));

    return ok({
      active: selected ? active.name : null,
      envs: rows,
      configPath: CONFIG_FILE_PATH,
    });
  },
  presentHuman(envelope, ui) {
    if (!envelope.ok) return;
    const data = envelope.data as EnvsData;
    if (data.envs.length === 0) return; // the warning names the file read and WI_IMPL_HOME
    ui.text("Available Environments:");
    ui.table(
      ["Environment", "Project", "Base URL", "Status"],
      data.envs.map((env) => [env.name, env.project, env.baseUrl, env.active ? "Active" : ""])
    );
    if (data.active === null && data.envs.length > 0) {
      ui.text("No active environment: pass --env <name>, set WI_IMPL_ENV, or set \"defaultEnv\" in config.json.");
    }
  },
};

export default command;
