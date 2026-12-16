import { CliError, createLimiter, httpError, httpRequest, isReplayableBody, lifecycle, sleep } from "@belzabar/core";
import { ensureTeamworkAuth, refreshTeamworkAuth, teamworkBase, teamworkTaskUrl } from "./auth";
import type {
  TeamworkTask, TeamworkTaskAssignee, TeamworkTag, TeamworkSubtask, TeamworkComment,
  TeamworkTaskSearchResult, AddCommentResult, TeamworkAttachment,
} from "./types";

// Teamwork adapter over @belzabar/core/http:
//   - shared transport (timeout, IPv4 pin + eviction, coded network errors);
//   - tw-auth cookie session, 401 → one shared re-login + retry;
//   - 429 → backoff honouring Retry-After (bounded);
//   - at most TEAMWORK_CONCURRENCY requests in flight (release matrix fans out).

export const TEAMWORK_CONCURRENCY = 6;
const MAX_429_RETRIES = 4;
const MAX_BACKOFF_MS = 15_000;
const limit = createLimiter(TEAMWORK_CONCURRENCY);

/** Test seam: override the 429 backoff sleep. */
let backoffSleep: (ms: number) => Promise<void> = sleep;
export function setTeamworkBackoffForTesting(fn: ((ms: number) => Promise<void>) | null): void {
  backoffSleep = fn ?? sleep;
}

function retryAfterMs(res: Response, attempt: number): number {
  const header = res.headers.get("retry-after");
  const secs = header ? Number(header) : NaN;
  const ms = Number.isFinite(secs) ? secs * 1000 : 1000 * 2 ** attempt;
  return Math.min(Math.max(ms, 250), MAX_BACKOFF_MS);
}

export async function teamworkFetch(path: string, options: RequestInit = {}): Promise<Response> {
  return limit(async () => {
    const url = path.startsWith("http") ? path : `${teamworkBase()}${path}`;
    let twAuth = await ensureTeamworkAuth();
    const send = () =>
      httpRequest(url, {
        ...options,
        headers: {
          Accept: "application/json",
          "User-Agent": "Bun/1.0 (wi-impl)",
          ...((options.headers as Record<string, string>) ?? {}),
          Cookie: `tw-auth=${twAuth}`,
        },
      });

    let response = await send();
    let reauthed = false;
    for (let attempt = 0; ; attempt++) {
      if (response.status === 401 && !reauthed && isReplayableBody(options.body)) {
        reauthed = true;
        lifecycle.notice("[Teamwork] 401 Unauthorized — re-authenticating…");
        await response.arrayBuffer().catch(() => undefined);
        twAuth = await refreshTeamworkAuth(twAuth);
        response = await send();
        continue;
      }
      if (response.status === 429 && attempt < MAX_429_RETRIES && isReplayableBody(options.body)) {
        const wait = retryAfterMs(response, attempt);
        await response.arrayBuffer().catch(() => undefined);
        await backoffSleep(wait);
        response = await send();
        continue;
      }
      return response;
    }
  });
}

/** Map a non-OK Teamwork response to TW_NOT_FOUND / TW_HTTP_<status>. */
async function teamworkError(response: Response, what: string): Promise<CliError> {
  return httpError(response, {
    message: what,
    codePrefix: "TW_HTTP",
    notFoundCode: "TW_NOT_FOUND",
    notFoundMessage: `${what}: not found (HTTP 404)`,
  });
}

// ── Task include params (from Teamwork UI) ──────────────────────────────────

const TASK_INCLUDES = [
  "taskListNames", "tags", "timeTotals", "taskSequences",
  "users.companies", "companies", "users",
  "changeFollowers", "commentFollowers", "completeFollowers",
  "teams", "projects", "tasklists",
  "parentTasks", "subtaskStats", "projects.permissions",
  "predecessors", "cards.columns",
  "workflows", "workflows.stages", "reminders", "taskLists", "projectNames",
].join(",");

const TASK_INCLUDE_PARAMS = [
  `include=${TASK_INCLUDES}`,
  "getSubTasks=true",
  "checkForReminders=true",
  "includeRelatedTasks=true",
  "includeCommentStats=true",
  "includeCompletedPredecessors=true",
].join("&");

