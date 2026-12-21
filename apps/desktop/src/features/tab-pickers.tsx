import { useEffect, useRef, useState } from "react";

import { Select } from "@/components/ui/select";
import { errorMessage } from "@/ipc/client";

export function DatabasePicker({
  selected,
  load,
  onChange,
  disabled,
}: {
  selected: string;
  load: () => Promise<string[]>;
  onChange: (database: string) => void;
  disabled: boolean;
}) {
  const [databases, setDatabases] = useState<string[]>();
  const [error, setError] = useState("");
  return (
    <Select
      className="bar-select"
      aria-label="Tab database"
      size="sm"
      value={selected}
      disabled={disabled}
      title={error || "Change database for this tab"}
      onFocus={() => {
        if (!databases)
          void load().then(setDatabases, (error: unknown) => setError(errorMessage(error)));
      }}
      onValueChange={onChange}
      items={[...new Set([selected, ...(databases ?? [])])].map((database) => ({
        value: database,
        label: database,
      }))}
    />
  );
}

export function SchemaPicker({
  selected,
  load,
  onChange,
  disabled,
}: {
  selected: string;
  load: () => Promise<string[]>;
  onChange: (schema: string) => void;
  disabled: boolean;
}) {
  const [schemas, setSchemas] = useState<string[]>();
  const [error, setError] = useState("");
  const loading = useRef(false);
  const latest = useRef(load);
  latest.current = load;

  function fetchSchemas() {
    if (loading.current) return;
    loading.current = true;
    void latest
      .current()
      .then(
        (items) => {
          setSchemas(items);
          setError("");
        },
        (err: unknown) => setError(errorMessage(err)),
      )
      .finally(() => {
        loading.current = false;
      });
  }

  useEffect(() => {
    let current = true;
    loading.current = true;
    void latest
      .current()
      .then(
        (items) => {
          if (current) {
            setSchemas(items);
            setError("");
          }
        },
        (err: unknown) => {
          if (current) setError(errorMessage(err));
        },
      )
      .finally(() => {
        if (current) loading.current = false;
      });
    return () => {
      current = false;
      loading.current = false;
    };
  }, []);

  const options = [...new Set([selected, ...(schemas ?? [])].filter(Boolean))];
  return (
    <Select
      className="bar-select"
      aria-label="Default schema"
      size="sm"
      value={selected}
      disabled={disabled}
      title={error || "Change default schema for this tab"}
      onFocus={() => {
        if (!schemas) fetchSchemas();
      }}
      onValueChange={onChange}
      items={options.map((schema) => ({ value: schema, label: schema }))}
    />
  );
}
