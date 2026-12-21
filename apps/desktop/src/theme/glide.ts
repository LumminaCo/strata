import type { Theme } from "@glideapps/glide-data-grid";

/** Glide paints on a canvas, so the CSS tokens have to be resolved to plain sRGB values first. */
export function gridTheme(): Partial<Theme> {
  const styles = getComputedStyle(document.documentElement);
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const probe = document.createElement("span");
  probe.hidden = true;
  document.documentElement.append(probe);
  function color(token: string) {
    // The browser resolves nested variables and color-mix() on a real element.
    probe.style.color = `var(${token})`;
    const value = getComputedStyle(probe).color;
    if (!context) return value;
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
    return `rgba(${r}, ${g}, ${b}, ${(a ?? 255) / 255})`;
  }
  const muted = color("--muted-foreground");
  const surface = color("--grid-header");
  const selected = color("--grid-selection");
  const foreground = color("--foreground");
  const background = color("--background");
  const theme: Partial<Theme> = {
    accentColor: color("--marker"),
    accentFg: color("--noche"),
    accentLight: selected,
    textDark: foreground,
    textMedium: muted,
    textLight: color("--grid-null"),
    textHeader: foreground,
    textGroupHeader: muted,
    textHeaderSelected: foreground,
    textBubble: foreground,
    // Second color of the key glyph in headers. Strata uses no other header icon.
    bgIconHeader: color("--oro"),
    fgIconHeader: muted,
    bgCell: background,
    bgCellMedium: surface,
    bgHeader: surface,
    bgHeaderHasFocus: surface,
    bgHeaderHovered: color("--accent"),
    bgBubble: selected,
    bgBubbleSelected: selected,
    bgSearchResult: selected,
    borderColor: color("--border"),
    linkColor: color("--marker"),
    headerFontStyle: "600 12.5px",
    baseFontStyle: "12.5px",
    markerFontStyle: "11px",
    fontFamily: styles.getPropertyValue("--editor-font").trim(),
    editorFontSize: styles.getPropertyValue("--font-size-ui").trim(),
    cellHorizontalPadding: 10,
  };
  probe.remove();
  return theme;
}

/** Interface font for text drawn in grid headers, where Glide's own theme only takes one family. */
export function gridHeaderFont() {
  return getComputedStyle(document.documentElement).getPropertyValue("--ui-font").trim();
}
