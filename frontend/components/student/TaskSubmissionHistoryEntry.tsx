import Link from "next/link";
import type { ReactNode } from "react";
import type { MyTaskDetailResponse } from "@/lib/api/types-student";
import { FEEDBACK_SEVERITIES, FEEDBACK_TYPES, getFeedbackSeverityLabel, getFeedbackTypeLabel } from "@/lib/ui/feedback-options";
import { getFeedbackTagLabel } from "@/lib/ui/feedback-tags";
import { toDisplayDate } from "@/lib/ui/format";

type AiFeedbackPreviewItem = {
  type: (typeof FEEDBACK_TYPES)[number];
  severity: (typeof FEEDBACK_SEVERITIES)[number];
  message: string;
  suggestion?: string;
  tags?: string[];
};

function readAiFeedbackPreview(value: unknown): AiFeedbackPreviewItem[] | null {
  if (!Array.isArray(value)) return null;
  const items: AiFeedbackPreviewItem[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    const { source, message, suggestion, tags } = record;
    if (source === "TEACHER") continue;
    const type = FEEDBACK_TYPES.find((option) => option === record.type);
    const severity = FEEDBACK_SEVERITIES.find((option) => option === record.severity);
    if (
      source !== "AI" || !type || !severity ||
      typeof message !== "string" || message.length === 0 ||
      (suggestion !== undefined && typeof suggestion !== "string") ||
      (tags !== undefined && (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")))
    ) return null;
    items.push({ type, severity, message, suggestion, tags });
  }
  return items;
}

type TaskSubmissionHistoryEntryProps = {
  submission: MyTaskDetailResponse["submissions"][number];
  aiStatus: ReactNode;
  feedbackHref: string | null;
  includeFeedbackItems: boolean;
};

export function TaskSubmissionHistoryEntry({
  submission,
  aiStatus,
  feedbackHref,
  includeFeedbackItems,
}: TaskSubmissionHistoryEntryProps) {
  const { attemptNo, createdAt, feedbackItems } = submission;
  const items = includeFeedbackItems ? readAiFeedbackPreview(feedbackItems) : null;

  return (
    <tbody>
      <tr className="border-t border-zinc-100">
        <td className="px-4 py-3">{attemptNo}</td>
        <td className="px-4 py-3">
          {toDisplayDate(typeof createdAt === "string" ? createdAt : null)}
        </td>
        <td className="px-4 py-3">{aiStatus}</td>
        <td className="px-4 py-3">
          {feedbackHref ? (
            <Link href={feedbackHref} className="text-blue-700 hover:underline">
              查看反馈
            </Link>
          ) : (
            <span className="text-zinc-500">缺少提交标识</span>
          )}
        </td>
      </tr>
      {includeFeedbackItems ? (
        <tr>
          <td colSpan={4} className="bg-zinc-50 px-4 pb-4 pt-3 [overflow-wrap:anywhere]">
            <h3 className="font-medium text-zinc-900">
              第 {attemptNo} 次提交的 AI 反馈预览
            </h3>
            {items === null ? (
              <p className="mt-2 text-zinc-600">本次 AI 反馈预览暂不可用</p>
            ) : items.length === 0 ? (
              <p className="mt-2 text-zinc-600">本次暂无 AI 反馈预览</p>
            ) : (
              <ol className="mt-2 space-y-2">
                {items.map(({ type, severity, message, suggestion, tags }, index) => (
                    <li key={index} className="space-y-1 rounded-md border border-zinc-200 bg-white p-3">
                      <p className="text-xs text-zinc-600">
                        {getFeedbackTypeLabel(type)} · {getFeedbackSeverityLabel(severity)}
                      </p>
                      <p className="whitespace-pre-wrap text-zinc-900">{message}</p>
                      {suggestion !== undefined && suggestion.length > 0 ? (
                        <p className="whitespace-pre-wrap text-zinc-700">建议：{suggestion}</p>
                      ) : null}
                      {tags && tags.length > 0 ? (
                        <p className="text-xs text-zinc-600">
                          标签：{tags.map(getFeedbackTagLabel).join("、")}
                        </p>
                      ) : null}
                    </li>
                ))}
              </ol>
            )}
          </td>
        </tr>
      ) : null}
    </tbody>
  );
}
