import { ClassroomStatus } from '../schemas/classroom.schema';
import { CourseStatus } from '../../courses/schemas/course.schema';
import type { EnrollmentStatus } from '../enrollments/schemas/enrollment.schema';

export class ClassroomCourseSummaryDto {
  id!: string;
  code?: string;
  name?: string;
  term?: string;
  courseLabel?: string;
  status!: CourseStatus;
}

export class ClassroomResponseDto {
  id!: string;
  version!: number;
  courseId!: string;
  course?: ClassroomCourseSummaryDto;
  name!: string;
  teacherId!: string;
  joinCode!: string;
  status!: ClassroomStatus;
  createdAt!: Date;
  updatedAt!: Date;
}

export class ClassroomMembershipResponseDto extends ClassroomResponseDto {
  enrollment!: {
    userId: string;
    status: EnrollmentStatus;
    version: number;
  };
}
