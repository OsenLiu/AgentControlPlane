# Transcript Newest-First Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Display the latest transcript entry first in both session transcript views.

**Architecture:** Keep the backend transcript chronological and reverse only the display-derived arrays in `App.tsx`. Keep newest-entry indicators, full-transcript navigation, and copied text consistent with that display order.

**Tech Stack:** React, TypeScript, Vitest, Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-14-transcript-newest-first-design.md`

## Global Constraints

- Do not change backend/API or persisted transcript order.
- Preserve filtering and empty-state behavior.
- Display the newest entry first in the compact and full transcript.

## Review Focus

- Chronological API results must render newest-first in both transcript views; tests use oldest-to-newest fixtures and assert DOM order.
- The newest entry must remain marked active; assert the top rendered entry has the active state.
- Full-transcript filtering must preserve newest-first order; assert order after applying a filter matching multiple entries.
- Copy output must match visible newest-first order; assert copied text ordering.
- The navigation control must target the new latest-at-top position; assert it is renamed “Jump to top” and sets the transcript scroll position to zero.

---

### Task 1: Reverse transcript display order

**Files:**
- Modify: `src/App.tsx`
- Modify: `src/App.test.tsx`

**Interfaces:**
- Consumes: `TranscriptMessage[]` returned by `get_session_transcript`, currently chronological.
- Produces: newest-first `visibleTranscript` and `visibleFullTranscript`; full-transcript filtering, copy, and rendering consume this order.

- [ ] **Step 1: Add failing assertions to the existing transcript tests**

In `sends a multiline chat message with an attachment when Enter is pressed`, assert the assistant transcript line renders before the older user line and has the `active-line` class. In `opens the full transcript modal, loads full history, filters messages, and closes`, assert assistant, activity, then user order; apply a query matching multiple entries and assert their order; click Copy while all entries are shown and assert the copied text follows the displayed order; assert the navigation button is labeled “Jump to top”.

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `npm test -- --run src/App.test.tsx`
Expected: FAIL on chronological DOM order and the existing “Jump to bottom” label.

- [ ] **Step 3: Reverse display-derived transcript arrays in `src/App.tsx`**

Reverse `transcript` and `fullTranscript` before mapping and filtering. Treat index `0` as the newest entry for active-line and running-state indicators. Change the full-transcript navigation handler to set `scrollTop` to `0`, and label its button “Jump to top”. The existing filtered/copy pipeline should retain the same newest-first order.

- [ ] **Step 4: Run focused tests and the build**

Run: `npm test -- --run src/App.test.tsx`
Expected: PASS.

Run: `npm run build`
Expected: TypeScript and Vite build succeed.
