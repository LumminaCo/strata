const sqlServerYears: Record<string, string> = {
  "13": "2016",
  "14": "2017",
  "15": "2019",
  "16": "2022",
  "17": "2025",
};

/** Product and version, without the build details servers add to their banner. */
export function shortVersion(banner: string): string {
  const sqlServer = /^SQL Server (\d+)\.\d+/.exec(banner);
  if (sqlServer) return `SQL Server ${sqlServerYears[sqlServer[1] ?? ""] ?? sqlServer[1]}`;
  const oracle = /^Oracle\b.*?\bDatabase (\d+\w*)/.exec(banner);
  if (oracle) return `Oracle ${oracle[1]}`;
  return /^PostgreSQL \S+/.exec(banner)?.[0] ?? banner;
}
