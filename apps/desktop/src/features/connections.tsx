import { Check, ChevronRight, Link2 } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import { DatabaseIcon } from "@/components/database-icon";
import { SqlText } from "@/components/sql-text";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { Connection, DriverOptions } from "@/ipc/bindings/protocol";
import { browserMode, dispatch, errorMessage } from "@/ipc/client";
import { shortVersion } from "@/lib/server-version";

const environments = [
  { value: "dev", label: "Development", note: "Asks only when WHERE is missing" },
  { value: "staging", label: "Staging", note: "Asks only when WHERE is missing" },
  { value: "prod", label: "Production", note: "Asks before statements that may write" },
] as const;

const tlsLabels: Record<Connection["tls"], string> = {
  prefer: "Prefer",
  disable: "Disable",
  require: "Require",
  "verify-ca": "Verify CA",
  "verify-full": "Verify full",
};

/** One line for the options that stay folded, so nothing important is hidden. */
export function summarizeOptions(profile: Connection): string {
  const options = profile.options;
  const encryption = options?.encryption ?? (options?.encrypt === false ? "off" : "on");
  const parts = [
    profile.kind === "sqlserver"
      ? `encryption ${encryption}`
      : `TLS ${tlsLabels[profile.tls].toLowerCase()}`,
  ];
  if (options?.role) parts.push(options.role);
  parts.push(
    options?.session_mode === "shared"
      ? "shared session"
      : options?.session_mode === "pool"
        ? `pool of ${options.pool_size ?? 4}`
        : "independent sessions",
  );
  if (profile.folder?.trim()) parts.push(`folder ${profile.folder.trim()}`);
  return parts.join(", ");
}

export function defaultConnectionSecret(isBrowserMode = browserMode): Connection["secret"] {
  return isBrowserMode ? "prompt" : "keychain";
}

export function secretAfterUrlPaste(
  currentSecret: Connection["secret"],
  parsedPassword: string | null,
  isBrowserMode = browserMode,
): Connection["secret"] {
  if (parsedPassword === null) return currentSecret;
  return defaultConnectionSecret(isBrowserMode);
}

export const emptyConnection: Connection = {
  id: null,
  name: "",
  kind: "postgres",
  env: "dev",
  host: "",
  port: 5432,
  database: "postgres",
  user: "",
  secret: defaultConnectionSecret(),
  readOnly: false,
  agentAccess: "none",
  allowAgentDdl: false,
  tls: "prefer",
  color: null,
  options: null,
  folder: null,
};

const emptyOptions: DriverOptions = {
  session_mode: "independent",
  pool_size: null,
  instance: null,
  auth: null,
  encrypt: null,
  encryption: null,
  trust_server_cert: null,
  service_name: null,
  sid: null,
  descriptor: null,
  role: null,
  wallet: null,
};

export interface ConnectionFormProps {
  initial: Connection;
  getEditSession?: (
    profile: Connection,
  ) => { password?: string; transactionAtRisk: boolean } | undefined;
  onSave: (profile: Connection, enteredPassword?: string) => void;
  onCancel?: () => void;
  onBusyChange?: (busy: boolean) => void;
  footer?: "dialog" | "inline";
}

