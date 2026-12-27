import {
  type CourseDetailResponse,
  type UpdateCourseRequest,
  toCourseUpdateResponse,
} from "@/lib/api/types-teacher";
import { isSameObjectId } from "@/lib/api/object-id";
import { isNextRecordVersion } from "@/lib/api/record-version";
import { versionedEdit } from "./teacher-record-edit";
import { toSingleLineInputValue } from "./form-text-values";
import {
  normalizeTaskCourseLabel,
  TASK_COURSE_LABEL_UNCLASSIFIED,
} from "@/lib/learning-tasks/course-labels";

export type CourseEditFields = {
  code: string;
  name: string;
  term: string;
  courseLabel: string;
};

const toEditCourseLabel = (value: string | undefined) => {
  const label = normalizeTaskCourseLabel(value);
  return label && label !== TASK_COURSE_LABEL_UNCLASSIFIED ? label : "";
};

export function toCourseEditFields(
  course: Pick<CourseDetailResponse, keyof CourseEditFields>,
): CourseEditFields {
  return {
    code: course.code ?? "",
    name: course.name,
    term: course.term,
    courseLabel: toEditCourseLabel(course.courseLabel),
  };
}

export function buildCourseEditPatch(
  baseline: CourseEditFields,
  draft: CourseEditFields,
): Pick<UpdateCourseRequest, keyof CourseEditFields> | null {
  const code = draft.code.trim();
  const { name, term } = draft;
  if (!code || !name.trim() || !term.trim()) {
    return null;
  }

  const courseLabel = toEditCourseLabel(draft.courseLabel);
  const patch: Pick<UpdateCourseRequest, keyof CourseEditFields> = {};
  if (
    toSingleLineInputValue(draft.code).trim() !==
    toSingleLineInputValue(baseline.code).trim()
  ) {
    patch.code = code;
  }
  if (toSingleLineInputValue(name) !== toSingleLineInputValue(baseline.name)) {
    patch.name = name;
  }
  if (toSingleLineInputValue(term) !== toSingleLineInputValue(baseline.term)) {
    patch.term = term;
  }
  if (courseLabel !== toEditCourseLabel(baseline.courseLabel))
    patch.courseLabel = courseLabel;
  return patch;
}

export function courseEditRequest(baseline: CourseDetailResponse, draft: CourseEditFields) {
  return versionedEdit(baseline.version, buildCourseEditPatch(toCourseEditFields(baseline), draft));
}

export function acceptCourseEdit(
  payload: unknown,
  baseline: CourseDetailResponse,
  request: UpdateCourseRequest,
) {
  const saved = toCourseUpdateResponse(payload, baseline.id);
  const label = request.courseLabel === undefined ? baseline.courseLabel : request.courseLabel || undefined;
  if (
    saved.status !== "ACTIVE" ||
    !isSameObjectId(saved.createdBy, baseline.createdBy) ||
    !isNextRecordVersion(baseline.version, saved.version) ||
    saved.code !== (request.code ?? baseline.code) ||
    saved.name !== (request.name ?? baseline.name) ||
    saved.term !== (request.term ?? baseline.term) ||
    saved.courseLabel !== label
  ) {
    throw new Error("Unconfirmed course edit");
  }
  return saved;
}