export async function fetchTask(taskId: number): Promise<TeamworkTask> {
  const path = `/projects/api/v3/tasks/${taskId}.json?${TASK_INCLUDE_PARAMS}`;
  const response = await teamworkFetch(path);

  if (!response.ok) throw await teamworkError(response, `Failed to fetch task ${taskId}`);

  const json = await response.json() as any;
  const task = json.task;
  const included = json.included ?? {};

  // Resolve assignees
  const assignees: TeamworkTaskAssignee[] = (task.assigneeUserIds ?? []).map((uid: number) => {
    const u = included.users?.[uid];
    return u
      ? { id: u.id, firstName: u.firstName, lastName: u.lastName, email: u.email }
      : { id: uid, firstName: "Unknown", lastName: "", email: "" };
  });

  // Resolve tags
  const tags: TeamworkTag[] = (task.tagIds ?? []).map((tid: number) => {
    const t = included.tags?.[tid];
    return t ? { id: t.id, name: t.name, color: t.color } : { id: tid, name: "Unknown", color: "" };
  });

  // Resolve parent task name
  let parentTaskName: string | null = null;
  if (task.parentTaskId && task.parentTaskId !== 0) {
    parentTaskName = included.tasks?.[task.parentTaskId]?.name ?? null;
  }

  // Resolve subtasks. The /tasks/{id}.json endpoint does NOT include subtask details inline
  // (only `subTaskIds`), so we make a follow-up call to /tasks.json?parentTaskId=… and preserve
  // the parent's `subTaskIds` ordering.
  const subTaskIds: number[] = task.subTaskIds ?? task.subtaskIds ?? [];
  const subtasks: TeamworkSubtask[] = subTaskIds.length > 0
    ? await fetchSubtasks(task.id, subTaskIds)
    : [];

  // Resolve tasklist and project names
  const tasklistName = included.tasklists?.[task.tasklistId]?.name ?? null;
  const projectName = included.tasklists?.[task.tasklistId]?.projectId
    ? included.projects?.[included.tasklists[task.tasklistId].projectId]?.name ?? null
    : null;

  // Resolve workflow stage
  let workflowStage: string | null = null;
  if (task.workflowStages?.length > 0) {
    const stageId = task.workflowStages[0].stageId;
    workflowStage = included.stages?.[stageId]?.name ?? null;
  }

  // Time totals
  const loggedMinutes = included.timeTotals?.[taskId]?.loggedMinutes ?? 0;

  // Comment stats
  const commentStats = task.meta?.commentStats ?? null;

  return {
    id: task.id,
    name: task.name,
    description: task.description ?? "",
    status: task.status,
    priority: task.priority,
    dueDate: task.dueDate,
    startDate: task.startDate,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    progress: task.progress,
    estimateMinutes: task.estimateMinutes ?? 0,
    parentTaskId: task.parentTaskId && task.parentTaskId !== 0 ? task.parentTaskId : null,
    parentTaskName,
    tasklistName,
    projectName,
    assignees,
    tags,
    workflowStage,
    commentStats,
    loggedMinutes,
    subtasks,
  };
}

// ── Subtasks ────────────────────────────────────────────────────────────────

// /tasks.json pages at pageSize (max 500): follow meta.page.hasMore like
// comments, or a parent with more subtasks than one page loses the rest.
const SUBTASKS_PAGE_SIZE = 500;
const SUBTASKS_MAX_PAGES = 100; // runaway guard

