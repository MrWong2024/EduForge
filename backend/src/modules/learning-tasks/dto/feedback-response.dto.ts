import { FeedbackSeverity, FeedbackSource } from '../schemas/feedback.schema';

type FeedbackResponseFields = {
  id: string;
  submissionId: string;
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
    | { source: FeedbackSource.Teacher; createdBy: string; version: number }
    | { source: FeedbackSource.AI; createdBy?: string }
  );
