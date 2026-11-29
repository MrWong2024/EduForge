import { FeedbackResponseDto } from './feedback-response.dto';
import { SubmissionDetailResponseDto } from './submission-detail-response.dto';

export class SubmissionWithFeedbackResponseDto {
  detail!: SubmissionDetailResponseDto;
  feedback!: FeedbackResponseDto[];
}