export function ConnectionForm({
  initial,
  getEditSession,
  onSave,
  onCancel,
  onBusyChange,
  footer = "dialog",
}: ConnectionFormProps) {
  const [profile, setProfile] = useState(initial);
  const [password, setPassword] = useState<string>();
  const [url, setUrl] = useState("");
  const [envVariable, setEnvVariable] = useState(
    initial.secret.startsWith("env:") ? initial.secret.slice(4) : "",
  );
  const [busy, setBusy] = useState(false);
  const [confirmSave, setConfirmSave] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const options = profile.options ?? emptyOptions;
  const windowsAuth = profile.kind === "sqlserver" && options.auth === "windows";
  const source = windowsAuth
    ? "windows"
    : profile.secret.startsWith("env:")
      ? "env"
      : profile.secret;

  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  useEffect(() => {
    onBusyChangeRef.current?.(busy);
    return () => {
      if (busy) onBusyChangeRef.current?.(false);
    };
  }, [busy]);

  function option<K extends keyof DriverOptions>(key: K, value: DriverOptions[K]) {
    field("options", { ...options, [key]: value });
  }

  function field<K extends keyof Connection>(key: K, value: Connection[K]) {
    setProfile((current) => ({ ...current, [key]: value }));
    setFeedback(undefined);
  }

  /** Production and read-only connections never let agents write. */
  function restrict(change: Partial<Connection>) {
    setProfile((current) => {
      const next = { ...current, ...change };
      if ((next.env === "prod" || next.readOnly) && next.agentAccess === "write")
        return { ...next, agentAccess: "read", allowAgentDdl: false };
      return next;
    });
    setFeedback(undefined);
  }

  function connection() {
    return {
      ...profile,
      secret:
        source === "env" ? `env:${envVariable.trim()}` : source === "windows" ? "prompt" : source,
    };
  }

  async function action(work: () => Promise<void>) {
    setBusy(true);
    setFeedback(undefined);
    try {
      await work();
    } catch (error) {
      setFeedback({ text: errorMessage(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  const session = getEditSession?.(connection());

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (session?.transactionAtRisk) {
      setConfirmSave(true);
      return;
    }
    saveConnection();
  }

  function saveConnection() {
    setConfirmSave(false);
    void action(async () => {
      const submittedPassword = source === "keychain" || source === "prompt" ? password : undefined;
      const saved = await dispatch("save_connection", {
        profile: connection(),
        password: submittedPassword,
      });
      onSave(saved, source === "prompt" ? submittedPassword : undefined);
    });
  }

  function test() {
    void action(async () => {
      const submittedPassword = source === "keychain" || source === "prompt" ? password : undefined;
      const result = await dispatch("test_connection", {
        profile: connection(),
        password: submittedPassword ?? session?.password,
      });
      setFeedback({
        text: `Connected in ${result.elapsedMs} ms, ${shortVersion(result.version)}`,
      });
    });
  }

  function paste() {
    void action(async () => {
      const { password: parsedPassword, ...details } = await dispatch("parse_connection_url", {
        url,
      });
      if (initial.id && details.kind !== initial.kind)
        throw new Error("The URL uses a different database driver.");
      setProfile((current) => ({
        ...current,
        ...details,
        options: {
          ...(details.options ?? emptyOptions),
          session_mode: options.session_mode,
          pool_size: options.pool_size,
        },
        name: current.name || details.database || details.host,
        secret: secretAfterUrlPaste(current.secret, parsedPassword),
      }));
      if (parsedPassword !== null) setPassword(parsedPassword || undefined);
      setUrl("");
    });
  }

  function oracleFixture() {
    setProfile({
      ...emptyConnection,
      id: profile.id,
      name: "Local Oracle",
      kind: "oracle",
      host: "oracle",
      port: 1521,
      database: "FREEPDB1",
      user: "hr",
      secret: "env:ORACLE_APP_PASSWORD",
    });
    setEnvVariable("ORACLE_APP_PASSWORD");
    setPassword(undefined);
    setFeedback(undefined);
  }

  function sqlServerFixture() {
    setProfile({
      ...emptyConnection,
      id: profile.id,
      name: "Local SQL Server",
      kind: "sqlserver",
      host: "mssql",
      port: 1433,
      database: "AdventureWorksLT2022",
      user: "sa",
      secret: "env:SQLCMDPASSWORD",
      options: { ...emptyOptions, encryption: "on", trust_server_cert: true },
    });
    setEnvVariable("SQLCMDPASSWORD");
    setPassword(undefined);
    setFeedback(undefined);
  }

  function localFixture() {
    setProfile({
      ...emptyConnection,
      id: profile.id,
      name: "Local PostgreSQL",
      host: "postgres",
      database: "pagila",
      user: "postgres",
      secret: "env:POSTGRES_PASSWORD",
    });
    setEnvVariable("POSTGRES_PASSWORD");
    setPassword(undefined);
    setFeedback(undefined);
  }

  const actions = (
    <>
      {footer === "inline" && onCancel && (
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      )}
      <Button type="button" variant="outline" disabled={busy} onClick={test}>
        Test connection
      </Button>
      <Button type="submit" disabled={busy}>
        Save connection
      </Button>
    </>
  );

  return (
    <>
      {browserMode && import.meta.env.DEV && !initial.id && (
        <div className="connection-fixtures">
          <Button type="button" variant="ghost" disabled={busy} onClick={localFixture}>
            <DatabaseIcon kind="postgres" /> Use local PostgreSQL
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={sqlServerFixture}>
            <DatabaseIcon kind="sqlserver" /> Use local SQL Server
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={oracleFixture}>
            <DatabaseIcon kind="oracle" /> Use local Oracle
          </Button>
        </div>
      )}
      <form
        onSubmit={save}
        className="connection-form"
        onInvalidCapture={(event) => {
          // A folded field cannot take focus, so open its group before the browser reports it.
          if ((event.target as HTMLElement).closest("details")) setMoreOpen(true);
        }}
      >
        <fieldset disabled={busy} className="connection-fields">
          <div className="connection-details">
            <div className="connection-url">
              <Link2 aria-hidden="true" />
              <Input
                aria-label="Connection URL"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="Paste a connection URL to fill everything in"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  if (url.trim()) paste();
                }}
              />
              {url.trim() && (
                <Button type="button" variant="link" size="text" onClick={paste}>
                  Fill in
                </Button>
              )}
            </div>
            <Segmented
              name="connection-kind"
              className="connection-engine"
              aria-label="Database engine"
              value={profile.kind}
              onValueChange={(kind) => {
                setProfile((current) => ({
                  ...current,
                  kind,
                  options: null,
                  port: kind === "sqlserver" ? 1433 : kind === "oracle" ? 1521 : 5432,
                  database:
                    kind === "sqlserver" ? "master" : kind === "oracle" ? "FREEPDB1" : "postgres",
                }));
              }}
              items={(
                [
                  ["postgres", "PostgreSQL"],
                  ["sqlserver", "SQL Server"],
                  ["oracle", "Oracle"],
                ] as const
              ).map(([value, label]) => ({
                value,
                disabled: !!initial.id && value !== profile.kind,
                label: (
                  <>
                    <DatabaseIcon kind={value} />
                    {label}
                  </>
                ),
              }))}
            />
            <Field name="connection-name" label="Name">
              <Input
                id="connection-name"
                required
                value={profile.name}
                onChange={(event) => field("name", event.target.value)}
              />
            </Field>
            <div className="endpoint-fields">
              <Field name="connection-host" label="Host">
                <Input
                  id="connection-host"
                  required
                  value={profile.host}
                  onChange={(event) => field("host", event.target.value)}
                />
              </Field>
              <Field name="connection-port" label="Port">
                <Input
                  id="connection-port"
                  type="number"
                  min={1}
                  max={65535}
                  required
                  value={profile.port || ""}
                  onChange={(event) => field("port", Number(event.target.value))}
                />
              </Field>
            </div>
            <div className="connection-pair">
              <Field
                name="connection-db"
                label={profile.kind === "oracle" ? "Service name" : "Database"}
              >
                <Input
                  id="connection-db"
                  required
                  value={profile.database}
                  onChange={(event) => field("database", event.target.value)}
                />
              </Field>
              <Field name="connection-user" label="User">
                <Input
                  id="connection-user"
                  required={!windowsAuth}
                  disabled={windowsAuth}
                  value={profile.user}
                  onChange={(event) => field("user", event.target.value)}
                />
              </Field>
            </div>
            <div className="connection-pair">
              {source === "env" ? (
                <Field name="connection-variable" label="Variable name">
                  <Input
                    id="connection-variable"
                    required
                    value={envVariable}
                    placeholder="PG_PASSWORD"
                    onChange={(event) => setEnvVariable(event.target.value)}
                  />
                </Field>
              ) : (
                !windowsAuth && (
                  <Field
                    name="connection-password"
                    label={source === "prompt" ? "Password (session only)" : "Password"}
                  >
                    <Input
                      id="connection-password"
                      type="password"
                      autoComplete="off"
                      required={
                        source === "keychain" && !(initial.secret === "keychain" && initial.id)
                      }
                      value={password ?? ""}
                      placeholder={
                        source === "keychain"
                          ? initial.secret === "keychain" && initial.id
                            ? "Keep saved password"
                            : "Saved in OS keychain"
                          : session?.password !== undefined
                            ? "Keep session password"
                            : "Not saved for future sessions"
                      }
                      onChange={(event) => setPassword(event.target.value || undefined)}
                    />
                  </Field>
                )
              )}
              <Field name="connection-secret" label="Password from">
                <Select
                  id="connection-secret"
                  value={source}
                  onValueChange={(chosen) => {
                    setProfile((current) => ({
                      ...current,
                      secret: chosen === "env" ? "env:" : chosen === "windows" ? "prompt" : chosen,
                      options:
                        current.kind === "sqlserver"
                          ? { ...options, auth: chosen === "windows" ? "windows" : null }
                          : current.options,
                    }));
                    if (chosen === "env" || chosen === "windows") setPassword(undefined);
                  }}
                  items={[
                    ...(browserMode ? [] : [{ value: "keychain", label: "OS keychain" }]),
                    { value: "prompt", label: "Prompt for password" },
                    { value: "env", label: "Environment variable" },
                    ...(profile.kind === "sqlserver" &&
                    !browserMode &&
                    navigator.userAgent.includes("Windows")
                      ? [{ value: "windows", label: "Windows integrated" }]
                      : []),
                  ]}
                />
              </Field>
            </div>
            <details
              className="connection-more"
              open={moreOpen}
              onToggle={(event) => setMoreOpen(event.currentTarget.open)}
            >
              <summary>
                <ChevronRight aria-hidden="true" />
                <strong>More options</strong>
                {!moreOpen && <span>{summarizeOptions(profile)}</span>}
              </summary>
              <div className="connection-more-fields">
                {profile.kind === "sqlserver" ? (
                  <>
                    <Field name="connection-instance" label="Named instance">
                      <Input
                        id="connection-instance"
                        value={options.instance ?? ""}
                        onChange={(event) => option("instance", event.target.value || null)}
                      />
                    </Field>
                    <Field name="connection-encrypt" label="Encryption">
                      <Select
                        id="connection-encrypt"
                        value={options.encryption ?? (options.encrypt === false ? "off" : "on")}
                        onValueChange={(encryption) => option("encryption", encryption)}
                        items={[
                          { value: "on", label: "On" },
                          { value: "off", label: "Off" },
                          { value: "strict", label: "Strict" },
                        ]}
                      />
                    </Field>
                    <Label className="connection-check">
                      <input
                        type="checkbox"
                        checked={!!options.trust_server_cert && options.encryption !== "strict"}
                        disabled={options.encryption === "strict"}
                        onChange={(event) => option("trust_server_cert", event.target.checked)}
                      />
                      Trust server certificate
                    </Label>
                  </>
                ) : (
                  <Field name="connection-tls" label="TLS">
                    <Select
                      id="connection-tls"
                      value={profile.tls}
                      onValueChange={(tls) => field("tls", tls)}
                      items={[
                        { value: "prefer", label: "Prefer" },
                        { value: "disable", label: "Disable" },
                        { value: "require", label: "Require" },
                        { value: "verify-ca", label: "Verify CA" },
                        { value: "verify-full", label: "Verify full" },
                      ]}
                    />
                  </Field>
                )}
                {profile.kind === "oracle" && (
                  <>
                    <Field name="connection-sid" label="SID (optional)">
                      <Input
                        id="connection-sid"
                        value={options.sid ?? ""}
                        onChange={(event) => option("sid", event.target.value || null)}
                      />
                    </Field>
                    <Field name="connection-role" label="Oracle role">
                      <Select
                        id="connection-role"
                        value={options.role ?? ""}
                        onValueChange={(role) => option("role", role || null)}
                        items={[
                          { value: "", label: "Default" },
                          { value: "SYSDBA", label: "SYSDBA" },
                          { value: "SYSOPER", label: "SYSOPER" },
                        ]}
                      />
                    </Field>
                    <Field name="connection-descriptor" label="TNS descriptor (optional)">
                      <Input
                        id="connection-descriptor"
                        value={options.descriptor ?? ""}
                        onChange={(event) => option("descriptor", event.target.value || null)}
                      />
                    </Field>
                    <Field name="connection-wallet" label="Wallet path (optional)">
                      <Input
                        id="connection-wallet"
                        value={options.wallet ?? ""}
                        onChange={(event) => option("wallet", event.target.value || null)}
                      />
                    </Field>
                  </>
                )}
                <div className="session-fields">
                  <Field name="connection-session-mode" label="Sessions">
                    <Select
                      id="connection-session-mode"
                      value={options.session_mode}
                      onValueChange={(mode) =>
                        field("options", {
                          ...options,
                          session_mode: mode,
                          pool_size: mode === "pool" ? (options.pool_size ?? 4) : null,
                        })
                      }
                      items={[
                        { value: "independent", label: "Independent sessions" },
                        { value: "shared", label: "Shared session" },
                        { value: "pool", label: "Connection pool" },
                      ]}
                    />
                  </Field>
                  {options.session_mode === "pool" && (
                    <Field name="connection-pool-size" label="Max sessions">
                      <Input
                        id="connection-pool-size"
                        type="number"
                        required
                        min={1}
                        max={100}
                        value={options.pool_size ?? ""}
                        onChange={(event) =>
                          option(
                            "pool_size",
                            event.target.value ? event.target.valueAsNumber : null,
                          )
                        }
                      />
                    </Field>
                  )}
                  <p className="session-description">
                    {options.session_mode === "independent"
                      ? "Each tab and MCP query opens its own database session."
                      : options.session_mode === "shared"
                        ? "Tabs, the explorer and MCP take turns using one session. An open transaction reserves it."
                        : "Tabs, the explorer and MCP reuse sessions up to this limit. Extra requests wait."}
                  </p>
                </div>
                <Field name="connection-folder" label="Folder">
                  <Input
                    id="connection-folder"
                    value={profile.folder ?? ""}
                    onChange={(event) => field("folder", event.target.value)}
                  />
                </Field>
              </div>
            </details>
          </div>
          <div className="connection-rules">
            <div role="radiogroup" aria-labelledby="connection-env-label">
              <p id="connection-env-label" className="connection-label">
                Environment <small>colors the bar where you run</small>
              </p>
              <div className="connection-environments">
                {environments.map((item) => (
                  <label key={item.value} data-env={item.value}>
                    <input
                      type="radio"
                      className="sr-only"
                      name="connection-env"
                      value={item.value}
                      checked={profile.env === item.value}
                      onChange={() => restrict({ env: item.value })}
                    />
                    <span>
                      <strong>{item.label}</strong>
                      <small>{item.note}</small>
                    </span>
                  </label>
                ))}
              </div>
            </div>
            <div className="connection-read-only">
              <label htmlFor="connection-read-only">
                <strong>Read-only</strong>
                <small>Rejects writes from the editor and from agents.</small>
              </label>
              <Switch
                id="connection-read-only"
                checked={profile.readOnly}
                disabled={busy}
                onCheckedChange={(readOnly) => restrict({ readOnly })}
              />
            </div>
            <div>
              <p className="connection-label">
                Agent access <small>through MCP</small>
              </p>
              <Segmented
                name="connection-agent"
                aria-label="Agent access"
                value={profile.agentAccess}
                onValueChange={(agentAccess) => field("agentAccess", agentAccess)}
                items={[
                  { value: "none", label: "Disabled" },
                  { value: "read", label: "Read" },
                  {
                    value: "write",
                    label: "Read and write",
                    disabled: profile.env === "prod" || profile.readOnly,
                  },
                ]}
              />
              {profile.env === "prod" ? (
                <small className="connection-note">Production never allows agent writes.</small>
              ) : profile.readOnly ? (
                <small className="connection-note">
                  Read-only connections never allow agent writes.
                </small>
              ) : (
                profile.agentAccess === "write" && (
                  <Label className="connection-check">
                    <input
                      type="checkbox"
                      checked={profile.allowAgentDdl}
                      onChange={(event) => field("allowAgentDdl", event.target.checked)}
                    />
                    Allow agents to change the schema (DDL)
                  </Label>
                )
              )}
            </div>
          </div>
        </fieldset>
        <DialogFooter className="connection-footer" data-footer={footer}>
          {feedback && (
            <p
              className="connection-feedback"
              data-error={feedback.error || undefined}
              role={feedback.error ? "alert" : "status"}
            >
              {!feedback.error && <Check aria-hidden="true" />}
              <span>{feedback.text}</span>
            </p>
          )}
          {actions}
        </DialogFooter>
      </form>
      {confirmSave && (
        <Confirmation
          title="Save changes and roll back?"
          description={`Saving disconnects all tabs using ${initial.name}. Any uncommitted changes in those tabs will be lost.`}
          action="Roll back and save"
          onCancel={() => setConfirmSave(false)}
          onConfirm={saveConnection}
        />
      )}
    </>
  );
}

interface ConnectionDialogProps extends Pick<
  ConnectionFormProps,
  "initial" | "getEditSession" | "onSave"
> {
  onClose: () => void;
}

export function ConnectionDialog({
  initial,
  getEditSession,
  onSave,
  onClose,
}: ConnectionDialogProps) {
  const [busy, setBusy] = useState(false);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="connection-dialog" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            {initial.id ? (
              <>
                Edit <em>{initial.name}</em>
              </>
            ) : (
              <>
                New <em>connection</em>
              </>
            )}
          </DialogTitle>
          <DialogDescription className="sr-only">
            Where the database is, how to sign in and what may run on it.
          </DialogDescription>
        </DialogHeader>
        <ConnectionForm
          initial={initial}
          getEditSession={getEditSession}
          onSave={onSave}
          onBusyChange={setBusy}
          footer="dialog"
        />
      </DialogContent>
    </Dialog>
  );
}

function Field({ name, label, children }: { name: string; label: string; children: ReactNode }) {
  return (
    <div className="connection-field">
      <Label htmlFor={name}>{label}</Label>
      {children}
    </div>
  );
}

export function PasswordDialog({
  name,
  canSave = !browserMode,
  onClose,
  onSubmit,
}: {
  name: string;
  canSave?: boolean;
  onClose: () => void;
  onSubmit: (password: string, saveToKeychain: boolean) => void;
}) {
  const [password, setPassword] = useState("");
  const [saveToKeychain, setSaveToKeychain] = useState(false);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            Connect to <em>{name}</em>
          </DialogTitle>
          <DialogDescription>
            {saveToKeychain
              ? "Enter the database password to connect and save it in the OS keychain."
              : "Enter the database password for this session."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="password-form"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit(password, canSave && saveToKeychain);
          }}
        >
          <Field name="session-password" label="Password">
            <Input
              id="session-password"
              type="password"
              autoComplete="off"
              required={canSave && saveToKeychain}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
          {canSave && (
            <Label className="connection-check">
              <input
                type="checkbox"
                checked={saveToKeychain}
                onChange={(event) => setSaveToKeychain(event.target.checked)}
              />
              Save password in OS keychain
            </Label>
          )}
          <DialogFooter>
            <Button type="submit">Connect</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function Confirmation({
  title,
  description,
  action,
  sql,
  kind,
  env,
  onCancel,
  onConfirm,
}: {
  title: ReactNode;
  description: string;
  action: string;
  sql?: string;
  kind?: Connection["kind"];
  env?: Connection["env"];
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogContent data-tone={env} className={sql ? "confirmation-wide" : undefined}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {sql && (
          <pre className="confirmation-sql" tabIndex={0}>
            <SqlText sql={sql} kind={kind} />
          </pre>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            {action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
