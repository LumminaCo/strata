import { ChevronRight, Plus } from "lucide-react";
import { useEffect, useState } from "react";

import { EnvironmentTag } from "@/components/brand";
import { DatabaseIcon } from "@/components/database-icon";
import { Button } from "@/components/ui/button";
import { groupConnections } from "@/features/settings";
import type { Connection, SavedQueryItem } from "@/ipc/bindings/protocol";
import { dispatch } from "@/ipc/client";

const agentLabels: Record<Connection["agentAccess"], string> = {
  none: "No agents",
  read: "Agents read",
  write: "Agents write",
};
const MAX_PINNED = 6;

/** What the workspace shows while no tab is open. */
export function Home({
  ready,
  notice,
  profiles,
  onRetry,
  onNewConnection,
  onOpenConnection,
  onOpenQuery,
}: {
  ready: boolean;
  notice: string;
  profiles: Connection[];
  onRetry: () => void;
  onNewConnection: () => void;
  onOpenConnection: (id: string) => void;
  onOpenQuery: (query: SavedQueryItem) => void;
}) {
  const [pinned, setPinned] = useState<SavedQueryItem[]>([]);
  useEffect(() => {
    if (!ready) return;
    let current = true;
    void dispatch("saved_query_list", {}).then(
      (items) => {
        if (current) setPinned(items.slice(0, MAX_PINNED));
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [ready]);

  if (!ready) {
    return (
      <section className="home home-first">
        <h1>{notice ? "Strata could not start" : "Opening Strata"}</h1>
        {notice && (
          <>
            <p>{notice}</p>
            <Button size="lg" onClick={onRetry}>
              Retry
            </Button>
          </>
        )}
      </section>
    );
  }

  if (!profiles.length) {
    return (
      <section className="home home-first">
        <h1>
          Add your first <em>connection</em>
        </h1>
        <p>
          Strata works with PostgreSQL, SQL Server and Oracle. Paste a connection URL or fill in the
          details, then browse the schema and run SQL. Agents only get in where you allow them.
        </p>
        <Button size="lg" onClick={onNewConnection}>
          <Plus /> New connection
        </Button>
      </section>
    );
  }

  return (
    <section className="home" aria-label="Connections">
      <header className="home-heading">
        <h1>
          Select a <em>connection</em>
        </h1>
        <Button variant="outline" size="lg" onClick={onNewConnection}>
          <Plus /> New connection
        </Button>
      </header>
      <div className="home-columns">
        <div>
          {groupConnections(profiles).map((group) => (
            <section key={group.folder ?? ""} className="home-group">
              {group.folder && <h2>{group.folder}</h2>}
              {group.items.map((profile) => (
                <button
                  key={profile.id}
                  type="button"
                  className="home-connection"
                  onClick={() => {
                    if (profile.id) onOpenConnection(profile.id);
                  }}
                >
                  <DatabaseIcon kind={profile.kind} />
                  <strong>{profile.name}</strong>
                  <span className="home-endpoint">
                    {profile.host} / {profile.database}
                  </span>
                  <span className="home-agents">{agentLabels[profile.agentAccess]}</span>
                  <EnvironmentTag env={profile.env} short />
                  <ChevronRight className="home-go" aria-hidden="true" />
                </button>
              ))}
            </section>
          ))}
        </div>
        {pinned.length > 0 && (
          <aside className="home-pinned" aria-label="Pinned queries">
            <h2>Pinned queries</h2>
            {pinned.map((query) => {
              const connection = profiles.find((profile) => profile.id === query.connectionId);
              return (
                <button key={query.id} type="button" onClick={() => onOpenQuery(query)}>
                  <strong>{query.title}</strong>
                  <small>{connection?.name ?? "Any connection"}</small>
                </button>
              );
            })}
          </aside>
        )}
      </div>
    </section>
  );
}
