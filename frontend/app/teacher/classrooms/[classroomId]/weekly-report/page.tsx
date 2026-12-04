import Link from "next/link";
import { ErrorState } from "@/components/blocks/ErrorState";
import { PageHeader } from "@/components/blocks/PageHeader";
import { fetchJson, FetchJsonError } from "@/lib/api/client";
import { buildErrorDescription, extractRawDetail } from "@/lib/api/error-presenter";
import { toWeeklyReportResponse, type WeeklyReportResponse } from "@/lib/api/types-teacher";
import { paths } from "@/lib/routes/paths";
import { getAiFailureReasonLabel, getCommonErrorSummary } from "@/lib/ui/status";
import { getFeedbackTagLabel } from "@/lib/ui/feedback-tags";
import {
  buildQueryString,
  getSingleSearchParam,
  parseEnum,
  toDisplayDate,
  toDisplayText,
} from "@/lib/ui/format";

type WeeklyReportPageProps = {
  params: Promise<{ classroomId: string }>;
  searchParams: Promise<{ window?: string | string[] }>;
};

type ReportWindow = WeeklyReportResponse["window"];
const SUPPORTED_REPORT_WINDOWS = ["24h", "7d", "30d", "all"] as const;
const DISPLAY_REPORT_WINDOWS = ["7d", "30d", "all"] as const;
type DisplayReportWindow = (typeof DISPLAY_REPORT_WINDOWS)[number];
const REPORT_WINDOW_LABELS: Record<ReportWindow, string> = {
  "1h": "近1小时",
  "24h": "近24小时",
  "7d": "近7天",
  "30d": "近30天",
  all: "全部",
};

