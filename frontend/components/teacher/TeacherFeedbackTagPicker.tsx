import {
  FEEDBACK_TAG_OPTIONS,
  type FeedbackTagValue,
} from "@/lib/ui/feedback-tags";

export function TeacherFeedbackTagPicker({
  tags,
  disabled,
  onChange,
}: {
  tags: FeedbackTagValue[];
  disabled: boolean;
  onChange: (tags: FeedbackTagValue[]) => void;
}) {
  return (
    <fieldset disabled={disabled} className="mt-3 block min-w-0 text-sm">
      <legend className="mb-2 block text-zinc-700">
        问题标签（可选，多选）
      </legend>
      <div className="max-h-44 overflow-auto rounded-md border border-zinc-300 p-2">
        <div className="grid gap-2 sm:grid-cols-2">
          {FEEDBACK_TAG_OPTIONS.map(({ value, label }) => (
            <label
              key={value}
              className="flex min-w-0 items-center gap-2 text-xs text-zinc-700"
            >
              <input
                type="checkbox"
                checked={tags.includes(value)}
                onChange={(event) => onChange(event.target.checked
                  ? [...tags, value]
                  : tags.filter((tag) => tag !== value))}
                className="h-4 w-4 shrink-0 rounded border-zinc-300"
              />
              <span className="break-words">{label}</span>
            </label>
          ))}
        </div>
      </div>
      <span className="mt-1 block text-xs text-zinc-500">
        仅选择本条反馈指出的问题，没有合适的标签可以不选。
      </span>
    </fieldset>
  );
}
