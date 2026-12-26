import { AiReviewSummary } from '../ai-feedback/lib/ai-review-summary';
import { AiFeedbackStatus } from '../ai-feedback/interfaces/ai-feedback-status.enum';
import { SubmissionEditing } from './submission-response.dto';

export class SubmissionDetailResponseDto {
  id!: string;
  version!: number;
  classroomTaskVersion!: number;
  taskId!: string;
  classroomTaskId!: string;
  studentId!: string;
  studentName!: string | null;
  taskTitle!: string;
  language!: string;
  content!: {
    language: string;
    codeText: string;
    submissionNote: string;
  };
  meta?: { aiUsageDeclaration?: string };
  submittedAt!: Date;
  attemptNo!: number;
  contentRevision!: number;
  lastEditedAt!: Date | null;
  lastEditIsLate!: boolean | null;
  reviewStartedAt!: Date | null;
  editing!: SubmissionEditing;
  isLate!: boolean;
  lateBySeconds!: number;
  aiFeedbackStatus!: AiFeedbackStatus;
  aiReview!: AiReviewSummary;
}
