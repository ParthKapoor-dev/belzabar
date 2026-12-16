export interface TeamworkSession {
  twAuth: string;
}

export interface TeamworkTaskAssignee {
  id: number;
  firstName: string;
  lastName: string;
  email: string;
}

export interface TeamworkTag {
  id: number;
  name: string;
  color: string;
}

export interface TeamworkSubtask {
  id: number;
  name: string;
  status: string;
  priority: string | null;
  progress: number;
  dueDate: string | null;
  assigneeCount: number;
}

export interface TeamworkTask {
  id: number;
  name: string;
  description: string;
  status: string;
  priority: string | null;
  dueDate: string | null;
  startDate: string | null;
  createdAt: string;
  updatedAt: string;
  progress: number;
  estimateMinutes: number;
  parentTaskId: number | null;
  parentTaskName: string | null;
  tasklistName: string | null;
  projectName: string | null;
  assignees: TeamworkTaskAssignee[];
  tags: TeamworkTag[];
  workflowStage: string | null;
  commentStats: { total: number; read: number } | null;
  loggedMinutes: number;
  subtasks: TeamworkSubtask[];
}

export interface TeamworkComment {
  id: number;
  body: string;
  htmlBody: string;
  postedByUserId: number;
  postedByName: string;
  postedDateTime: string;
  fileCount: number;
}

export interface TeamworkTaskSearchResult {
  id: number;
  name: string;
  status: string;
  progress: number;
  projectName: string | null;
  tasklistName: string | null;
  url: string;
}

export interface AddCommentResult {
  id: number;
  taskId: number;
}

/** A file attached to a task (v1 `/tasks/{id}/files.json`; v3 has no task files route). */
export interface TeamworkAttachment {
  id: number;
  name: string;
  /** Bytes. */
  size: number;
  /** Version number, used by the download route. */
  version: number;
  uploadedAt: string | null;
  uploadedBy: string | null;
  description: string;
}
