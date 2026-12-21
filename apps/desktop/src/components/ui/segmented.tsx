import { cn } from "cn";
import type { ReactNode } from "react";

/** A short set of exclusive options, all visible. Native radios keep the arrow keys working. */
export function Segmented<Value extends string>({
  name,
  value,
  items,
  onValueChange,
  className,
  "aria-label": label,
}: {
  name: string;
  value: Value;
  items: ReadonlyArray<{ value: Value; label: ReactNode; disabled?: boolean; title?: string }>;
  onValueChange: (value: Value) => void;
  className?: string;
  "aria-label": string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className={cn("segmented", className)}>
      {items.map((item) => (
        <label key={item.value} title={item.title} data-disabled={item.disabled || undefined}>
          <input
            type="radio"
            className="sr-only"
            name={name}
            value={item.value}
            checked={value === item.value}
            disabled={item.disabled}
            onChange={() => onValueChange(item.value)}
          />
          {item.label}
        </label>
      ))}
    </div>
  );
}
