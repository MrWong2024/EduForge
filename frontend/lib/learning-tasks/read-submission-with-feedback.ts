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

type ReadSubmissionJson = (
  path: string,
  options: { cache: "no-store"; signal?: AbortSignal },
) => Promise<unknown>;

export type SubmissionWithFeedback = {
  detail: SubmissionDetailResponse;
  feedback: ListFeedbackResponse;
};

export type SubmissionViewer = { id: string; role: UserRole };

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
  const me = (await readJson("users/me", { cache: "no-store", signal })) as
    | (RoleAwareMe & { id?: unknown })
    | null;
  const accountId = readPageAccountId(me?.id);
  if (!me || !accountId) throw new Error("Unconfirmed submission viewer");
  if (accountId !== viewer.id || !hasRole(me, viewer.role)) {
    throw new BrowserFetchJsonError(403, null);
  }
  return result;
}
