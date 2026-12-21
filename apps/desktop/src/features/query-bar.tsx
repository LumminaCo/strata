import { ChevronDown, Ellipsis, Lock, Play, Square, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";

import { environmentLabels } from "@/components/brand";
import { DatabaseIcon } from "@/components/database-icon";
import { Button } from "@/components/ui/button";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "@/components/ui/menu";
import { Select } from "@/components/ui/select";
import { shortcuts } from "@/features/keymap";
import type { Activity } from "@/features/use-workspace";
import type { Connection, RunMode } from "@/ipc/bindings/protocol";

/** The written side of the environment color, so the color never carries the meaning alone. */
export function EnvironmentNote({ profile }: { profile: Connection }) {
  if (profile.env === "dev" && !profile.readOnly) return null;
  return (
    <span className="bar-env" data-testid="environment">
      {profile.env === "prod" && <TriangleAlert aria-hidden="true" />}
      {profile.env !== "dev" && <span>{environmentLabels[profile.env]}</span>}
      {profile.readOnly && (
        <>
          <Lock aria-hidden="true" />
          <span>Read-only</span>
        </>
      )}
    </span>
  );
}

export function QueryBar({
  profile,
  active,
  pickers,
  timer,
  savedPath,
  onRun,
  onStop,
  onFormat,
  onOpenFile,
  onSave,
  onToggleDbmsOutput,
  onTransactionMode,
  onFinishTransaction,
  onToggleConnection,
}: {
  profile?: Connection;
  active: Activity;
  pickers: ReactNode;
  timer: ReactNode;
  savedPath?: string;
  onRun: (mode: RunMode, keepResults?: boolean) => void;
  onStop: () => void;
  onFormat: () => void;
  onOpenFile: () => void;
  onSave: (saveAs: boolean) => void;
  onToggleDbmsOutput: () => void;
  onTransactionMode: (manual: boolean) => void;
  onFinishTransaction: (commit: boolean) => void;
  onToggleConnection: () => void;
}) {
  const busy = !!active.busy;
  const blocked = !profile || busy;
  const openCursor = active.results.some((item) => item.more);

  return (
    <div className="context-bar" role="toolbar" aria-label="Query">
      {busy ? (
        <div className="run-split" data-running="true">
          <button
            type="button"
            title={shortcuts.stop}
            disabled={active.busy === "Stopping"}
            onClick={onStop}
          >
            <Square aria-hidden="true" /> Stop
          </button>
        </div>
      ) : (
        <div className="run-split">
          <button
            type="button"
            title={shortcuts.run}
            disabled={blocked}
            onClick={() => onRun("statement")}
          >
            <Play aria-hidden="true" /> Run
          </button>
          <Menu>
            <MenuTrigger className="run-more" aria-label="More ways to run" disabled={blocked}>
              <ChevronDown aria-hidden="true" />
            </MenuTrigger>
            <MenuContent>
              <MenuItem onClick={() => onRun("statement")}>
                Run statement
                <MenuShortcut>{shortcuts.run}</MenuShortcut>
              </MenuItem>
              <MenuItem onClick={() => onRun("statement", true)}>
                Run in new result tab
                <MenuShortcut>{shortcuts.runInNewTab}</MenuShortcut>
              </MenuItem>
              <MenuItem onClick={() => onRun("script")}>
                Run script
                <MenuShortcut>{shortcuts.script}</MenuShortcut>
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      )}
      {timer && <span className="bar-timer">{timer}</span>}
      {profile && (
        <div className="bar-target">
          <span className="bar-on">on</span>
          <DatabaseIcon kind={profile.kind} />
          <strong title={profile.name}>{profile.name}</strong>
          {pickers}
        </div>
      )}
      {profile && <EnvironmentNote profile={profile} />}
      <div className="bar-end">
        {active.transaction?.open ? (
          <>
            <span className="bar-transaction">Transaction open</span>
            <Button variant="outline" disabled={busy} onClick={() => onFinishTransaction(false)}>
              Roll back
            </Button>
            <Button
              className="bar-commit"
              disabled={busy}
              onClick={() => onFinishTransaction(true)}
            >
              Commit
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              className="bar-wide"
              title={shortcuts.explain}
              disabled={blocked}
              onClick={() => onRun("explain")}
            >
              Explain
            </Button>
            <Button
              variant="ghost"
              className="bar-wide"
              title={shortcuts.format}
              disabled={!profile}
              onClick={onFormat}
            >
              Format
            </Button>
            {active.session && (
              <Select
                className="bar-select bar-mode"
                aria-label="Transaction mode"
                size="sm"
                value={active.transaction?.manual ? "manual" : "auto"}
                disabled={busy}
                onValueChange={(mode) => onTransactionMode(mode === "manual")}
                items={[
                  { value: "auto", label: "Auto-commit" },
                  { value: "manual", label: "Manual commit" },
                ]}
              />
            )}
          </>
        )}
        <Menu>
          <MenuTrigger
            render={<Button variant="ghost" size="icon-sm" />}
            aria-label="More query actions"
            title="More"
          >
            <Ellipsis />
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem disabled={blocked} onClick={() => onRun("explain")}>
              Explain statement
              <MenuShortcut>{shortcuts.explain}</MenuShortcut>
            </MenuItem>
            <MenuItem disabled={!profile} onClick={onFormat}>
              Format SQL
              <MenuShortcut>{shortcuts.format}</MenuShortcut>
            </MenuItem>
            {openCursor && !busy && (
              <MenuItem onClick={onStop}>
                Close open result
                <MenuShortcut>{shortcuts.stop}</MenuShortcut>
              </MenuItem>
            )}
            <MenuSeparator />
            <MenuItem disabled={!profile} onClick={onOpenFile}>
              Open SQL file
              <MenuShortcut>{shortcuts.openSql}</MenuShortcut>
            </MenuItem>
            <MenuItem title={savedPath} onClick={() => onSave(false)}>
              Save SQL file
              <MenuShortcut>{shortcuts.saveSql}</MenuShortcut>
            </MenuItem>
            <MenuItem onClick={() => onSave(true)}>
              Save as
              <MenuShortcut>{shortcuts.saveSqlAs}</MenuShortcut>
            </MenuItem>
            <MenuSeparator />
            {profile?.kind === "oracle" && (
              <MenuItem disabled={!active.session || busy} onClick={onToggleDbmsOutput}>
                {active.dbmsOutput ? "Turn off DBMS Output" : "Turn on DBMS Output"}
              </MenuItem>
            )}
            <MenuItem disabled={blocked} onClick={onToggleConnection}>
              {active.session ? "Disconnect this tab" : "Connect this tab"}
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    </div>
  );
}
