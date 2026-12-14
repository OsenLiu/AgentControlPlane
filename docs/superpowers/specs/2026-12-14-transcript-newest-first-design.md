# Transcript Newest-First Design

**Intent:** Make the latest session message immediately visible at the top of transcript views.

**Scope:** Reverse the source-ordered transcript in both the compact and full transcript views, including activity entries. Keep the stored/API order unchanged; align active-message indicators, jump navigation, and copied full-transcript text with the displayed order.

**Approaches:** Reverse the view data, or visually reverse the list with CSS. Use view-data reversal so DOM/accessibility order, active indicators, navigation, and copied text agree. No backend/API changes.

**Constraints:** Preserve current filtering, message content, and empty-state behavior.
