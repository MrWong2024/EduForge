import {
  toListFeedbackResponse,
  toSubmissionDetailResponse,
  type ListFeedbackResponse,
  type SubmissionDetailResponse,
} from "../api/types-student";
import { BrowserFetchJsonError } from "../api/browser-client";
import { readPageAccountId } from "../api/page-account";
import { hasRole, type RoleAwareMe } from "../auth/role-home";
import type { UserRole } from "../routes/paths";
import { hasCompleteAiReview } from "./submission-ai-operations";
import { isValidContentRevision } from "./text-submission";

export type ReadSubmissionJson = (
  path: string,
  options: { cache: "no-store"; signal?: AbortSignal },
) => Promise<unknown>;

export type SubmissionWithFeedback = {
  detail: SubmissionDetailResponse;
  feedback: ListFeedbackResponse;
};

export type SubmissionViewer = { id: string; role: UserRole };

export class SubmissionViewerUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Unconfirmed submission viewer", { cause });
  }
}

export async function readSubmissionWithFeedback(
  submissionId: string,
  readJson: ReadSubmissionJson,
  signal = AbortSignal.timeout(30_000),
): Promise<SubmissionWithFeedback> {
  const path = `learning-tasks/submissions/${encodeURIComponent(submissionId)}/with-feedback`;
  const expectedId = submissionId.toLowerCase();
  const payload = await readJson(path, { cache: "no-store", signal });
  if (
    !payload ||
    typeof payload !== "object" ||
    !("detail" in payload) ||
    !("feedback" in payload) ||
    !Array.isArray(payload.feedback)
  ) {
    throw new Error("Incomplete submission and feedback");
  }

  const detail = toSubmissionDetailResponse(payload.detail);
  const feedback = toListFeedbackResponse(payload.feedback);
  const { content, editing } = detail.raw;
  if (
    detail.id !== expectedId ||
    detail.contentRevision === undefined ||
    !content || typeof content !== "object" || Array.isArray(content) ||
    !editing ||
    typeof editing !== "object" ||
    !("canEdit" in editing) ||
    typeof editing.canEdit !== "boolean" ||
    !hasCompleteAiReview(detail) ||
    feedback.items.some((item) => !item.id || item.submissionId !== expectedId) ||
    (feedback.items.length > 0 && editing.canEdit)
  ) {
    throw new Error("Submission and feedback are inconsistent");
  }

  return { detail, feedback };
}

export async function readSubmissionForViewer(
  submissionId: string,
  viewer: SubmissionViewer,
  readJson: ReadSubmissionJson,
  signal = AbortSignal.timeout(30_000),
): Promise<SubmissionWithFeedback> {
  const result = await readSubmissionWithFeedback(submissionId, readJson, signal);
  await confirmSubmissionReviewViewer(viewer, readJson, signal);
  return result;
}

export async function readSubmissionDetailForViewer(
  submissionId: string,
  viewer: SubmissionViewer,
  readJson: ReadSubmissionJson,
  signal = AbortSignal.timeout(30_000),
): Promise<SubmissionDetailResponse> {
  const path = `learning-tasks/submissions/${encodeURIComponent(submissionId)}`;
  const result = toSubmissionDetailResponse(await readJson(path, { cache: "no-store", signal }));
  if (result.id !== submissionId.toLowerCase() || !isValidContentRevision(result.contentRevision)) {
    throw new Error("Incomplete detail");
  }
  await confirmSubmissionReviewViewer(viewer, readJson, signal);
  return result;
}

export async function confirmSubmissionReviewViewer(
  viewer: SubmissionViewer,
  readJson: ReadSubmissionJson,
  signal: AbortSignal,
): Promise<void> {
  try {
    await confirmSubmissionViewer(viewer, readJson, signal);
  } catch (error) {
    if (error instanceof SubmissionViewerUnavailableError || (
      error instanceof BrowserFetchJsonError && (error.status === 401 || error.status === 403)
    )) {
      throw error;
    }
    throw new SubmissionViewerUnavailableError(error);
  }
}

export async function confirmSubmissionViewer(
  viewer: SubmissionViewer,
  readJson: ReadSubmissionJson,
  signal: AbortSignal,
): Promise<void> {
  const me = (await readJson("users/me", { cache: "no-store", signal })) as
    | (RoleAwareMe & { id?: unknown })
    | null;
  const accountId = readPageAccountId(me?.id);
  if (!me || !accountId) throw new SubmissionViewerUnavailableError();
  if (accountId !== viewer.id) throw new BrowserFetchJsonError(403, null);
  if (hasRole(me, viewer.role)) return;

  const knownRole = typeof me.role === "string" && me.role.trim() !== "";
  const knownRoles = Array.isArray(me.roles) &&
    me.roles.every((role) => typeof role === "string" && role.trim() !== "");
  if (!knownRole && !knownRoles) throw new SubmissionViewerUnavailableError();
  throw new BrowserFetchJsonError(403, null);
}
