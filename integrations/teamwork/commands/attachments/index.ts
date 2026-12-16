import { existsSync, mkdirSync, writeFileSync } from "fs";
import { basename, join, resolve } from "path";
import { CliError, defineArgs, ok } from "@belzabar/core";
import type { CommandContext, CommandEnvelope, CommandResult, HumanPresenterHelpers } from "@belzabar/core";
import { parseTaskId, TASK_ID_POSITIONAL } from "../../lib/task-id";
import { downloadTaskFile, fetchTaskFiles } from "../../lib/api";
import type { TeamworkAttachment } from "../../lib/types";

interface AttachmentsArgs {
  taskId: number;
  /** Directory to save every file into; absent = list only. */
  download: string | null;
  force: boolean;
}

interface Downloaded {
  id: number;
  name: string;
  path: string;
  bytes: number;
  contentType: string | null;
}

interface AttachmentsData {
  taskId: number;
  total: number;
  attachments: TeamworkAttachment[];
  /** With --download: the directory, and one row per file written. */
  dir?: string;
  downloaded?: Downloaded[];
}

export const args = defineArgs({
  command: "wi-impl tw attachments",
  positionals: [TASK_ID_POSITIONAL],
  flags: {
    download: { type: "string" },
    force: { type: "boolean" },
  },
});

export function parseArgs(argv: string[], _context?: CommandContext): AttachmentsArgs {
  const { positionals, flags } = args.parse(argv);
  if (flags.force && flags.download === undefined) {
    throw new CliError("--force only applies with --download <dir>.", { code: "INVALID_ARGUMENT" });
  }
  return { taskId: parseTaskId(positionals.taskId), download: flags.download ?? null, force: flags.force };
}

/** --download saves files locally (listing alone reads). */
export const writesLocal = true;

/** A file name safe to join under the directory; two files with one name keep apart by id. */
function fileNames(files: TeamworkAttachment[]): Map<number, string> {
  const out = new Map<number, string>();
  const seen = new Map<string, number>();
  for (const f of files) {
    const clean = basename(f.name.replace(/\\/g, "/")).replace(/^\.+$/, "") || `file-${f.id}`;
    seen.set(clean, (seen.get(clean) ?? 0) + 1);
  }
  for (const f of files) {
    const clean = basename(f.name.replace(/\\/g, "/")).replace(/^\.+$/, "") || `file-${f.id}`;
    if ((seen.get(clean) ?? 0) < 2) out.set(f.id, clean);
    else {
      const dot = clean.lastIndexOf(".");
      out.set(f.id, dot > 0 ? `${clean.slice(0, dot)}-${f.id}${clean.slice(dot)}` : `${clean}-${f.id}`);
    }
  }
  return out;
}

export async function execute(a: AttachmentsArgs, _context: CommandContext): Promise<CommandResult<AttachmentsData>> {
  const attachments = await fetchTaskFiles(a.taskId);
  const data: AttachmentsData = { taskId: a.taskId, total: attachments.length, attachments };
  if (a.download === null) return ok(data);

  const dir = resolve(a.download);
  const names = fileNames(attachments);
  const targets = attachments.map((f) => ({ file: f, path: join(dir, names.get(f.id)!) }));
  const existing = targets.filter((t) => existsSync(t.path)).map((t) => t.path);
  if (existing.length > 0 && !a.force) {
    throw new CliError(`${existing.length} file(s) already exist in ${dir}: ${existing.map((p) => basename(p)).join(", ")}. Pass --force to overwrite.`, {
      code: "FILE_EXISTS",
      details: { existing },
    });
  }
  mkdirSync(dir, { recursive: true });
  const downloaded: Downloaded[] = [];
  for (const { file, path } of targets) {
    const { bytes, contentType } = await downloadTaskFile(file);
    writeFileSync(path, bytes);
    downloaded.push({ id: file.id, name: file.name, path, bytes: bytes.byteLength, contentType });
  }
  return ok({ ...data, dir, downloaded });
}

export function presentHuman(envelope: CommandEnvelope<AttachmentsData>, ui: HumanPresenterHelpers): void {
  const d = envelope.data!;
  if (d.total === 0) {
    ui.info(`Task #${d.taskId} has no attached files.`);
    return;
  }
  ui.table(
    ["ID", "Name", "Size", "Uploaded", "By"],
    d.attachments.map((f) => [f.id, f.name, f.size, f.uploadedAt ?? "", f.uploadedBy ?? ""]),
  );
  if (d.downloaded) {
    ui.success(`Saved ${d.downloaded.length} file(s) to ${d.dir}`);
  }
}
