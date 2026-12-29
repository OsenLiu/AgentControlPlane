import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LoadingSpinnerIcon, SessionStatusIcon } from "./SessionStatusIcon";

async function readAppCss(): Promise<string> {
  const fsSpecifier = "node:fs";
  const pathSpecifier = "node:path";
  const fs = await import(/* @vite-ignore */ fsSpecifier) as {
    readFileSync: (filePath: string, encoding: string) => string;
  };
  const path = await import(/* @vite-ignore */ pathSpecifier) as {
    resolve: (...segments: string[]) => string;
  };
  return fs.readFileSync(path.resolve("src", "App.css"), "utf8");
}

describe("SessionStatusIcon", () => {
  it("rotates the running, starting, and loading spinner arcs on a dedicated SVG layer", () => {
    const running = render(<SessionStatusIcon status="running" />);
    const runningSpinner = running.container.querySelector("svg.status-icon-layer.status-icon-spin");
    expect(runningSpinner).toBeTruthy();
    expect(runningSpinner?.querySelector("path.status-icon-arc")).toBeTruthy();
    expect(running.container.querySelector("g.status-icon-spin")).toBeNull();
    running.unmount();

    const starting = render(<SessionStatusIcon status="starting" />);
    const startingSpinner = starting.container.querySelector("svg.status-icon-layer.status-icon-spin-slow");
    expect(startingSpinner).toBeTruthy();
    expect(startingSpinner?.querySelectorAll("path.status-icon-arc")).toHaveLength(2);
    expect(starting.container.querySelector("g.status-icon-spin-slow")).toBeNull();
    starting.unmount();

    const loading = render(<LoadingSpinnerIcon />);
    const loadingSpinner = loading.container.querySelector("svg.status-icon-layer.status-icon-spin");
    expect(loadingSpinner).toBeTruthy();
    expect(loadingSpinner?.querySelector("path.status-icon-arc")).toBeTruthy();
    expect(loading.container.querySelector("g.status-icon-spin")).toBeNull();
  });

  it("keeps essential spinner rotation active even when prefers-reduced-motion is enabled", async () => {
    const appCss = await readAppCss();

    expect(appCss).toMatch(/\.status-icon-spin\s*\{[^}]*animation:\s*status-icon-rotate\b/);
    expect(appCss).toMatch(/\.status-icon-spin-slow\s*\{[^}]*animation:\s*status-icon-rotate\b/);

    const reducedMotionBlocks = [...appCss.matchAll(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)\s*\{([\s\S]*?)\}/g)]
      .map((match) => match[1]);
    expect(reducedMotionBlocks.length).toBeGreaterThan(0);

    for (const block of reducedMotionBlocks) {
      expect(block).not.toMatch(/\.status-icon-spin(?![\w-])/);
      expect(block).not.toMatch(/\.status-icon-spin-slow(?![\w-])/);
    }

    const joinedReducedMotion = reducedMotionBlocks.join("\n");
    expect(joinedReducedMotion).toMatch(/\.status-icon-core-pulse/);
    expect(joinedReducedMotion).toMatch(/\.avatar-running/);
  });
});
