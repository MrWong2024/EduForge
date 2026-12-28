import {
  toListFeedbackResponse,
  toSubmissionDetailResponse,
  type ListFeedbackResponse,
  type SubmissionDetailResponse,
  type UpdateSubmissionRequest,
} from "../api/types-student";
import { BrowserFetchJsonError } from "../api/browser-client";
import { readPageAccountId } from "../api/page-account";
import { hasRole, isRoleAwareMe } from "../auth/role-home";
import type { UserRole } from "../routes/paths";
import { hasCompleteAiReview } from "./submission-ai-operations";
import { isNextRecordVersion } from "../api/record-version";
import { sameSubmission } from "./text-submission";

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
    !("feedback" in payload)
  ) {
    throw new Error("Incomplete submission and feedback");
  }

  const detail = toSubmissionDetailResponse(payload.detail);
  const feedback = toListFeedbackResponse(payload.feedback, expectedId);
  if (detail.id !== expectedId || !hasCompleteAiReview(detail)) {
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
  if (viewer.role === "STUDENT" && result.detail.studentId !== viewer.id)
    throw new BrowserFetchJsonError(403, null);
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
  if (
    result.id !== submissionId.toLowerCase() ||
    !hasCompleteAiReview(result)
  ) {
    throw new Error("Incomplete detail");
  }
  await confirmSubmissionReviewViewer(viewer, readJson, signal);
  if (viewer.role === "STUDENT" && result.studentId !== viewer.id)
    throw new BrowserFetchJsonError(403, null);
  return result;
}

export function readSubmissionEditReceipt(
  payload: unknown,
  baseline: SubmissionDetailResponse,
  request: UpdateSubmissionRequest,
): SubmissionDetailResponse | null {
  try {
    const detail = toSubmissionDetailResponse(payload);
    if (
      sameSubmission(baseline, detail) &&
      hasCompleteAiReview(detail) &&
      isNextRecordVersion(baseline.version, detail.version) &&
      isNextRecordVersion(baseline.contentRevision, detail.contentRevision) &&
      detail.classroomTaskVersion >= baseline.classroomTaskVersion &&
      detail.content.codeText === request.content.codeText &&
      detail.content.language === request.content.language &&
      detail.content.submissionNote === request.content.submissionNote &&
      detail.attemptNo === baseline.attemptNo &&
      detail.submittedAt === baseline.submittedAt &&
      detail.isLate === baseline.isLate &&
      detail.lateBySeconds === baseline.lateBySeconds &&
      detail.meta?.aiUsageDeclaration === baseline.meta?.aiUsageDeclaration &&
      detail.lastEditedAt !== null && detail.lastEditIsLate !== null
    ) {
      return detail;
    }
  } catch {
    return null;
  }
  return null;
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
  const me = await readJson("users/me", { cache: "no-store", signal });
  const accountId = typeof me === "object" && me !== null && "id" in me
    ? readPageAccountId(me.id)
    : null;
  if (!accountId) throw new SubmissionViewerUnavailableError();
  if (accountId !== viewer.id) throw new BrowserFetchJsonError(403, null);
  if (!isRoleAwareMe(me)) throw new SubmissionViewerUnavailableError();
  if (!hasRole(me, viewer.role)) throw new BrowserFetchJsonError(403, null);
}
