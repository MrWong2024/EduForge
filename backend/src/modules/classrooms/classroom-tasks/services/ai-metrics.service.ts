import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { type Connection, Model, PipelineStage, Types } from 'mongoose';
import {
  persistedDateIsValidExpression,
  requireValidPersistedDateAggregate,
} from '../../../../common/persistence/persisted-date';
import {
  CLASSROOM_TASK_TRANSACTION_CONNECTION,
  runClassroomReadSnapshot,
} from '../../../../lib/classroom-task-transaction';
import { Classroom } from '../../schemas/classroom.schema';
import { ClassroomTask } from '../schemas/classroom-task.schema';
import {
  Feedback,
  FeedbackSource,
} from '../../../learning-tasks/schemas/feedback.schema';
import { AiFeedbackMetricsAggregator } from './ai-feedback-metrics-aggregator.service';
import {
  AiMetricsWindow,
  AI_METRICS_WINDOWS,
} from '../dto/query-ai-metrics.dto';

type FeedbackSummaryAgg = {
  _id: null;
  totalItems: number;
  submissionsCount: number;
  hasInvalidCreatedAt: boolean;
};

type FeedbackAggregationResult = {
  summary: FeedbackSummaryAgg[];
  topTags?: Array<{ tag: string; count: number }>;
};

@Injectable()
export class AiMetricsService {
  private static readonly DEFAULT_WINDOW: AiMetricsWindow = '24h';
  private static readonly TOP_TAGS_LIMIT = 5;
  private static readonly WINDOW_MS_MAP: Record<AiMetricsWindow, number> = {
    '1h': 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
  };

  constructor(
    @InjectModel(Classroom.name)
    private readonly classroomModel: Model<Classroom>,
    @InjectModel(ClassroomTask.name)
    private readonly classroomTaskModel: Model<ClassroomTask>,
    @InjectModel(Feedback.name)
    private readonly feedbackModel: Model<Feedback>,
    private readonly aiFeedbackMetricsAggregator: AiFeedbackMetricsAggregator,
    @InjectConnection(CLASSROOM_TASK_TRANSACTION_CONNECTION)
    private readonly transactionConnection: Connection,
  ) {}

  async getAiMetrics(
    classroomId: string,
    classroomTaskId: string,
    window: AiMetricsWindow | undefined,
    includeTagsQuery: string | undefined,
    teacherId: string,
  ) {
    const classroomObjectId = this.parseObjectId(classroomId, 'classroomId');
    const classroomTaskObjectId = this.parseObjectId(
      classroomTaskId,
      'classroomTaskId',
    );
    const includeTags = this.parseIncludeTags(includeTagsQuery);
    const { window: resolvedWindow, lowerBound } = this.resolveWindow(window);

    const classroom = await this.classroomModel
      .findOne({
        _id: classroomObjectId,
        teacherId: new Types.ObjectId(teacherId),
      })
      .select('_id')
      .lean()
      .exec();
    if (!classroom) {
      throw new NotFoundException('Classroom not found');
    }

    const classroomTask = await this.classroomTaskModel
      .findOne({ _id: classroomTaskObjectId, classroomId: classroomObjectId })
      .select('_id')
      .lean()
      .exec();
    if (!classroomTask) {
      throw new NotFoundException('Classroom task not found');
    }

    const { jobs, avgAttempts, errors, feedbackAggregate } =
      await runClassroomReadSnapshot(
        this.transactionConnection,
        async (snapshot) => {
          const jobMetrics =
            await this.aiFeedbackMetricsAggregator.aggregateJobsByClassroomTaskIds(
              [classroomTaskObjectId],
              lowerBound,
              'updatedAt',
              snapshot,
              { includeAvgAttempts: true },
            );
          const [feedbackAggregate] = await snapshot
            .model(this.feedbackModel)
            .aggregate<FeedbackAggregationResult>(
              this.buildFeedbackPipeline(
                classroomTaskObjectId,
                lowerBound,
                includeTags,
              ),
              { session: snapshot.session, ...snapshot.readOptions() },
            )
            .exec();
          return { ...jobMetrics, feedbackAggregate };
        },
      );

    const feedbackSummary = feedbackAggregate?.summary[0];
    if (feedbackSummary) {
      requireValidPersistedDateAggregate(
        'Feedback.createdAt',
        feedbackSummary.hasInvalidCreatedAt,
      );
    }
    const totalItems = feedbackSummary?.totalItems ?? 0;
    const submissionsCount = feedbackSummary?.submissionsCount ?? 0;
    const avgItemsPerSubmission =
      submissionsCount > 0 ? totalItems / submissionsCount : 0;

    return {
      classroomId: classroomObjectId.toString(),
      classroomTaskId: classroomTaskObjectId.toString(),
      generatedAt: new Date().toISOString(),
      window: resolvedWindow,
      summary: {
        jobs,
        successRate: jobs.total > 0 ? jobs.succeeded / jobs.total : 0,
        avgAttempts,
        avgLatencyMs: null,
      },
      errors,
      feedback: {
        avgItemsPerSubmission,
        totalItems,
        topTags: feedbackAggregate?.topTags ?? [],
      },
    };
  }

  private buildFeedbackPipeline(
    classroomTaskId: Types.ObjectId,
    lowerBound: Date,
    includeTags: boolean,
  ): PipelineStage[] {
    const facet: PipelineStage.Facet['$facet'] = {
      summary: [
        {
          $group: {
            _id: '$submissionId',
            items: { $sum: 1 },
            hasInvalidCreatedAt: {
              $max: { $not: [persistedDateIsValidExpression('$createdAt')] },
            },
          },
        },
        {
          $group: {
            _id: null,
            totalItems: { $sum: '$items' },
            submissionsCount: { $sum: 1 },
            hasInvalidCreatedAt: { $max: '$hasInvalidCreatedAt' },
          },
        },
      ],
    };
    if (includeTags) {
      facet.topTags = [
        { $unwind: '$tags' },
        { $group: { _id: '$tags', count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
        { $limit: AiMetricsService.TOP_TAGS_LIMIT },
        { $project: { _id: 0, tag: '$_id', count: 1 } },
      ];
    }

    return [
      {
        $match: {
          source: FeedbackSource.AI,
          createdAt: { $gte: lowerBound },
        },
      },
      {
        $lookup: {
          from: 'submissions',
          localField: 'submissionId',
          foreignField: '_id',
          pipeline: [{ $match: { classroomTaskId } }, { $project: { _id: 1 } }],
          as: 'submission',
        },
      },
      { $match: { submission: { $ne: [] } } },
      { $facet: facet },
    ];
  }

  private parseObjectId(value: string, fieldName: string) {
    if (!Types.ObjectId.isValid(value)) {
      throw new BadRequestException(`${fieldName} must be a valid ObjectId`);
    }
    return new Types.ObjectId(value);
  }

  private parseIncludeTags(includeTagsQuery: string | undefined) {
    if (includeTagsQuery === undefined) {
      return true;
    }
    return includeTagsQuery.toLowerCase() === 'true';
  }

  private resolveWindow(window: AiMetricsWindow | undefined) {
    const resolved = AI_METRICS_WINDOWS.includes(window as AiMetricsWindow)
      ? (window as AiMetricsWindow)
      : AiMetricsService.DEFAULT_WINDOW;
    const lowerBound = new Date(
      Date.now() - AiMetricsService.WINDOW_MS_MAP[resolved],
    );
    return { window: resolved, lowerBound };
  }
}
