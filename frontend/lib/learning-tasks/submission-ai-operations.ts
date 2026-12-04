import type {
  RequestAiFeedbackResponse,
  SubmissionDetailResponse,
} from "../api/types-student";
import {
  normalizeAiStatus,
  toAiReview,
  type AiReview,
  type AiStatus,
} from "./ai-review";
import { isValidContentRevision } from "./text-submission";

type Operation = {
  submissionId: string;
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
export type SubmissionAiReadResult = boolean | "attemptMismatch" | null;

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
  ) {
    this.displayedRevision = contentRevision;
    this.accepted = {
      status: normalizeAiStatus(status),
      review,
      contentRevision: this.displayedRevision,
    };
  }
  get view() {
    return {
      ...this.accepted,
      busy: this.active?.kind ?? null,
      confirmedJob: this.confirmedJob,
      needsConfirmation: this.needsConfirmation,
      displayedRevision: this.displayedRevision,
      canRequest:
        this.active === null &&
        !this.confirmedJob &&
        !this.needsConfirmation &&
        isValidContentRevision(this.displayedRevision) &&
        this.accepted.contentRevision === this.displayedRevision &&
        this.accepted.review?.canRequest === true,
    };
  }
  planRequest(contentRevision: unknown, hasUnsavedChanges: boolean) {
    if (
      !isValidContentRevision(contentRevision) ||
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
    expectedAttemptNo?: number,
  ): SubmissionAiReadResult {
    const recovery = this.pageRecovery;
    this.pageRecovery = null;
    if (!detail || !recovery || recovery.isCurrent?.() === false) return null;
    return this.acceptPageRecovery(recovery.sequence, detail, expectedAttemptNo);
  }
  isPageReadCurrent(checkpoint: number | null): boolean {
    return checkpoint === this.sequence && this.active === null;
  }
  acceptPageRecovery(
    checkpoint: number | null,
    detail: SubmissionDetailResponse,
    expectedAttemptNo?: number,
  ): SubmissionAiReadResult {
    if (!this.isPageReadCurrent(checkpoint)) {
      return null;
    }
    ++this.sequence;
    const accepted = this.acceptDetail(detail, expectedAttemptNo);
    if (accepted === true) return true;

    // A current but incomplete read cannot leave the previous eligibility in
    // place. A subsequent explicit detail read must check the outcome.
    if (accepted === false) {
      this.accepted = { ...this.accepted, review: undefined };
    }
    this.needsConfirmation = true;
    return accepted;
  }
  private start(kind: Operation["kind"], explicit: boolean): Operation {
    this.active = {
      submissionId: this.submissionId,
      sequence: ++this.sequence,
      kind,
      explicit,
      expectedRevision: this.displayedRevision,
    };
    return this.active;
  }
  private matches(operation: Operation, kind: Operation["kind"]): boolean {
    return (
      operation.submissionId === this.submissionId &&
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
    const status =
      normalizeAiStatus(result?.aiFeedbackStatus) ??
      normalizeAiStatus(result?.status);
    if (
      !result ||
      result.submissionId !== this.submissionId ||
      !result.jobId ||
      !status
    ) {
      this.needsConfirmation = true;
      return false;
    }
    this.confirmedJob = true;
    // POST is not a full summary: do not reuse pre-request usage/eligibility.
    this.accepted = {
      status,
      review: undefined,
      contentRevision: operation.expectedRevision,
    };
    return true;
  }
  finishRead(
    operation: Operation,
    detail?: SubmissionDetailResponse,
    expectedAttemptNo?: number,
  ): SubmissionAiReadResult {
    if (!this.matches(operation, "read")) return null;
    this.active = null;
    const accepted = detail
      ? this.acceptDetail(detail, expectedAttemptNo)
      : false;
    if (accepted !== true) {
      this.needsConfirmation = true;
      return accepted;
    }
    if (operation.explicit) {
      this.needsConfirmation = false;
    }
    return true;
  }
  private acceptDetail(
    detail: SubmissionDetailResponse,
    expectedAttemptNo?: number,
  ): boolean | "attemptMismatch" {
    if (
      detail.id !== this.submissionId ||
      !hasCompleteAiReview(detail) ||
      (this.accepted.contentRevision !== undefined &&
        detail.contentRevision < this.accepted.contentRevision)
    ) {
      return false;
    }
    if (expectedAttemptNo !== undefined && detail.attemptNo !== expectedAttemptNo) {
      return "attemptMismatch";
    }
    if (
      this.confirmedJob &&
      (detail.aiFeedbackStatus === "NOT_REQUESTED" ||
        detail.aiReview?.canRequest === true)
    ) {
      return false;
    }
    this.accepted = {
      status: normalizeAiStatus(detail.aiFeedbackStatus),
      review: detail.aiReview,
      contentRevision: detail.contentRevision,
    };
    return true;
  }
  confirmDisplayedRevision(contentRevision: unknown): boolean {
    if (
      this.active ||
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
    detail.aiReview !== undefined &&
    toAiReview(detail.raw.aiReview) !== undefined
  );
}
