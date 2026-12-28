import { BrowserFetchJsonError, type PageFetch } from "../api/browser-client";
import { requireRecordVersion } from "../api/record-version";
import {
  toRequestAiFeedbackResponse,
  type RequestAiFeedbackResponse,
  type SubmissionDetailResponse,
} from "../api/types-student";
import { getCommonErrorSummary } from "../ui/status";
import {
  normalizeAiStatus,
  type AiReview,
  type AiStatus,
} from "./ai-review";
import { canAcceptSubmissionDetail, isValidContentRevision } from "./text-submission";

type Operation = {
  sequence: number;
  kind: "request" | "read";
  explicit: boolean;
  expectedRevision: number | undefined;
};
type Snapshot = {
  status: AiStatus | undefined;
  review: AiReview | undefined;
  contentRevision: number | undefined;
};
export type SubmissionAiReadResult = boolean | null;

export async function requestSubmissionAiFeedback(
  fetchJson: PageFetch,
  submissionId: string,
  expectedRevision: number,
  signal: AbortSignal,
  registerRecovery: (resume: () => boolean) => void,
): Promise<RequestAiFeedbackResponse | undefined> {
  const payload = await fetchJson<unknown>(
    `learning-tasks/submissions/${encodeURIComponent(submissionId)}/ai-feedback/request`,
    {
      method: "POST",
      expectedStatus: 200,
      signal,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ expectedRevision: requireRecordVersion(expectedRevision) }),
    },
    () => registerRecovery,
  );
  const receipt = toRequestAiFeedbackResponse(payload);
  return receipt?.submissionId === submissionId ? receipt : undefined;
}

export function getAiRequestError(error: unknown): string {
  if (!(error instanceof BrowserFetchJsonError) || error.status >= 500) {
    return "申请结果尚未确认，请显式刷新详情核对，避免重复申请。";
  }
  if (error.status === 409) {
    const data = error.data;
    if (data && typeof data === "object" && "code" in data && data.code === "SUBMISSION_REVISION_CONFLICT") {
      return "作品内容已变化，请刷新详情核对最新作品，确认已查看后再申请。";
    }
    return "当前状态不允许申请 AI 辅助反馈，请刷新详情核对申请资格。";
  }
  return getCommonErrorSummary(error.status, "申请 AI 辅助反馈") + "请刷新详情核对当前资格。";
}

// This guard belongs to one mounted submission. It orders local operations
// and page refreshes against one another, not backend Job transitions.
export class SubmissionAiOperations {
  private sequence = 0;
  private active: Operation | null = null;
  private confirmedJob = false;
  private needsConfirmation = false;
  private accepted: Snapshot;
  private displayedRevision: number | undefined;
  private pageRecovery: { sequence: number; isCurrent?: () => boolean } | null = null;

