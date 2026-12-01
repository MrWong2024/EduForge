import {
  FeedbackSeverity,
  FeedbackSource,
  FeedbackType,
} from '../schemas/feedback.schema';

type FeedbackResponseFields = {
  id: string;
  submissionId: string;
  type: FeedbackType;
  severity: FeedbackSeverity;
  message: string;
  suggestion?: string;
  tags?: string[];
  scoreHint?: number;
  createdAt: Date;
  updatedAt: Date;
};

export type FeedbackResponseDto = FeedbackResponseFields &
  (
    | { source: FeedbackSource.Teacher; createdBy: string }
    | { source: FeedbackSource.AI; createdBy?: string }
  );
