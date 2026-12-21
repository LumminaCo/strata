# Strata design system

Strata uses the Lummina design system: ink on warm paper, square corners, ruled lines instead of boxes, and Bitter titles. The [logo](../dev/strata-logo.svg) keeps its three-layer stack and table grid in the same palette. The app icons are rendered from that file; its plate has rounded corners because desktops show icons as is.

[Tokens](../apps/desktop/src/styles/tokens.css) supply the light and dark values for the workspace, CodeMirror, and Glide. [Tailwind aliases](../apps/desktop/src/styles/globals.css) connect them to the locally owned shadcn components. The styles are split by area: `workspace.css`, `results.css`, `panels.css`, and `dialogs.css`.

![Strata workspace in light theme](screenshots/redesign-workspace-light.png)

## Color

Nine values make up the whole palette. Every other tone is one of them mixed with another through `color-mix`.

| Token           | Hex       | Role                                                       |
| --------------- | --------- | ---------------------------------------------------------- |
| `--noche`       | `#1C1712` | Ink, header, explorer, dark background                     |
| `--noche-2`     | `#2A221A` | Raised surface on Noche                                    |
| `--terracota`   | `#D4622A` | Active marker, foreign keys, production, dangerous actions |
| `--oro`         | `#E8A832` | Highlights, primary keys, staging, primary action in dark  |
| `--crema`       | `#FAF6F0` | Light background, text on Noche                            |
| `--crema-2`     | `#F0E9DF` | Raised surface on Crema                                    |
| `--linea`       | `#E3DACE` | Hairlines                                                  |
| `--arena`       | `#6B655D` | Secondary text on Crema                                    |
| `--arena-claro` | `#C4BDB4` | Secondary text on Noche                                    |

Terracota is too light for small text on Crema. Use `--destructive` for error text and `--marker` for stripes and underlines.

The header, the explorer, and the settings navigation stay on Noche in both themes. Give a container the `on-noche` class to switch its tokens.

### Environments

The bar where statements run and its active tab share the `--ground` tokens. `data-env` on the workspace sets them.

| Environment | Bar               | Also shown as                       |
| ----------- | ----------------- | ----------------------------------- |
| Development | Surface           | Outlined tag                        |
| Staging     | Oro, Noche text   | Oro tag and the word Staging        |
| Production  | Terracota, Noche text | Terracota tag, warning icon and the word Production |

![Confirming a write on production in dark theme](screenshots/redesign-production-dark.png)

## Typography and density

| Role          | Font and size                        | Usage                                  |
| ------------- | ------------------------------------ | -------------------------------------- |
| Display       | Bitter 34 px, 44 px on the home page | Table names, home                      |
| Dialog title  | Bitter 26 px                         | Dialogs. `em` sets the key word in Terracota |
| Section title | Bitter 18 px                         | Settings sections, connection folders  |
| Name          | Bitter 15 px                         | Active connection                      |
| UI            | DM Sans 13 px                        | Body copy, actions, fields             |
| Label         | DM Sans 12 px                        | Status bar, table headings, metadata   |
| SQL           | JetBrains Mono 13 px, line height 1.65 | Editor, adjustable in settings       |

The fonts are bundled and load from the app itself. The content security policy blocks `data:` URLs, so the build never inlines them.

| Foundation   | Values                                                                              |
| ------------ | ----------------------------------------------------------------------------------- |
| Spacing      | 4 px base                                                                           |
| Controls     | 28 px in bars, 32 px in forms, 36 px for the main action of a page                  |
| Results grid | 26 px rows, 32 px header                                                            |
| Rules        | 1 px hairline between rows, 1 px ink under table headings, 3 px double under titles |
| Corners      | Square                                                                              |
| Elevation    | None. Floating layers have an ink border                                            |
| Icons        | Lucide, 13–16 px                                                                    |
| Motion       | 100 ms, off when the system asks for reduced motion                                 |

## Patterns

| Pattern          | Rule                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------- |
| Active item      | 3 px Terracota stripe on the left in lists, 2 px underline in tabs                                            |
| Problem          | The same stripe beside a failed query or a denied agent call, with the reason written out                     |
| Keys             | A solid Oro block is a primary key. A hollow Terracota frame with a stem is a foreign key                     |
| Relations        | The Structure tab draws the same two shapes at the ends of each line                                          |
| Primary action   | One filled button per view. Secondary actions are outlined, underlined, or plain text                         |
| Dangerous action | Terracota fill, labeled with what it does and where, such as "Run on production"                              |
| Segmented        | Use for two to four short options that fit on one line                                                        |
| Narrow windows   | The bar drops Explain and Format to its menu below 760 px and moves the connection to a second row below 640 px |

Feature code uses tokens only. Keep Base UI primitives inside `components/ui`, a visible focus outline on every control, and a written state next to every color.

![Table relations in light theme](screenshots/redesign-table-light.png)

![Queries and agent calls in light theme](screenshots/redesign-activity-light.png)

![Strata workspace in dark theme](screenshots/redesign-workspace-dark.png)

## Milestone screenshots

These screenshots record earlier milestones, before the Lummina design.

## M8 production and transactions

Production tabs show a top border and a badge. In manual mode the status bar marks open transactions and the toolbar offers Commit and Rollback.

![Strata M8 production tab in light theme](screenshots/m8-light.png)

![Strata M8 production tab in dark theme](screenshots/m8-dark.png)

## M7 agent activity

Each entry shows the tool, decision, client, connection, and duration. When SQL is available, open it in a scratch tab.

![Strata M7 agent activity in light theme](screenshots/m7-light.png)

![Strata M7 agent activity in dark theme](screenshots/m7-dark.png)

## M6 Oracle workspace

The Oracle query toolbar offers DBMS Output for the current session. The connection form accepts an EZConnect service, SID, or TNS descriptor.

![Strata M6 Oracle workspace in light theme](screenshots/m6-light.png)

![Strata M6 Oracle workspace in dark theme](screenshots/m6-dark.png)

## M5 SQL Server workspace

The workspace uses the same editor and result controls for a TDS session. The editor uses the Transact-SQL dialect and Run script recognizes `GO` boundaries.

![Strata M5 SQL Server workspace in light theme](screenshots/m5-light.png)

![Strata M5 SQL Server workspace in dark theme](screenshots/m5-dark.png)

## M4 schema tab

Open related tables from the References section or the sidebar. The current tab keeps its navigation history.

![Strata M4 schema tab in light theme](screenshots/m4-light.png)

![Strata M4 schema tab in dark theme](screenshots/m4-dark.png)

## M3 database explorer

The explorer groups loaded objects by schema and kind. Filter the loaded tree in the sidebar or use Quick open to search across loaded connections.

![Strata M3 database explorer in light theme](screenshots/m3-light.png)

![Strata M3 database explorer in dark theme](screenshots/m3-dark.png)

## M2 PostgreSQL workspace

![Strata M2 query workspace in light theme](screenshots/m2-light.png)

![Strata M2 query workspace in dark theme](screenshots/m2-dark.png)

## M0 workspace

![Strata M0 in light theme](screenshots/m0-light.png)

![Strata M0 in dark theme](screenshots/m0-dark.png)
