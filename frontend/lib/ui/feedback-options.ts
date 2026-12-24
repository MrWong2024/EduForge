export const FEEDBACK_SEVERITIES = ["INFO", "WARN", "ERROR"] as const;

export type FeedbackSeverityValue = (typeof FEEDBACK_SEVERITIES)[number];

const FEEDBACK_SEVERITY_LABELS: Record<FeedbackSeverityValue, string> = {
  INFO: "INFO - 提示",
  WARN: "WARN - 警告",
  ERROR: "ERROR - 错误",
};

export const getFeedbackSeverityLabel = (value: unknown): string => {
  if (
    value === undefined ||
    value === null ||
    (typeof value === "string" && !value.trim())
  ) {
    return "—";
  }
  const severity = FEEDBACK_SEVERITIES.find((item) => item === value);
  return severity ? FEEDBACK_SEVERITY_LABELS[severity] : "未知程度";
};

export const getFeedbackSourceLabel = (value: unknown): string => {
  if (value === "TEACHER") return "教师反馈";
  if (value === "AI") return "AI 辅助反馈";
  return "其他反馈（来源未识别）";
};

export const normalizeFeedbackSeverity = (
  value: string | undefined,
): FeedbackSeverityValue =>
  FEEDBACK_SEVERITIES.includes(value as FeedbackSeverityValue)
    ? (value as FeedbackSeverityValue)
    : "INFO";
