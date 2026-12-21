import { cn } from "cn";
import type { SVGProps } from "react";

import type { Connection } from "@/ipc/bindings/protocol";

/** The three-layer stack and table grid from the Strata logo, in the Lummina palette. */
export function StrataMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 80 80" aria-hidden="true" {...props}>
      <ellipse cx="40" cy="25" rx="32" ry="16" fill="var(--oro)" />
      <path
        d="M38 14.5v7H20c1-4 9-7 18-7zM42 14.5v7h18c-1-4-9-7-18-7zM38 25v9c-10 0-18-3.5-19-9zM42 25v9c10 0 18-3.5 19-9z"
        fill="var(--noche)"
      />
      <path
        d="M8 33c3 8 16 13 32 13s29-5 32-13v9c0 8-14 14.5-32 14.5S8 50 8 42z"
        fill="var(--terracota)"
      />
      <path
        d="M8 50.5c3 8 16 13 32 13s29-5 32-13v7C72 66 58 72.5 40 72.5S8 66 8 57.5z"
        fill="var(--crema)"
      />
    </svg>
  );
}

/** Lummina's link motif: a solid block is a key, a hollow frame with a stem points at one. */
export function KeyGlyph({
  kind,
  className,
  ...props
}: { kind: "primary" | "foreign" } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={cn("key-glyph", className)}
      {...props}
    >
      {kind === "primary" ? (
        <rect x="3" y="3" width="10" height="10" fill="var(--oro)" />
      ) : (
        <>
          <rect x="1.5" y="3.5" width="8" height="8" stroke="var(--terracota)" strokeWidth="2" />
          <path d="M10.5 7.5H16" stroke="var(--oro)" strokeWidth="2" />
        </>
      )}
    </svg>
  );
}

export const environmentLabels: Record<Connection["env"], string> = {
  dev: "Development",
  staging: "Staging",
  prod: "Production",
};

export function EnvironmentTag({ env, short }: { env: Connection["env"]; short?: boolean }) {
  return (
    <span className="env-tag" data-env={env} title={environmentLabels[env]}>
      {short && env === "dev" ? "Dev" : environmentLabels[env]}
    </span>
  );
}