const toPercentText = (value: number): string => {
  const percent = value <= 1 ? value * 100 : value;
  const rounded = Math.round(percent * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
};

const toTopListText = (entries: Array<{ label: string; count: number }>, fallback: string) =>
  entries.slice(0, 5).map(({ label, count }, index) =>
    `${label === "—" ? `${fallback}${index + 1}` : label}（${count}）`,
  ).join("、");

const toOverviewGroups = ({ progress, aiHealth, topTags }: WeeklyReportResponse) => {
  const { jobs } = aiHealth;
  return [
    {
      key: "progress",
      title: "学习进度概览",
      rows: [
        { label: "已截止任务数", value: String(progress.dueClassroomTasks) },
        { label: "迟交次数", value: String(progress.lateSubmissionsCount) },
        { label: "迟交学生数", value: String(progress.lateStudentsCount) },
      ],
    },
    {
      key: "aiHealth",
      title: "AI 运行概览",
      rows: [
        { label: "AI 任务总数", value: String(jobs.total) },
        { label: "成功 / 失败", value: `${jobs.succeeded} / ${jobs.failed}` },
        { label: "排队中 / 处理中", value: `${jobs.pending} / ${jobs.running}` },
        { label: "终止任务数", value: String(jobs.dead) },
        { label: "限流占比", value: toPercentText(aiHealth.rateLimitRatio) },
        { label: "超时占比", value: toPercentText(aiHealth.timeoutRatio) },
      ],
    },
    {
      key: "risk",
      title: "风险与问题概览",
      rows: [
        {
          label: "高频标签",
          value: toTopListText(topTags.map(({ tag, count }) => ({ label: getFeedbackTagLabel(tag), count })), "标签"),
        },
        {
          label: "高频失败原因",
          value: toTopListText(aiHealth.errors.map(({ code, count }) => ({ label: getAiFailureReasonLabel(code), count })), "错误"),
        },
      ].filter(({ value }) => value.length > 0),
    },
  ].filter(({ rows }) => rows.length > 0);
};

const buildWindowHref = (classroomId: string, windowValue: DisplayReportWindow): string => {
  const query = buildQueryString({ window: windowValue });
  const basePath = paths.teacher.classroomWeeklyReport(classroomId);
  return query ? `${basePath}?${query}` : basePath;
};

type WeeklyReportViewModel =
  | {
      mode: "ready";
      data: WeeklyReportResponse;
    }
  | {
      mode: "error";
      status: number;
      description: string;
    };

export default async function WeeklyReportPage({ params, searchParams }: WeeklyReportPageProps) {
  const { classroomId } = await params;
  const query = await searchParams;
  const requestedWindow = parseEnum(getSingleSearchParam(query.window), SUPPORTED_REPORT_WINDOWS, "all");
  const queryString = buildQueryString({ window: requestedWindow });

  let viewModel: WeeklyReportViewModel = {
    mode: "error",
    status: 500,
    description: "加载班级周报失败，请稍后重试。",
  };

  try {
    const payload = await fetchJson<unknown>(
      `classrooms/${encodeURIComponent(classroomId)}/weekly-report?${queryString}`,
      {
        cache: "no-store",
      }
    );

    viewModel = {
      mode: "ready",
      data: toWeeklyReportResponse(payload),
    };
  } catch (error) {
    if (error instanceof FetchJsonError) {
      const detail = extractRawDetail(error);
      const summary =
        error.status === 403
          ? "无权限访问班级周报。"
          : getCommonErrorSummary(error.status, "加载班级周报");

      viewModel = {
        mode: "error",
        status: error.status,
        description: buildErrorDescription(summary, detail),
      };
    }
  }

  if (viewModel.mode === "error") {
    return (
      <ErrorState status={viewModel.status} title="班级周报加载失败" description={viewModel.description} />
    );
  }

  const { classroom, window, generatedAt, progress, atRisk, aiHealth } = viewModel.data;
  const classroomName = toDisplayText(classroom.name, "班级名称暂不可用");
  const summaryCards = [
    { label: "学生总数", value: progress.studentsCount },
    { label: "已发布任务数", value: progress.publishedClassroomTasks },
    { label: "有提交学生数", value: progress.distinctStudentsSubmitted },
    { label: "提交率", value: toPercentText(progress.submissionRate) },
    { label: "AI 成功率", value: toPercentText(aiHealth.successRate) },
    { label: "未提交学生数", value: atRisk.notSubmittedStudentsCount },
  ];
  const overviewGroups = toOverviewGroups(viewModel.data);
  const generatedAtText = toDisplayDate(generatedAt);
  const compatibilityHint = window === "24h" || window === "1h" ? "（旧链接兼容）" : "";

  return (
    <section className="space-y-4">
      <PageHeader
        title="班级周报"
        description={`班级：${classroomName} · 统计窗口：${REPORT_WINDOW_LABELS[window]}`}
        actions={
          <div className="flex items-center gap-3 text-sm">
            <Link href={paths.teacher.classroomDashboard(classroomId)} className="text-blue-700 hover:underline">
              返回班级看板
            </Link>
            <Link href={paths.teacher.classroomProcessAssessment(classroomId)} className="text-blue-700 hover:underline">
              过程性评价
            </Link>
          </div>
        }
      />

      <section className="rounded-lg border border-zinc-200 bg-white p-4 text-sm">
        <p className="font-medium text-zinc-900">筛选</p>
        <div className="mt-2 flex flex-wrap items-center gap-4 text-zinc-700">
          <div className="flex items-center gap-2">
            <span>统计窗口:</span>
            {DISPLAY_REPORT_WINDOWS.map((windowValue) => {
              const isActive = windowValue === window;
              return (
                <Link
                  key={windowValue}
                  href={buildWindowHref(classroomId, windowValue)}
                  className={isActive ? "font-semibold text-blue-700" : "text-blue-700 hover:underline"}
                >
                  {REPORT_WINDOW_LABELS[windowValue]}
                </Link>
              );
            })}
            <span className="text-zinc-500">
              当前：{REPORT_WINDOW_LABELS[window]}
              {compatibilityHint}
            </span>
          </div>
        </div>
        <p className="mt-2 text-xs text-zinc-500">统计生成于：{generatedAtText}</p>
      </section>

      <section className="rounded-lg border border-zinc-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-zinc-900">周报摘要</h2>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {summaryCards.map((card) => (
            <article key={card.label} className="rounded-md border border-zinc-200 bg-zinc-50 p-3">
              <p className="text-xs text-zinc-500">{card.label}</p>
              <p className="mt-1 text-lg font-semibold text-zinc-900">{card.value}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="rounded-lg border border-zinc-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-zinc-900">周报概览</h2>
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          {overviewGroups.map((group) => (
            <article key={group.key} className="rounded-md border border-zinc-200 bg-zinc-50 p-3">
              <p className="text-xs font-medium text-zinc-600">{group.title}</p>
              <dl className="mt-2 space-y-1 text-sm text-zinc-700">
                {group.rows.map((row) => (
                  <div key={row.label} className="flex items-start justify-between gap-2">
                    <dt className="text-zinc-600">{row.label}</dt>
                    <dd className="text-right font-medium text-zinc-800">{row.value}</dd>
                  </div>
                ))}
              </dl>
            </article>
          ))}
        </div>
      </section>
    </section>
  );
}
