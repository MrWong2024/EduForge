"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { FormPageAccountBoundary } from "@/components/layout/PageAccountBoundary";
import { BrowserFetchJsonError } from "@/lib/api/browser-client";
import { isSameObjectId } from "@/lib/api/object-id";
import { PageAccountContext, usePageFetch } from "@/lib/api/use-page-fetch";
import type { ClassroomTaskSummary } from "@/lib/api/types-teacher";
import { allowsClassroomTaskLateSubmission } from "@/lib/classroom-task-allow-late";
import {
  canEditClassroomTaskSettings, getClassroomTaskSubmissionWindowStatus, toClassroomTaskSettingsBaseline,
} from "@/lib/classroom-task-settings";
import {
  canApplyTaskOperation, classifyTaskFailure, mergeTaskRecords, readClassroomTaskForReview,
  writeClassroomTask, type TaskOperation,
} from "@/lib/classroom-task-version";
import { useCurrentPage } from "@/lib/routes/use-current-page";
import { paths } from "@/lib/routes/paths";
import { getPublisherLabel, toDisplayDate } from "@/lib/ui/format";
import { getClassroomTaskStatusLabel } from "@/lib/ui/status";
import { ClassroomTaskInstanceLabel, useClassroomTaskListInteractions } from "./ClassroomTaskListInteractions";
import { ClassroomTaskLifecycleActions, taskActionDetails } from "./ClassroomTaskLifecycleActions";
import { EditClassroomTaskForm } from "./EditClassroomTaskForm";

type Task = ClassroomTaskSummary;
const columns = ["任务标题", "截止时间", "允许迟交", "模板模块", "任务状态", "管理", "任务分析"];
type TableProps = {
  items: Task[];
  currentUserId: string;
  classroomArchived: boolean;
  listHeadingId: string;
  now: number;
};

type Review = {
  reason: string;
  checked?: Task;
  failed?: boolean;
  protected?: boolean;
};

const getDueTimeStatus = (
  dueAt: string | undefined, now: number,
): {
  label: "未截止" | "已截止" | "无截止时间";
  title: string;
  badgeClassName: string;
} => {
  if (dueAt === undefined) {
    return {
      label: "无截止时间",
      title: "该课堂任务未设置截止时间。",
      badgeClassName: "border-slate-200 bg-slate-50 text-slate-600",
    };
  }

  if (Date.parse(dueAt) < now) {
    return {
      label: "已截止",
      title: "截止时间已过；是否允许迟交取决于任务设置。",
      badgeClassName: "border-amber-200 bg-amber-50 text-amber-700",
    };
  }

  return {
    label: "未截止",
    title: "截止时间尚未到达。",
    badgeClassName: "border-emerald-200 bg-emerald-50 text-emerald-700",
  };
};

const getTemplateStatusBadge = (
  status: string | null | undefined,
): { label: string; className: string } | null => {
  if (status === "ARCHIVED") {
    return {
      label: "模板已归档",
      className: "border-zinc-200 bg-zinc-50 text-zinc-600",
    };
  }

  return null;
};