  constructor(
    readonly submissionId: string,
    status?: string,
    review?: AiReview,
    contentRevision?: number,
    private latest?: SubmissionDetailResponse,
  ) {
    this.displayedRevision = contentRevision;
    this.accepted = {
      status: normalizeAiStatus(status),
      review,
      contentRevision: this.displayedRevision,
    };
  }
  get view() {
    const eligible = this.active === null && !this.confirmedJob && !this.needsConfirmation &&
      isValidContentRevision(this.accepted.contentRevision) &&
      this.accepted.status === "NOT_REQUESTED" && this.accepted.review?.canRequest === true;
    return {
      ...this.accepted,
      busy: this.active?.kind ?? null,
      confirmedJob: this.confirmedJob,
      needsConfirmation: this.needsConfirmation,
      displayedRevision: this.displayedRevision,
      canRequest: eligible && this.accepted.contentRevision === this.displayedRevision,
      canConfirmRevision: eligible && this.accepted.contentRevision !== this.displayedRevision,
    };
  }
  planRequest(contentRevision: number | undefined, hasUnsavedChanges: boolean) {
    if (
      contentRevision === undefined ||
      this.displayedRevision !== contentRevision ||
      !this.view.canRequest
    ) {
      return null;
    }
    return {
      expectedRevision: contentRevision,
      needsDraftConfirmation: hasUnsavedChanges,
    };
  }
  beginRequest(): Operation | null {
    if (!this.view.canRequest) return null;
    return this.start("request", false);
  }
  beginRead(explicit: boolean): Operation | null {
    if (this.active || (this.needsConfirmation && !explicit)) return null;
    return this.start("read", explicit);
  }
  capturePageRecovery(): number | null {
    return this.active ? null : this.sequence;
  }
  beginPageRecovery(isCurrent?: () => boolean): void {
    const sequence = this.capturePageRecovery();
    if (sequence !== null && !this.pageRecovery) {
      this.pageRecovery = { sequence, isCurrent };
    }
  }
  finishPageRecovery(
    detail: SubmissionDetailResponse | null,
  ): SubmissionAiReadResult {
    const recovery = this.pageRecovery;
    this.pageRecovery = null;
    if (!detail || !recovery || recovery.isCurrent?.() === false) return null;
    return this.acceptPageRecovery(recovery.sequence, detail);
  }
  isPageReadCurrent(checkpoint: number | null): boolean {
    return checkpoint === this.sequence && this.active === null;
  }
  acceptPageRecovery(
    checkpoint: number | null,
    detail: SubmissionDetailResponse,
  ): SubmissionAiReadResult {
    if (!this.isPageReadCurrent(checkpoint)) {
      return null;
    }
    ++this.sequence;
    if (this.acceptDetail(detail)) return true;

    // A current but rejected read cannot leave the previous eligibility in
    // place. A subsequent explicit detail read must check the outcome.
    this.accepted = { ...this.accepted, review: undefined };
    this.needsConfirmation = true;
    return false;
  }
  private start(kind: Operation["kind"], explicit: boolean): Operation {
    this.active = {
      sequence: ++this.sequence,
      kind,
      explicit,
      expectedRevision: this.displayedRevision,
    };
    return this.active;
  }
  private matches(operation: Operation, kind: Operation["kind"]): boolean {
    return (
      operation.sequence === this.active?.sequence &&
      operation.kind === kind &&
      this.active.kind === kind
    );
  }
  finishRequest(
    operation: Operation,
    result?: RequestAiFeedbackResponse,
  ): boolean | null {
    if (!this.matches(operation, "request")) return null;
    this.active = null;
    if (!result || result.submissionId !== this.submissionId) {
      this.needsConfirmation = true;
      return false;
    }
    this.confirmedJob = true;
    // POST is not a full summary: do not reuse pre-request usage/eligibility.
    this.accepted = {
      status: result.status,
      review: undefined,
      contentRevision: operation.expectedRevision,
    };
    return true;
  }
  finishRead(
    operation: Operation,
    detail?: SubmissionDetailResponse,
    resume?: () => boolean,
  ): SubmissionAiReadResult {
    if (!this.matches(operation, "read")) return null;
    this.active = null;
    if (!detail || !this.acceptDetail(detail)) {
      this.needsConfirmation = true;
      return false;
    }
    if (operation.explicit) {
      // A valid snapshot alone cannot release a suspended page write.
      this.needsConfirmation = resume !== undefined && !resume();
    }
    return true;
  }
  acceptEditorDetail(detail: SubmissionDetailResponse): boolean {
    if (this.active || !this.acceptDetail(detail)) return false;
    ++this.sequence;
    return true;
  }
  private acceptDetail(detail: SubmissionDetailResponse): boolean {
    if (this.latest && !canAcceptSubmissionDetail(this.latest, detail)) return false;
    if (
      this.accepted.contentRevision !== undefined &&
      detail.contentRevision < this.accepted.contentRevision
    ) {
      return false;
    }
    if (
      this.confirmedJob &&
      (detail.aiFeedbackStatus === "NOT_REQUESTED" ||
        detail.aiReview?.canRequest === true)
    ) {
      return false;
    }
    this.latest = detail;
    this.accepted = {
      status: normalizeAiStatus(detail.aiFeedbackStatus),
      review: detail.aiReview,
      contentRevision: detail.contentRevision,
    };
    return true;
  }
  confirmDisplayedRevision(contentRevision: unknown): boolean {
    if (
      !this.view.canConfirmRevision ||
      !isValidContentRevision(contentRevision) ||
      this.accepted.contentRevision !== contentRevision
    )
      return false;
    this.displayedRevision = contentRevision;
    return true;
  }
  cancelPending(): void {
    if (this.active?.kind === "request") this.needsConfirmation = true;
    ++this.sequence;
    this.active = null;
  }
}

export function hasCompleteAiReview(detail: SubmissionDetailResponse): boolean {
  return (
    normalizeAiStatus(detail.aiFeedbackStatus) !== undefined &&
    detail.aiReview !== undefined
  );
}