export async function fetchSubtasks(
  parentTaskId: number,
  orderHint: number[],
  fetcher: (path: string) => Promise<Response> = teamworkFetch,
): Promise<TeamworkSubtask[]> {
  const byId = new Map<number, any>();
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({
      parentTaskId: String(parentTaskId),
      includeCompletedTasks: "true",
      pageSize: String(SUBTASKS_PAGE_SIZE),
      page: String(page),
    });
    const response = await fetcher(`/projects/api/v3/tasks.json?${params}`);
    if (!response.ok) throw await teamworkError(response, `Failed to fetch subtasks of task ${parentTaskId}`);

    const json = await response.json() as any;
    const batch = Array.isArray(json.tasks) ? json.tasks : [];
    for (const t of batch) byId.set(t.id, t);

    if (json.meta?.page?.hasMore !== true || batch.length === 0) break;
    if (page >= SUBTASKS_MAX_PAGES) {
      throw new CliError(
        `Subtasks of task ${parentTaskId} exceed ${SUBTASKS_MAX_PAGES} pages of ${SUBTASKS_PAGE_SIZE}; refusing to return a truncated list.`,
        { code: "TW_TOO_MANY_SUBTASKS" },
      );
    }
  }

  const ordered = orderHint.length > 0
    ? orderHint.map((id) => byId.get(id) ?? { id })
    : Array.from(byId.values());

  return ordered.map((t: any) => ({
    id: t.id,
    name: t.name ?? "Unknown",
    status: t.status ?? "",
    priority: t.priority ?? null,
    progress: t.progress ?? 0,
    dueDate: t.dueDate ?? null,
    assigneeCount: (t.assigneeUserIds ?? []).length,
  }));
}

// ── Comments ────────────────────────────────────────────────────────────────

// Teamwork v3 ignores `limit` (it silently caps at pageSize=50), so paginate
// with `pageSize` + `page` until meta.page.hasMore is false. Comments are
// ordered oldest-first, so a single page would drop the NEWEST ones.
const COMMENTS_PAGE_SIZE = 500; // Teamwork's max pageSize
const COMMENTS_MAX_PAGES = 100; // runaway guard

export async function fetchComments(
  taskId: number,
  fetcher: (path: string) => Promise<Response> = teamworkFetch,
): Promise<TeamworkComment[]> {
  const comments: any[] = [];
  const users: Record<string, any> = {};

  for (let page = 1; ; page++) {
    const params = new URLSearchParams({
      "include": "users,teams,files",
      "orderBy": "date",
      "orderMode": "asc",
      "pageSize": String(COMMENTS_PAGE_SIZE),
      "page": String(page),
    });

    const path = `/projects/api/v3/tasks/${taskId}/comments.json?${params}`;
    const response = await fetcher(path);

    if (!response.ok) throw await teamworkError(response, `Failed to fetch comments for task ${taskId}`);

    const json = await response.json() as any;
    const batch = Array.isArray(json.comments) ? json.comments : [];
    comments.push(...batch);
    Object.assign(users, json.included?.users ?? {});

    const hasMore = json.meta?.page?.hasMore === true;
    if (!hasMore || batch.length === 0) break;
    if (page >= COMMENTS_MAX_PAGES) {
      throw new CliError(
        `Comments for task ${taskId} exceed ${COMMENTS_MAX_PAGES} pages of ${COMMENTS_PAGE_SIZE}; refusing to return a truncated list.`,
        { code: "TW_TOO_MANY_COMMENTS" },
      );
    }
  }

  return comments.map((c: any) => {
    const user = users[c.postedByUserId];
    const postedByName = user ? `${user.firstName} ${user.lastName}` : `User#${c.postedByUserId}`;

    return {
      id: c.id,
      body: c.body ?? "",
      htmlBody: c.htmlBody ?? "",
      postedByUserId: c.postedByUserId,
      postedByName,
      postedDateTime: c.postedDateTime,
      fileCount: c.fileCount ?? 0,
    };
  });
}

// ── Attachments ──────────────────────────────────────────────────────────────

// A task's files are not in any v3 task/comment answer, and v3 has no task files route
// (`/projects/api/v3/tasks/<id>/files.json` is a 404); the v1 route lists them (unpaged).

