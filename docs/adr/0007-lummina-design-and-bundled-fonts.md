# 0007. Adopt the Lummina design system and bundle its fonts

Accepted by the project owner. Replaces the blue palette and the "no web fonts" rule in SPEC section 11.9.

## Context

Strata had its own blue palette and used the fonts of each operating system. It looked unrelated to Lummina's other products and different on every platform. Production was marked by a 3 px strip, and a custom connection color could contradict the environment.

## Decision

1. **Palette:** Use Lummina's nine colors. Derive every other tone with `color-mix`.
2. **Fonts:** Bundle Bitter, DM Sans, and JetBrains Mono through the `@fontsource-variable` packages. They load from the app, so it still works offline and makes no font requests.
3. **Environment:** Color the whole bar where statements run, Oro on staging and Terracota on production.
4. **Connection color:** Remove the field from the form. The stored value stays in the file and is ignored.

## Consequences

- The font files add about 0.5 MB to the frontend, before the installers compress them.
- The build sets `assetsInlineLimit` to 0, because the content security policy rejects inlined fonts.
- The app needs a WebView with `color-mix` and container queries.
