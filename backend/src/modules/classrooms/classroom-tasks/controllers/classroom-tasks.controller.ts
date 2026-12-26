import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ClassroomTasksService } from '../services/classroom-tasks.service';
import { RolesGuard } from '../../../../common/guards/roles.guard';
import { Roles } from '../../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import { ExpectedVersionQueryDto } from '../../../../common/dto/expected-version.dto';
import { CreateClassroomTaskDto } from '../dto/create-classroom-task.dto';
import { QueryClassroomTaskDto } from '../dto/query-classroom-task.dto';
import { QueryAiMetricsDto } from '../dto/query-ai-metrics.dto';
import { QueryMyTaskDetailDto } from '../dto/query-my-task-detail.dto';
import { QueryLearningTrajectoryDto } from '../dto/query-learning-trajectory.dto';
import { QueryClassReviewPackDto } from '../dto/query-class-review-pack.dto';
import { QueryClassroomTaskSubmissionsDto } from '../dto/query-classroom-task-submissions.dto';
import { QueryPublishableTaskTemplateDto } from '../dto/query-publishable-task-template.dto';
import { UpdateClassroomTaskDto } from '../dto/update-classroom-task.dto';
import { UpdateClassroomTaskStatusDto } from '../dto/update-classroom-task-status.dto';
import { CreateSubmissionDto } from '../../../learning-tasks/dto/create-submission.dto';
import { AiMetricsService } from '../services/ai-metrics.service';
import { ClassReviewPackService } from '../services/class-review-pack.service';
import {
  MEMBER_OR_OWNER_ROLES,
  STUDENT_ROLES,
  TEACHER_ROLES,
} from '../../../users/schemas/user-roles.constants';

@Controller('classrooms')
export class ClassroomTasksController {
  constructor(
    private readonly classroomTasksService: ClassroomTasksService,
    private readonly aiMetricsService: AiMetricsService,
    private readonly classReviewPackService: ClassReviewPackService,
  ) {}

  @UseGuards(RolesGuard)
  @Roles(...TEACHER_ROLES)
  @Post(':id/tasks')
  createClassroomTask(
    @Param('id') classroomId: string,
    @Body() dto: CreateClassroomTaskDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.classroomTasksService.createClassroomTask(
      classroomId,
      dto,
      user.id,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...TEACHER_ROLES)
  @Get(':id/publishable-task-templates')
  listPublishableTaskTemplates(
    @Param('id') classroomId: string,
    @Query() query: QueryPublishableTaskTemplateDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.classroomTasksService.listPublishableTaskTemplates(
      classroomId,
      query,
      user.id,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...MEMBER_OR_OWNER_ROLES)
  @Get(':id/tasks')
  listClassroomTasks(
    @Param('id') classroomId: string,
    @Query() query: QueryClassroomTaskDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.classroomTasksService.listClassroomTasks(
      classroomId,
      query,
      user.id,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...MEMBER_OR_OWNER_ROLES)
  @Get(':id/tasks/:classroomTaskId')
  getClassroomTask(
    @Param('id') classroomId: string,
    @Param('classroomTaskId') classroomTaskId: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.classroomTasksService.getClassroomTask(
      classroomId,
      classroomTaskId,
      user.id,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...STUDENT_ROLES)
  @Post(':classroomId/tasks/:classroomTaskId/submissions')
  createClassroomTaskSubmission(
    @Param('classroomId') classroomId: string,
    @Param('classroomTaskId') classroomTaskId: string,
    @Body() dto: CreateSubmissionDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.classroomTasksService.createClassroomTaskSubmission(
      classroomId,
      classroomTaskId,
      dto,
      user.id,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...TEACHER_ROLES)
  @Delete(':classroomId/tasks/:classroomTaskId')
  deleteClassroomTask(
    @Param('classroomId') classroomId: string,
    @Param('classroomTaskId') classroomTaskId: string,
    @Query() query: ExpectedVersionQueryDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.classroomTasksService.deleteClassroomTask(
      classroomId,
      classroomTaskId,
      user.id,
      query.expectedVersion,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...TEACHER_ROLES)
  @Patch(':classroomId/tasks/:classroomTaskId')
  updateClassroomTask(
    @Param('classroomId') classroomId: string,
    @Param('classroomTaskId') classroomTaskId: string,
    @Body() dto: UpdateClassroomTaskDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.classroomTasksService.updateClassroomTask(
      classroomId,
      classroomTaskId,
      dto,
      user.id,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...TEACHER_ROLES)
  @Patch(':classroomId/tasks/:classroomTaskId/status')
  updateClassroomTaskStatus(
    @Param('classroomId') classroomId: string,
    @Param('classroomTaskId') classroomTaskId: string,
    @Body() dto: UpdateClassroomTaskStatusDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.classroomTasksService.updateClassroomTaskStatus(
      classroomId,
      classroomTaskId,
      dto,
      user.id,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...TEACHER_ROLES)
  @Get(':classroomId/tasks/:classroomTaskId/submissions')
  listClassroomTaskSubmissions(
    @Param('classroomId') classroomId: string,
    @Param('classroomTaskId') classroomTaskId: string,
    @Query() query: QueryClassroomTaskSubmissionsDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.classroomTasksService.listClassroomTaskSubmissions(
      classroomId,
      classroomTaskId,
      query,
      user.id,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...STUDENT_ROLES)
  @Get(':classroomId/tasks/:classroomTaskId/my-task-detail')
  getMyTaskDetail(
    @Param('classroomId') classroomId: string,
    @Param('classroomTaskId') classroomTaskId: string,
    @Query() query: QueryMyTaskDetailDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.classroomTasksService.getMyTaskDetail(
      classroomId,
      classroomTaskId,
      query,
      user.id,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...TEACHER_ROLES)
  @Get(':classroomId/tasks/:classroomTaskId/review-pack')
  getReviewPack(
    @Param('classroomId') classroomId: string,
    @Param('classroomTaskId') classroomTaskId: string,
    @Query() query: QueryClassReviewPackDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.classReviewPackService.getReviewPack(
      classroomId,
      classroomTaskId,
      query,
      user.id,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...TEACHER_ROLES)
  @Get(':classroomId/tasks/:classroomTaskId/learning-trajectory')
  getLearningTrajectory(
    @Param('classroomId') classroomId: string,
    @Param('classroomTaskId') classroomTaskId: string,
    @Query() query: QueryLearningTrajectoryDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.classroomTasksService.getLearningTrajectory(
      classroomId,
      classroomTaskId,
      query,
      user.id,
    );
  }

  @UseGuards(RolesGuard)
  @Roles(...TEACHER_ROLES)
  @Get(':classroomId/tasks/:classroomTaskId/ai-metrics')
  getAiMetrics(
    @Param('classroomId') classroomId: string,
    @Param('classroomTaskId') classroomTaskId: string,
    @Query() query: QueryAiMetricsDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.aiMetricsService.getAiMetrics(
      classroomId,
      classroomTaskId,
      query.window,
      query.includeTags,
      user.id,
    );
  }
}