export function ClassroomTaskTable({ items, ...common }: TableProps) {
  const [records, setRecords] = useState(() => mergeTaskRecords(new Map(), items));
  const [page, setPage] = useState(items);
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set());
  if (page !== items) {
    setPage(items);
    setRecords(mergeTaskRecords(records, items));
  }
  // A row with a draft or pending outcome keeps its owner across pagination.
  const ids = new Set(items.map((task) => task.classroomTaskId.toLowerCase()));
  const rows = Array.from(new Set([...ids, ...held])).filter((id) => records.get(id));
  if (rows.length === 0) return null;
  return (
    <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
      <table className="min-w-full border-collapse text-sm">
        <thead className="bg-zinc-50 text-left text-zinc-600">
          <tr>
            {columns.map((title) => (
              <th key={title} className="px-4 py-3">{title}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((id) => {
            const task = records.get(id);
            return task ? (
              <FormPageAccountBoundary key={id} reopenColSpan={columns.length}>
                <ClassroomTaskRow
                  {...common}
                  task={task}
                  onPage={ids.has(id)}
                  hold={(keep) => setHeld((current) => {
                    const next = new Set(current);
                    if (keep) next.add(id);
                    else next.delete(id);
                    return next;
                  })}
                  accept={(saved) => setRecords((current) => saved
                    ? mergeTaskRecords(current, [saved])
                    : new Map(current).set(id, null))}
                />
              </FormPageAccountBoundary>
            ) : null;
          })}
        </tbody>
      </table>
    </div>
  );
}

const secondary = "rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50";

function taskFacts(task: Task) {
  const deadline = task.dueAt ? `${toDisplayDate(task.dueAt)}（${task.dueAt}）` : "无截止时间";
  return `版本 ${task.version} · ${getClassroomTaskStatusLabel(task.status)} · ${deadline} · ${allowsClassroomTaskLateSubmission(task.allowLate) ? "允许" : "禁止"}迟交`;
}

function ClassroomTaskRow({
  task, onPage, hold, accept, currentUserId, classroomArchived, listHeadingId, now,
}: Omit<TableProps, "items"> & {
  task: Task;
  onPage: boolean;
  hold: (keep: boolean) => void;
  accept: (task: Task | null) => void;
}) {
  const { classroomId, classroomTaskId, title: taskTitle } = task;
  const { receipt: [, setReceipt], updateDeletion, denyAccess, paused } = useClassroomTaskListInteractions();
  const router = useRouter();
  const account = useContext(PageAccountContext);
  const fetchJson = usePageFetch();
  const capturePage = useCurrentPage();
  const [operation, setOperation] = useState<TaskOperation | null>(null);
  const [busy, setBusy] = useState<"read" | "write" | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [notice, setNotice] = useState("");
  const inFlight = useRef(false);
  const resume = useRef<(() => boolean) | null>(null);
  const row = useRef<HTMLTableRowElement>(null);
  const reviewPanel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (review && !paused && !busy) reviewPanel.current?.focus();
  }, [busy, paused, review]);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const current = useRef(task);
  useLayoutEffect(() => { current.current = task; }, [task]);
  const details = taskActionDetails(classroomArchived);

  const editing = operation?.action === "SETTINGS" ? operation : null;
  const stale = operation && (task.version !== operation.task.version || !onPage);
  if (operation && !busy && !review && stale) {
    setReview({ reason: onPage ? "课堂任务已更新，请核对最新记录。" : "该实例不在当前页，请核对最新记录。" });
  }
  const checked = review?.checked && review.checked.version === task.version ? review.checked : null;

  function begin(next: TaskOperation | null) {
    if (inFlight.current) return;
    hold(next !== null);
    setOperation(next);
    setReview(null);
    setNotice("");
  }

  function clearReceipt() {
    setReceipt((last) => last && isSameObjectId(last.id, classroomTaskId) ? null : last);
  }

  function remove(text: string) {
    clearReceipt();
    updateDeletion({ classroomTaskId, result: { kind: "notice", text } });
    if (row.current?.contains(document.activeElement)) {
      document.getElementById(listHeadingId)?.focus();
    }
    hold(false);
    accept(null);
    router.refresh();
  }

  async function submit() {
    if (!operation || review || paused || !onPage || inFlight.current ||
        !account?.canWrite() || !canApplyTaskOperation(operation, current.current)) return;
    const { action } = operation;
    const active = capturePage();
    inFlight.current = true;
    setBusy("write");
    setNotice("");
    if (action === "DELETE") updateDeletion({ classroomTaskId, result: { kind: "pending" } });
    try {
      const saved = await writeClassroomTask(fetchJson, operation, current.current,
        () => (release) => { if (active()) resume.current = release; });
      if (!active()) return;
      if (!saved) {
        remove(`已删除任务“${taskTitle}”。`);
        return;
      }
      if (action === "RECALLED" && row.current?.contains(document.activeElement)) deleteButton.current?.focus();
      accept(saved);
      setNotice(action === "SETTINGS" ? "课堂任务设置已更新。" : details[action].success);
      setOperation(null);
      hold(false);
      router.refresh();
    } catch (error) {
      if (!active()) return;
      const problem = classifyTaskFailure(error, action);
      if (problem === "account") return;
      if (problem === "denied") {
        denyAccess(error instanceof BrowserFetchJsonError ? error.status : 403);
        return;
      }
      if (problem === "unavailable") {
        remove(`“${taskTitle}”已不可用，请核对任务列表。`);
        return;
      }
      if (action === "DELETE") {
        if (problem === "unknown") {
          clearReceipt();
          updateDeletion({ classroomTaskId, result: { kind: "notice", text: `无法确认是否已删除“${taskTitle}”，请核对任务列表。` } });
        } else updateDeletion({ classroomTaskId, result: null });
      }
      if (problem === "notEmpty") {
        setNotice("该任务已有作品或 AI 反馈任务，无法删除。" +
          (task.status === "RECALLED" ? "" : "若要停止提交并保留记录，可选择撤回任务。"));
        setOperation(null);
        hold(false);
        return;
      }
      const label = action === "SETTINGS" ? "保存设置" : details[action].label;
      const reason = problem === "version" ? "记录版本不一致，请核对最新内容后再操作。"
        : problem === "unknown" ? `“${label}”结果无法确认，请核对最新记录，当前值不能单独证明操作成功。`
        : problem === "invalid" ? "当前任务状态或设置不允许此操作，请核对最新记录。"
        : `“${label}”被拒绝，请核对最新记录。`;
      setReview({ reason, protected: !!resume.current });
      if (problem === "unknown" && !resume.current) router.refresh();
    } finally {
      if (active()) {
        inFlight.current = false;
        setBusy(null);
      }
    }
  }

  async function compare() {
    if (!operation || !review || inFlight.current || paused) return;
    const active = capturePage();
    inFlight.current = true;
    setBusy("read");
    setReview({ ...review, checked: undefined, failed: false });
    try {
      const latest = await readClassroomTaskForReview(fetchJson, operation.task);
      if (!active()) return;
      if (latest.version < current.current.version || (resume.current && !resume.current())) {
        setReview({ ...review, checked: undefined, failed: true });
        return;
      }
      resume.current = null;
      accept(latest);
      setReview({ reason: review.reason, checked: latest });
    } catch (error) {
      if (!active()) return;
      if (error instanceof BrowserFetchJsonError && [401, 403].includes(error.status)) {
        denyAccess(error.status);
      } else if (error instanceof BrowserFetchJsonError && error.status === 404 &&
                 (!resume.current || resume.current())) {
        remove(`“${taskTitle}”已不可用，无法据此确认此前的操作结果。`);
      } else {
        setReview({ ...review, checked: undefined, failed: true });
      }
    } finally {
      if (active()) {
        inFlight.current = false;
        setBusy(null);
      }
    }
  }

  const compareButton = (
    <button className={secondary} type="button" disabled={!!busy} onClick={compare}>
      {busy === "read" ? "核对中…" : "核对最新任务"}
    </button>
  );
  if (review?.protected) {
    return (
      <tr><td className="p-4" colSpan={columns.length}><div ref={reviewPanel} tabIndex={-1}>
        <p role="alert">操作后暂时无法确认当前账号，已保留原操作。请核对任务后再继续。</p>
        {review.failed ? <p role="alert">核对失败，请重试。</p> : null}
        {compareButton}
      </div></td></tr>
    );
  }

  const dueTimeStatus = getDueTimeStatus(task.dueAt, now);
  const submissionWindowStatus = getClassroomTaskSubmissionWindowStatus(
    classroomArchived, task.status, task.dueAt, task.allowLate, now,
  );
  const templateStatusBadge = getTemplateStatusBadge(task.taskStatus);
  const publisherLabel = getPublisherLabel(task.taskPublisher, currentUserId);
  const openEditor = () => begin({ task, action: "SETTINGS", draft: toClassroomTaskSettingsBaseline(task) });
  return (
    <tr ref={row} className="border-t border-zinc-100 align-top">
      <td className="px-4 py-3">
        <div className="space-y-1">
          {!onPage ? <p role="status">本页以外的待处理任务</p> : null}
          <p className="font-medium text-zinc-900">
            {taskTitle}
          </p>
          <p className="text-xs text-zinc-500">
            <ClassroomTaskInstanceLabel classroomTaskId={classroomTaskId} /> · 版本 {task.version}
          </p>
          {publisherLabel ? (
            <div>
              <span className="inline-flex w-fit items-center rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700">
                {publisherLabel}
              </span>
            </div>
          ) : null}
          {templateStatusBadge ? (
            <div>
              <span
                className={`inline-flex w-fit items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${templateStatusBadge.className}`}
              >
                {templateStatusBadge.label}
              </span>
            </div>
          ) : null}
        </div>
      </td>
      <td className="px-4 py-3">
        <span
          title={dueTimeStatus.title}
          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap ${dueTimeStatus.badgeClassName}`}
        >
          {dueTimeStatus.label}
        </span>
        <p className="mt-1 text-xs text-zinc-500">
          {toDisplayDate(task.dueAt)}
        </p>
      </td>
      <td className="px-4 py-3">
        {allowsClassroomTaskLateSubmission(task.allowLate) ? "是" : "否"}
      </td>
      <td className="px-4 py-3">
        {task.knowledgeModule}
      </td>
      <td className="px-4 py-3">
        <div className="min-w-32 space-y-2">
          <ClassroomTaskLifecycleActions
            task={task}
            classroomArchived={classroomArchived}
            disabled={!!operation || !!busy || paused}
            confirmation={!paused && !review && !busy && operation && operation.action !== "SETTINGS"
              ? operation.action : undefined}
            onRequest={(action) => begin({ task, action })}
            onCancel={() => begin(null)}
            onConfirm={submit}
            deleteButtonRef={deleteButton}
          />
          <span
            title={submissionWindowStatus.title}
            className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap ${submissionWindowStatus.badgeClassName}`}
          >
            {submissionWindowStatus.label}
          </span>
          {busy === "write" ? <p role="status">正在处理…</p> : null}
          {notice ? <p role="status" className="text-xs">{notice}</p> : null}
        </div>
      </td>
      <td className="px-4 py-3">
        <div className="space-y-2">
          <div className="flex flex-wrap gap-3">
            <Link
              href={paths.teacher.classroomTaskDetail(
                classroomId,
                classroomTaskId,
              )}
              className="text-blue-700 hover:underline"
            >
              任务详情
            </Link>
            <Link
              href={paths.teacher.classroomTaskSubmissions(
                classroomId,
                classroomTaskId,
              )}
              className="text-blue-700 hover:underline"
            >
              提交管理
            </Link>
          </div>
          {review && operation ? (
            <div ref={reviewPanel} tabIndex={-1} className="min-w-60 max-w-sm space-y-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-xs [overflow-wrap:anywhere]">
              <p role="alert">{review.reason}</p>
              <p>原操作 · {operation.action === "SETTINGS" ? "编辑设置" : details[operation.action].label} · {taskFacts(operation.task)}</p>
              {editing ? <p>原稿（可复制） · {editing.draft.dueAtLocal || "无截止时间"} · {editing.draft.allowLate ? "允许" : "禁止"}迟交</p> : null}
              {review.failed ? <p role="alert">核对失败，请重试。</p> : null}
              {review.checked && !checked ? <p role="alert">任务再次更新，请重新核对。</p> : null}
              {compareButton}
              {checked ? (
                <>
                  <p>最新正式记录 · {taskFacts(checked)}</p>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={secondary} onClick={() => begin(null)}>
                      {editing ? "放弃原稿，采用最新记录" : "已核对，结束本次操作"}
                    </button>
                    {editing && onPage && canEditClassroomTaskSettings(task.status) ? (
                      <button type="button" className={secondary} onClick={openEditor}>基于最新记录重新编辑</button>
                    ) : null}
                  </div>
                </>
              ) : null}
            </div>
          ) : editing ? (
            <EditClassroomTaskForm
              task={editing.task}
              draft={editing.draft}
              isSubmitting={!!busy}
              onChange={(draft) => { if (!inFlight.current) setOperation({ ...editing, draft }); }}
              onSave={submit}
              onCancel={() => begin(null)}
            />
          ) : canEditClassroomTaskSettings(task.status) ? (
            <button type="button" className={secondary} disabled={!!operation || !!busy} onClick={openEditor}>
              编辑设置
            </button>
          ) : null}
        </div>
      </td>
      <td className="px-4 py-3">
        <div className="flex flex-wrap gap-3">
          <Link
            href={paths.teacher.classroomTaskTrajectory(
              classroomId,
              classroomTaskId,
            )}
            className="text-blue-700 hover:underline"
          >
            学习轨迹
          </Link>
          <Link
            href={paths.teacher.classroomTaskReviewPack(
              classroomId,
              classroomTaskId,
            )}
            className="text-blue-700 hover:underline"
          >
            课堂复盘
          </Link>
          <Link
            href={paths.teacher.classroomTaskAiMetrics(
              classroomId,
              classroomTaskId,
            )}
            className="text-blue-700 hover:underline"
          >
            AI 指标
          </Link>
        </div>
      </td>
    </tr>
  );
}
