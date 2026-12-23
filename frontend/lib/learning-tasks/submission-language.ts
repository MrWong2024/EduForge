export const SUBMISSION_LANGUAGE_OPTIONS = [
  { value: "auto", label: "自动识别（默认）" },
  { value: "java", label: "Java" },
  { value: "javascript", label: "JavaScript" },
  { value: "typescript", label: "TypeScript" },
  { value: "python", label: "Python" },
  { value: "c", label: "C" },
  { value: "cpp", label: "C++" },
  { value: "other", label: "Other" },
] as const;

export function getSubmissionLanguageLabel(language: string): string {
  return SUBMISSION_LANGUAGE_OPTIONS.find((option) => option.value === language)?.label ?? language;
}