export async function fetchTaskFiles(taskId: number): Promise<TeamworkAttachment[]> {
  const response = await teamworkFetch(`/tasks/${taskId}/files.json`);
  if (!response.ok) throw await teamworkError(response, `Failed to list the files of task ${taskId}`);
  const json = (await response.json()) as any;
  const files: any[] = Array.isArray(json?.project?.files) ? json.project.files : [];
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return files.map((f) => {
    const by = [f["uploaded-by-user-first-name"], f["uploaded-by-user-last-name"]].filter(Boolean).join(" ");
    return {
      id: num(f.id),
      name: String(f.originalName ?? f.name ?? `file-${f.id}`),
      size: num(f.size),
      version: num(f.version) || 1,
      uploadedAt: f["uploaded-date"] ?? null,
      uploadedBy: by || null,
      description: f.description ?? "",
    };
  });
}

const MAX_REDIRECTS = 5;

/**
 * The bytes of one task file. The site's download route redirects to a presigned storage URL:
 * redirects are followed by hand so the `tw-auth` cookie goes only to the Teamwork site, never
 * to the storage host.
 */
export async function downloadTaskFile(file: Pick<TeamworkAttachment, "id" | "version" | "name">): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  let response = await teamworkFetch(`/?action=viewFile&fileId=${file.id}&v=${file.version}`, { redirect: "manual" });
  const site = new URL(teamworkBase()).origin;
  for (let hop = 0; response.status >= 300 && response.status < 400; hop++) {
    const location = response.headers.get("location");
    await response.arrayBuffer().catch(() => undefined);
    if (!location || hop >= MAX_REDIRECTS) {
      throw new CliError(`Downloading ${file.name} (file ${file.id}): ${location ? "too many redirects" : "a redirect without a location"}.`, {
        code: "TW_DOWNLOAD_FAILED",
        details: { fileId: file.id, status: response.status },
      });
    }
    const next = new URL(location, site);
    response = next.origin === site
      ? await teamworkFetch(next.toString(), { redirect: "manual" })
      : await httpRequest(next.toString(), { method: "GET", redirect: "manual" });
  }
  if (!response.ok) throw await teamworkError(response, `Failed to download ${file.name} (file ${file.id})`);
  return { bytes: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get("content-type") };
}

// ── Search ───────────────────────────────────────────────────────────────────

interface TaskSearchOptions {
  projectId?: number;
  limit?: number;
  includeCompleted?: boolean;
}

export async function searchTasks(query: string, opts: TaskSearchOptions = {}): Promise<TeamworkTaskSearchResult[]> {
  const params = new URLSearchParams({
    searchTerm: query,
    include: "tasklists,projects",
    pageSize: String(opts.limit ?? 25),
  });
  if (opts.projectId) params.set("projectIds", String(opts.projectId));
  if (opts.includeCompleted) params.set("includeCompletedTasks", "true");

  const path = `/projects/api/v3/tasks.json?${params}`;
  const response = await teamworkFetch(path);

  if (!response.ok) throw await teamworkError(response, "Teamwork search failed");

  const json = await response.json() as any;
  const tasks = json.tasks ?? [];
  const included = json.included ?? {};

  return tasks.map((t: any): TeamworkTaskSearchResult => {
    const tasklist = included.tasklists?.[t.tasklistId];
    const projectName = tasklist?.projectId
      ? included.projects?.[tasklist.projectId]?.name ?? null
      : null;
    return {
      id: t.id,
      name: t.name ?? "Unknown",
      status: t.status ?? "",
      progress: t.progress ?? 0,
      projectName,
      tasklistName: tasklist?.name ?? null,
      url: teamworkTaskUrl(t.id),
    };
  });
}

// ── Posting a comment (WRITE) ─────────────────────────────────────────────────
// Callers MUST confirm the exact body with the user before invoking this (see
// commands/add-comment).

interface AddCommentOptions {
  contentType?: "TEXT" | "HTML";
}

export async function addComment(taskId: number, body: string, opts: AddCommentOptions = {}): Promise<AddCommentResult> {
  const path = `/projects/api/v3/tasks/${taskId}/comments.json`;
  const payload = {
    comment: {
      body,
      contentType: opts.contentType ?? "TEXT",
    },
  };

  const response = await teamworkFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) throw await teamworkError(response, `Failed to post comment to task ${taskId}`);

  const json = await response.json() as any;
  const comment = json.comment ?? {};
  return { id: comment.id ?? 0, taskId };
}
