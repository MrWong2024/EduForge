"use client";

import Link from "next/link";
import { useLayoutEffect, useMemo, useRef, useState, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { usePageLayoutAccount } from "@/components/layout/PageAccountBoundary";
import { BrowserFetchJsonError } from "@/lib/api/browser-client";
import { isSameObjectId } from "@/lib/api/object-id";
import { PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE } from "@/lib/api/page-account";
import { usePageFetch } from "@/lib/api/use-page-fetch";
import type { PublishableTaskTemplate, PublishableTaskTemplateListResponse } from "@/lib/api/types-teacher";
import {
  matchPublicationSelection,
  prepareClassroomTaskPublication,
  publicationProblem,
  publishClassroomTask,
  readPublicationCandidates,
  readPublicationList,
} from "@/lib/learning-tasks/classroom-task-publish";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import { TASK_COURSE_LABELS } from "@/lib/learning-tasks/course-labels";
import { paths } from "@/lib/routes/paths";
import {
  TASK_DIFFICULTY_OPTIONS,
  getDifficultyLabel,
  parseDifficultyFilter,
} from "@/lib/learning-tasks/difficulty";
import {
  acceptCandidatePage,
  createCandidateReads,
  rejectCandidateVersion,
} from "@/lib/learning-tasks/publishable-template-pagination";
import { getPublisherLabel, toDisplayDate } from "@/lib/ui/format";
import { getTaskTemplateStatusLabel } from "@/lib/ui/status";
import {
  ClassroomTaskInstanceLabel,
  useClassroomTaskListInteractions,
} from "./ClassroomTaskListInteractions";

type PublishClassroomTaskFormProps = {
  classroomId: string;
  currentUserId: string;
  initialCandidatePage: PublishableTaskTemplateListResponse;
  initialCourseLabelFilter?: string;
  initialOnlyMineFilter: boolean;
  initialKnowledgeModuleFilter?: string;
  initialDifficultyFilter?: string;
};

type PublishReview = {
  message: string;
  resume?: () => boolean;
  phase: "waiting" | "failed" | "checked";
  observedId?: string;
};

const toDisplayText = (value: unknown, fallback = "—"): string => {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return fallback;
};

const toDescriptionSnippet = (description: string, maxLength = 90): string => {
  if (description.length <= maxLength) {
    return description;
  }
  return `${description.slice(0, maxLength)}...`;
};

const candidateRubricSummary = "候选列表未提供评阅标准，请到模板详情核对";

export function PublishClassroomTaskForm({
  classroomId,
  currentUserId,
  initialCandidatePage,
  initialCourseLabelFilter,
  initialOnlyMineFilter,
  initialKnowledgeModuleFilter,
  initialDifficultyFilter,
}: PublishClassroomTaskFormProps) {
  const fetchJson = usePageFetch();
  const capturePage = useCurrentPage();
  const layout = usePageLayoutAccount();
  const { receipt: [publishReceipt, setPublishReceipt], denyAccess, paused } = useClassroomTaskListInteractions();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [isFilterPending, startFilterTransition] = useTransition();
  const initialDifficulty = parseDifficultyFilter(initialDifficultyFilter) ?? "";

  const [selectedTask, setSelectedTask] = useState<PublishableTaskTemplate | null>(null);
  const [courseLabelFilter, setCourseLabelFilter] = useState<string>(
    initialCourseLabelFilter ?? "",
  );
  const [onlyMine, setOnlyMine] = useState<boolean>(initialOnlyMineFilter);
  const [knowledgeModuleFilter, setKnowledgeModuleFilter] = useState<string>(
    initialKnowledgeModuleFilter ?? "",
  );
  const [difficultyFilter, setDifficultyFilter] = useState(initialDifficulty);
  const [dueAt, setDueAt] = useState<string>("");
  const [isDueAtPickerActive, setIsDueAtPickerActive] = useState(false);
  const [allowLate, setAllowLate] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const inFlight = useRef(false);
  const [errorState, setErrorState] = useState<string | null>(null);
  const reviewRef = useRef<HTMLDivElement>(null);
  const [review, setReview] = useState<PublishReview | null>(null);
  const [checking, setChecking] = useState(false);
  const [requiresReopen, setRequiresReopen] = useState(false);
  const [candidateReads] = useState(createCandidateReads);
  const [candidates, setCandidates] = useState(() => acceptCandidatePage(initialCandidatePage));
  const selectionLocked = paused || isSubmitting || (!!review && review.phase !== "checked");
  const loadedTasks = candidates.items;
  const {
    page: loadedPage,
    limit: loadedLimit,
    total: loadedTotal,
    hasMore: hasMoreTasks,
  } = candidates.cursor;
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [previousFilterProps, setPreviousFilterProps] = useState({
    initialCourseLabelFilter,
    initialOnlyMineFilter,
    initialKnowledgeModuleFilter,
    initialDifficulty,
  });
  const [previousTaskProps, setPreviousTaskProps] = useState({
    classroomId,
    initialCandidatePage,
  });

  const filterPropsChanged =
    previousFilterProps.initialCourseLabelFilter !== initialCourseLabelFilter ||
    previousFilterProps.initialOnlyMineFilter !== initialOnlyMineFilter ||
    previousFilterProps.initialKnowledgeModuleFilter !==
      initialKnowledgeModuleFilter ||
    previousFilterProps.initialDifficulty !== initialDifficulty;

  if (!isSubmitting && filterPropsChanged) {
    setPreviousFilterProps({
      initialCourseLabelFilter,
      initialOnlyMineFilter,
      initialKnowledgeModuleFilter,
      initialDifficulty,
    });
  }

  const classroomChanged = previousTaskProps.classroomId !== classroomId;
  const candidatePropsChanged =
    classroomChanged ||
    filterPropsChanged ||
    previousTaskProps.initialCandidatePage !== initialCandidatePage;

  if (!isSubmitting && candidatePropsChanged) {
    setPreviousTaskProps({
      classroomId,
      initialCandidatePage,
    });
    setCourseLabelFilter(initialCourseLabelFilter ?? "");
    setOnlyMine(initialOnlyMineFilter);
    setKnowledgeModuleFilter(initialKnowledgeModuleFilter ?? "");
    setDifficultyFilter(initialDifficulty);
    setCandidates(acceptCandidatePage(initialCandidatePage, classroomChanged ? undefined : candidates));
    if (classroomChanged) {
      setSelectedTask(null);
      setReview(null);
      setErrorState(null);
    }
    setLoadMoreError(null);
    setIsLoadingMore(false);
    setChecking(false);
  }

  useLayoutEffect(() => candidateReads.invalidate, [
    candidateReads,
    classroomId,
    initialCandidatePage,
    initialCourseLabelFilter,
    initialOnlyMineFilter,
    initialKnowledgeModuleFilter,
    initialDifficulty,
  ]);

  const selection = matchPublicationSelection(selectedTask, loadedTasks);
  useLayoutEffect(() => {
    if (!paused && (review || selection.changed)) reviewRef.current?.focus();
  }, [paused, review, selection.changed]);

  const selectedId = !review && selection.confirmed && selection.current ? selection.current.id : "";
  const selectedPublisherLabel = useMemo(
    () => getPublisherLabel(selectedTask?.publisher, currentUserId),
    [currentUserId, selectedTask],
  );

  const knowledgeModuleOptions = useMemo(() => {
    const moduleSet = new Set<string>();
    for (const task of loadedTasks) {
      const moduleValue =
        typeof task.knowledgeModule === "string"
          ? task.knowledgeModule.trim()
          : "";
      if (moduleValue) {
        moduleSet.add(moduleValue);
      }
    }
    if (knowledgeModuleFilter) {
      moduleSet.add(knowledgeModuleFilter);
    }

    return [...moduleSet].sort((left, right) =>
      left.localeCompare(right, "zh-CN"),
    );
  }, [loadedTasks, knowledgeModuleFilter]);

  const isRefreshingCandidates =
    isFilterPending ||
    courseLabelFilter !== (initialCourseLabelFilter ?? "") ||
    onlyMine !== initialOnlyMineFilter ||
    knowledgeModuleFilter !== (initialKnowledgeModuleFilter ?? "") ||
    difficultyFilter !== initialDifficulty;

  if (
    !isSubmitting &&
    !isRefreshingCandidates &&
    !candidatePropsChanged &&
    selectedTask && !selection.current && !review &&
    !hasMoreTasks
  ) {
    setSelectedTask(null);
  }

  const invalidateCandidateRequests = () => {
    candidateReads.invalidate();
    setIsLoadingMore(false);
    setLoadMoreError(null);
  };

  const replaceSearchQuery = (updater: (params: URLSearchParams) => void) => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete("stage");
    updater(params);
    const difficultyValues = params.getAll("difficulty");
    const difficulty = parseDifficultyFilter(
      difficultyValues.length === 1 ? difficultyValues[0] : undefined,
    );
    if (difficulty) {
      params.set("difficulty", difficulty);
    } else {
      params.delete("difficulty");
    }
    params.delete("page");
    const nextQuery = params.toString();
    startFilterTransition(() => {
      router.replace(nextQuery ? `${pathname}?${nextQuery}` : pathname, {
        scroll: false,
      });
    });
  };

  const setCourseLabelFilterAndSync = (nextValue: string) => {
    if (isFilterPending || selectionLocked || inFlight.current) {
      return;
    }
    if (nextValue !== courseLabelFilter) {
      invalidateCandidateRequests();
    }
    setCourseLabelFilter(nextValue);
    replaceSearchQuery((params) => {
      if (nextValue) {
        params.set("courseLabel", nextValue);
      } else {
        params.delete("courseLabel");
      }
    });
  };

  const setOnlyMineAndSync = (nextValue: boolean) => {
    if (isFilterPending || selectionLocked || inFlight.current) {
      return;
    }
    if (nextValue !== onlyMine) {
      invalidateCandidateRequests();
    }
    setOnlyMine(nextValue);
    replaceSearchQuery((params) => {
      if (nextValue) {
        params.set("onlyMine", "true");
      } else {
        params.delete("onlyMine");
      }
    });
  };

  const setKnowledgeModuleFilterAndSync = (nextValue: string) => {
    if (isFilterPending || selectionLocked || inFlight.current) {
      return;
    }
    if (nextValue !== knowledgeModuleFilter) {
      invalidateCandidateRequests();
    }
    setKnowledgeModuleFilter(nextValue);
    replaceSearchQuery((params) => {
      if (nextValue) {
        params.set("knowledgeModule", nextValue);
      } else {
        params.delete("knowledgeModule");
      }
    });
  };

  const setDifficultyFilterAndSync = (value: string) => {
    if (isFilterPending || selectionLocked || inFlight.current) {
      return;
    }
    const nextValue = parseDifficultyFilter(value) ?? "";
    if (nextValue !== difficultyFilter) {
      invalidateCandidateRequests();
    }
    setDifficultyFilter(nextValue);
    replaceSearchQuery((params) => {
      if (nextValue) {
        params.set("difficulty", nextValue);
      } else {
        params.delete("difficulty");
      }
    });
  };

  const resetFilters = () => {
    if (isFilterPending || selectionLocked || inFlight.current) {
      return;
    }
    invalidateCandidateRequests();
    setCourseLabelFilter("");
    setOnlyMine(false);
    setKnowledgeModuleFilter("");
    setDifficultyFilter("");
    replaceSearchQuery((params) => {
      params.delete("courseLabel");
      params.delete("onlyMine");
      params.delete("knowledgeModule");
      params.delete("difficulty");
    });
  };

  const hasActiveQueryFilters =
    Boolean(courseLabelFilter) ||
    onlyMine ||
    Boolean(knowledgeModuleFilter) ||
    Boolean(difficultyFilter);
  const dueAtInputType =
    dueAt || isDueAtPickerActive ? "datetime-local" : "text";

  const filters = {
    courseLabel: courseLabelFilter, onlyMine, knowledgeModule: knowledgeModuleFilter,
    difficulty: difficultyFilter,
  };

  const handleLoadMore = async () => {
    if (selectionLocked || inFlight.current || isRefreshingCandidates || !hasMoreTasks) return;
    const request = candidateReads.begin();
    if (!request) return;
    const current = capturePage();
    setIsLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await readPublicationCandidates(
        fetchJson, classroomId, loadedPage + 1, loadedLimit, filters,
      );
      if (!current() || !request.current()) return;
      setCandidates((previous) => acceptCandidatePage(page, previous, true));
    } catch (error) {
      if (!current() || !request.current()) return;
      if (error instanceof BrowserFetchJsonError && [401, 403, 404].includes(error.status)) {
        denyAccess(error.status);
        return;
      }
      setLoadMoreError("加载更多候选模板失败，请稍后重试。");
    } finally {
      if (current() && request.finish()) setIsLoadingMore(false);
    }
  };

  const selectTask = (nextTaskId: string) => {
    if (selectionLocked || inFlight.current || isRefreshingCandidates) return;
    setSelectedTask(loadedTasks.find((task) => isSameObjectId(task.id, nextTaskId)) ?? null);
    setReview(null);
    setErrorState(null);
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selectionLocked || inFlight.current || review || isRefreshingCandidates || layout?.suspended) return;
    if (!selectedTask || !selection.confirmed) return;
    const body = prepareClassroomTaskPublication(selectedTask, loadedTasks, dueAt, allowLate);
    if (!body) {
      setErrorState("请填写有效的截止时间。");
      return;
    }

    invalidateCandidateRequests();
    inFlight.current = true;
    setIsSubmitting(true);
    setErrorState(null);
    setPublishReceipt(null);
    const current = capturePage();
    let resume: (() => boolean) | undefined;
    try {
      const receipt = await publishClassroomTask(
        fetchJson, classroomId, currentUserId, body, (release) => { resume = release; },
      );
      if (!current()) return;
      setPublishReceipt(receipt);
      setSelectedTask(null);
      setCandidates((previous) => ({
        ...previous,
        items: previous.items.filter((task) => !isSameObjectId(task.id, body.taskId)),
      }));
      router.refresh();
    } catch (error) {
      if (!current()) return;
      const problem = publicationProblem(error);
      if (problem.kind === "mismatch") return;
      if (problem.kind === "denied") {
        denyAccess(problem.status);
        return;
      }
      if (problem.kind === "conflict") {
        setCandidates((previous) => rejectCandidateVersion(previous, selectedTask));
      }
      if (error instanceof Error && error.message === PAGE_ACCOUNT_UNCONFIRMED_SUCCESS_MESSAGE && !resume) {
        setRequiresReopen(true);
        return;
      }
      setReview({ message: problem.message, phase: "waiting", resume });
      if (problem.kind === "archived") router.refresh();
    } finally {
      if (current()) {
        inFlight.current = false;
        setIsSubmitting(false);
      }
    }
  };

  const checkPublication = async () => {
    if (!selectedTask || !review || checking || paused || layout?.suspended || isRefreshingCandidates) return;
    const request = candidateReads.begin();
    if (!request) return;
    const current = capturePage();
    setChecking(true);
    try {
      const page = await readPublicationCandidates(fetchJson, classroomId, 1, loadedLimit, filters);
      if (!current() || !request.current()) return;
      const list = await readPublicationList(fetchJson, classroomId);
      if (!current() || !request.current()) return;
      if (review.resume && !review.resume()) {
        setReview({ ...review, phase: "failed" });
        return;
      }
      // These reads verify access and show current facts only. A matching row
      // cannot identify which POST created it.
      const observed = list.items.find((item) => isSameObjectId(item.taskId, selectedTask.id));
      setCandidates((previous) => acceptCandidatePage(page, previous));
      setReview({ message: review.message, phase: "checked", observedId: observed?.classroomTaskId });
      router.refresh();
    } catch (error) {
      if (!current() || !request.current()) return;
      if (error instanceof BrowserFetchJsonError && [401, 403, 404].includes(error.status)) {
        denyAccess(error.status);
        return;
      }
      setReview({ ...review, phase: "failed" });
    } finally {
      if (current() && request.finish()) setChecking(false);
    }
  };

  if (requiresReopen) return null;

  const reviewPanel = review ? (
    <div ref={reviewRef} tabIndex={-1} role="alert" className="mt-4 space-y-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">
      <p>{review.resume ? "发布后暂时无法确认当前账号。输入已保留，请核对发布结果。" : review.message}</p>
      {review.phase === "failed" ? <p>核对失败，原输入已保留。请稍后重新核对。</p> : null}
      {review.phase === "checked" ? (
        <>
          <p>
            {review.observedId ? (
              <>列表中有使用该模板的课堂任务，<ClassroomTaskInstanceLabel classroomTaskId={review.observedId} />。</>
            ) : "已读取最新候选和课堂任务列表首页，请核对列表。"}
            如需继续发布，请重新选择模板。
          </p>
          <button type="button" className="rounded-md border px-3 py-2" onClick={() => selectTask("")}>
            已核对，清除原选择
          </button>
        </>
      ) : (
        <button
          type="button"
          className="rounded-md border border-amber-400 bg-white px-3 py-2"
          disabled={checking || isRefreshingCandidates}
          onClick={checkPublication}
        >
          {checking ? "核对中..." : "核对发布结果"}
        </button>
      )}
    </div>
  ) : null;

  if (review?.resume) return reviewPanel;

  return (
    <section
      id="publish-task-form"
      className="min-w-0 rounded-lg border border-zinc-200 bg-white p-4 text-zinc-900 [overflow-wrap:anywhere]"
    >
      <h2 className="text-base font-semibold text-zinc-900">发布任务到班级</h2>
      <p className="mt-1 text-sm text-zinc-600">
        当前仅支持选择已有任务模板并发布到本班；此处不创建或编辑任务模板。
      </p>
      <p className="mt-1 text-sm text-zinc-600">
        候选池按当前班级与筛选条件实时检索，默认包含你自己的模板与可见共享模板。
      </p>
      <p className="mt-1 text-sm text-zinc-600">
        候选中已排除本班已布置的模板，并优先显示课程匹配的模板。
      </p>
      <p className="mt-2 text-sm text-zinc-600">
        没有合适模板？
        <Link
          href={paths.teacher.tasksFromClassroom(classroomId)}
          className="ml-1 text-blue-700 hover:underline"
        >
          先去创建任务模板
        </Link>
      </p>
      {!isRefreshingCandidates && loadedTasks.length === 0 && !hasMoreTasks ? (
        <div className="mt-3 rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-700">
          {hasActiveQueryFilters ? (
            <>
              当前筛选条件下没有匹配的可发布模板。可先
              <button
                type="button"
                onClick={resetFilters}
                disabled={isFilterPending || selectionLocked}
                className="mx-1 text-blue-700 underline"
              >
                重置筛选
              </button>
              ，或前往
              <Link
                href={paths.teacher.tasksFromClassroom(classroomId)}
                className="mx-1 underline"
              >
                任务模板页
              </Link>
              调整模板信息后再发布。
            </>
          ) : (
            <>
              当前班级暂无新的可发布模板。可前往
              <Link
                href={paths.teacher.tasksFromClassroom(classroomId)}
                className="mx-1 underline"
              >
                任务模板页
              </Link>
              创建并发布模板后，再回到本页发布到班级。
            </>
          )}
        </div>
      ) : null}

      {reviewPanel}
      {selection.changed && !review ? (
        <div ref={reviewRef} tabIndex={-1} role="alert" className="mt-3 rounded-md bg-amber-50 p-3 text-sm text-amber-950">
          模板已经更新（原版本 {selectedTask?.version}，当前版本 {selection.current?.version}），
          请核对候选内容并重新选择。
        </div>
      ) : null}

      <form onSubmit={handleSubmit} className="mt-4 space-y-4">
        <section className="rounded-md border border-zinc-200 bg-zinc-50 p-3">
          <p className="text-sm font-medium text-zinc-900">
            模板筛选（实时查询）
          </p>
          <p className="mt-1 text-xs text-zinc-600">
            调整课程分类、任务难度、仅看我的模板或知识模块后，将重新检索候选模板。
          </p>
          <div className="mt-3 grid gap-3 md:grid-cols-2 lg:grid-cols-5">
            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">课程分类</span>
              <select
                value={courseLabelFilter}
                disabled={isFilterPending || selectionLocked}
                onChange={(event) =>
                  setCourseLabelFilterAndSync(event.target.value)
                }
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              >
                <option value="">全部课程分类</option>
                {TASK_COURSE_LABELS.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">知识模块</span>
              <select
                value={knowledgeModuleFilter}
                disabled={isFilterPending || selectionLocked}
                onChange={(event) =>
                  setKnowledgeModuleFilterAndSync(event.target.value)
                }
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              >
                <option value="">全部模块</option>
                {knowledgeModuleOptions.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">任务难度</span>
              <select
                value={difficultyFilter}
                disabled={isFilterPending || selectionLocked}
                onChange={(event) =>
                  setDifficultyFilterAndSync(event.target.value)
                }
                className="w-full rounded-md border border-zinc-300 px-3 py-2"
              >
                <option value="">全部难度</option>
                {TASK_DIFFICULTY_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-sm">
              <span className="mb-1 block text-zinc-700">模板范围</span>
              <span className="flex h-[42px] items-center gap-2 rounded-md border border-zinc-300 px-3 py-2 text-zinc-700">
                <input
                  type="checkbox"
                  checked={onlyMine}
                  disabled={isFilterPending || selectionLocked}
                  onChange={(event) => setOnlyMineAndSync(event.target.checked)}
                />
                仅看我的模板
              </span>
            </label>

            <div className="flex items-end">
              <button
                type="button"
                onClick={resetFilters}
                disabled={isFilterPending || selectionLocked}
                className="rounded-md border border-zinc-300 px-3 py-2 text-sm text-zinc-700 hover:bg-zinc-100"
              >
                重置筛选
              </button>
            </div>
          </div>
          <p className="mt-2 text-xs text-zinc-500">
            {isRefreshingCandidates
              ? "正在更新候选模板，请稍候。"
              : `当前已显示 ${loadedTasks.length} / ${loadedTotal} 个候选模板`}
          </p>
        </section>

        {selectedTask && !selection.current && hasMoreTasks ? (
          <p role="status" className="text-sm text-amber-800">加载更多候选模板以核对原有选择。</p>
        ) : null}
        <label className="block min-w-0 text-sm">
          <span className="mb-1 block text-zinc-700">选择任务模板</span>
          <select
            value={selectedId}
            disabled={selectionLocked || isRefreshingCandidates}
            onChange={(event) => selectTask(event.target.value)}
            className="w-full rounded-md border border-zinc-300 px-3 py-2"
          >
            <option value="">
              {loadedTasks.length === 0
                ? "当前筛选下无可选模板"
                : "请选择已发布任务"}
            </option>
            {loadedTasks.map((task) => (
              <option key={task.id} value={task.id}>
                {task.title} | {task.knowledgeModule} | 难度：
                {getDifficultyLabel(task.difficulty)}
              </option>
            ))}
          </select>
        </label>

        {loadedTasks.length > 0 || hasMoreTasks ? (
          <section className="rounded-md border border-zinc-200 bg-white p-3">
            <p className="text-sm font-medium text-zinc-900">模板候选列表</p>
            <p className="mt-1 text-xs text-zinc-600">
              点击“选择此模板”可快速回填到发布表单。
            </p>
            <ul className="mt-3 space-y-2">
              {loadedTasks.map((task) => {
                const isActive = task.id === selectedId;
                const publisherLabel = getPublisherLabel(
                  task.publisher,
                  currentUserId,
                );
                return (
                  <li
                    key={task.id}
                    className={`rounded-md border p-3 ${
                      isActive
                        ? "border-zinc-900 bg-zinc-50"
                        : "border-zinc-200"
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="min-w-0 text-sm font-medium text-zinc-900">
                            {task.title}
                          </p>
                          {publisherLabel ? (
                            <span className="inline-flex w-fit items-center rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700">
                              {publisherLabel}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={selectionLocked || isRefreshingCandidates}
                        onClick={() => selectTask(task.id)}
                        className="rounded-md border border-zinc-300 px-2 py-1 text-xs text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {isActive ? "已选中" : "选择此模板"}
                      </button>
                    </div>
                    <p className="mt-1 text-xs text-zinc-500">
                      版本 {task.version} | 模块：{toDisplayText(task.knowledgeModule)} | 评阅标准：
                      {candidateRubricSummary}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap break-words text-xs text-zinc-500">
                      任务难度：{getDifficultyLabel(task.difficulty)}
                    </p>
                    <p className="mt-2 text-xs text-zinc-600">
                      描述摘要：{toDescriptionSnippet(task.description)}
                    </p>
                  </li>
                );
              })}
            </ul>
            {loadMoreError ? (
              <p className="mt-3 text-xs text-rose-700">{loadMoreError}</p>
            ) : null}
            {hasMoreTasks ? (
              <div className="mt-3 flex items-center justify-between gap-3">
                <p className="text-xs text-zinc-500">
                  当前已显示 {loadedTasks.length} / {loadedTotal} 个候选模板
                </p>
                <button
                  type="button"
                  onClick={handleLoadMore}
                  disabled={
                    selectionLocked || isRefreshingCandidates || isLoadingMore
                  }
                  className="rounded-md border border-zinc-300 px-3 py-1.5 text-xs text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {isLoadingMore ? "加载中..." : "加载更多"}
                </button>
              </div>
            ) : null}
          </section>
        ) : null}

        {selectedTask ? (
          <div className="rounded-md border border-zinc-200 bg-zinc-50 p-3 text-sm text-zinc-700">
            <p className="font-medium text-zinc-900">已选任务模板摘要 · 版本 {selectedTask.version}</p>
            <div className="mt-2 grid gap-2 md:grid-cols-2">
              <p>
                <span className="text-zinc-500">标题：</span>
                {toDisplayText(selectedTask.title)}
              </p>
              {selectedPublisherLabel ? (
                <p>
                  {selectedPublisherLabel}
                </p>
              ) : null}
              <p>
                <span className="text-zinc-500">状态：</span>
                {getTaskTemplateStatusLabel(selectedTask.status)}
              </p>
              <p>
                <span className="text-zinc-500">评阅标准：</span>
                {candidateRubricSummary}
              </p>
              <p>
                <span className="text-zinc-500">模块：</span>
                {toDisplayText(selectedTask.knowledgeModule)}
              </p>
              <p className="min-w-0 whitespace-pre-wrap break-words">
                <span className="text-zinc-500">任务难度：</span>
                {getDifficultyLabel(selectedTask.difficulty)}
              </p>
              <div className="md:col-span-2">
                <p className="mb-1 text-zinc-500">描述：</p>
                <div className="max-h-48 overflow-auto rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm leading-6 text-zinc-700 whitespace-pre-wrap break-words">
                  {selectedTask.description}
                </div>
              </div>
            </div>
          </div>
        ) : (
          <p className="text-xs text-zinc-500">
            请选择一个已发布任务模板后再提交发布。
          </p>
        )}

        <div className="grid gap-4">
          <label className="block text-sm">
            <span className="mb-1 block text-zinc-700">截止时间</span>
            <input
              type={dueAtInputType}
              placeholder="YYYY/MM/DD HH:mm"
              value={dueAt}
              disabled={isSubmitting || !!review}
              onChange={(event) => {
                if (!inFlight.current) setDueAt(event.target.value);
              }}
              onFocus={() => setIsDueAtPickerActive(true)}
              onBlur={() => setIsDueAtPickerActive(Boolean(dueAt))}
              className="w-full rounded-md border border-zinc-300 px-3 py-2"
            />
          </label>
        </div>

        <p className="text-xs text-zinc-600">
          学生或教师可在提交详情主动申请 AI 反馈。外部 AI
          是否允许使用仍由具体学习任务规定。
        </p>

        <label className="flex items-center gap-2 text-sm text-zinc-700">
          <input
            type="checkbox"
            checked={allowLate}
            disabled={isSubmitting || !!review}
            onChange={(event) => {
              if (!inFlight.current) setAllowLate(event.target.checked);
            }}
          />
          允许迟交
        </label>

        <button
          type="submit"
          disabled={isSubmitting || isRefreshingCandidates || !!review || !selection.confirmed}
          className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:bg-zinc-400"
        >
          {isSubmitting ? "发布中..." : "发布任务"}
        </button>
      </form>

      {publishReceipt ? (
        <div role="status" className="mt-4 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          <p>任务发布成功。</p>
          <p><ClassroomTaskInstanceLabel classroomTaskId={publishReceipt.id} /> · 版本 {publishReceipt.version}</p>
          <p>截止时间：{publishReceipt.dueAt ? toDisplayDate(publishReceipt.dueAt) : "未设置"}</p>
          <p>允许迟交：{publishReceipt.allowLate ? "是" : "否"}</p>
          <div className="mt-1 flex flex-wrap gap-3">
            <Link
              href={paths.teacher.classroomTaskDetail(
                classroomId,
                publishReceipt.id,
              )}
              className="text-emerald-800 underline"
            >
              查看任务详情
            </Link>
          </div>
        </div>
      ) : null}

      {errorState ? (
        <p role="alert" className="mt-4 text-sm text-rose-700">{errorState}</p>
      ) : null}
    </section>
  );
}
