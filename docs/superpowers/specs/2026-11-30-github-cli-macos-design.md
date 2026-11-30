# GitHub CLI discovery on macOS

## Problem

The pipeline retrieves a GitHub token by running `gh auth token`. On macOS, a GUI-launched app may receive a minimal PATH that excludes the Homebrew installation directory, causing process creation to fail even though `gh` is installed and authenticated.

## Design

Keep GitHub CLI discovery local to the pipeline token lookup. Search the process PATH first to preserve existing behavior and honor user-selected installations. On macOS only, fall back to `/opt/homebrew/bin` and `/usr/local/bin` for the standard Apple Silicon and Intel Homebrew prefixes. Run the resolved executable directly; if no candidate exists, retain the current user-facing not-found error.

Do not change authentication, token handling, settings, or other CLI integrations. Custom Homebrew prefixes remain supported when included in PATH.

## Testing

Add a focused unit test for executable resolution using temporary directories: confirm PATH candidates take precedence over Homebrew fallbacks, and confirm a fallback candidate is selected when PATH does not contain `gh`. Run the targeted Rust test and formatting check.

## Alternatives considered

- Add Homebrew directories to the subprocess PATH and continue invoking `gh` by name. This changes the subprocess environment and could alter which executable is selected.
- Require the user to configure an explicit executable path. This adds configuration for a case with two well-known macOS defaults.

Explicit resolution is preferred because it is narrow, deterministic, and testable without mutating process environment.
