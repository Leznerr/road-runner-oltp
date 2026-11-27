---
name: Road Runner
description: Distributed order operations
colors:
  brand: "#2350c8"
  brand-hover: "#1c43aa"
  brand-tint: "#ebf0fc"
  amber: "#e99a00"
  ink: "#111827"
  secondary: "#4b5563"
  muted: "#636b7a"
  workspace: "#f5f6f8"
  surface: "#ffffff"
  quiet: "#f9fafb"
  line: "#e2e5ea"
  control: "#8490a4"
typography:
  body:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif'
    fontSize: "0.9375rem"
    lineHeight: 1.55
  page-heading:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif'
    fontSize: "2rem"
    fontWeight: 735
    lineHeight: 1.2
rounded:
  field: "0.375rem"
  panel: "0.625rem"
spacing:
  unit: "0.25rem"
  panel-gap: "1rem"
  desktop-gutter: "2rem"
---

# Road Runner design system

## Overview

Road Runner is the operational counterpart to Road Runner Analytics. Its neutral work surfaces, cobalt navigation, and compact controls support repeated order work. Set the running bird beside the live wordmark in the shell and use its larger rendition in Overview. Use the compact, blue-tinted favicon at browser tab sizes. Keep the road illustration within Overview.

The bird and favicon preserve the original silhouette, pose, and cobalt and amber colors. The console adds clear space, simplifies the speed marks at small sizes, and tunes the leg weight and foreground colors for each theme. The MCO1 presentation’s opening and closing slides establish the road motif. The embedded app screenshot on page 18 establishes the working UI reference. [Pinned MCO1 source](https://github.com/mbchavez27/road-runner-olap/tree/14d32c1dc55b4bfa1c0842b933123be52c4979b6) · [Asset provenance and Apache 2.0 license](public/assets/LICENSE-ROAD-RUNNER.txt)

## Colors

[The Tailwind theme](src/styles/input.css) is the source of truth for paired light and dark tokens. Use brand blue for primary actions, focus, and selection. Reserve amber for the bird, route illustration, and supporting warning color. Use the stronger control border where a user needs an outline to identify a field. Use the quieter border for surface dividers.

Pair success, warning, error, and unavailable treatments with explicit wording. Use neutral before the first database check, amber for timeouts and unverified observations, and red for failed probes. The first visit follows the OS theme. Dark mode pins the selection in local storage when available.

## Typography

Use the system sans stack for headings, labels, and values. Standard page titles are 2 rem on desktop and 1.75 rem on small screens. Use 1 rem for panel headings, readable mixed-case control labels, and tabular numerals for order fields and pagination. A wrapping monospace block displays the report text.

## Layout

At desktop widths, use the 15 rem sidebar, a breadcrumb header, and one main column. Navigation groups are Workspace and Distributed system. Below 55 rem, the sidebar becomes a header with a keyboard-accessible menu. Preserve reading order when panels stack and constrain any horizontal scroll to the order table. The table exposes a labelled region and a scroll hint when it overflows.

## Elevation & Depth

Use border-separated, flat surfaces. Keep a quieter fill for input toolbars and unavailable states.

## Shapes

Use 6 px field and button corners and 10 px panel corners. Keep 44 px minimum heights for the main controls and navigation rows. Draw supporting icons with a shared 24-unit grid and rounded strokes.

## Components

- **Navigation.** Native links target seven hash routes. Active links use `aria-current`. Unknown routes offer a link back to Overview. Route changes focus the page heading. The small-screen menu opens beneath the brand without shifting the workspace. It closes on navigation, Escape, or moving focus outside the sidebar.
- **Search and results.** Use persistent labels, native date inputs, a visible field error, and explicit Search Orders and Clear Filters actions. Retain the five canonical columns and use server-side sort and page parameters. Results describe the current page only. Paging pauses when filters or sorting change until the next search.
- **Status.** Use a live status region for loading and outcomes. Reserve the empty state for an actual successful response with zero records. Use a fixed, operation-specific explanation for HTTP 501. For uncertain commit and unconfirmed rollback, instruct operators to verify the order before taking further action.
- **Node placement.** Display the central database and the two parity fragments in a labelled list. Show runtime information above placement and use the approved health endpoint. HTTP reachability and database health have separate meanings.
- **Focus.** Use the visible blue focus ring, preserve form focus during requests, and return it to the initiating row button when closing details.

### Motion and interaction

| Token | Duration | Use |
| --- | --- | --- |
| `--motion-fast` | 100 ms | Press feedback |
| `--motion-control` | 160 ms | Control, status, and theme colors. Mobile menu exit. |
| `--motion-route` | 210 ms | Workspace and mobile menu arrivals |
| `--motion-panel` | 240 ms | Order detail arrival |

- Use `--ease-arrive` for decelerating entrances, `--ease-change` for color and state, and `--ease-exit` for a quick dismissal. Start route work and move focus immediately. The incoming workspace uses a 5 px offset and a brief opacity change. The old view is hidden immediately.
- Use color for hover, visible focus for keyboard interaction, and a small press response for enabled buttons. Let shortcut arrows move toward their destinations. Keep table columns and rows stationary. A pending request may rotate the small indicator beside the live status text. Results, errors, cancelled requests, and reduced-motion mode stop the indicator.
- The sidebar bird runs for 860 ms on the initial load, mouse entry, and keyboard focus. The Overview bird and road markings run in a seamless loop while visible. Stop holds the resting pose until Replay is selected. Leaving the viewport, switching workspaces, or hiding the tab suspends the loop. The favicon remains static.
- Set the saved theme before the first paint. Switch text and its surface in the same frame to preserve contrast during a palette change. Ease the illustration colors and structural borders over 160 ms. Under reduced motion, retain the static bird, hide replay, cancel the menu transition, and apply feedback immediately.
- Use one finite animation per decorative interaction. Reuse native CSS transitions for subsequent modules. Avoid layout animation, recurring decorative loops, additional network activity, and indicators that imply unverified operational activity.

## Do's and Don'ts

Keep extensions on the same shell and retain one purpose per page. Add a section using the existing heading, panel, and status conventions. Use same-origin GET requests through [the API client](public/js/api.mjs) and construct DOM nodes with text content. The client validates media types, bounds its wait, and discards cancelled responses.

The current success envelope for paged orders is still unspecified. [The Orders adapter](public/js/orders.mjs) can render a bare array of canonical rows and a single canonical record. Verify it against the approved success contract when the backend lands. Node Status validates the health payload on HTTP 200 and 503 and hides earlier results during a refresh or after a request failure. Use `text/plain` for successful reports and preserve the existing CSP for all assets.
